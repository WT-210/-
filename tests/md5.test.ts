import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { FILE_DEADLINE, MD5_DEADLINE, Md5Registry, getDeadlineState } from "../src/md5/registry.ts";
import { startServer } from "../src/server.ts";
import { makePdf } from "./helpers/pdf-fixture.ts";

const AUTH = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;
const SAMPLE_PDF = makePdf([{ body: "摘要", footer: "1" }]);

async function tempDir(prefix = "md5-"): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix));
}

test("registration persists and any byte change invalidates MD5", async () => {
  const dir = await tempDir();
  const file = join(dir, "submission", "paper.pdf");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "abc");

  const first = new Md5Registry(join(dir, "md5-registry.json"), join(dir, "submission"));
  const record = await first.register(file, "队员1");
  assert.equal(record.md5, "900150983cd24fb0d6963f7d28e17f72");

  await writeFile(file, "abcd");
  assert.equal((await first.revalidateAll())[0]?.invalidReason, "file_changed");

  const afterRestart = new Md5Registry(join(dir, "md5-registry.json"), join(dir, "submission"));
  assert.equal((await afterRestart.revalidateAll())[0]?.valid, false);
});

test("concurrent revalidation cannot overwrite a newer registration", async () => {
  const dir = await tempDir();
  const file = join(dir, "submission", "paper.pdf");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "old");

  const registryPath = join(dir, "md5-registry.json");
  const registry = new Md5Registry(registryPath, join(dir, "submission"));
  await registry.register(file, "旧登记");
  await writeFile(file, "new bytes");

  await Promise.all([registry.register(file, "新登记"), registry.revalidateAll()]);

  const restored = new Md5Registry(registryPath, join(dir, "submission"));
  const [record] = await restored.revalidateAll();
  assert.equal(record?.actor, "新登记");
  assert.equal(record?.valid, true);
});

test("registry rejects files outside the submission directory", async () => {
  const dir = await tempDir();
  const outside = join(dir, "outside.pdf");
  await writeFile(outside, "abc");
  const registry = new Md5Registry(join(dir, "md5-registry.json"), join(dir, "submission"));

  await assert.rejects(registry.register(outside, "队员1"), /submission/);
});

test("deadline state uses explicit +08:00 boundaries", () => {
  const beforeMd5 = getDeadlineState(new Date("2026-09-13T11:59:59.999Z"));
  assert.equal(beforeMd5.phase, "md5-window");

  const afterMd5 = getDeadlineState(new Date(MD5_DEADLINE));
  assert.equal(afterMd5.phase, "file-window");

  const afterFile = getDeadlineState(new Date(FILE_DEADLINE));
  assert.equal(afterFile.phase, "closed");
});

test("MD5 routes register staged IDs and expose deadline state", async () => {
  const dataDir = await tempDir("md5-route-");
  const server = await startServer({ host: "127.0.0.1", port: 0, password: "secret", dataDir });

  try {
    const upload = await fetch(`${server.url}/api/staging/paper?filename=论文.pdf`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: SAMPLE_PDF,
    });
    const uploaded = (await upload.json()) as { file: { id: string } };

    const registered = await fetch(`${server.url}/api/md5/register`, {
      method: "POST",
      headers: { authorization: AUTH, "content-type": "application/json" },
      body: JSON.stringify({ id: uploaded.file.id, actor: "队员1" }),
    });
    assert.equal(registered.status, 201);
    const record = (await registered.json()) as { record: { path?: string; actor: string; valid: boolean } };
    assert.equal(record.record.actor, "队员1");
    assert.equal(record.record.valid, true);
    assert.equal(record.record.path, undefined);

    const rejected = await fetch(`${server.url}/api/md5/register`, {
      method: "POST",
      headers: { authorization: AUTH, "content-type": "application/json" },
      body: JSON.stringify({ path: "C:\\Users\\Administrator\\secret.pdf", actor: "队员1" }),
    });
    assert.equal(rejected.status, 400);

    const deadlines = await fetch(`${server.url}/api/deadlines`, { headers: { authorization: AUTH } });
    assert.equal(deadlines.status, 200);
    const deadlinePayload = (await deadlines.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(deadlinePayload).sort(), ["fileDeadline", "md5Deadline", "now", "phase"].sort());
  } finally {
    await server.close();
  }
});

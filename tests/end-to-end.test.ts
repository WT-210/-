import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "../src/server.ts";
import { makePdf } from "./helpers/pdf-fixture.ts";
import { makeZip } from "./helpers/zip-fixture.ts";

const AUTH = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;
const PAPER = makePdf([{ body: "摘要", footer: "1" }]);
const SUPPORT = makeZip([{ name: "code/main.py", data: "print(1)" }]);

test("final gate is ready only while both staged files retain registered bytes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "e2e-"));
  const server = await startServer({ host: "127.0.0.1", port: 0, password: "secret", dataDir });
  try {
    const paperUpload = await fetch(`${server.url}/api/staging/paper?filename=论文.pdf`, { method: "PUT", headers: { authorization: AUTH }, body: PAPER });
    const supportUpload = await fetch(`${server.url}/api/staging/support?filename=支撑材料.zip`, { method: "PUT", headers: { authorization: AUTH }, body: SUPPORT });
    const paper = (await paperUpload.json()) as { file: { id: string } };
    const support = (await supportUpload.json()) as { file: { id: string } };
    for (const [id, actor] of [[paper.file.id, "队员1"], [support.file.id, "队员2"]]) {
      const response = await fetch(`${server.url}/api/md5/register`, { method: "POST", headers: { authorization: AUTH, "content-type": "application/json" }, body: JSON.stringify({ id, actor }) });
      assert.equal(response.status, 201);
    }
    const ready = await fetch(`${server.url}/api/ready`, { headers: { authorization: AUTH } });
    assert.deepEqual((await ready.json()) as { ready: boolean }, { ready: true });

    const staged = await fetch(`${server.url}/api/staging`, { headers: { authorization: AUTH } });
    const files = (await staged.json()) as { files: Array<{ kind: string }> };
    const paperPath = join(dataDir, "submission", "paper.pdf");
    assert.equal(files.files.filter((file) => file.kind === "paper").length, 1);
    await writeFile(paperPath, Buffer.concat([PAPER, Buffer.from("tampered")]));
    const invalid = await fetch(`${server.url}/api/ready`, { headers: { authorization: AUTH } });
    const payload = (await invalid.json()) as { ready: boolean; reasons: string[] };
    assert.equal(payload.ready, false);
    assert.ok(payload.reasons.includes("md5_invalid"));

    const replacement = await fetch(`${server.url}/api/staging/paper?filename=论文-v2.pdf`, { method: "PUT", headers: { authorization: AUTH }, body: PAPER });
    assert.equal(replacement.status, 201);
    const replacedReady = await fetch(`${server.url}/api/ready`, { headers: { authorization: AUTH } });
    const replacedPayload = (await replacedReady.json()) as { ready: boolean; reasons: string[] };
    assert.equal(replacedPayload.ready, false);
    assert.ok(replacedPayload.reasons.includes("md5_invalid"));
  } finally {
    await server.close();
  }
});

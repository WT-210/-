import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { UploadStore } from "../src/staging/upload-store.ts";
import { startServer } from "../src/server.ts";
import { makePdf } from "./helpers/pdf-fixture.ts";
import { makeZip } from "./helpers/zip-fixture.ts";

const AUTH = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;

async function tempDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "staging-"));
}

async function withServer<T>(run: (url: string, dataDir: string) => Promise<T>): Promise<T> {
  const dataDir = await tempDir();
  const server = await startServer({ host: "127.0.0.1", port: 0, password: "secret", dataDir });
  try {
    return await run(server.url, dataDir);
  } finally {
    await server.close();
  }
}

const SAMPLE_PDF = makePdf([
  { body: "摘要 本文研究某优化问题。关键词：优化", footer: "1" },
  { body: "1 问题重述 引用文献[1]", footer: "2" },
  { body: "附录 附录 A 支撑材料文件列表 code/main.py 附录 B 源程序 import numpy AI 工具使用声明 参考文献 [1] 某论文", footer: "3" },
]);

const SAMPLE_ZIP = makeZip([{ name: "code/main.py", data: "print(1)" }]);

test("暂存区替换同类文件而非累积", async () => {
  const store = new UploadStore(await tempDir());

  const first = await store.stage("paper", "论文v1.pdf", SAMPLE_PDF);
  const second = await store.stage("paper", "论文v2.pdf", makePdf([{ body: "新版本" }]));

  assert.notEqual(first.md5, second.md5);
  assert.equal(store.list().filter((file) => file.kind === "paper").length, 1, "同类文件只应保留一份");
  assert.equal(store.get("paper")?.filename, "论文v2.pdf");
});

test("暂存区换扩展名时不留下旧文件", async () => {
  const dir = await tempDir();
  const store = new UploadStore(dir);

  await store.stage("paper", "论文.pdf", SAMPLE_PDF);
  // docx 与 pdf 同为 paper，切换格式后旧的 paper.pdf 必须消失，
  // 否则「体检的是哪一份」会成为赛前的致命歧义。
  await store.stage("paper", "论文.docx", Buffer.from(makeZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "word/document.xml", data: "<w:document><w:body><w:p><w:r><w:t>摘要</w:t></w:r></w:p></w:body></w:document>" },
  ])));

  const names = await readdir(join(dir, "submission"));
  assert.deepEqual(names.filter((name) => name.startsWith("paper.") && !name.endsWith(".meta.json")).sort(), ["paper.docx"]);
});

test("暂存区记录的 MD5 与文件字节一致", async () => {
  const store = new UploadStore(await tempDir());
  const staged = await store.stage("support", "支撑材料.zip", SAMPLE_ZIP);

  assert.equal(staged.md5, createHash("md5").update(SAMPLE_ZIP).digest("hex"));
  assert.equal(staged.md5, createHash("md5").update(await readFile(staged.path)).digest("hex"));
});

test("暂存区重启后恢复状态与原始文件名", async () => {
  const dir = await tempDir();
  const first = new UploadStore(dir);
  await first.stage("paper", "我的论文.pdf", SAMPLE_PDF);

  const restored = new UploadStore(dir);
  await restored.restore();

  const paper = restored.get("paper");
  assert.equal(paper?.filename, "我的论文.pdf", "原始文件名必须恢复，按名检查依赖它");
  assert.equal(paper?.fileType, "pdf");
});

test("暂存区拒绝错误扩展名与空内容", async () => {
  const store = new UploadStore(await tempDir());

  await assert.rejects(store.stage("paper", "论文.zip", SAMPLE_PDF), /不支持的扩展名/);
  await assert.rejects(store.stage("support", "材料.7z", SAMPLE_ZIP), /不支持的扩展名/);
  await assert.rejects(store.stage("paper", "论文.pdf", Buffer.alloc(0)), /为空/);
});

test("暂存区剥离路径成分，不按用户名拼接磁盘路径", async () => {
  const dir = await tempDir();
  const store = new UploadStore(dir);

  const staged = await store.stage("paper", "../../evil/论文.pdf", SAMPLE_PDF);

  assert.equal(staged.filename, "论文.pdf");
  assert.match(staged.path, /submission[\\/]paper\.pdf$/);
});

test("上传接口需要认证并返回不透明 ID", async () => {
  await withServer(async (url) => {
    const denied = await fetch(`${url}/api/staging/paper?filename=x.pdf`, { method: "PUT", body: SAMPLE_PDF });
    assert.equal(denied.status, 401);

    const created = await fetch(`${url}/api/staging/paper?filename=${encodeURIComponent("论文.pdf")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: SAMPLE_PDF,
    });
    assert.equal(created.status, 201);

    const payload = (await created.json()) as { ok: boolean; file: Record<string, unknown> };
    assert.equal(payload.ok, true);
    assert.equal(payload.file.filename, "论文.pdf");
    assert.equal(typeof payload.file.id, "string");
    // 绝不能把宿主机路径发给浏览器。
    assert.equal(payload.file.path, undefined);
    assert.doesNotMatch(JSON.stringify(payload), /C:\\/);
  });
});

test("缺少 filename 时拒绝上传", async () => {
  await withServer(async (url) => {
    const res = await fetch(`${url}/api/staging/paper`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: SAMPLE_PDF,
    });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(await res.json()), /filename/);
  });
});

test("未上传论文时体检返回明确错误而非空报告", async () => {
  await withServer(async (url) => {
    const res = await fetch(`${url}/api/compliance/check`, { method: "POST", headers: { authorization: AUTH } });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(await res.json()), /论文/);
  });
});

test("端到端：上传 PDF 与 ZIP 后产出覆盖 15 条规则的报告", async () => {
  await withServer(async (url) => {
    await fetch(`${url}/api/staging/paper?filename=${encodeURIComponent("参赛论文.pdf")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: SAMPLE_PDF,
    });
    await fetch(`${url}/api/staging/support?filename=${encodeURIComponent("支撑材料.zip")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: SAMPLE_ZIP,
    });

    const res = await fetch(`${url}/api/compliance/check`, { method: "POST", headers: { authorization: AUTH } });
    assert.equal(res.status, 200);

    const payload = (await res.json()) as { report: { findings: Array<{ id: string; status: string }>; summary: Record<string, number> } };
    assert.equal(payload.report.findings.length, 15);

    const total = Object.values(payload.report.summary).reduce((sum, value) => sum + value, 0);
    assert.equal(total, 15);

    // 这份夹具体积小、格式正确、不是压缩包，这三条必须通过。
    for (const id of ["C06", "C07", "C08"]) {
      assert.equal(payload.report.findings.find((finding) => finding.id === id)?.status, "pass", `${id} 应通过`);
    }
  });
});

test("上传的论文被改动后暂存区能察觉字节变化", async () => {
  // 这是 MD5 闸门的前提：暂存区必须是唯一真源，改动可被发现。
  const dir = await tempDir();
  const store = new UploadStore(dir);
  const staged = await store.stage("paper", "论文.pdf", SAMPLE_PDF);

  await writeFile(staged.path, Buffer.concat([SAMPLE_PDF, Buffer.from("%tampered")]));

  const reopened = new UploadStore(dir);
  await reopened.restore();

  assert.notEqual(reopened.get("paper")?.md5, staged.md5, "文件被改动后 MD5 必须不同");
});

test("RAR 支撑材料可暂存，但 C15 报不可用", async () => {
  await withServer(async (url) => {
    await fetch(`${url}/api/staging/paper?filename=${encodeURIComponent("论文.pdf")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: SAMPLE_PDF,
    });
    await fetch(`${url}/api/staging/support?filename=${encodeURIComponent("支撑材料.rar")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: Buffer.from("Rar!\x1a\x07\x00fake-content-for-test"),
    });

    const res = await fetch(`${url}/api/compliance/check`, { method: "POST", headers: { authorization: AUTH } });
    const payload = (await res.json()) as { report: { findings: Array<{ id: string; status: string; detail: string }> } };

    const c15 = payload.report.findings.find((finding) => finding.id === "C15");
    assert.equal(c15?.status, "unavailable");
    assert.match(c15!.detail, /RAR|ZIP/);
  });
});

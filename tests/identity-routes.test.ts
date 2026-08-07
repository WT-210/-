import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadLocalConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import { makeZip } from "./helpers/zip-fixture.ts";
import { makePdfWithMetadata } from "./helpers/pdf-fixture.ts";

const AUTH = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;

async function writeConfig(content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cfg-"));
  const path = join(dir, "config.json");
  await writeFile(path, content, "utf8");
  return path;
}

test("配置文件缺失时给出警告但不拒绝启动", async () => {
  const { config, warnings } = await loadLocalConfig(join(tmpdir(), "不存在-9a3f", "config.json"));

  assert.deepEqual(config.identityBlacklist, []);
  assert.ok(warnings.some((warning) => warning.includes("config.example.json")), `警告应指引创建配置：${warnings.join(" / ")}`);
});

test("空黑名单必须产生明确警告", async () => {
  // 空黑名单会让扫描结果看起来「没问题」，制造虚假安全感。
  const path = await writeConfig(JSON.stringify({ identityBlacklist: [], network: { greenDomains: [], redDomains: [] } }));
  const { warnings } = await loadLocalConfig(path);

  assert.ok(warnings.some((warning) => warning.includes("黑名单为空")), `应警告黑名单为空：${warnings.join(" / ")}`);
});

test("配置为非法 JSON 时回退空配置并警告", async () => {
  const path = await writeConfig("{ 这不是 JSON");
  const { config, warnings } = await loadLocalConfig(path);

  assert.deepEqual(config.identityBlacklist, []);
  assert.ok(warnings.some((warning) => warning.includes("合法 JSON")));
});

test("配置字段类型错误时跳过该项并警告", async () => {
  const path = await writeConfig(
    JSON.stringify({ identityBlacklist: ["某某大学", 123, "", "张三"], network: { redDomains: "not-an-array" } }),
  );
  const { config, warnings } = await loadLocalConfig(path);

  assert.deepEqual(config.identityBlacklist, ["某某大学", "张三"], "非字符串与空串应被剔除");
  assert.deepEqual(config.network.redDomains, []);
  assert.ok(warnings.some((warning) => warning.includes("network.redDomains")));
});

test("黑名单去重", async () => {
  const path = await writeConfig(JSON.stringify({ identityBlacklist: ["张三", "张三", " 张三 "] }));
  const { config } = await loadLocalConfig(path);

  assert.deepEqual(config.identityBlacklist, ["张三"]);
});

test("扫描接口对暂存文件执行检查并汇总", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "idroute-"));
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "secret",
    dataDir,
    localConfig: { identityBlacklist: ["某某大学", "张三"], network: { greenDomains: [], redDomains: [] } },
  });

  try {
    await fetch(`${server.url}/api/staging/paper?filename=${encodeURIComponent("论文.pdf")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: makePdfWithMetadata({ Author: "张三" }),
    });
    await fetch(`${server.url}/api/staging/support?filename=${encodeURIComponent("支撑材料.zip")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: makeZip([{ name: "某某大学-代码/main.py", data: "path = 'C:\\\\Users\\\\SomeOne\\\\x.csv'" }]),
    });

    const res = await fetch(`${server.url}/api/identity/scan`, { method: "POST", headers: { authorization: AUTH } });
    assert.equal(res.status, 200);

    const payload = (await res.json()) as {
      report: {
        blacklistConfigured: boolean;
        findings: Array<{ rule: string; location: string; preview: string }>;
        summary: { error: number; warning: number };
        scanned: Array<{ filename: string }>;
      };
    };

    assert.equal(payload.report.blacklistConfigured, true);
    assert.equal(payload.report.scanned.length, 2);
    assert.ok(payload.report.summary.error > 0, "应检出错误级泄露");

    const rules = payload.report.findings.map((finding) => finding.rule);
    assert.ok(rules.includes("metadata"), "应检出 PDF 作者");
    assert.ok(rules.includes("blacklist"), "应检出压缩包内校名");
    assert.ok(rules.includes("absolute-path"), "应检出代码内绝对路径");
  } finally {
    await server.close();
  }
});

test("黑名单为空时扫描报告明确标注覆盖受限", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "idroute2-"));
  const server = await startServer({ host: "127.0.0.1", port: 0, password: "secret", dataDir });

  try {
    await fetch(`${server.url}/api/staging/paper?filename=${encodeURIComponent("论文.pdf")}`, {
      method: "PUT",
      headers: { authorization: AUTH },
      body: makePdfWithMetadata({ Author: "张三" }),
    });

    const res = await fetch(`${server.url}/api/identity/scan`, { method: "POST", headers: { authorization: AUTH } });
    const payload = (await res.json()) as { report: { blacklistConfigured: boolean; notes: string[] } };

    assert.equal(payload.report.blacklistConfigured, false);
    assert.ok(
      payload.report.notes.some((note) => note.includes("黑名单为空")),
      "必须在报告里说明黑名单为空，否则会给出虚假的安全感",
    );
  } finally {
    await server.close();
  }
});

test("暂存区为空时扫描返回明确错误", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "idroute3-"));
  const server = await startServer({ host: "127.0.0.1", port: 0, password: "secret", dataDir });

  try {
    const res = await fetch(`${server.url}/api/identity/scan`, { method: "POST", headers: { authorization: AUTH } });
    assert.equal(res.status, 400);
  } finally {
    await server.close();
  }
});

test("配置查询接口不回显黑名单内容", async () => {
  // 黑名单本身就是需要保护的身份信息，接口响应可能被截图或缓存。
  const dataDir = await mkdtemp(join(tmpdir(), "idroute4-"));
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "secret",
    dataDir,
    localConfig: { identityBlacklist: ["某某大学", "张三"], network: { greenDomains: [], redDomains: ["csdn.net"] } },
  });

  try {
    const res = await fetch(`${server.url}/api/identity/config`, { headers: { authorization: AUTH } });
    const text = await res.text();

    assert.doesNotMatch(text, /某某大学/);
    assert.doesNotMatch(text, /张三/);
    assert.match(text, /"blacklistSize":\s*2/);
  } finally {
    await server.close();
  }
});

test("启动时把配置警告暴露给调用方", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "idroute5-"));
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "secret",
    dataDir,
    configPath: join(tmpdir(), "缺失的配置-7c1e.json"),
  });

  try {
    assert.ok(server.warnings.length > 0, "启动应返回配置警告");
    assert.ok(server.warnings.some((warning) => warning.includes("黑名单")));
  } finally {
    await server.close();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JsonStore } from "../src/storage/json-store.ts";
import { startServer } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";

const AUTH = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;

/**
 * 手工发起请求，声明一个远大于实际写入量的 content-length。
 * fetch 会依据 body 自动计算 content-length，无法伪造，因此必须用 node:http。
 */
function postDeclaredLength(baseUrl: string, declared: number): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const target = new URL("/api/echo", baseUrl);
    const req = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          authorization: AUTH,
          "content-type": "application/octet-stream",
          "content-length": declared,
        },
      },
      (res) => {
        res.resume();
        resolvePromise(res.statusCode ?? 0);
      },
    );

    req.on("error", rejectPromise);
    req.write(Buffer.alloc(1024));
    // 故意不 end()：服务器应在收齐声明字节数之前就拒绝。
  });
}

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix));
}

async function withServer<T>(run: (server: { url: string }) => Promise<T>): Promise<T> {
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    password: "secret",
    dataDir: await tempDir("gate-"),
  });
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

test("health requires authentication and returns version", async () => {
  await withServer(async (server) => {
    const denied = await fetch(`${server.url}/api/health`);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate") ?? "", /^Basic/);

    const allowed = await fetch(`${server.url}/api/health`, { headers: { authorization: AUTH } });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { ok: true, version: "0.1.0" });
  });
});

test("wrong password is rejected and password is never echoed", async () => {
  await withServer(async (server) => {
    const wrong = `Basic ${Buffer.from("opencode:guess").toString("base64")}`;
    const res = await fetch(`${server.url}/api/health`, { headers: { authorization: wrong } });
    assert.equal(res.status, 401);
    assert.doesNotMatch(await res.text(), /secret/);
  });
});

test("unknown routes return 404 and do not leak internals", async () => {
  await withServer(async (server) => {
    const res = await fetch(`${server.url}/api/nope`, { headers: { authorization: AUTH } });
    assert.equal(res.status, 404);
    const body = await res.text();
    assert.doesNotMatch(body, /at .*\.ts:\d+/);
  });
});

test("static assets are served and traversal is rejected", async () => {
  await withServer(async (server) => {
    const page = await fetch(`${server.url}/`, { headers: { authorization: AUTH } });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);

    for (const attempt of ["/../package.json", "/..%2fpackage.json", "/%2e%2e/package.json"]) {
      const res = await fetch(`${server.url}${attempt}`, { headers: { authorization: AUTH } });
      assert.ok(res.status === 400 || res.status === 404, `${attempt} returned ${res.status}`);
      assert.doesNotMatch(await res.text(), /cumcm-gatekeeper/);
    }
  });
});

test("oversized request bodies are rejected before buffering", async () => {
  await withServer(async (server) => {
    // 声明 26MB 但只写少量字节。上限必须靠 content-length 提前拒绝，
    // 而不是读完 26MB 再判 —— 否则误传大文件会先把内存吃光。
    const status = await postDeclaredLength(server.url, 26 * 1024 * 1024);
    assert.equal(status, 413);
  });
});

test("bodies within the limit are accepted", async () => {
  await withServer(async (server) => {
    const res = await fetch(`${server.url}/api/echo`, {
      method: "POST",
      headers: { authorization: AUTH, "content-type": "application/octet-stream" },
      body: Buffer.alloc(1024),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, bytes: 1024 });
  });
});

test("JsonStore replaces files atomically", async () => {
  const dir = await tempDir("store-");
  const file = join(dir, "value.json");
  const store = new JsonStore<{ count: number }>(file, { count: 0 });

  assert.deepEqual(await store.read(), { count: 0 });

  await store.write({ count: 2 });
  assert.deepEqual(await store.read(), { count: 2 });
  assert.equal((await readFile(file, "utf8")).includes('"count": 2'), true);

  const reopened = new JsonStore<{ count: number }>(file, { count: 0 });
  assert.deepEqual(await reopened.read(), { count: 2 });

  assert.deepEqual((await readdir(dir)).filter((name) => name !== "value.json"), []);
});

test("JsonStore falls back to defaults on corrupt content without deleting evidence", async () => {
  const dir = await tempDir("store-");
  const file = join(dir, "broken.json");
  await writeFile(file, "{ not json", "utf8");

  const store = new JsonStore<{ count: number }>(file, { count: 7 });
  assert.deepEqual(await store.read(), { count: 7 });
  assert.equal(await readFile(file, "utf8"), "{ not json");
});

test("concurrent writes serialize and preserve the last value", async () => {
  const dir = await tempDir("store-");
  const store = new JsonStore<{ count: number }>(join(dir, "race.json"), { count: 0 });

  await Promise.all([1, 2, 3, 4, 5].map((count) => store.write({ count })));

  const parsed = JSON.parse(await readFile(join(dir, "race.json"), "utf8")) as { count: number };
  assert.ok([1, 2, 3, 4, 5].includes(parsed.count));
});

test("config requires a password outside tests and defaults the opencode url", () => {
  assert.throws(() => loadConfig({ NODE_ENV: "production" }), /TOOLSTATION_PASSWORD/);

  const config = loadConfig({ TOOLSTATION_PASSWORD: "pw" });
  assert.equal(config.opencodeUrl, "http://127.0.0.1:4096");
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.port, 5178);

  const custom = loadConfig({ TOOLSTATION_PASSWORD: "pw", TOOLSTATION_PORT: "6000", OPENCODE_SERVER_URL: "http://127.0.0.1:9999" });
  assert.equal(custom.port, 6000);
  assert.equal(custom.opencodeUrl, "http://127.0.0.1:9999");
});

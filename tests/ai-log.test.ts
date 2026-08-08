import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AiLogStore } from "../src/opencode/ai-log.ts";
import { OpenCodeGateway } from "../src/opencode/client.ts";
import { EventBuffer } from "../src/opencode/events.ts";
import { startServer } from "../src/server.ts";

const AUTH = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;

const SESSION = {
  id: "session-exact",
  projectID: "project-1",
  directory: "C:/workspace",
  title: "建模会话",
  version: "1.18.14",
  time: { created: 1, updated: 2 },
};

const MESSAGES = [
  {
    info: {
      id: "message-user",
      sessionID: SESSION.id,
      role: "user",
      time: { created: 1000 },
      agent: "modeler",
      model: { providerID: "provider-exact", modelID: "model/exact" },
    },
    parts: [{ id: "part-user", sessionID: SESSION.id, messageID: "message-user", type: "text", text: "建立模型" }],
  },
  {
    info: {
      id: "message-assistant",
      sessionID: SESSION.id,
      role: "assistant",
      time: { created: 2000, completed: 3000 },
      parentID: "message-user",
      providerID: "provider-exact",
      modelID: "model/exact",
      mode: "modeler",
      path: { cwd: "C:/workspace", root: "C:/workspace" },
      cost: 0,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      { id: "part-text", sessionID: SESSION.id, messageID: "message-assistant", type: "text", text: "建议两个候选模型" },
      {
        id: "part-tool",
        sessionID: SESSION.id,
        messageID: "message-assistant",
        type: "tool",
        callID: "call-1",
        tool: "webfetch",
        state: {
          status: "completed",
          input: { url: "https://example.org/data" },
          output: "dataset",
          title: "fetch",
          metadata: {},
          time: { start: 2000, end: 2500 },
        },
      },
    ],
  },
] as const;

async function startFakeOpenCode(): Promise<{ url: string; requests: string[]; close(): Promise<void> }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(`${req.method} ${url.pathname}`);

    if (req.method === "GET" && url.pathname === "/config/providers") {
      json(res, {
        providers: [{
          id: "provider-exact",
          name: "Provider",
          source: "env",
          env: ["SECRET_TOKEN"],
          key: "provider-secret",
          options: { apiKey: "option-secret" },
          models: {
            "model/exact": {
              id: "model/exact",
              providerID: "provider-exact",
              name: "Exact Model",
              api: { id: "api", url: "https://secret.invalid", npm: "pkg" },
              capabilities: { temperature: true, reasoning: true, attachment: false, toolcall: true, input: { text: true, audio: false, image: false, video: false, pdf: false }, output: { text: true, audio: false, image: false, video: false, pdf: false } },
              cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
              limit: { context: 1000, output: 100 },
              status: "active",
              options: {},
              headers: { authorization: "secret-header" },
            },
          },
        }],
        default: { "provider-exact": "model/exact" },
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/session") return json(res, [SESSION]);
    if (req.method === "POST" && url.pathname === "/session") return json(res, SESSION);
    if (req.method === "GET" && url.pathname === `/session/${SESSION.id}/message`) return json(res, MESSAGES);
    if (req.method === "POST" && url.pathname === `/session/${SESSION.id}/prompt_async`) {
      res.writeHead(204).end();
      return;
    }
    if (req.method === "POST" && url.pathname === `/session/${SESSION.id}/abort`) return json(res, true);
    if (req.method === "GET" && url.pathname === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "session.updated", properties: { info: SESSION } })}\n\n`);
      setTimeout(() => res.end(), 10);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => await new Promise<void>((resolvePromise, rejectPromise) => server.close((error) => error ? rejectPromise(error) : resolvePromise())),
  };
}

test("gateway preserves exact model IDs without exposing provider credentials", async () => {
  const fake = await startFakeOpenCode();
  const gateway = new OpenCodeGateway(fake.url);
  try {
    const models = await gateway.listModels();
    assert.deepEqual(models, [{ providerID: "provider-exact", modelID: "model/exact", name: "Exact Model" }]);
    assert.doesNotMatch(JSON.stringify(models), /secret|apiKey|authorization/i);
  } finally {
    gateway.close();
    await fake.close();
  }
});

test("gateway creates sessions, sends prompts, and aborts through the SDK", async () => {
  const fake = await startFakeOpenCode();
  const gateway = new OpenCodeGateway(fake.url);
  try {
    assert.equal((await gateway.createSession("建模会话")).id, SESSION.id);
    await gateway.prompt(SESSION.id, { text: "建立模型", providerID: "provider-exact", modelID: "model/exact", agent: "modeler" });
    await gateway.abort(SESSION.id);
    assert.ok(fake.requests.includes(`POST /session/${SESSION.id}/prompt_async`));
    assert.ok(fake.requests.includes(`POST /session/${SESSION.id}/abort`));
  } finally {
    gateway.close();
    await fake.close();
  }
});

test("gateway forwards an upstream SSE event to subscribers", async () => {
  const fake = await startFakeOpenCode();
  const gateway = new OpenCodeGateway(fake.url);
  try {
    const event = await new Promise<{ type: string }>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error("未收到 SSE 事件")), 1000);
      gateway.subscribe((received) => {
        clearTimeout(timer);
        resolvePromise(received);
      });
    });
    assert.equal(event.type, "session.updated");
  } finally {
    gateway.close();
    await fake.close();
  }
});

test("AI log preserves raw parts and deduplicates by message and part IDs", async () => {
  const fake = await startFakeOpenCode();
  const gateway = new OpenCodeGateway(fake.url);
  const dir = await mkdtemp(join(tmpdir(), "ai-log-"));
  const store = new AiLogStore(join(dir, "ai-log.json"), gateway);
  try {
    store.setStage(SESSION.id, "建模");
    await store.ingest(SESSION.id);
    await store.ingest(SESSION.id);

    const entries = await store.list();
    assert.equal(entries.length, 3);
    assert.equal(new Set(entries.map((entry) => `${entry.messageId}:${entry.partId}`)).size, 3);
    assert.ok(entries.every((entry) => entry.providerID === "provider-exact" && entry.modelID === "model/exact"));
    assert.ok(entries.every((entry) => entry.stage === "建模"));
    const tool = entries.find((entry) => entry.partId === "part-tool");
    assert.deepEqual(tool?.toolCall, { callID: "call-1", tool: "webfetch", input: { url: "https://example.org/data" } });
    assert.equal(tool?.toolResult, "dataset");
    assert.equal((tool?.rawPart as { type?: string }).type, "tool");
  } finally {
    gateway.close();
    await fake.close();
  }
});

test("AI log persists permission decisions without duplicate IDs", async () => {
  const fake = await startFakeOpenCode();
  const gateway = new OpenCodeGateway(fake.url);
  const dir = await mkdtemp(join(tmpdir(), "permission-log-"));
  const store = new AiLogStore(join(dir, "ai-log.json"), gateway);
  try {
    await store.recordPermission({ permissionId: "permission-1", sessionId: SESSION.id, response: "once", decidedAt: "2026-01-01T00:00:00.000Z" });
    await store.recordPermission({ permissionId: "permission-1", sessionId: SESSION.id, response: "reject", decidedAt: "2026-01-01T00:00:01.000Z" });
    const decisions = await store.listPermissionDecisions();
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]?.response, "reject");
  } finally {
    gateway.close();
    await fake.close();
  }
});

test("event buffer replays known IDs and requests resync when history was missed", () => {
  const events = new EventBuffer(2);
  const first = events.publish({ type: "server.connected", properties: {} });
  const second = events.publish({ type: "server.connected", properties: {} });
  const third = events.publish({ type: "server.connected", properties: {} });

  assert.deepEqual(events.since(second.id), { missed: false, events: [third] });
  assert.equal(events.since(first.id).missed, true);
});

test("tool station chat routes expose sanitized models and sessions", async () => {
  const fake = await startFakeOpenCode();
  const dataDir = await mkdtemp(join(tmpdir(), "chat-route-"));
  const server = await startServer({ host: "127.0.0.1", port: 0, password: "secret", dataDir, opencodeUrl: fake.url });
  try {
    const models = await fetch(`${server.url}/api/chat/models`, { headers: { authorization: AUTH } });
    assert.equal(models.status, 200);
    const modelText = await models.text();
    assert.match(modelText, /provider-exact/);
    assert.match(modelText, /model\/exact/);
    assert.doesNotMatch(modelText, /provider-secret|option-secret|secret-header/);

    const created = await fetch(`${server.url}/api/chat/sessions`, {
      method: "POST",
      headers: { authorization: AUTH, "content-type": "application/json" },
      body: JSON.stringify({ title: "建模会话" }),
    });
    assert.equal(created.status, 201);
    assert.match(await created.text(), /session-exact/);
  } finally {
    await server.close();
    await fake.close();
  }
});

function json(res: import("node:http").ServerResponse, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

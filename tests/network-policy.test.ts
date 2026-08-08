import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  SourceTracker,
  classifyPermission,
  extractUrls,
  findUncoveredNetworkTools,
  type NetworkPolicy,
} from "../src/opencode/network-policy.ts";
import { serializeBufferedEvent } from "../src/opencode/events.ts";

const POLICY: NetworkPolicy = { greenDomains: [], redDomains: [] };

const cases = [
  [{ tool: "webfetch", input: { url: "https://www.stats.gov.cn/sj/" } }, "green"],
  [{ tool: "webfetch", input: { url: "https://blog.csdn.net/user/article/details/123" } }, "red"],
  [{ tool: "webfetch", input: { url: "https://github.com/example/model" } }, "red"],
  [{ tool: "webfetch", input: { url: "https://example.org/data" } }, "yellow"],
  [{ tool: "github_search_code", input: { q: "model" } }, "red"],
  [{ tool: "exa_web_search_exa", input: { query: "公开数据" } }, "yellow"],
  [{ tool: "bash", input: { command: "curl https://www.zhihu.com/question/1" } }, "red"],
  [{ tool: "read", input: { path: "C:/workspace/data.csv" } }, "not-network"],
] as const;

for (const [request, level] of cases) {
  test(`${request.tool} classifies as ${level}`, () => {
    const decision = classifyPermission(request, POLICY);
    assert.equal(decision.level, level);
    assert.equal(decision.requiresUser, level === "red" || level === "yellow");
  });
}

test("extractUrls walks nested tool results and ignores invalid text", () => {
  const urls = extractUrls({ output: ["见 https://example.org/data。", { source: "https://github.com/team/repo" }], other: 1 });
  assert.deepEqual(urls.map((url) => url.href), ["https://example.org/data", "https://github.com/team/repo"]);
});

test("source tracker persists one trace per session message tool and URL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "source-trace-"));
  const tracker = new SourceTracker(join(dir, "url-trace.json"));
  const trace = {
    sessionId: "s1",
    messageId: "m1",
    toolId: "t1",
    url: "https://github.com/team/repo",
    level: "red" as const,
    recordedAt: "2026-01-01T00:00:00.000Z",
  };
  await tracker.recordSource(trace);
  await tracker.recordSource(trace);
  assert.deepEqual(await tracker.list(), [trace]);
});

test("startup coverage reports unknown network-capable tools", () => {
  assert.deepEqual(findUncoveredNetworkTools(["webfetch", "github_search_code", "custom_browser_fetch"]), ["custom_browser_fetch"]);
});

test("SSE serializes app event types so browser listeners receive warnings", () => {
  const payload = serializeBufferedEvent({
    id: "7",
    event: { type: "network.permission", properties: { permission: { id: "p1" }, decision: classifyPermission({ tool: "websearch", input: { query: "data" } }, POLICY) } },
  });
  assert.match(payload, /^id: 7\nevent: network\.permission\n/);
});

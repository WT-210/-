import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("frontend exposes five operational views and accessible navigation", async () => {
  const html = await readFile(join(root, "public", "index.html"), "utf8");
  assert.match(html, /<nav\b/);
  for (const id of ["overview", "chat", "compliance", "ai-log", "submission"]) assert.match(html, new RegExp(`id=["']view-${id}["']`));
  assert.match(html, /aria-live=["']polite["']/);
  assert.match(html, /role=["']dialog["']/);
  assert.match(html, /for=["']paper-file["'][^>]*>/);
  assert.match(html, /for=["']support-file["'][^>]*>/);
});

test("frontend JavaScript includes resilient SSE and mutation states", async () => {
  const js = await readFile(join(root, "public", "app.js"), "utf8");
  assert.match(js, /Last-Event-ID|last-event-id/);
  assert.match(js, /exponential|Math\.min/);
  assert.match(js, /pending|isPending/);
  assert.match(js, /permission-dialog/);
});

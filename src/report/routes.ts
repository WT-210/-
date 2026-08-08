import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";

import { readBody } from "../http/body.ts";
import { sendError, sendJson, type Router } from "../http/router.ts";
import type { AiLogStore } from "../opencode/ai-log.ts";
import { JsonStore } from "../storage/json-store.ts";
import { renderAiUsageHtml, renderDeclaration, validateAiReviews, validateReviewEntry, type AiReview, type AiUsageEntry } from "./ai-usage.ts";
import { exportAiUsagePdf } from "./word-export.ts";

export function registerReportRoutes(router: Router, aiLog: AiLogStore, dataDir: string): void {
  const reviews = new JsonStore<AiReview[]>(join(dataDir, "ai-reviews.json"), []);

  router.get("/api/ai-reviews", async (_req, res) => {
    const entries = await usageEntries(aiLog);
    const value = await reviews.read();
    sendJson(res, 200, { ok: true, entries, reviews: value, validation: validateAiReviews(entries, value) });
  });

  router.post("/api/ai-reviews", async (req, res) => {
    const body = await readJson(req);
    const review = normalizeReview(body);
    if (review === undefined) return sendError(res, 400, "人工审查字段不完整");
    const entries = await usageEntries(aiLog);
    if (!validateReviewEntry(review.entryId, entries)) return sendError(res, 400, "审查条目不存在");
    const value = await reviews.read();
    const index = value.findIndex((item) => item.entryId === review.entryId);
    if (index === -1) value.push(review);
    else value[index] = review;
    await reviews.write(value);
    sendJson(res, 200, { ok: true, review });
  });

  router.get("/api/ai-report/html", async (_req, res) => {
    const entries = await usageEntries(aiLog);
    const value = await reviews.read();
    const validation = validateAiReviews(entries, value);
    if (!validation.valid) return sendJson(res, 409, { ok: false, validation });
    sendJson(res, 200, { ok: true, html: renderAiUsageHtml(entries, value) });
  });

  router.post("/api/ai-report/export", async (_req, res) => {
    const entries = await usageEntries(aiLog);
    const value = await reviews.read();
    const validation = validateAiReviews(entries, value);
    if (!validation.valid) return sendJson(res, 409, { ok: false, validation });
    const outputDir = join(dataDir, "reports");
    await mkdir(outputDir, { recursive: true });
    const outputPath = join(outputDir, "AI 工具使用详情.pdf");
    try {
      await exportAiUsagePdf(renderAiUsageHtml(entries, value), outputPath);
      sendJson(res, 200, { ok: true, filename: "AI 工具使用详情.pdf" });
    } catch (error) {
      sendJson(res, 503, { ok: false, error: error instanceof Error ? error.message : "PDF 导出失败", printableHtml: renderAiUsageHtml(entries, value) });
    }
  });

  router.get("/api/ai-report/declaration", async (_req, res) => {
    const entries = await usageEntries(aiLog);
    const purposes = [...new Set(entries.map((entry) => entry.stage))].join("、");
    sendJson(res, 200, { ok: true, declaration: renderDeclaration({ used: entries.length > 0, purposes }) });
  });
}

async function usageEntries(aiLog: AiLogStore): Promise<AiUsageEntry[]> {
  return (await aiLog.list())
    .filter((entry) => entry.text !== undefined || entry.toolCall !== undefined)
    .map((entry) => ({
      id: entry.id,
      tool: entry.toolCall?.tool ?? "OpenCode",
      model: `${entry.providerID}/${entry.modelID}`,
      stage: entry.stage ?? "未标注",
      purpose: entry.stage ?? "AI 辅助",
      prompt: entry.role === "user" ? entry.text ?? JSON.stringify(entry.toolCall?.input ?? {}) : "见关联对话",
      output: entry.role === "assistant" ? entry.text ?? entry.toolResult ?? "" : "",
    }));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function normalizeReview(body: Record<string, unknown> | undefined): AiReview | undefined {
  if (body === undefined) return undefined;
  const entryId = text(body.entryId);
  const reviewer = text(body.reviewer);
  const verification = text(body.verification);
  const decision = body.decision;
  if (entryId === "" || reviewer === "" || (decision !== "adopted" && decision !== "modified" && decision !== "rejected")) return undefined;
  return { entryId, decision, verification, reviewer, reviewedAt: new Date().toISOString() };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

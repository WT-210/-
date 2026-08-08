import test from "node:test";
import assert from "node:assert/strict";

import {
  renderAiUsageHtml,
  renderDeclaration,
  validateReviewEntry,
  validateAiReviews,
  type AiReview,
  type AiUsageEntry,
} from "../src/report/ai-usage.ts";

function entry(patch: Partial<AiUsageEntry> = {}): AiUsageEntry {
  return {
    id: "entry-1",
    tool: "OpenCode",
    model: "openai/gpt-5.3-codex",
    stage: "建模",
    purpose: "候选模型分析",
    prompt: "比较两个模型",
    output: "候选模型 A 与 B",
    ...patch,
  };
}

function review(patch: Partial<AiReview> = {}): AiReview {
  return {
    entryId: "entry-1",
    decision: "adopted",
    verification: "已独立推导并复算",
    reviewer: "队员1",
    reviewedAt: "2026-09-12T00:00:00.000Z",
    ...patch,
  };
}

test("adopted modeling output requires human verification", () => {
  const result = validateAiReviews([entry({ stage: "建模" })], [review({ decision: "adopted", verification: "" })]);
  assert.deepEqual(result.missingVerification, ["entry-1"]);
  assert.equal(result.valid, false);
});

test("language polishing may omit verification and renders all four sections", () => {
  const entries = [entry({ stage: "语言润色", model: "openai/gpt-5.3-codex" })];
  const reviews = [review({ decision: "modified", verification: "" })];
  assert.equal(validateAiReviews(entries, reviews).valid, true);
  const html = renderAiUsageHtml(entries, reviews);
  for (const title of ["工具名称、版本或型号", "具体使用目的和环节", "主要提示方式与使用过程", "采纳、人工修改和核验"]) {
    assert.match(html, new RegExp(title));
  }
});

test("declaration uses exact 2026 wording and insertion label", () => {
  assert.equal(
    renderDeclaration({ used: true, purposes: "语言润色、代码调试" }),
    "【插入参考文献之前】\n本参赛队在竞赛过程中使用了 AI 工具，主要用于【语言润色、代码调试】，详细使用情况见支撑材料。",
  );
  assert.equal(
    renderDeclaration({ used: false }),
    "【插入参考文献之前】\n本参赛队在竞赛过程中未使用任何 AI 工具。",
  );
});

test("report escapes model output instead of injecting HTML", () => {
  const html = renderAiUsageHtml([entry({ output: "<script>alert(1)</script>" })], [review()]);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test("review entry IDs must refer to an existing AI log entry", () => {
  assert.equal(validateReviewEntry("entry-1", [entry({ id: "entry-1" })]), true);
  assert.equal(validateReviewEntry("missing-entry", [entry({ id: "entry-1" })]), false);
});

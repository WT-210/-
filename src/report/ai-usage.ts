export type AiUsageEntry = {
  id: string;
  tool: string;
  model: string;
  stage: string;
  purpose: string;
  prompt: string;
  output: string;
};

export type AiReview = {
  entryId: string;
  decision: "adopted" | "modified" | "rejected";
  verification: string;
  reviewer: string;
  reviewedAt: string;
};

export type ReviewValidation = {
  valid: boolean;
  missingReviews: string[];
  missingVerification: string[];
};

export function validateAiReviews(entries: AiUsageEntry[], reviews: AiReview[]): ReviewValidation {
  const byEntry = new Map(reviews.map((review) => [review.entryId, review]));
  const missingReviews: string[] = [];
  const missingVerification: string[] = [];

  for (const entry of entries) {
    const review = byEntry.get(entry.id);
    if (review === undefined) {
      missingReviews.push(entry.id);
      continue;
    }
    if (entry.stage !== "语言润色" && review.decision !== "rejected" && review.verification.trim() === "") {
      missingVerification.push(entry.id);
    }
  }

  return {
    valid: missingReviews.length === 0 && missingVerification.length === 0,
    missingReviews,
    missingVerification,
  };
}

export function validateReviewEntry(entryId: string, entries: AiUsageEntry[]): boolean {
  return entries.some((entry) => entry.id === entryId);
}

export function renderDeclaration(usage: { used: boolean; purposes?: string }): string {
  const label = "【插入参考文献之前】\n";
  if (!usage.used) return `${label}本参赛队在竞赛过程中未使用任何 AI 工具。`;
  return `${label}本参赛队在竞赛过程中使用了 AI 工具，主要用于【${usage.purposes?.trim() ?? ""}】，详细使用情况见支撑材料。`;
}

export function renderAiUsageHtml(entries: AiUsageEntry[], reviews: AiReview[]): string {
  const byEntry = new Map(reviews.map((review) => [review.entryId, review]));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>AI 工具使用详情</title>
<style>body{font-family:"Microsoft YaHei",sans-serif;line-height:1.6;color:#111}h1{text-align:center}h2{margin-top:24px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #777;padding:6px;vertical-align:top;word-break:break-word}th{background:#eee}</style></head><body>
<h1>AI 工具使用详情</h1>
${section("工具名称、版本或型号", entries.map((entry) => `${escapeHtml(entry.tool)} / ${escapeHtml(entry.model)}`))}
${section("具体使用目的和环节", entries.map((entry) => `${escapeHtml(entry.stage)}：${escapeHtml(entry.purpose)}`))}
${section("主要提示方式与使用过程", entries.map((entry) => `<strong>${escapeHtml(entry.id)}</strong><br>提示：${escapeHtml(entry.prompt)}<br>输出摘要：${escapeHtml(entry.output)}`))}
${section("采纳、人工修改和核验", entries.map((entry) => renderReview(entry, byEntry.get(entry.id))))}
</body></html>`;
}

function section(title: string, rows: string[]): string {
  return `<h2>${title}</h2><table><tbody>${rows.map((row) => `<tr><td>${row}</td></tr>`).join("")}</tbody></table>`;
}

function renderReview(entry: AiUsageEntry, review: AiReview | undefined): string {
  if (review === undefined) return `<strong>${escapeHtml(entry.id)}</strong>：未填写人工审查`;
  const decision = { adopted: "采纳", modified: "修改后采纳", rejected: "未采纳" }[review.decision];
  return `<strong>${escapeHtml(entry.id)}</strong>：${decision}<br>核验：${escapeHtml(review.verification || "（语言润色可不填）")}<br>审查人：${escapeHtml(review.reviewer)}；时间：${escapeHtml(review.reviewedAt)}`;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

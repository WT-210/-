import type { IncomingMessage, ServerResponse } from "node:http";

import type { ComplianceReport } from "../domain/types.ts";
import { inspectDocx, type DocumentInspection } from "../documents/docx.ts";
import { inspectPdf } from "../documents/pdf.ts";
import { WordComError, inspectDocxViaPdf, probeWordAvailability } from "../documents/word-com.ts";
import { readBody } from "../http/body.ts";
import { sendError, sendJson, type RouteContext, type Router } from "../http/router.ts";
import { MAX_UPLOAD_BYTES, type StagedFile, type UploadStore } from "../staging/upload-store.ts";
import { readZip, type ZipArchive } from "../documents/zip.ts";
import { runComplianceCheck } from "./engine.ts";
import type { ComplianceContext } from "./rules.ts";

/**
 * 合规检查路由。
 *
 * 上传走 PUT + 原始二进制体，不用 multipart：赛时需要的是能用 curl 一行复现的
 * 接口，multipart 解析器是额外的依赖与故障点。
 */

export function registerComplianceRoutes(router: Router, store: UploadStore): void {
  router.put("/api/staging/paper", (req, res, context) => handleUpload(req, res, context, store, "paper"));
  router.put("/api/staging/support", (req, res, context) => handleUpload(req, res, context, store, "support"));

  router.get("/api/staging", (_req, res) => {
    sendJson(res, 200, { ok: true, files: store.list().map(describeStaged) });
  });

  router.post("/api/compliance/check", async (_req, res) => {
    const paper = store.get("paper");
    if (paper === undefined) {
      sendError(res, 400, "尚未上传论文。请先 PUT /api/staging/paper");
      return;
    }

    try {
      const report = await buildReport(store, paper);
      sendJson(res, 200, { ok: true, report });
    } catch (error) {
      if (error instanceof WordComError) {
        sendError(res, 503, `Word 检查失败（${error.code}）：${error.message}`);
        return;
      }
      throw error;
    }
  });
}

async function handleUpload(
  req: IncomingMessage,
  res: ServerResponse,
  context: RouteContext,
  store: UploadStore,
  kind: "paper" | "support",
): Promise<void> {
  const filename = context.url.searchParams.get("filename");
  if (filename === null || filename.trim() === "") {
    sendError(res, 400, "缺少 filename 查询参数");
    return;
  }

  const body = await readBody(req, MAX_UPLOAD_BYTES);

  try {
    const staged = await store.stage(kind, filename, body);
    sendJson(res, 201, { ok: true, file: describeStaged(staged) });
  } catch (error) {
    sendError(res, 400, error instanceof Error ? error.message : "暂存失败");
  }
}

/** 只暴露 ID 与元数据，不泄露宿主机路径。 */
function describeStaged(staged: StagedFile): Record<string, unknown> {
  return {
    id: staged.id,
    kind: staged.kind,
    filename: staged.filename,
    size: staged.size,
    md5: staged.md5,
    fileType: staged.fileType,
    stagedAt: staged.stagedAt,
  };
}

async function buildReport(store: UploadStore, paper: StagedFile): Promise<ComplianceReport> {
  const paperBytes = await store.read("paper");
  if (paperBytes === undefined) throw new Error("论文暂存文件已丢失");

  const { inspection, word } = await inspectPaper(paper, paperBytes);
  const boundaries = detectBoundaries(inspection);

  const support = store.get("support");
  const supportArchive = await loadSupportArchive(store, support);

  const context: ComplianceContext = {
    paper: inspection,
    paperName: paper.filename,
    paperSize: paper.size,
    word,
    support: supportArchive,
    supportName: support?.filename,
    supportSize: support?.size,
    ...boundaries,
  };

  return await runComplianceCheck(context);
}

/**
 * 按格式选择检查路径。
 *
 * docx 走 Word COM 导出 PDF 再解析，使几何规则只有一套实现。Word 不可用时
 * 退回纯 XML 解析，此时页数相关规则会因缺 pageCount 而返回 manual —— 明确
 * 降级，不假装能算页数。
 */
async function inspectPaper(
  paper: StagedFile,
  bytes: Buffer,
): Promise<{ inspection: DocumentInspection; word?: ComplianceContext["word"] }> {
  if (paper.fileType === "pdf") {
    return { inspection: await inspectPdf(bytes) };
  }

  if (paper.fileType === "docx") {
    if (await probeWordAvailability()) {
      const result = await inspectDocxViaPdf(paper.path);
      return {
        inspection: result.inspection,
        word: {
          pageCount: result.word.pageCount,
          hasToc: result.word.hasToc,
          marginsMm: result.word.marginsMm,
        },
      };
    }

    // 降级：XML 能给出文本、页边距与 TOC 域，但给不出页数。
    return { inspection: await inspectDocx(bytes) };
  }

  // 类型不对时仍要产出报告：C07 会指出格式问题，比直接报错更有用。
  return {
    inspection: {
      kind: "pdf",
      pages: [],
      metadata: {},
      rawText: "",
      hasTextLayer: false,
      pageCount: undefined,
    },
  };
}

async function loadSupportArchive(store: UploadStore, support: StagedFile | undefined): Promise<ZipArchive | undefined> {
  if (support === undefined) return undefined;
  // RAR 不解析内部文件，C15 会据此返回 unavailable 并提示改用 ZIP。
  if (support.fileType !== "zip") return undefined;

  const bytes = await store.read("support");
  if (bytes === undefined) return undefined;

  try {
    return readZip(bytes);
  } catch {
    return undefined;
  }
}

/**
 * 自动识别摘要、正文、附录的页边界。
 *
 * 识别失败时返回 undefined，让规则层给出 manual 与可核查的范围，而不是
 * 猜一个页码。正文超 30 页是取消评奖资格级风险，猜错的代价太高。
 */
function detectBoundaries(inspection: DocumentInspection): {
  abstractEndPage?: number;
  bodyStartPage?: number;
  appendixStartPage?: number;
} {
  if (inspection.pages.length === 0) return {};

  let abstractEndPage: number | undefined;
  let bodyStartPage: number | undefined;
  let appendixStartPage: number | undefined;

  for (const page of inspection.pages) {
    const text = page.text;

    if (abstractEndPage === undefined && /摘\s*要/.test(text)) {
      abstractEndPage = page.number;
      continue;
    }

    // 正文起点：出现「1 问题重述」这类一级标题。
    if (abstractEndPage !== undefined && bodyStartPage === undefined && /(?:^|\n)\s*(?:一[、.]|1[、.\s])\s*\S/.test(text)) {
      bodyStartPage = page.number;
    }

    if (appendixStartPage === undefined && /(?:^|\n)\s*附\s*录/.test(text)) {
      appendixStartPage = page.number;
    }
  }

  // 摘要跨页时，取最后一个含「摘要」且不含正文标题的页作为结束页。
  if (abstractEndPage !== undefined && bodyStartPage !== undefined && bodyStartPage <= abstractEndPage) {
    bodyStartPage = abstractEndPage + 1;
  }

  return { abstractEndPage, bodyStartPage, appendixStartPage };
}

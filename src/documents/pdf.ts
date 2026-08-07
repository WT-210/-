import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { POINTS_PER_MM, type DocumentInspection, type InspectedPage, type PositionedText } from "./docx.ts";

/**
 * PDF 检查。
 *
 * pdfjs 的 CJK 支持必须显式配置 cmap 与标准字体，且路径必须转 file:// URL：
 * Windows 上直接传盘符路径会抛 ERR_UNSUPPORTED_ESM_URL_SCHEME。不配 cmap 时
 * 中文会退化为替换字符，而下游所有关键词、图表编号、AI 声明检查都靠文本匹配，
 * 一旦乱码就会全线误判为「缺失」。
 *
 * 实测基线：对真实国赛通知 PDF 提取 708 字符、替换字符 0 个、Author 为中文姓名。
 */

type PdfJsModule = {
  getDocument: (options: Record<string, unknown>) => { promise: Promise<PdfDocument> };
};

type PdfDocument = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPage>;
  getMetadata: () => Promise<{ info?: Record<string, unknown> }>;
  destroy: () => Promise<void>;
};

type PdfPage = {
  view: number[];
  getTextContent: () => Promise<{ items: PdfTextItem[] }>;
};

type PdfTextItem = {
  str: string;
  transform: number[];
  width: number;
  height: number;
};

let cached: { module: PdfJsModule; cMapUrl: string; standardFontDataUrl: string } | undefined;

/** 惰性加载 pdfjs。加载一次即缓存，避免每次体检重复解析大模块。 */
async function loadPdfJs(): Promise<{ module: PdfJsModule; cMapUrl: string; standardFontDataUrl: string }> {
  if (cached !== undefined) return cached;

  const require = createRequire(import.meta.url);
  const entryPath = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
  const module = (await import(pathToFileURL(entryPath).href)) as PdfJsModule;
  const base = entryPath.replace(/legacy[\\/]build[\\/]pdf\.mjs$/, "");

  cached = {
    module,
    cMapUrl: pathToFileURL(`${base}cmaps/`).href,
    standardFontDataUrl: pathToFileURL(`${base}standard_fonts/`).href,
  };
  return cached;
}

export async function inspectPdf(data: Buffer): Promise<DocumentInspection> {
  const { module, cMapUrl, standardFontDataUrl } = await loadPdfJs();

  const pdf = await module.getDocument({
    data: new Uint8Array(data),
    useSystemFonts: true,
    cMapUrl,
    cMapPacked: true,
    standardFontDataUrl,
    // 关闭控制台噪音：字体轮廓缺失不影响文本提取，但会刷屏干扰赛时排错。
    verbosity: 0,
  }).promise;

  try {
    const pages: InspectedPage[] = [];

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      pages.push(await inspectPage(pdf, pageNumber));
    }

    const pagesWithoutText = pages.filter((page) => page.text.trim() === "").map((page) => page.number);

    return {
      kind: "pdf",
      pageCount: pdf.numPages,
      pages,
      metadata: await readMetadata(pdf),
      rawText: pages.map((page) => page.text).join("\n"),
      // 全部页面无文本即为扫描版。部分页面无文本是正常的（纯图表页），
      // 因此判定标准是「没有任何一页有文本」而非「存在无文本页」。
      hasTextLayer: pagesWithoutText.length < pages.length,
      pagesWithoutText,
    };
  } finally {
    await pdf.destroy();
  }
}

async function inspectPage(pdf: PdfDocument, pageNumber: number): Promise<InspectedPage> {
  const page = await pdf.getPage(pageNumber);
  const content = await page.getTextContent();

  const items: PositionedText[] = content.items
    .filter((item) => item.str !== "")
    .map((item) => ({
      text: item.str,
      page: pageNumber,
      // transform 为 [a,b,c,d,e,f]，后两位是基线原点。
      x: item.transform[4] ?? 0,
      y: item.transform[5] ?? 0,
      width: item.width,
      height: item.height,
    }));

  const view = page.view;
  const widthPt = (view[2] ?? 0) - (view[0] ?? 0);
  const heightPt = (view[3] ?? 0) - (view[1] ?? 0);

  return {
    number: pageNumber,
    text: content.items.map((item) => item.str).join(""),
    items,
    widthMm: widthPt / POINTS_PER_MM,
    heightMm: heightPt / POINTS_PER_MM,
  };
}

async function readMetadata(pdf: PdfDocument): Promise<Record<string, string | undefined>> {
  const { info } = await pdf.getMetadata();
  if (info === undefined) return {};

  const result: Record<string, string | undefined> = {};
  for (const key of ["Author", "Title", "Creator", "Producer", "Subject", "Keywords"]) {
    const value = info[key];
    if (typeof value === "string" && value.trim() !== "") result[key] = value;
  }
  return result;
}

/**
 * 统计替换字符比例，用于判断 CJK 提取是否失效。
 *
 * 比例异常升高说明 cmap 配置未生效，此时应报 unavailable 而不是把乱码文本
 * 交给下游规则 —— 乱码会让所有文本匹配规则误报为「内容缺失」。
 */
export function replacementCharRatio(text: string): number {
  if (text.length === 0) return 0;
  const count = [...text].filter((char) => char === "\uFFFD").length;
  return count / text.length;
}

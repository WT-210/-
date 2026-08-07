import { readZip, type ZipArchive } from "./zip.ts";

/**
 * 跨格式统一的文档检查输入。
 *
 * PDF 与 docx 都归一到这个结构，使合规规则只需一套实现。几何字段按毫米给出，
 * 因为格式规范用厘米表述页边距，换算集中在读取层可避免规则层重复换算出错。
 */

export type PositionedText = {
  text: string;
  page: number;
  /** PDF 原生坐标：原点在左下角，y 向上增长。单位 pt。 */
  x: number;
  y: number;
  width: number;
  height: number;
};

export type InspectedPage = {
  number: number;
  text: string;
  items: PositionedText[];
  widthMm: number;
  heightMm: number;
};

export type DocumentInspection = {
  kind: "pdf" | "docx";
  pageCount?: number;
  pages: InspectedPage[];
  metadata: Record<string, string | undefined>;
  marginsMm?: { top: number; right: number; bottom: number; left: number };
  hasTocField?: boolean;
  rawText: string;
  /** docx 专用：段落级文本，供附录与标题定位使用。 */
  paragraphs?: string[];
  /**
   * 是否存在可提取的文本层。
   *
   * 扫描版或图像化 PDF 会返回 false。此时全部文本类规则都无法判定，必须报
   * unavailable 而不是 fail —— 否则「检测不到」会被误报成「内容缺失」，
   * 15 条规则集体误判。实测真实样本：某 11 页官方通知 PDF 为纯扫描件，
   * 文本提取结果仅有页间换行符。
   */
  hasTextLayer: boolean;
  /** 无文本层的页码列表，供报告指出具体位置。 */
  pagesWithoutText?: number[];
};

const TWIPS_PER_MM = 1440 / 25.4;
export const POINTS_PER_MM = 72 / 25.4;

/**
 * docx 检查。
 *
 * 除 word/document.xml 外，所有部件均视为可选：实测常见生成器只产出六个真实
 * 文件，settings.xml、footer*.xml、core.xml、app.xml 全部缺失。任一缺失只让
 * 对应字段为 undefined，绝不抛异常 —— 赛前因为缺个可选部件而整个体检崩掉，
 * 比给出部分结论糟糕得多。
 *
 * 注意 pageCount 不在此产出。docx 页数是排版渲染产物，XML 里不存在，
 * 必须由 Word COM 现场计算（见 src/documents/word-com.ts）。
 */
export async function inspectDocx(data: Buffer): Promise<DocumentInspection> {
  const zip = readZip(data);

  const documentXml = zip.read("word/document.xml");
  if (documentXml === undefined) {
    throw new Error("不是有效的 docx：缺少 word/document.xml");
  }
  const xml = documentXml.toString("utf8");

  const paragraphs = extractParagraphs(xml);
  const rawText = paragraphs.join("\n");

  return {
    kind: "docx",
    pages: [],
    metadata: readCoreProperties(zip),
    marginsMm: readPageMargins(xml),
    hasTocField: detectTocField(xml, zip),
    rawText,
    paragraphs,
    // docx 的文本存在于 XML 中，不依赖渲染，因此只要有非空段落就有文本层。
    hasTextLayer: rawText.trim() !== "",
  };
}

/** 按 w:p 切分段落，段内合并全部 w:t。 */
function extractParagraphs(xml: string): string[] {
  const paragraphs: string[] = [];
  const paragraphPattern = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;

  for (const match of xml.matchAll(paragraphPattern)) {
    const inner = match[1] ?? "";
    const texts: string[] = [];

    // w:instrText 是域指令（如 TOC 开关），不是可见正文，必须排除，
    // 否则 TOC 指令文本会污染正文并干扰关键词与图表编号检查。
    for (const run of inner.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
      texts.push(decodeXmlEntities(run[1] ?? ""));
    }

    paragraphs.push(texts.join(""));
  }

  return paragraphs;
}

function readCoreProperties(zip: ZipArchive): Record<string, string | undefined> {
  const core = zip.read("docProps/core.xml");
  if (core === undefined) return {};

  const xml = core.toString("utf8");
  return {
    creator: readTag(xml, "dc:creator"),
    lastModifiedBy: readTag(xml, "cp:lastModifiedBy"),
    description: readTag(xml, "dc:description"),
    title: readTag(xml, "dc:title"),
    subject: readTag(xml, "dc:subject"),
  };
}

/**
 * 读取页边距并换算为毫米。
 *
 * 保留一位小数而非取整：Word 默认 1440 twip = 25.4mm，恰在 25mm 阈值边缘。
 * 若取整，25.4 与 25.0 会同为 25，导致页边距不足的论文被判通过。
 */
function readPageMargins(xml: string): { top: number; right: number; bottom: number; left: number } | undefined {
  const match = /<w:pgMar\b([^>]*)\/?>/.exec(xml);
  if (match === null) return undefined;

  const attributes = match[1] ?? "";
  const read = (name: string): number | undefined => {
    const found = new RegExp(`w:${name}="(-?\\d+)"`).exec(attributes);
    return found === null ? undefined : Number(found[1]);
  };

  const top = read("top");
  const right = read("right");
  const bottom = read("bottom");
  const left = read("left");
  if (top === undefined || right === undefined || bottom === undefined || left === undefined) return undefined;

  return {
    top: toMillimetres(top),
    right: toMillimetres(right),
    bottom: toMillimetres(bottom),
    left: toMillimetres(left),
  };
}

function toMillimetres(twips: number): number {
  return Math.round((twips / TWIPS_PER_MM) * 100) / 100;
}

/**
 * 判断是否存在目录域。
 *
 * 两条证据任一成立即为真：document.xml 含 TOC 域指令，或 settings.xml 含
 * updateFields（Word 在有目录时会写入）。返回 false 而非 undefined —— 缺少
 * settings.xml 不代表「不知道有没有目录」，document.xml 已足够判定。
 */
function detectTocField(xml: string, zip: ZipArchive): boolean {
  if (/<w:instrText[^>]*>[\s\S]*?\bTOC\b/i.test(xml)) return true;
  if (/<w:fldSimple[^>]*w:instr="[^"]*\bTOC\b/i.test(xml)) return true;

  const settings = zip.read("word/settings.xml");
  if (settings !== undefined && /<w:updateFields\s+w:val="(?:true|1|on)"/i.test(settings.toString("utf8"))) {
    return true;
  }

  return false;
}

function readTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (match === null) return undefined;
  const value = decodeXmlEntities(match[1] ?? "").trim();
  return value === "" ? undefined : value;
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replaceAll(/&#x([0-9a-fA-F]+);/g, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replaceAll("&amp;", "&");
}

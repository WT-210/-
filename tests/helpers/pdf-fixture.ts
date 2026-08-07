/**
 * 测试用 PDF 构造器。
 *
 * 用 Type0 + Identity-H + ToUnicode CMap 表达中文。刻意不嵌入字体轮廓：
 * 文本提取只依赖 ToUnicode 的编码到 Unicode 映射，不需要字形数据。这让夹具
 * 保持纯字节构造、无外部字体依赖，同时 pdfjs 能提取出正确的中文与坐标
 * （已实测：正文 y=700、页脚 y=50 均精确还原）。
 *
 * 坐标系为 PDF 原生坐标：原点在左下角，y 向上增长。因此页脚 y 值小、正文 y 值大。
 */

export type PdfPageInput = {
  /** 正文文本，绘制在 y=700。传空串可构造无文本层的页（模拟扫描版）。 */
  body: string;
  /** 页脚文本，绘制在 y=50，用于页码位置检查。 */
  footer?: string;
  /** 页脚横向位置。默认 300（接近 A4 中线 297.66），用于「页脚居中」检查。 */
  footerX?: number;
  /** 正文横向起点。默认 72pt（约 25.4mm），用于页边距检查。 */
  bodyX?: number;
};

export type PdfMetadata = {
  Author?: string;
  Title?: string;
  Creator?: string;
  Producer?: string;
  Subject?: string;
};

export function makePdf(pages: PdfPageInput[], metadata: PdfMetadata = {}): Buffer {
  const glyphs = collectGlyphs(pages);
  const codeOf = new Map(glyphs.map((char, index) => [char, index + 1]));

  const objects: string[] = [];
  const add = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const contentIds: number[] = [];
  for (const page of pages) {
    contentIds.push(add(buildContentStream(page, codeOf)));
  }

  const cmapId = add(buildStream(buildToUnicodeCMap(glyphs, codeOf)));
  const descriptorId = add(
    "<< /Type /FontDescriptor /FontName /StubCJK /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
  );
  const widths = glyphs.map((_, index) => `${index + 1} [1000]`).join(" ");
  const cidFontId = add(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /StubCJK /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptorId} 0 R /DW 1000 /W [${widths}] >>`,
  );
  const fontId = add(
    `<< /Type /Font /Subtype /Type0 /BaseFont /StubCJK /Encoding /Identity-H /DescendantFonts [${cidFontId} 0 R] /ToUnicode ${cmapId} 0 R >>`,
  );

  // 页对象需要引用尚未分配的 Pages 对象号，先算出它。
  const pagesId = objects.length + pages.length + 1;
  const pageIds = contentIds.map((contentId) =>
    add(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595.32 841.92] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    ),
  );

  const actualPagesId = add(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
  );
  const catalogId = add(`<< /Type /Catalog /Pages ${actualPagesId} 0 R >>`);

  const infoId = hasMetadata(metadata) ? add(buildInfoDictionary(metadata)) : undefined;

  return assemble(objects, catalogId, infoId);
}

/** 构造仅含元数据的单页 PDF，用于身份泄露扫描测试。 */
export function makePdfWithMetadata(metadata: PdfMetadata): Buffer {
  return makePdf([{ body: "正文", footer: "1" }], metadata);
}

function collectGlyphs(pages: PdfPageInput[]): string[] {
  const chars = new Set<string>();
  for (const page of pages) {
    for (const char of page.body) chars.add(char);
    for (const char of page.footer ?? "") chars.add(char);
  }
  return [...chars];
}

function buildContentStream(page: PdfPageInput, codeOf: Map<string, number>): string {
  const segments: string[] = [];

  if (page.body !== "") {
    const bodyX = page.bodyX ?? 72;
    segments.push(`BT /F1 12 Tf ${bodyX} 700 Td <${toHexString(page.body, codeOf)}> Tj ET`);
  } else {
    // 无文本页：只画一个矩形，模拟扫描版 PDF 的图像页。
    segments.push("0.9 g 50 50 495 741 re f");
  }

  if (page.footer !== undefined && page.footer !== "") {
    const footerX = page.footerX ?? 300;
    segments.push(`BT /F1 10 Tf ${footerX} 50 Td <${toHexString(page.footer, codeOf)}> Tj ET`);
  }

  return buildStream(segments.join("\n"));
}

/** 构造无文本层的多页 PDF，模拟扫描版论文。 */
export function makeScannedPdf(pageCount: number): Buffer {
  return makePdf(Array.from({ length: pageCount }, () => ({ body: "" })));
}

function toHexString(text: string, codeOf: Map<string, number>): string {
  return [...text].map((char) => (codeOf.get(char) ?? 0).toString(16).padStart(4, "0")).join("");
}

function buildToUnicodeCMap(glyphs: string[], codeOf: Map<string, number>): string {
  const bfChars = glyphs
    .map((char) => {
      const code = (codeOf.get(char) ?? 0).toString(16).padStart(4, "0");
      const unicode = char.codePointAt(0)!.toString(16).padStart(4, "0");
      return `<${code}> <${unicode}>`;
    })
    .join("\n");

  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapName /Custom-H def
/CMapType 2 def
/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${glyphs.length} beginbfchar
${bfChars}
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
}

function buildStream(content: string): string {
  return `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`;
}

function hasMetadata(metadata: PdfMetadata): boolean {
  return Object.values(metadata).some((value) => value !== undefined);
}

function buildInfoDictionary(metadata: PdfMetadata): string {
  const parts = Object.entries(metadata)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `/${key} ${encodeTextString(value as string)}`);
  return `<< ${parts.join(" ")} >>`;
}

/**
 * PDF 文本串编码。非 ASCII 一律用 UTF-16BE + BOM 的十六进制形式，
 * 这是 PDF 规范表达中文元数据的方式（PDF 32000-1 7.9.2.2）。
 */
function encodeTextString(value: string): string {
  const isAscii = [...value].every((char) => char.codePointAt(0)! < 0x80);
  if (isAscii) return `(${value.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)")})`;

  const utf16 = Buffer.from(`\uFEFF${value}`, "utf16le").swap16();
  return `<${utf16.toString("hex")}>`;
}

function assemble(objects: string[], catalogId: number, infoId: number | undefined): Buffer {
  let pdf = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];

  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${offset.toString().padStart(10, "0")} 00000 n \n`;
  }

  const info = infoId === undefined ? "" : ` /Info ${infoId} 0 R`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R${info} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}

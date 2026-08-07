import { makeZip, type ZipEntryInput } from "./zip-fixture.ts";

/**
 * 测试用 docx 构造器。
 *
 * 必须自行合成 docProps/core.xml、word/settings.xml、w:sectPr/w:pgMar 与 TOC 域：
 * 实测常见生成器（含 docx-mcp、python-docx）产出的 docx 只含六个真实文件，
 * 上述可选部件全部缺失。因此读取器必须能处理两种情况，夹具就得能造出两种。
 */

export type DocxOptions = {
  /** 正文文本，按 \n 拆成段落。 */
  text?: string;
  /** 每段对应的样式名，用于构造标题层级。 */
  paragraphStyles?: Array<string | undefined>;
  creator?: string;
  lastModifiedBy?: string;
  description?: string;
  /** 是否插入 TOC 域（对应「误留目录」检查）。 */
  toc?: boolean;
  /** 页边距，单位 twip（1440 twip = 1 英寸 = 25.4mm）。 */
  marginsTwips?: number | { top: number; right: number; bottom: number; left: number };
  /** 页脚文本，用于页码检查。 */
  footerText?: string;
  /** 追加的额外条目，用于构造支撑材料或异常结构。 */
  extraEntries?: ZipEntryInput[];
};

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

/** 完整 docx：含全部可选部件。 */
export function makeDocx(options: DocxOptions = {}): Buffer {
  const entries: ZipEntryInput[] = [
    { name: "[Content_Types].xml", data: CONTENT_TYPES },
    { name: "_rels/.rels", data: ROOT_RELS },
    { name: "word/document.xml", data: buildDocumentXml(options) },
    { name: "word/settings.xml", data: buildSettingsXml(options) },
  ];

  if (options.creator !== undefined || options.lastModifiedBy !== undefined || options.description !== undefined) {
    entries.push({ name: "docProps/core.xml", data: buildCoreXml(options) });
  }

  if (options.footerText !== undefined) {
    entries.push({ name: "word/footer1.xml", data: buildFooterXml(options.footerText) });
  }

  if (options.extraEntries) entries.push(...options.extraEntries);
  return makeZip(entries);
}

/**
 * 最小 docx：只有六个真实文件 + 三个零长度目录条目，无任何可选部件。
 * 复现实测中真实生成器的产物，用于验证读取器在部件缺失时不抛异常。
 */
export function makeMinimalDocx(options: { text?: string } = {}): Buffer {
  return makeZip([
    { name: "[Content_Types].xml", data: CONTENT_TYPES },
    { name: "_rels/", data: "" },
    { name: "_rels/.rels", data: ROOT_RELS },
    { name: "word/", data: "" },
    { name: "word/document.xml", data: buildDocumentXml({ text: options.text ?? "摘要" }) },
    { name: "word/styles.xml", data: '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>' },
    { name: "word/numbering.xml", data: '<?xml version="1.0"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>' },
    { name: "word/_rels/", data: "" },
    { name: "word/_rels/document.xml.rels", data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>' },
  ]);
}

function buildDocumentXml(options: DocxOptions): string {
  const lines = (options.text ?? "").split("\n");
  const styles = options.paragraphStyles ?? [];

  const paragraphs = lines
    .map((line, index) => {
      const style = styles[index];
      const properties = style === undefined ? "" : `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`;
      return `<w:p>${properties}<w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`;
    })
    .join("");

  const toc = options.toc === true ? buildTocField() : "";
  const sectPr = buildSectPr(options);

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${toc}${paragraphs}${sectPr}</w:body>
</w:document>`;
}

function buildTocField(): string {
  return [
    '<w:p><w:pPr><w:pStyle w:val="TOCHeading"/></w:pPr><w:r><w:t>目录</w:t></w:r></w:p>',
    '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>',
    '<w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r>',
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r>',
    '<w:r><w:t>1 问题重述\t1</w:t></w:r>',
    '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>',
  ].join("");
}

function buildSectPr(options: DocxOptions): string {
  if (options.marginsTwips === undefined) return "";

  const margins =
    typeof options.marginsTwips === "number"
      ? { top: options.marginsTwips, right: options.marginsTwips, bottom: options.marginsTwips, left: options.marginsTwips }
      : options.marginsTwips;

  const footerReference = options.footerText === undefined ? "" : '<w:footerReference w:type="default" r:id="rId3"/>';

  return `<w:sectPr>${footerReference}<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${margins.top}" w:right="${margins.right}" w:bottom="${margins.bottom}" w:left="${margins.left}" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>`;
}

function buildSettingsXml(options: DocxOptions): string {
  // 真实 Word 在含 TOC 时会写 updateFields，据此可交叉印证目录存在。
  const updateFields = options.toc === true ? '<w:updateFields w:val="true"/>' : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${updateFields}</w:settings>`;
}

function buildCoreXml(options: DocxOptions): string {
  const parts: string[] = [];
  if (options.creator !== undefined) parts.push(`<dc:creator>${escapeXml(options.creator)}</dc:creator>`);
  if (options.lastModifiedBy !== undefined) parts.push(`<cp:lastModifiedBy>${escapeXml(options.lastModifiedBy)}</cp:lastModifiedBy>`);
  if (options.description !== undefined) parts.push(`<dc:description>${escapeXml(options.description)}</dc:description>`);

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">${parts.join("")}</cp:coreProperties>`;
}

function buildFooterXml(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>${escapeXml(text)}</w:t></w:r></w:p>
</w:ftr>`;
}

/** 构造 xlsx，用于验证支撑材料内表格文件的属性泄露。 */
export function makeXlsx(options: { lastModifiedBy?: string; creator?: string } = {}): Buffer {
  return makeZip([
    { name: "[Content_Types].xml", data: CONTENT_TYPES },
    { name: "_rels/.rels", data: ROOT_RELS },
    { name: "docProps/core.xml", data: buildCoreXml(options) },
    { name: "xl/workbook.xml", data: '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>' },
  ]);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

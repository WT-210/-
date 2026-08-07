import test from "node:test";
import assert from "node:assert/strict";

import { detectFileType } from "../src/documents/file-type.ts";
import { readZip } from "../src/documents/zip.ts";
import { inspectDocx } from "../src/documents/docx.ts";
import { inspectPdf } from "../src/documents/pdf.ts";
import { makeZip, makeEncryptedZip } from "./helpers/zip-fixture.ts";
import { makeDocx, makeMinimalDocx, makeXlsx } from "./helpers/docx-fixture.ts";
import { makePdf, makePdfWithMetadata, makeScannedPdf } from "./helpers/pdf-fixture.ts";

test("ZIP reader lists and inflates entries", () => {
  const bytes = makeZip([{ name: "code/main.py", data: Buffer.from("print(1)"), method: 8 }]);
  const zip = readZip(bytes);
  assert.deepEqual(zip.list(), ["code/main.py"]);
  assert.equal(zip.read("code/main.py")?.toString(), "print(1)");
});

test("ZIP reader handles stored entries and reports sizes", () => {
  const zip = readZip(makeZip([{ name: "a.txt", data: "hello", method: 0 }]));
  assert.equal(zip.read("a.txt")?.toString(), "hello");
  assert.equal(zip.entries()[0]?.uncompressedSize, 5);
});

test("ZIP reader skips zero-length directory entries", () => {
  const zip = readZip(
    makeZip([
      { name: "word/", data: "" },
      { name: "word/document.xml", data: "<w/>", method: 8 },
    ]),
  );
  assert.deepEqual(zip.list(), ["word/document.xml"]);
});

test("ZIP reader preserves UTF-8 names for identity scanning", () => {
  // 压缩包内的文件夹名与文件名是明文点名的泄露面，必须原样保留。
  const zip = readZip(makeZip([{ name: "某大学-张三/模型.py", data: "x" }]));
  assert.deepEqual(zip.list(), ["某大学-张三/模型.py"]);
});

test("ZIP reader rejects encrypted entries instead of returning garbage", () => {
  const zip = readZip(makeEncryptedZip("secret.txt", "data"));
  assert.throws(() => zip.read("secret.txt"), /加密/);
});

test("ZIP reader rejects path traversal names", () => {
  assert.throws(() => readZip(makeZip([{ name: "../../evil.py", data: "x" }])), /路径/);
});

test("docx reader extracts text, creator, TOC and margins", async () => {
  const docx = makeDocx({
    text: "摘要\n关键词：优化",
    creator: "张三",
    lastModifiedBy: "李四",
    toc: true,
    marginsTwips: 1440,
  });
  const result = await inspectDocx(docx);

  assert.equal(result.kind, "docx");
  assert.match(result.rawText, /关键词/);
  assert.equal(result.metadata.creator, "张三");
  assert.equal(result.metadata.lastModifiedBy, "李四");
  assert.equal(result.hasTocField, true);
  assert.equal(Math.round(result.marginsMm!.top), 25);
});

test("docx reader reports absent TOC as false, not undefined", async () => {
  const result = await inspectDocx(makeDocx({ text: "摘要", marginsTwips: 1440 }));
  assert.equal(result.hasTocField, false);
});

test("minimal docx without optional parts does not throw", async () => {
  // 实测真实生成器只产出六个文件，app.xml/settings.xml/core.xml/footer 全缺。
  const result = await inspectDocx(makeMinimalDocx({ text: "摘要" }));
  assert.equal(result.metadata.creator, undefined);
  assert.equal(result.hasTocField, false);
  assert.equal(result.marginsMm, undefined);
  assert.match(result.rawText, /摘要/);
});

test("docx margins convert twips to millimetres without losing precision", async () => {
  // Word 默认 1440 twip = 25.4mm，恰在 25mm 阈值边缘。若四舍五入到整数，
  // 25.4 与 25.0 的差异会被吞掉，导致页边距不足的论文被判为通过。
  const result = await inspectDocx(makeDocx({ text: "x", marginsTwips: 1440 }));
  assert.equal(result.marginsMm!.top, 25.4);

  const narrow = await inspectDocx(makeDocx({ text: "x", marginsTwips: 1417 }));
  assert.ok(narrow.marginsMm!.top < 25, `期望小于 25，实际 ${narrow.marginsMm!.top}`);
});

test("xlsx metadata is readable for leak scanning", async () => {
  const zip = readZip(makeXlsx({ lastModifiedBy: "李四" }));
  assert.match(zip.read("docProps/core.xml")!.toString("utf8"), /李四/);
});

test("PDF reader returns real page count and positioned footer text", async () => {
  const pdf = makePdf([
    { body: "摘要 关键词：优化", footer: "1" },
    { body: "问题重述", footer: "2" },
  ]);
  const result = await inspectPdf(pdf);

  assert.equal(result.kind, "pdf");
  assert.equal(result.pageCount, 2);
  assert.match(result.pages[0]!.text, /摘要/);
  assert.ok(
    result.pages[0]!.items.some((item) => item.text === "1" && item.y < 80),
    "页脚应出现在页面底部（y < 80）",
  );
});

test("PDF reader extracts Chinese without replacement characters", async () => {
  const result = await inspectPdf(makePdf([{ body: "灵敏度分析与模型检验", footer: "1" }]));
  assert.equal([...result.rawText].filter((char) => char === "\uFFFD").length, 0);
  assert.match(result.rawText, /灵敏度分析与模型检验/);
});

test("PDF reader exposes page geometry for margin estimation", async () => {
  const result = await inspectPdf(makePdf([{ body: "正文", footer: "1", bodyX: 20 }]));
  const page = result.pages[0]!;
  assert.equal(Math.round(page.widthMm), 210);
  assert.equal(Math.round(page.heightMm), 297);
  // bodyX=20pt 约合 7mm，远小于 25mm 要求，几何数据必须能反映这一点。
  assert.ok(page.items.some((item) => item.x < 25 * (72 / 25.4)));
});

test("PDF reader reads Chinese metadata from the Info dictionary", async () => {
  const result = await inspectPdf(makePdfWithMetadata({ Author: "王五", Title: "参赛论文" }));
  assert.equal(result.metadata.Author, "王五");
  assert.equal(result.metadata.Title, "参赛论文");
});

test("scanned PDF is reported as having no text layer", async () => {
  // 实测真实样本：某 11 页官方通知 PDF 为纯扫描件，全部页面零文本。
  // 若不识别，所有文本类规则会把「检测不到」误报成「内容缺失」。
  const result = await inspectPdf(makeScannedPdf(3));

  assert.equal(result.pageCount, 3);
  assert.equal(result.hasTextLayer, false);
  assert.deepEqual(result.pagesWithoutText, [1, 2, 3]);
  assert.equal(result.rawText.trim(), "");
});

test("PDF with text on some pages still counts as having a text layer", async () => {
  // 纯图表页没有文本是正常的，不能因此判定整篇无文本层。
  const result = await inspectPdf(makePdf([{ body: "摘要" }, { body: "" }, { body: "结论" }]));

  assert.equal(result.hasTextLayer, true);
  assert.deepEqual(result.pagesWithoutText, [2]);
});

test("docx text layer reflects whether paragraphs carry content", async () => {
  assert.equal((await inspectDocx(makeDocx({ text: "摘要" }))).hasTextLayer, true);
  assert.equal((await inspectDocx(makeDocx({ text: "" }))).hasTextLayer, false);
});

test("file type detection uses magic bytes, not just extensions", () => {
  assert.equal(detectFileType(makePdf([{ body: "x" }]), "paper.pdf"), "pdf");
  assert.equal(detectFileType(makeDocx({ text: "x" }), "paper.docx"), "docx");
  assert.equal(detectFileType(makeZip([{ name: "a.py", data: "x" }]), "support.zip"), "zip");

  // 改扩展名骗不过魔数：这是「论文是否被压缩」检查的基础。
  assert.equal(detectFileType(makeZip([{ name: "a.py", data: "x" }]), "paper.pdf"), "zip");
  assert.equal(detectFileType(Buffer.from("Rar!\x1a\x07\x00"), "support.rar"), "rar");
  assert.equal(detectFileType(Buffer.from("random bytes"), "unknown.bin"), "unknown");
});

test("docx is distinguished from plain zip by its content types part", () => {
  // docx 本质是 zip，两者魔数相同，必须靠内部结构区分，
  // 否则「论文是否被压缩」会把合法 docx 误判为压缩包。
  const plainZip = makeZip([{ name: "readme.txt", data: "x" }]);
  assert.equal(detectFileType(plainZip, "thing.zip"), "zip");
  assert.equal(detectFileType(makeDocx({ text: "x" }), "thing.docx"), "docx");
});

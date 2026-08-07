import { readZip } from "./zip.ts";

/**
 * 文件类型识别。
 *
 * 一律以魔数为准，扩展名只作辅助。理由：格式规范第十条要求论文为单一 PDF 或
 * Word 文件且不得压缩，而把 zip 改名为 .pdf 是最容易犯的错。只看扩展名的检查
 * 器会放过这种情况，而这直接导致取消评奖资格级的后果。
 */

export type FileType = "pdf" | "docx" | "xlsx" | "zip" | "rar" | "unknown";

const PDF_MAGIC = Buffer.from("%PDF-");
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_EMPTY_MAGIC = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const RAR4_MAGIC = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
const RAR5_MAGIC = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);

export function detectFileType(data: Buffer, filename: string): FileType {
  if (startsWith(data, PDF_MAGIC)) return "pdf";
  if (startsWith(data, RAR5_MAGIC) || startsWith(data, RAR4_MAGIC)) return "rar";

  if (startsWith(data, ZIP_MAGIC) || startsWith(data, ZIP_EMPTY_MAGIC)) {
    return classifyZip(data, filename);
  }

  return "unknown";
}

/**
 * 区分 OOXML 文档与普通压缩包。
 *
 * docx/xlsx 本质都是 zip，魔数完全相同，只能靠内部结构区分。若不区分，
 * 「论文是否被压缩」会把合法 docx 误判为压缩包并报错。
 */
function classifyZip(data: Buffer, filename: string): FileType {
  let names: string[];
  try {
    names = readZip(data).list();
  } catch {
    // 解析失败时退回扩展名判断，至少不把 zip 说成 docx。
    return filename.toLowerCase().endsWith(".docx") ? "docx" : "zip";
  }

  if (!names.includes("[Content_Types].xml")) return "zip";
  if (names.some((name) => name.startsWith("word/"))) return "docx";
  if (names.some((name) => name.startsWith("xl/"))) return "xlsx";
  return "zip";
}

function startsWith(data: Buffer, magic: Buffer): boolean {
  if (data.length < magic.length) return false;
  return data.subarray(0, magic.length).equals(magic);
}

/** 二十兆上限，对应格式规范第十条与第十一条。 */
export const MAX_SUBMISSION_BYTES = 20 * 1024 * 1024;

export function isWithinSizeLimit(byteLength: number): boolean {
  return byteLength <= MAX_SUBMISSION_BYTES;
}

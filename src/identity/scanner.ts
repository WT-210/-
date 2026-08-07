import { inspectDocx } from "../documents/docx.ts";
import { detectFileType, type FileType } from "../documents/file-type.ts";
import { inspectPdf } from "../documents/pdf.ts";
import { readZip } from "../documents/zip.ts";
import { isJpeg, isPng, readExif, readPngText, type ExifData } from "./exif.ts";

/**
 * 身份泄露扫描器。
 *
 * 依据格式规范第六条（摘要页、正文、附录任何地方不得有身份信息）、第十一条
 * （支撑材料所有文件不得含身份信息）、报名须知特别提醒（含文件夹名、文件名、
 * 文档属性）。
 *
 * 三条设计原则：
 *
 * 1. **只报告，不修改**。误改论文的代价高于收益，且任何改动都会使已登记的
 *    MD5 失效。
 * 2. **预览必须脱敏**。报告会被传阅、截图、存档；把完整手机号与学号写进
 *    报告，等于把工具从「防泄露」变成「制造新的泄露载体」。
 * 3. **只读字节，绝不执行**。不 import、不 eval、不解码像素。压缩包内容
 *    来源不完全可控。
 */

export type IdentityRule = "blacklist" | "absolute-path" | "metadata" | "personal-id" | "forbidden-file";

export type IdentityFinding = {
  severity: "error" | "warning";
  /** 泄露所属的检查面，如「docx 文档属性」「压缩包文件名」。 */
  source: string;
  /** 精确位置，供人工核对。 */
  location: string;
  rule: IdentityRule;
  /** 脱敏后的证据片段。 */
  preview: string;
};

export type ScanInput = {
  filename: string;
  data: Buffer;
};

/** 单个压缩包内最多扫描的条目数，防止超大包拖死赛前体检。 */
const MAX_ARCHIVE_ENTRIES = 2000;

/** 单个文本文件的扫描上限。超出部分截断，避免大数据文件耗尽内存。 */
const MAX_TEXT_BYTES = 5 * 1024 * 1024;

const FORBIDDEN_FILE_KEYWORDS = ["承诺书", "编号专用页", "统一编号"];

/** 可能含身份信息的元数据字段。 */
const SENSITIVE_METADATA_KEYS = [
  "creator",
  "lastModifiedBy",
  "description",
  "title",
  "subject",
  "Author",
  "Title",
  "Subject",
  "Keywords",
  "Artist",
  "Copyright",
  "ImageDescription",
  "XPAuthor",
  "XPTitle",
  "XPSubject",
  "XPKeywords",
];

/** 相机与软件标识：应清理但不直接暴露身份，降为警告级。 */
const EQUIPMENT_METADATA_KEYS = ["Make", "Model", "Software", "Producer"];

/**
 * PDF 中语义为「生成软件」的字段。
 *
 * PDF 的 Creator 是创建文档的应用程序（如 Microsoft Word），而 docx 的 creator
 * 是作者姓名 —— 同名字段两种语义。若统一按错误级处理，每份用 Word 导出的 PDF
 * 都会报一条错误级，而它并不泄露身份。误报会让人不再看报告。
 */
const PDF_SOFTWARE_KEYS = ["Creator", "Producer"];

const TEXT_EXTENSIONS = [
  ".py", ".m", ".r", ".c", ".cpp", ".h", ".java", ".js", ".ts", ".jl", ".f90",
  ".txt", ".csv", ".md", ".json", ".yaml", ".yml", ".ipynb", ".tex", ".sh", ".bat", ".ps1", ".sql",
];

export async function scanIdentity(input: ScanInput, blacklist: string[]): Promise<IdentityFinding[]> {
  const findings: IdentityFinding[] = [];
  const normalizedBlacklist = blacklist.map(normalizeForMatching).filter((entry) => entry !== "");

  const fileType = detectFileType(input.data, input.filename);

  // 文件名本身是报名须知点名的泄露面。
  scanName(input.filename, `文件名`, input.filename, normalizedBlacklist, blacklist, findings);

  switch (fileType) {
    case "zip":
      await scanArchive(input, normalizedBlacklist, blacklist, findings);
      break;
    case "rar":
      findings.push({
        severity: "warning",
        source: "压缩包",
        location: input.filename,
        rule: "forbidden-file",
        preview: "RAR 格式无法解析内部文件，未能扫描包内内容。建议改用 ZIP 重新打包后复检（官方允许 ZIP）。",
      });
      break;
    case "docx":
    case "xlsx":
      await scanOoxml(input, normalizedBlacklist, blacklist, findings);
      break;
    case "pdf":
      await scanPdf(input, normalizedBlacklist, blacklist, findings);
      break;
    default:
      // 图片没有专门的 FileType，但必须走元数据解析：直接上传单张配图时，
      // 若只做字节扫描会漏掉 EXIF 里的作者与 GPS，而那正是最难人工核对的一类。
      if (isJpeg(input.data) || isPng(input.data)) {
        scanImageMetadata(input.data, input.filename, findings, normalizedBlacklist, blacklist);
        break;
      }
      scanBytes(input.data, input.filename, input.filename, normalizedBlacklist, blacklist, findings);
      break;
  }

  return sortFindings(findings);
}

async function scanArchive(
  input: ScanInput,
  normalizedBlacklist: string[],
  rawBlacklist: string[],
  findings: IdentityFinding[],
): Promise<void> {
  let archive: ReturnType<typeof readZip>;
  try {
    archive = readZip(input.data);
  } catch (error) {
    // 无法解析绝不等于没有问题。静默当作干净是最危险的失败模式。
    findings.push({
      severity: "warning",
      source: "压缩包",
      location: input.filename,
      rule: "forbidden-file",
      preview: `压缩包无法解析，未能扫描内部内容：${error instanceof Error ? error.message : "未知错误"}`,
    });
    return;
  }

  const names = archive.list().slice(0, MAX_ARCHIVE_ENTRIES);

  for (const name of names) {
    // 文件夹名与文件名是报名须知明文点名的位置。
    scanName(name, "压缩包内文件名", `${input.filename} → ${name}`, normalizedBlacklist, rawBlacklist, findings);

    if (FORBIDDEN_FILE_KEYWORDS.some((keyword) => name.includes(keyword))) {
      findings.push({
        severity: "error",
        source: "压缩包内容",
        location: `${input.filename} → ${name}`,
        rule: "forbidden-file",
        preview: `疑似承诺书或编号专用页：${name}。格式规范第十一条禁止放入支撑材料。`,
      });
    }

    let content: Buffer | undefined;
    try {
      content = archive.read(name);
    } catch (error) {
      findings.push({
        severity: "warning",
        source: "压缩包内容",
        location: `${input.filename} → ${name}`,
        rule: "forbidden-file",
        preview: `该条目无法读取，未能扫描内容：${error instanceof Error ? error.message : "未知错误"}`,
      });
      continue;
    }
    if (content === undefined) continue;

    const location = `${input.filename} → ${name}`;
    const innerType = detectFileType(content, name);

    if (innerType === "docx" || innerType === "xlsx") {
      await scanOoxml({ filename: name, data: content }, normalizedBlacklist, rawBlacklist, findings, location);
      continue;
    }

    if (innerType === "pdf") {
      await scanPdf({ filename: name, data: content }, normalizedBlacklist, rawBlacklist, findings, location);
      continue;
    }

    if (isJpeg(content) || isPng(content)) {
      scanImageMetadata(content, location, findings, normalizedBlacklist, rawBlacklist);
      continue;
    }

    if (isTextLike(name)) {
      scanBytes(content, "压缩包内代码或文本", location, normalizedBlacklist, rawBlacklist, findings);
    }
  }
}

async function scanOoxml(
  input: ScanInput,
  normalizedBlacklist: string[],
  rawBlacklist: string[],
  findings: IdentityFinding[],
  locationPrefix?: string,
): Promise<void> {
  const location = locationPrefix ?? input.filename;

  // xlsx 走 zip 直读 core.xml；docx 用统一读取器。
  if (input.filename.toLowerCase().endsWith(".xlsx") || detectFileType(input.data, input.filename) === "xlsx") {
    try {
      const core = readZip(input.data).read("docProps/core.xml");
      if (core !== undefined) {
        const xml = core.toString("utf8");
        // 键名必须去掉命名空间前缀后再上报：SENSITIVE_METADATA_KEYS 用的是
        // creator / lastModifiedBy 这样的裸名，带 cp: 前缀会匹配不上，
        // 导致未命中黑名单的属性被静默忽略。
        for (const tag of ["dc:creator", "cp:lastModifiedBy", "dc:description", "dc:title", "dc:subject"]) {
          const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml);
          const value = match?.[1]?.trim();
          if (value !== undefined && value !== "") {
            reportMetadata(stripNamespace(tag), value, "xlsx 文档属性", location, findings, normalizedBlacklist, rawBlacklist);
          }
        }
      }
    } catch {
      // 结构异常时不阻断整次扫描。
    }
    return;
  }

  try {
    const inspection = await inspectDocx(input.data);

    for (const [key, value] of Object.entries(inspection.metadata)) {
      if (value === undefined || value.trim() === "") continue;
      reportMetadata(key, value, "docx 文档属性", location, findings, normalizedBlacklist, rawBlacklist);
    }

    scanText(inspection.rawText, "docx 正文", location, normalizedBlacklist, rawBlacklist, findings);
  } catch {
    findings.push({
      severity: "warning",
      source: "docx",
      location,
      rule: "metadata",
      preview: "文档结构异常，未能读取属性与正文，请人工核对。",
    });
    return;
  }

  // 内嵌图片的 EXIF 同样是泄露面。
  try {
    const archive = readZip(input.data);
    for (const { name, data } of archive.readMatching(/^word\/media\//)) {
      if (isJpeg(data) || isPng(data)) {
        scanImageMetadata(data, `${location} → ${name}`, findings, normalizedBlacklist, rawBlacklist);
      }
    }
  } catch {
    // 无 media 目录属正常。
  }
}

async function scanPdf(
  input: ScanInput,
  normalizedBlacklist: string[],
  rawBlacklist: string[],
  findings: IdentityFinding[],
  locationPrefix?: string,
): Promise<void> {
  const location = locationPrefix ?? input.filename;

  try {
    const inspection = await inspectPdf(input.data);

    for (const [key, value] of Object.entries(inspection.metadata)) {
      if (value === undefined || value.trim() === "") continue;
      reportMetadata(key, value, "PDF 元数据", location, findings, normalizedBlacklist, rawBlacklist);
    }

    scanText(inspection.rawText, "PDF 正文", location, normalizedBlacklist, rawBlacklist, findings);

    // 扫描版 PDF 的正文扫描是无效的：图像里的校名与姓名读不到。
    // 零命中在这种情况下毫无保证意义，必须明说，否则等于给出虚假的安全感。
    if (!inspection.hasTextLayer) {
      findings.push({
        severity: "warning",
        source: "PDF 正文",
        location,
        rule: "metadata",
        preview:
          "PDF 无文本层（疑为扫描版或图像化文档），正文与附录的身份信息未被扫描。图片中的校名、姓名、学号无法检出，必须人工逐页核对。",
      });
    }
  } catch {
    findings.push({
      severity: "warning",
      source: "PDF",
      location,
      rule: "metadata",
      preview: "PDF 无法解析，未能读取元数据与正文，请人工核对。",
    });
  }
}

function scanImageMetadata(
  data: Buffer,
  location: string,
  findings: IdentityFinding[],
  normalizedBlacklist: string[],
  rawBlacklist: string[],
): void {
  const metadata: ExifData = isPng(data) ? readPngText(data) : readExif(data);

  for (const [key, value] of Object.entries(metadata)) {
    if (key === "GPSLatitude" || key === "GPSLongitude") continue;
    const text = String(value).trim();
    if (text === "") continue;
    reportMetadata(key, text, "图片元数据", location, findings, normalizedBlacklist, rawBlacklist);
  }

  // GPS 能直接定位到学校，危害等同于写出校名，一律错误级。
  const latitude = metadata.GPSLatitude;
  const longitude = metadata.GPSLongitude;
  if (typeof latitude === "number" || typeof longitude === "number") {
    const parts: string[] = [];
    if (typeof latitude === "number") parts.push(`纬度 ${latitude.toFixed(2)}`);
    if (typeof longitude === "number") parts.push(`经度 ${longitude.toFixed(2)}`);

    findings.push({
      severity: "error",
      source: "图片元数据",
      location,
      rule: "metadata",
      preview: `含 GPS 定位信息（${parts.join("、")}），可直接定位到拍摄地点，须清除。`,
    });
  }
}

/**
 * 元数据字段分级上报。
 *
 * 命中黑名单 → 错误级；属敏感字段但未命中黑名单 → 错误级（字段本身就该清空）；
 * 相机与软件标识 → 警告级。若全部报错误级，人会失去优先级判断。
 */
function reportMetadata(
  key: string,
  value: string,
  source: string,
  location: string,
  findings: IdentityFinding[],
  normalizedBlacklist: string[],
  rawBlacklist: string[],
): void {
  const hit = matchBlacklist(value, normalizedBlacklist, rawBlacklist);

  if (hit !== undefined) {
    findings.push({
      severity: "error",
      source,
      location,
      rule: "metadata",
      preview: `${key} 含黑名单词「${hit}」：${truncate(value, 30)}`,
    });
    return;
  }

  // PDF 的 Creator/Producer 是软件名，与 docx 的 creator（作者）语义不同，
  // 未命中黑名单时按软件标识处理，避免每份 Word 导出的 PDF 都产生错误级误报。
  const isPdfSoftwareField = source.startsWith("PDF") && PDF_SOFTWARE_KEYS.includes(key);

  if (isPdfSoftwareField || EQUIPMENT_METADATA_KEYS.includes(key)) {
    findings.push({
      severity: "warning",
      source,
      location,
      rule: "metadata",
      preview: `${key} = ${truncate(value, 40)}（设备或软件标识，建议清除）`,
    });
    return;
  }

  if (SENSITIVE_METADATA_KEYS.includes(key)) {
    findings.push({
      severity: "error",
      source,
      location,
      rule: "metadata",
      preview: `${key} = ${truncate(value, 40)}（该字段须清空，报名须知特别提醒禁止文档属性含参赛队信息）`,
    });
  }
}

function scanName(
  name: string,
  source: string,
  location: string,
  normalizedBlacklist: string[],
  rawBlacklist: string[],
  findings: IdentityFinding[],
): void {
  const hit = matchBlacklist(name, normalizedBlacklist, rawBlacklist);
  if (hit !== undefined) {
    findings.push({
      severity: "error",
      source,
      location,
      rule: "blacklist",
      preview: `名称含黑名单词「${hit}」：${truncate(name, 40)}`,
    });
  }
}

function scanBytes(
  data: Buffer,
  source: string,
  location: string,
  normalizedBlacklist: string[],
  rawBlacklist: string[],
  findings: IdentityFinding[],
): void {
  const text = data.subarray(0, MAX_TEXT_BYTES).toString("utf8");
  scanText(text, source, location, normalizedBlacklist, rawBlacklist, findings);
}

function scanText(
  text: string,
  source: string,
  location: string,
  normalizedBlacklist: string[],
  rawBlacklist: string[],
  findings: IdentityFinding[],
): void {
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "") continue;
    const lineLocation = `${location}:${index + 1}`;

    const hit = matchBlacklist(line, normalizedBlacklist, rawBlacklist);
    if (hit !== undefined) {
      findings.push({
        severity: "error",
        source,
        location: lineLocation,
        rule: "blacklist",
        // 只给命中词与短窗口，不整段抄录 —— 报告本身可能被传阅。
        preview: `命中「${hit}」：${extractWindow(line, hit)}`,
      });
    }

    for (const path of extractAbsolutePaths(line)) {
      findings.push({
        severity: "error",
        source,
        location: lineLocation,
        rule: "absolute-path",
        preview: `绝对路径 ${redactPath(path)}（用户目录名常含姓名，须改为相对路径）`,
      });
    }

    for (const identifier of extractPersonalIds(line)) {
      findings.push({
        severity: "error",
        source,
        location: lineLocation,
        rule: "personal-id",
        preview: identifier.preview,
      });
    }
  }
}

/**
 * 抽取绝对路径。
 *
 * 这是最容易漏的一类泄露：代码里的 C:\Users\张三\ 会随附录一起进论文，
 * 而人工逐行核对代码几乎不可能做全。
 */
function extractAbsolutePaths(line: string): string[] {
  const results: string[] = [];

  // Windows 用户目录。同时匹配单反斜杠与源码里的双反斜杠转义。
  for (const match of line.matchAll(/[A-Za-z]:\\{1,2}Users\\{1,2}([^\\/*?"<>|\s'"]+)/g)) {
    results.push(match[0]);
  }

  // Linux 与 macOS 家目录。排除 /home/user 这类明显的占位写法。
  for (const match of line.matchAll(/\/(?:home|Users)\/([A-Za-z0-9._-]+)/g)) {
    const user = match[1] ?? "";
    if (["user", "username", "youruser", "someone", "ubuntu", "root"].includes(user.toLowerCase())) continue;
    results.push(match[0]);
  }

  return results;
}

type PersonalId = { preview: string };

/**
 * 抽取学号与手机号形态。
 *
 * 预览一律脱敏。报告会被传阅、截图、存档，写入完整号码等于制造新的泄露载体。
 */
function extractPersonalIds(line: string): PersonalId[] {
  const results: PersonalId[] = [];

  // 中国大陆手机号：1 开头、第二位 3-9、共 11 位。
  for (const match of line.matchAll(/(?<!\d)1[3-9]\d{9}(?!\d)/g)) {
    const value = match[0];
    results.push({ preview: `疑似手机号 ${value.slice(0, 3)}****${value.slice(-4)}` });
  }

  // 学号：10 到 12 位纯数字，且前四位形似年份。
  for (const match of line.matchAll(/(?<!\d)((?:19|20)\d{2})(\d{6,8})(?!\d)/g)) {
    const full = match[0];
    // 排除已被识别为手机号的串。
    if (/^1[3-9]\d{9}$/.test(full)) continue;
    results.push({ preview: `疑似学号 ${full.slice(0, 4)}${"*".repeat(full.length - 6)}${full.slice(-2)}` });
  }

  return results;
}

/** 路径脱敏：保留结构，隐去用户名主体。 */
function redactPath(path: string): string {
  return path.replace(/(Users[\\/]{1,2})([^\\/]+)/i, (_, prefix: string, user: string) => {
    const visible = user.slice(0, 1);
    return `${prefix}${visible}${"*".repeat(Math.max(user.length - 1, 1))}`;
  });
}

/**
 * 黑名单匹配。
 *
 * 归一化后比较：Unicode NFKC 折叠全角与半角，小写化消除大小写差异。
 * 全角字符在视觉上与半角难以区分，攻击面相同，不归一化会漏检。
 */
function matchBlacklist(text: string, normalizedBlacklist: string[], rawBlacklist: string[]): string | undefined {
  if (normalizedBlacklist.length === 0) return undefined;

  const normalized = normalizeForMatching(text);
  for (let index = 0; index < normalizedBlacklist.length; index += 1) {
    const entry = normalizedBlacklist[index]!;
    if (normalized.includes(entry)) {
      return rawBlacklist[index] ?? entry;
    }
  }
  return undefined;
}

function normalizeForMatching(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim();
}

/** 提取命中词周围的短窗口，便于定位而不整段抄录。 */
function extractWindow(line: string, hit: string): string {
  const normalized = normalizeForMatching(line);
  const index = normalized.indexOf(normalizeForMatching(hit));
  if (index === -1) return truncate(line, 40);

  const start = Math.max(0, index - 8);
  const end = Math.min(line.length, index + hit.length + 8);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < line.length ? "…" : "";
  return `${prefix}${line.slice(start, end)}${suffix}`;
}

function truncate(value: string, limit: number): string {
  const collapsed = value.replaceAll(/\s+/g, " ").trim();
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit)}…`;
}

function isTextLike(name: string): boolean {
  const lower = name.toLowerCase();
  return TEXT_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** 去掉 XML 命名空间前缀，使键名与敏感字段清单一致。 */
function stripNamespace(tag: string): string {
  const index = tag.indexOf(":");
  return index === -1 ? tag : tag.slice(index + 1);
}

/** 错误级排在警告级之前，同级按来源与位置稳定排序。 */
function sortFindings(findings: IdentityFinding[]): IdentityFinding[] {
  return [...findings].sort((left, right) => {
    if (left.severity !== right.severity) return left.severity === "error" ? -1 : 1;
    if (left.location !== right.location) return left.location < right.location ? -1 : 1;
    return left.rule < right.rule ? -1 : left.rule > right.rule ? 1 : 0;
  });
}

export type { FileType };

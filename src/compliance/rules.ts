import type { Finding, FindingStatus } from "../domain/types.ts";
import type { DocumentInspection } from "../documents/docx.ts";
import { POINTS_PER_MM } from "../documents/docx.ts";
import { MAX_SUBMISSION_BYTES } from "../documents/file-type.ts";
import type { ZipArchive } from "../documents/zip.ts";

/**
 * 合规规则。每条为纯函数，输入检查上下文、输出单条结论。
 *
 * 状态语义严守四态定义，不许含混：
 *   pass        规则成立，有据可依
 *   fail        规则违反，有据可依
 *   manual      静态检查能力不足，给定位不给结论
 *   unavailable 依赖条件缺失导致无法判定
 *
 * manual 与 unavailable 的区别是「工具做不到」与「环境不具备」。把
 * unavailable 说成 pass 是最危险的错误：它让人以为查过了。
 */

export type ComplianceContext = {
  paper: DocumentInspection;
  paperName: string;
  paperSize: number;
  /** Word COM 的排版结论。docx 走此路径时提供。 */
  word?: { pageCount: number; hasToc: boolean; marginsMm: { top: number; right: number; bottom: number; left: number } };
  support?: ZipArchive;
  supportName?: string;
  supportSize?: number;
  /** 摘要结束页。可由人工覆盖自动识别结果。 */
  abstractEndPage?: number;
  bodyStartPage?: number;
  appendixStartPage?: number;
};

export type ComplianceRule = {
  id: string;
  title: string;
  /** 该规则是否依赖论文文本。无文本层时这些规则一律 unavailable。 */
  needsText: boolean;
  evaluate: (context: ComplianceContext) => Finding;
};

export const MAX_BODY_PAGES = 30;
export const MIN_MARGIN_MM = 25;

const COMMITMENT_KEYWORDS = ["承诺书", "我们完全明白", "参赛承诺"];
const NUMBER_PAGE_KEYWORDS = ["编号专用页", "统一编号", "赛区评阅编号"];

function make(id: string, title: string, status: FindingStatus, detail: string, location?: string): Finding {
  return { id, status, title, detail, location };
}

/**
 * 定位章节标题。
 *
 * 必须要求词组独占一行（允许前后有编号与空白），不能用裸关键词搜索：
 * 实测真实文本里「在参考文献之前设置 AI 工具使用声明」这类句子会被误认为
 * 章节标题。真实论文更危险 —— 附录说明中几乎必然出现「参考文献之前」，
 * 若以此为锚点，C13 的位置比较会得出相反结论。
 *
 * 返回 -1 表示未找到章节标题。
 */
function findSectionHeading(text: string, pattern: RegExp): number {
  const lines = text.split("\n");
  let offset = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    // 标题行应当短小且以该词组为主体，不夹带成句的叙述。
    if (pattern.test(trimmed) && trimmed.length <= 30) {
      return offset + line.indexOf(trimmed.charAt(0));
    }
    offset += line.length + 1;
  }

  return -1;
}

const REFERENCES_HEADING = /^(?:参\s*考\s*文\s*献|References)\s*[:：]?$/i;
const AI_DECLARATION_HEADING = /^(?:AI|人工智能)\s*工具使用声明\s*[:：]?$/i;

/** C01 首页必须是摘要页，不得误留承诺书或编号专用页。 */
const c01: ComplianceRule = {
  id: "C01",
  title: "首页为摘要页",
  needsText: true,
  evaluate: (context) => {
    const firstPage = context.paper.pages[0]?.text ?? context.paper.rawText.slice(0, 500);

    const commitment = COMMITMENT_KEYWORDS.find((keyword) => firstPage.includes(keyword));
    if (commitment !== undefined) {
      return make("C01", "首页为摘要页", "fail", `首页出现「${commitment}」，疑似误留承诺书。格式规范第十条要求电子版不含承诺书与编号专用页。`, "第 1 页");
    }

    const numbering = NUMBER_PAGE_KEYWORDS.find((keyword) => firstPage.includes(keyword));
    if (numbering !== undefined) {
      return make("C01", "首页为摘要页", "fail", `首页出现「${numbering}」，疑似误留编号专用页。`, "第 1 页");
    }

    if (!firstPage.includes("摘要")) {
      return make("C01", "首页为摘要页", "manual", "首页未出现「摘要」字样，无法确认是否为摘要页，请人工核对。", "第 1 页");
    }

    return make("C01", "首页为摘要页", "pass", "首页含「摘要」且未发现承诺书或编号页特征。", "第 1 页");
  },
};

/** C02 摘要含标题关键词原则上不超过一页。 */
const c02: ComplianceRule = {
  id: "C02",
  title: "摘要不超过一页",
  needsText: true,
  evaluate: (context) => {
    const end = context.abstractEndPage;
    if (end === undefined) {
      return make("C02", "摘要不超过一页", "manual", "未能自动识别摘要结束页，请人工指定摘要页范围后复检。", "摘要页");
    }

    if (end > 1) {
      return make("C02", "摘要不超过一页", "fail", `摘要跨至第 ${end} 页。格式规范第三条要求摘要含标题与关键词原则上不超过一页。`, `第 1 至 ${end} 页`);
    }

    return make("C02", "摘要不超过一页", "pass", "摘要在一页内。", "第 1 页");
  },
};

/** C03 正文不超过 30 页。附录页数不限。 */
const c03: ComplianceRule = {
  id: "C03",
  title: "正文不超过 30 页",
  needsText: true,
  evaluate: (context) => {
    const start = context.bodyStartPage;
    const appendix = context.appendixStartPage;
    const total = context.word?.pageCount ?? context.paper.pageCount;

    if (start === undefined) {
      return make("C03", "正文不超过 30 页", "manual", "未能识别正文起始页，请人工指定后复检。", "正文");
    }

    if (appendix === undefined) {
      // 附录边界不明时给出上下界，而不是猜一个数字。
      const upper = total === undefined ? undefined : total - start + 1;
      const detail =
        upper === undefined
          ? `未能识别附录起始页，且总页数未知，无法计算正文页数。正文自第 ${start} 页起。`
          : `未能识别附录起始页。正文自第 ${start} 页起，若无附录则正文为 ${upper} 页（上界）；实际正文页数介于 1 与 ${upper} 之间。请人工指定附录起始页后复检。`;
      return make("C03", "正文不超过 30 页", "manual", detail, `第 ${start} 页起`);
    }

    const bodyPages = appendix - start;
    if (bodyPages > MAX_BODY_PAGES) {
      return make(
        "C03",
        "正文不超过 30 页",
        "fail",
        `正文自第 ${start} 页至第 ${appendix - 1} 页共 ${bodyPages} 页，超过 ${MAX_BODY_PAGES} 页上限。格式规范第四条。`,
        `第 ${start} 至 ${appendix - 1} 页`,
      );
    }

    return make("C03", "正文不超过 30 页", "pass", `正文 ${bodyPages} 页，未超过 ${MAX_BODY_PAGES} 页。`, `第 ${start} 至 ${appendix - 1} 页`);
  },
};

/** C04 不得有目录。 */
const c04: ComplianceRule = {
  id: "C04",
  title: "未误留目录",
  needsText: true,
  evaluate: (context) => {
    const hasField = context.word?.hasToc ?? context.paper.hasTocField;
    if (hasField === true) {
      return make("C04", "未误留目录", "fail", "检测到目录域（TOC）。格式规范第四条明确要求不要目录。", "目录域");
    }

    // 文本特征：「目录」标题后紧跟带页码的条目行。
    const tocPattern = /目\s*录[\s\S]{0,200}?\.{3,}\s*\d+/;
    if (tocPattern.test(context.paper.rawText)) {
      const index = context.paper.rawText.search(/目\s*录/);
      return make("C04", "未误留目录", "fail", "检测到目录标题与带页码的目录条目。格式规范第四条要求不要目录。", locateByOffset(context.paper, index));
    }

    return make("C04", "未误留目录", "pass", "未检测到目录域或目录条目。");
  },
};

/** C05 页码自摘要页起编 1，位于页脚中部。 */
const c05: ComplianceRule = {
  id: "C05",
  title: "页码自摘要页起编 1 且居中",
  needsText: true,
  evaluate: (context) => {
    const firstPage = context.paper.pages[0];
    if (firstPage === undefined) {
      return make("C05", "页码自摘要页起编 1 且居中", "unavailable", "无页面几何信息，无法判断页码位置。");
    }

    // 页脚候选：位于页面下部 15% 区域内的纯数字文本。
    const footerThreshold = firstPage.heightMm * 0.15 * POINTS_PER_MM;
    const footers = firstPage.items.filter((item) => item.y < footerThreshold && /^\d+$/.test(item.text.trim()));

    if (footers.length === 0) {
      return make("C05", "页码自摘要页起编 1 且居中", "manual", "首页页脚区域未找到数字页码，请人工确认页码是否存在及其位置。", "第 1 页页脚");
    }

    const problems: string[] = [];

    const number = Number(footers[0]!.text.trim());
    if (number !== 1) {
      problems.push(`首页页码为 ${number}，应为 1（页码须自摘要页起编 1）`);
    }

    const pageWidthPt = firstPage.widthMm * POINTS_PER_MM;
    const centerPt = pageWidthPt / 2;
    // 容差取页宽 10%：Word 居中页脚的实际锚点会因字宽略有偏移。
    const tolerance = pageWidthPt * 0.1;
    const offset = Math.abs(footers[0]!.x - centerPt);
    if (offset > tolerance) {
      problems.push(`页码横向位置偏离页面中线 ${(offset / POINTS_PER_MM).toFixed(1)}mm，应位于页脚中部`);
    }

    if (problems.length > 0) {
      return make("C05", "页码自摘要页起编 1 且居中", "fail", `${problems.join("；")}。格式规范第三条。`, "第 1 页页脚");
    }

    return make("C05", "页码自摘要页起编 1 且居中", "pass", "首页页码为 1 且位于页脚中部。", "第 1 页页脚");
  },
};

/** C06 论文文件不超过 20MB。 */
const c06: ComplianceRule = {
  id: "C06",
  title: "论文不超过 20MB",
  needsText: false,
  evaluate: (context) => {
    if (context.paperSize > MAX_SUBMISSION_BYTES) {
      return make(
        "C06",
        "论文不超过 20MB",
        "fail",
        `论文 ${formatSize(context.paperSize)}，超过 20MB 上限。格式规范第十条。`,
        context.paperName,
      );
    }
    return make("C06", "论文不超过 20MB", "pass", `论文 ${formatSize(context.paperSize)}，未超过 20MB。`, context.paperName);
  },
};

/** C07 论文不得压缩，须为单一 PDF 或 Word 文件。 */
const c07: ComplianceRule = {
  id: "C07",
  title: "论文未被压缩",
  needsText: false,
  evaluate: (context) => {
    const lower = context.paperName.toLowerCase();
    const archiveExtensions = [".zip", ".rar", ".7z", ".tar", ".gz"];
    const matched = archiveExtensions.find((extension) => lower.endsWith(extension));

    if (matched !== undefined) {
      return make("C07", "论文未被压缩", "fail", `论文文件名以 ${matched} 结尾，疑似被压缩。格式规范第十条要求不要压缩，须为单一 PDF 或 Word 文件。`, context.paperName);
    }

    if (context.paper.kind !== "pdf" && context.paper.kind !== "docx") {
      return make("C07", "论文未被压缩", "fail", `论文格式为 ${context.paper.kind}，应为 PDF 或 Word。`, context.paperName);
    }

    return make("C07", "论文未被压缩", "pass", `论文为单一 ${context.paper.kind.toUpperCase()} 文件。`, context.paperName);
  },
};

/** C08 支撑材料为单个 ZIP 或 RAR，不超过 20MB。 */
const c08: ComplianceRule = {
  id: "C08",
  title: "支撑材料格式与大小",
  needsText: false,
  evaluate: (context) => {
    if (context.supportName === undefined) {
      return make("C08", "支撑材料格式与大小", "unavailable", "未提供支撑材料，无法检查。若确实无支撑材料，请人工确认是否符合要求。");
    }

    const lower = context.supportName.toLowerCase();
    if (!lower.endsWith(".zip") && !lower.endsWith(".rar")) {
      return make("C08", "支撑材料格式与大小", "fail", `支撑材料为 ${context.supportName}，格式规范第十一条要求压缩为单个 RAR 或 ZIP。`, context.supportName);
    }

    if (context.supportSize !== undefined && context.supportSize > MAX_SUBMISSION_BYTES) {
      return make("C08", "支撑材料格式与大小", "fail", `支撑材料 ${formatSize(context.supportSize)}，超过 20MB 上限。`, context.supportName);
    }

    const size = context.supportSize === undefined ? "" : `，${formatSize(context.supportSize)}`;
    return make("C08", "支撑材料格式与大小", "pass", `支撑材料格式合规${size}。`, context.supportName);
  },
};

/** C09 附录须含支撑材料文件列表。 */
const c09: ComplianceRule = {
  id: "C09",
  title: "附录含支撑材料文件列表",
  needsText: true,
  evaluate: (context) => {
    const text = context.paper.rawText;
    const hasListHeading = /支撑材料.{0,8}(文件)?清?列表|文件列表/.test(text);

    if (!hasListHeading) {
      return make(
        "C09",
        "附录含支撑材料文件列表",
        "fail",
        "附录未找到「支撑材料文件列表」相关标题。格式规范第五条与第十一条要求附录含支撑材料文件列表。",
        locateAppendix(context),
      );
    }

    // 找到了标题，但列表是否与压缩包实际内容一致，静态检查无法证明。
    const entryCount = context.support?.list().length;
    const detail =
      entryCount === undefined
        ? "已找到文件列表标题，但无法读取支撑材料内容进行比对，请人工确认列表完整。"
        : `已找到文件列表标题，支撑材料实含 ${entryCount} 个文件。列表是否逐项对应需人工核对。`;

    return make("C09", "附录含支撑材料文件列表", "manual", detail, locateAppendix(context));
  },
};

/** C10 附录须含全部完整源程序，或明确注明无程序。 */
const c10: ComplianceRule = {
  id: "C10",
  title: "附录含源程序或声明无程序",
  needsText: true,
  evaluate: (context) => {
    const text = context.paper.rawText;

    if (/本论文没有用到程序|未使用任何程序|没有使用程序/.test(text)) {
      return make("C10", "附录含源程序或声明无程序", "pass", "已明确注明本论文没有用到程序，符合格式规范第五条的例外情形。", locateAppendix(context));
    }

    // 代码特征启发式：常见语句关键字。
    const codePatterns = [
      /\bimport\s+\w+/,
      /\bdef\s+\w+\s*\(/,
      /\bfor\s+\w+\s+in\b/,
      /\bfunction\s+\w+\s*\(/,
      /\bclass\s+\w+/,
      /#include\s*</,
      /\bprint\s*\(/,
    ];
    const matched = codePatterns.filter((pattern) => pattern.test(text)).length;

    if (matched === 0) {
      return make(
        "C10",
        "附录含源程序或声明无程序",
        "fail",
        "附录未检测到源程序特征，也未注明「本论文没有用到程序」。格式规范第五条规定缺源码可能取消评奖资格。",
        locateAppendix(context),
      );
    }

    // 有代码特征，但「完整」与「可运行」需要执行环境才能验证，不假装能证明。
    return make(
      "C10",
      "附录含源程序或声明无程序",
      "manual",
      `附录检测到 ${matched} 类代码特征，但源程序是否完整、能否运行、结果是否与论文一致，须人工核对。格式规范第五条规定三者任一不符可能取消评奖资格。`,
      locateAppendix(context),
    );
  },
};

/** C11 图表编号连续。 */
const c11: ComplianceRule = {
  id: "C11",
  title: "图表编号连续",
  needsText: true,
  evaluate: (context) => {
    const problems: string[] = [];

    for (const label of ["图", "表"]) {
      const numbers = [...context.paper.rawText.matchAll(new RegExp(`${label}\\s*(\\d+)`, "g"))]
        .map((match) => Number(match[1]))
        .filter((value) => Number.isInteger(value));

      const unique = [...new Set(numbers)].sort((a, b) => a - b);
      if (unique.length === 0) continue;

      if (unique[0] !== 1) {
        problems.push(`${label}编号自 ${unique[0]} 开始，应自 1 开始`);
      }

      const gaps: number[] = [];
      for (let index = 1; index < unique.length; index += 1) {
        const previous = unique[index - 1]!;
        const current = unique[index]!;
        for (let missing = previous + 1; missing < current; missing += 1) gaps.push(missing);
      }

      if (gaps.length > 0) {
        problems.push(`${label}编号缺失 ${gaps.map((value) => `${label} ${value}`).join("、")}`);
      }
    }

    if (problems.length > 0) {
      return make("C11", "图表编号连续", "fail", `${problems.join("；")}。编号跳号会被评委视为校对不严。`, "全文");
    }

    return make("C11", "图表编号连续", "pass", "图表编号连续。", "全文");
  },
};

/** C12 参考文献须在正文有对应标注。 */
const c12: ComplianceRule = {
  id: "C12",
  title: "参考文献在正文有标注",
  needsText: true,
  evaluate: (context) => {
    const text = context.paper.rawText;
    const referencesIndex = findSectionHeading(text, REFERENCES_HEADING);

    if (referencesIndex === -1) {
      return make("C12", "参考文献在正文有标注", "manual", "未找到参考文献章节标题。若论文确实未引用任何资料，请人工确认；引用他人成果或网上资料而不标注属严重违纪（参赛规则第 4 条）。", "全文");
    }

    const referencesSection = text.slice(referencesIndex);
    const body = text.slice(0, referencesIndex);

    // 抽取参考文献条目号：行首的 [n]。
    const entryNumbers = [...referencesSection.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
    const unique = [...new Set(entryNumbers)].sort((a, b) => a - b);

    if (unique.length === 0) {
      return make("C12", "参考文献在正文有标注", "manual", "参考文献章节未找到 [n] 形式的条目编号，无法自动比对，请人工核对标注。", "参考文献");
    }

    const uncited = unique.filter((number) => !new RegExp(`\\[[^\\]]*\\b${number}\\b[^\\]]*\\]`).test(body));

    if (uncited.length > 0) {
      return make(
        "C12",
        "参考文献在正文有标注",
        "fail",
        `参考文献 ${uncited.map((number) => `[${number}]`).join("、")} 在正文中未找到对应标注。格式规范第七条要求引用须在正文标注。`,
        "参考文献",
      );
    }

    return make("C12", "参考文献在正文有标注", "pass", `${unique.length} 条参考文献均在正文有标注。`, "参考文献");
  },
};

/** C13 AI 声明须存在且位于参考文献之前。 */
const c13: ComplianceRule = {
  id: "C13",
  title: "AI 声明位于参考文献之前",
  needsText: true,
  evaluate: (context) => {
    const text = context.paper.rawText;
    const declarationIndex = findSectionHeading(text, AI_DECLARATION_HEADING);
    const referencesIndex = findSectionHeading(text, REFERENCES_HEADING);

    if (declarationIndex === -1) {
      return make(
        "C13",
        "AI 声明位于参考文献之前",
        "fail",
        "未找到「AI 工具使用声明」章节标题。AI 使用规定第 3 条要求在参考文献之前设该声明，二者择一填写（未使用 / 使用并简述用途）。故意隐瞒 AI 使用将取消评奖资格。",
        "参考文献之前",
      );
    }

    if (referencesIndex === -1) {
      return make("C13", "AI 声明位于参考文献之前", "manual", "找到 AI 声明但未找到参考文献章节标题，无法判断相对位置，请人工确认。", locateByOffset(context.paper, declarationIndex));
    }

    if (declarationIndex > referencesIndex) {
      return make(
        "C13",
        "AI 声明位于参考文献之前",
        "fail",
        "AI 声明位于参考文献之后。2026 版 AI 使用规定第 3 条要求置于参考文献之前；2025 版为之后，网上流传的模板多为旧版，直接套用会错。",
        locateByOffset(context.paper, declarationIndex),
      );
    }

    return make("C13", "AI 声明位于参考文献之前", "pass", "AI 声明位于参考文献之前。", locateByOffset(context.paper, declarationIndex));
  },
};

/** C14 页边距不小于 2.5cm。 */
const c14: ComplianceRule = {
  id: "C14",
  title: "页边距不小于 2.5cm",
  needsText: false,
  evaluate: (context) => {
    // 优先用硬结论：docx 的 sectPr 或 Word COM 的 PageSetup 都是配置值。
    const margins = context.word?.marginsMm ?? context.paper.marginsMm;

    if (margins !== undefined) {
      const violations = Object.entries(margins)
        .filter(([, value]) => value < MIN_MARGIN_MM)
        .map(([side, value]) => `${translateSide(side)} ${value.toFixed(2)}mm`);

      if (violations.length > 0) {
        return make("C14", "页边距不小于 2.5cm", "fail", `${violations.join("、")}，均小于 25mm 下限。格式规范第一条要求上下左右各留至少 2.5cm。`, "页面设置");
      }

      return make(
        "C14",
        "页边距不小于 2.5cm",
        "pass",
        `页边距 上 ${margins.top}mm、下 ${margins.bottom}mm、左 ${margins.left}mm、右 ${margins.right}mm，均不小于 25mm。`,
        "页面设置",
      );
    }

    // 无配置值时只能从渲染内容估算，且只能单向证伪。
    return estimateMarginsFromGeometry(context);
  },
};

/** C15 支撑材料不得含承诺书或编号专用页。 */
const c15: ComplianceRule = {
  id: "C15",
  title: "支撑材料无承诺书与编号页",
  needsText: false,
  evaluate: (context) => {
    if (context.support === undefined) {
      const isRar = context.supportName?.toLowerCase().endsWith(".rar") === true;
      const detail = isRar
        ? "支撑材料为 RAR，本工具不解析 RAR 内部文件，无法检查是否误放承诺书或编号页。建议改用 ZIP 重新打包后复检（官方允许 ZIP），或人工核对。"
        : "未提供可解析的支撑材料，无法检查内部文件。";
      return make("C15", "支撑材料无承诺书与编号页", "unavailable", detail, context.supportName);
    }

    const forbidden = context.support
      .list()
      .filter((name) => [...COMMITMENT_KEYWORDS, ...NUMBER_PAGE_KEYWORDS].some((keyword) => name.includes(keyword)));

    if (forbidden.length > 0) {
      return make(
        "C15",
        "支撑材料无承诺书与编号页",
        "fail",
        `支撑材料内发现疑似承诺书或编号专用页：${forbidden.join("、")}。格式规范第十一条禁止放入。`,
        forbidden[0],
      );
    }

    return make("C15", "支撑材料无承诺书与编号页", "pass", `支撑材料 ${context.support.list().length} 个文件中未发现承诺书或编号专用页。`, context.supportName);
  },
};

export const RULES: ComplianceRule[] = [c01, c02, c03, c04, c05, c06, c07, c08, c09, c10, c11, c12, c13, c14, c15];

export const RULE_IDS: string[] = RULES.map((rule) => rule.id);

/**
 * 从渲染几何估算页边距。
 *
 * 只能单向证伪：文字侵入边界证明页边距不足；文字未侵入不能证明配置值合规，
 * 因为段落缩进可能掩盖过窄的页边距。因此后者返回 manual 而非 pass。
 */
function estimateMarginsFromGeometry(context: ComplianceContext): Finding {
  const pages = context.paper.pages.filter((page) => page.items.length > 0);
  if (pages.length === 0) {
    // 区分两种情形，否则会把人引向错误的排查方向：
    // 有页面但无文字 = 扫描版；连页面都没有 = 解析失败。
    const detail =
      context.paper.pages.length > 0
        ? "页面无可定位文字（疑为扫描版或图像化 PDF），无法从渲染内容估算页边距，且缺少页面设置数据。请改用 docx 或含文本层的 PDF 复检。"
        : "无页面数据且无页面设置数据，无法判断页边距。";
    return make("C14", "页边距不小于 2.5cm", "unavailable", detail, "页面设置");
  }

  const limitPt = MIN_MARGIN_MM * POINTS_PER_MM;
  const intrusions: string[] = [];

  for (const page of pages) {
    const widthPt = page.widthMm * POINTS_PER_MM;
    const heightPt = page.heightMm * POINTS_PER_MM;

    for (const item of page.items) {
      // 页脚与页眉本就位于页边距区域内，不算侵入正文边界。
      const isFooterOrHeader = item.y < heightPt * 0.15 || item.y > heightPt * 0.9;
      if (isFooterOrHeader) continue;

      if (item.x < limitPt - 1) {
        intrusions.push(`第 ${page.number} 页左侧文字距边 ${(item.x / POINTS_PER_MM).toFixed(1)}mm`);
        break;
      }
      if (item.x + item.width > widthPt - limitPt + 1) {
        intrusions.push(`第 ${page.number} 页右侧文字越界`);
        break;
      }
    }
  }

  if (intrusions.length > 0) {
    return make(
      "C14",
      "页边距不小于 2.5cm",
      "fail",
      `${intrusions.slice(0, 3).join("；")}，已侵入 25mm 边界。格式规范第一条。`,
      intrusions[0],
    );
  }

  return make(
    "C14",
    "页边距不小于 2.5cm",
    "manual",
    "渲染内容未侵入 25mm 边界，但无法据此证明配置的页边距达标（段落缩进可能掩盖过窄的页边距）。此为估算结论，建议核对页面设置或改用 docx 复检。",
    "页面设置",
  );
}

function locateAppendix(context: ComplianceContext): string {
  if (context.appendixStartPage !== undefined) return `附录（第 ${context.appendixStartPage} 页起）`;
  const index = context.paper.rawText.search(/附\s*录/);
  return index === -1 ? "附录" : locateByOffset(context.paper, index);
}

/** 把全文字符偏移换算为页码定位，便于人工核查。 */
function locateByOffset(paper: DocumentInspection, offset: number): string {
  if (offset < 0) return "全文";

  let cursor = 0;
  for (const page of paper.pages) {
    // +1 补偿页间拼接的换行符。
    const end = cursor + page.text.length + 1;
    if (offset < end) return `第 ${page.number} 页`;
    cursor = end;
  }
  return "全文";
}

function translateSide(side: string): string {
  return { top: "上", right: "右", bottom: "下", left: "左" }[side] ?? side;
}

function formatSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(2)}MB`;
}

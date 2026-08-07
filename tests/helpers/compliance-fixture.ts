import type { ComplianceContext } from "../../src/compliance/rules.ts";
import type { DocumentInspection, InspectedPage, PositionedText } from "../../src/documents/docx.ts";
import { POINTS_PER_MM } from "../../src/documents/docx.ts";
import { readZip } from "../../src/documents/zip.ts";
import { makeZip } from "./zip-fixture.ts";

/**
 * 合规检查输入构造器。
 *
 * 默认产出一份**完全合规**的论文，各条规则的测试只 patch 自己关心的字段。
 * 这样任一 patch 导致的 fail 必然归因于该字段，而不是夹具本身不合规。
 */

export type CompliancePatch = {
  /** 首页文本。合规默认为摘要页。 */
  firstPage?: string;
  /** 摘要结束页。超过 1 即违反「摘要不超一页」。 */
  abstractEndPage?: number;
  /** 正文起始页。 */
  bodyStartPage?: number;
  /** 附录起始页。正文页数 = 附录起始页 - 正文起始页。 */
  appendixStartPage?: number;
  hasTocField?: boolean;
  /** 首页页脚显示的页码。合规应为 1。 */
  firstFooterNumber?: number;
  /** 页脚水平位置。合规应为 center。 */
  footerAlignment?: "left" | "center" | "right";
  paperSize?: number;
  paperName?: string;
  supportName?: string;
  supportSize?: number;
  /** 附录区文本。 */
  appendixText?: string;
  /** 覆盖全文文本。 */
  rawText?: string;
  marginsMm?: { top: number; right: number; bottom: number; left: number };
  /** 支撑材料内的条目名列表。 */
  supportEntries?: string[];
  hasTextLayer?: boolean;
  pageCount?: number;
  metadata?: Record<string, string | undefined>;
};

const COMPLIANT_BODY = [
  "1 问题重述",
  "本文研究某优化问题。文献[1]给出了基础模型。",
  "2 模型假设",
  "假设一：需求服从正态分布，依据文献[2]的检验结果。",
  "3 模型建立",
  "图 1 系统结构",
  "表 1 参数取值",
  "4 结果分析",
  "图 2 收敛曲线",
  "表 2 灵敏度结果",
  "5 灵敏度分析与模型检验",
  "需求量在 ±15% 范围内波动时最优方案不变。",
].join("\n");

const COMPLIANT_APPENDIX = [
  "附录",
  "附录 A 支撑材料文件列表",
  "code/main.py 主程序",
  "code/sensitivity.py 灵敏度分析",
  "data/input.csv 输入数据",
  "附录 B 源程序",
  "import numpy as np",
  "def solve(demand):",
  "    return np.argmin(demand)",
].join("\n");

const AI_DECLARATION = [
  "AI 工具使用声明",
  "本参赛队在完成本论文的过程中使用了 AI 工具，用途为语言润色与代码调试辅助。",
].join("\n");

const REFERENCES = ["参考文献", "[1] 张某某. 某优化模型研究. 某期刊, 2020.", "[2] 李某某. 某检验方法. 某期刊, 2021."].join("\n");

export function makeComplianceInput(patch: CompliancePatch = {}): ComplianceContext {
  const abstractEndPage = patch.abstractEndPage ?? 1;
  const bodyStartPage = patch.bodyStartPage ?? abstractEndPage + 1;
  const appendixStartPage = patch.appendixStartPage ?? bodyStartPage + 10;
  const totalPages = patch.pageCount ?? appendixStartPage + 3;

  const firstPage = patch.firstPage ?? "摘要\n本文研究某优化问题，建立了整数规划模型。\n关键词：优化 整数规划 灵敏度";

  const rawText =
    patch.rawText ??
    [firstPage, COMPLIANT_BODY, patch.appendixText ?? COMPLIANT_APPENDIX, AI_DECLARATION, REFERENCES].join("\n");

  const pages = buildPages({
    totalPages,
    firstPage,
    rawText,
    abstractEndPage,
    bodyStartPage,
    appendixStartPage,
    firstFooterNumber: patch.firstFooterNumber ?? 1,
    footerAlignment: patch.footerAlignment ?? "center",
    appendixText: patch.appendixText ?? COMPLIANT_APPENDIX,
  });

  const paper: DocumentInspection = {
    kind: "pdf",
    pageCount: totalPages,
    pages,
    metadata: patch.metadata ?? {},
    marginsMm: patch.marginsMm ?? { top: 25.4, right: 25.4, bottom: 25.4, left: 25.4 },
    hasTocField: patch.hasTocField ?? false,
    rawText,
    hasTextLayer: patch.hasTextLayer ?? true,
    pagesWithoutText: [],
  };

  const supportEntries = patch.supportEntries ?? ["code/main.py", "code/sensitivity.py", "data/input.csv"];
  const support = readZip(makeZip(supportEntries.map((name) => ({ name, data: `# ${name}` }))));

  return {
    paper,
    paperName: patch.paperName ?? "参赛论文.pdf",
    paperSize: patch.paperSize ?? 3 * 1024 * 1024,
    support,
    supportName: patch.supportName ?? "支撑材料.zip",
    supportSize: patch.supportSize ?? 2 * 1024 * 1024,
    abstractEndPage,
    bodyStartPage,
    appendixStartPage,
  };
}

function buildPages(options: {
  totalPages: number;
  firstPage: string;
  rawText: string;
  abstractEndPage: number;
  bodyStartPage: number;
  appendixStartPage: number;
  firstFooterNumber: number;
  footerAlignment: "left" | "center" | "right";
  appendixText: string;
}): InspectedPage[] {
  const pages: InspectedPage[] = [];
  const pageWidthPt = 210 * POINTS_PER_MM;

  const footerX = {
    left: 30 * POINTS_PER_MM,
    center: pageWidthPt / 2,
    right: 180 * POINTS_PER_MM,
  }[options.footerAlignment];

  for (let number = 1; number <= options.totalPages; number += 1) {
    const text = pageTextFor(number, options);
    const pageNumber = options.firstFooterNumber + number - 1;

    const items: PositionedText[] = [
      // 正文起点固定在 25.4mm，保证 C14 的 PDF 估算路径默认不失败。
      { text, page: number, x: 25.4 * POINTS_PER_MM, y: 700, width: 400, height: 12 },
      // 页脚固定在 y=50（页面底部），供 C05 判断位置。
      { text: String(pageNumber), page: number, x: footerX, y: 50, width: 10, height: 10 },
    ];

    pages.push({ number, text, items, widthMm: 210, heightMm: 297 });
  }

  return pages;
}

function pageTextFor(
  number: number,
  options: { firstPage: string; abstractEndPage: number; appendixStartPage: number; appendixText: string; rawText: string },
): string {
  if (number <= options.abstractEndPage) return options.firstPage;
  if (number >= options.appendixStartPage) return options.appendixText;
  return COMPLIANT_BODY;
}

/** 构造一份含指定条目的支撑材料压缩包。 */
export function makeSupportArchive(names: string[]): ReturnType<typeof readZip> {
  return readZip(makeZip(names.map((name) => ({ name, data: `# ${name}` }))));
}

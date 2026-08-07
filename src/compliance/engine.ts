import type { ComplianceReport, Finding, FindingStatus } from "../domain/types.ts";
import { RULES, type ComplianceContext } from "./rules.ts";

/**
 * 合规检查引擎。
 *
 * 职责很窄：按序执行规则、处理无文本层的短路、汇总统计。规则本身是纯函数，
 * 引擎不含任何判定逻辑 —— 这样每条规则可独立测试，且赛时改规则不会牵动引擎。
 */

export async function runComplianceCheck(context: ComplianceContext): Promise<ComplianceReport> {
  const findings: Finding[] = [];

  for (const rule of RULES) {
    // 无文本层时，所有依赖文本的规则一律 unavailable。
    // 实测某 11 页官方通知 PDF 为纯扫描件；若按 fail 处理会产生十余条假失败，
    // 把人的注意力从真问题上引开，比不检查更糟。
    if (rule.needsText && !context.paper.hasTextLayer) {
      findings.push({
        id: rule.id,
        status: "unavailable",
        title: rule.title,
        detail: buildNoTextLayerDetail(context),
        location: "全文",
      });
      continue;
    }

    try {
      findings.push(rule.evaluate(context));
    } catch (error) {
      // 单条规则抛错不应让整份报告消失。赛前拿到 14 条结论加 1 条错误，
      // 远好过拿到一个 500。
      findings.push({
        id: rule.id,
        status: "unavailable",
        title: rule.title,
        detail: `规则执行出错，无法判定：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    findings,
    summary: summarize(findings),
  };
}

function buildNoTextLayerDetail(context: ComplianceContext): string {
  const pages = context.paper.pagesWithoutText;
  const scope =
    pages === undefined || pages.length === 0
      ? "全部页面"
      : pages.length === context.paper.pages.length
        ? "全部页面"
        : `第 ${pages.join("、")} 页`;

  return `PDF 无文本层（${scope}无可提取文字），疑为扫描版或图像化文档，全部文本类检查无法执行。请用可复制文字的版本重新导出后复检。`;
}

function summarize(findings: Finding[]): Record<FindingStatus, number> {
  const summary: Record<FindingStatus, number> = { pass: 0, fail: 0, manual: 0, unavailable: 0 };
  for (const finding of findings) summary[finding.status] += 1;
  return summary;
}

/** 判断报告是否允许进入提交环节。manual 不阻断，但必须由人确认过。 */
export function hasBlockingFailure(report: ComplianceReport): boolean {
  return report.summary.fail > 0;
}

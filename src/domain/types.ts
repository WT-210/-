import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * 跨模块稳定类型。此文件被所有子系统引用，改动代价高，只放真正共享的定义。
 *
 * 注意：受 Node 类型擦除限制，本项目禁用 enum。所有枚举语义一律用 as const 联合表达。
 */

export type AppConfig = {
  host: string;
  port: number;
  password: string;
  dataDir: string;
  opencodeUrl: string;
};

export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/**
 * 检查结论四态。语义边界必须严守，否则报告会撒谎：
 * - pass         规则成立，有据可依
 * - fail         规则违反，有据可依
 * - manual       静态检查能力不足，给定位不给结论（如附录代码能否运行）
 * - unavailable  依赖条件缺失导致无法判定（如无 Word 时的 docx 页数）
 *
 * manual 与 unavailable 不可互换：前者是「工具做不到，需要人」，
 * 后者是「环境不具备，补齐环境后可再判」。
 */
export type FindingStatus = "pass" | "fail" | "manual" | "unavailable";

export type Finding = {
  id: string;
  status: FindingStatus;
  title: string;
  detail: string;
  location?: string;
};

export type ComplianceReport = {
  generatedAt: string;
  findings: Finding[];
  summary: Record<FindingStatus, number>;
};

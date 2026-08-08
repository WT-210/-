import { JsonStore } from "../storage/json-store.ts";

export type NetworkLevel = "green" | "red" | "yellow" | "not-network";
export type NetworkDecision = { level: NetworkLevel; domain?: string; reason: string; requiresUser: boolean };
export type NetworkPolicy = { greenDomains: string[]; redDomains: string[] };
export type NetworkPermissionRequest = {
  tool?: string;
  type?: string;
  pattern?: string | string[];
  input?: unknown;
  metadata?: unknown;
};

export type SourceTrace = {
  sessionId: string;
  messageId: string;
  toolId: string;
  url: string;
  level: Exclude<NetworkLevel, "not-network">;
  recordedAt: string;
};

const BUILTIN_GREEN = ["stats.gov.cn", "gov.cn", "cnki.net", "mcm.edu.cn", "opencode.ai"];
const BUILTIN_RED = ["csdn.net", "github.com", "zhihu.com", "xiaohongshu.com", "tieba.baidu.com"];
const NETWORK_NAME = /(web|search|fetch|http|github|exa|browser)/i;
const COVERED_TOOL = /^(webfetch|websearch|exa_|github_|context7_)/i;

export function classifyPermission(request: NetworkPermissionRequest, policy: NetworkPolicy): NetworkDecision {
  const tool = request.tool ?? request.type ?? "";
  if (/^github_/i.test(tool)) return decision("red", "github.com", "GitHub 工具属于竞赛规则明示红区");

  const urls = extractUrls(request);
  if (urls.length > 0) {
    const classified = urls.map((url) => classifyUrl(url, policy));
    const selected = classified.find((item) => item.level === "red") ?? classified.find((item) => item.level === "yellow") ?? classified[0]!;
    return selected;
  }

  if (NETWORK_NAME.test(tool) || (tool === "bash" && containsNetworkCommand(request))) {
    return decision("yellow", undefined, "联网工具执行前没有可判定的结果 URL，需人工确认");
  }
  return decision("not-network", undefined, "未发现联网工具或 URL");
}

export function extractUrls(value: unknown): URL[] {
  const result: URL[] = [];
  const seenUrls = new Set<string>();
  const seenObjects = new WeakSet<object>();

  const visit = (current: unknown): void => {
    if (typeof current === "string") {
      for (const match of current.matchAll(/https?:\/\/[^\s"'<>\])}]+/gi)) {
        const candidate = match[0].replace(/[.,;:!?，。；：！？]+$/u, "");
        try {
          const url = new URL(candidate);
          if (!seenUrls.has(url.href)) {
            seenUrls.add(url.href);
            result.push(url);
          }
        } catch {
          // Ignore malformed URL-like text.
        }
      }
      return;
    }
    if (typeof current !== "object" || current === null || seenObjects.has(current)) return;
    seenObjects.add(current);
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    for (const item of Object.values(current as Record<string, unknown>)) visit(item);
  };

  visit(value);
  return result;
}

export function findUncoveredNetworkTools(toolIds: string[]): string[] {
  return toolIds.filter((tool) => NETWORK_NAME.test(tool) && !COVERED_TOOL.test(tool)).sort();
}

export class SourceTracker {
  private readonly store: JsonStore<SourceTrace[]>;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.store = new JsonStore<SourceTrace[]>(filePath, []);
  }

  async recordSource(trace: SourceTrace): Promise<void> {
    await this.runExclusive(async () => {
      const traces = await this.store.read();
      const key = traceKey(trace);
      if (!traces.some((item) => traceKey(item) === key)) {
        traces.push(trace);
        await this.store.write(traces);
      }
    });
  }

  async list(): Promise<SourceTrace[]> {
    return await this.runExclusive(async () => structuredClone(await this.store.read()));
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
}

function classifyUrl(url: URL, policy: NetworkPolicy): NetworkDecision {
  const domain = url.hostname.toLowerCase();
  const red = [...BUILTIN_RED, ...policy.redDomains].some((item) => matchesDomain(domain, item));
  if (red) return decision("red", domain, `${domain} 属于竞赛规则红区`);
  const green = [...BUILTIN_GREEN, ...policy.greenDomains].some((item) => matchesDomain(domain, item));
  if (green) return decision("green", domain, `${domain} 属于已确认的公开资料绿区`);
  return decision("yellow", domain, `${domain} 未列入绿区或红区，需人工判断`);
}

function decision(level: NetworkLevel, domain: string | undefined, reason: string): NetworkDecision {
  return { level, domain, reason, requiresUser: level === "red" || level === "yellow" };
}

function matchesDomain(actual: string, configured: string): boolean {
  const domain = configured.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return actual === domain || actual.endsWith(`.${domain}`);
}

function containsNetworkCommand(request: NetworkPermissionRequest): boolean {
  const text = JSON.stringify(request.input ?? request.pattern ?? request.metadata ?? "");
  return /\b(curl|wget|invoke-webrequest|iwr)\b/i.test(text);
}

function traceKey(trace: SourceTrace): string {
  return `${trace.sessionId}:${trace.messageId}:${trace.toolId}:${trace.url}`;
}

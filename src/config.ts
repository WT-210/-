import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { AppConfig } from "./domain/types.ts";

const DEFAULT_PORT = 5178;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_OPENCODE_URL = "http://127.0.0.1:4096";

/**
 * 本地配置文件结构。
 *
 * 此文件含黑名单，即身份信息本身，必须在 .gitignore 中，绝不提交。
 */
export type LocalConfig = {
  /** 校名、赛区名、三人姓名及拼音、学号。 */
  identityBlacklist: string[];
  network: {
    /** 绿名单：政府公开数据、官方文档、学术站点。 */
    greenDomains: string[];
    /** 红名单：参赛规则第 5 条明文点名的平台。 */
    redDomains: string[];
  };
};

export const DEFAULT_LOCAL_CONFIG: LocalConfig = {
  identityBlacklist: [],
  network: { greenDomains: [], redDomains: [] },
};

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const password = env.TOOLSTATION_PASSWORD ?? "";
  const isTest = env.NODE_ENV === "test";

  if (password.trim() === "" && !isTest) {
    throw new Error(
      "TOOLSTATION_PASSWORD 未设置。工具站监听局域网地址，必须设置密码后再启动。",
    );
  }

  return {
    host: env.TOOLSTATION_HOST ?? DEFAULT_HOST,
    port: parsePort(env.TOOLSTATION_PORT),
    password,
    dataDir: resolve(env.TOOLSTATION_DATA_DIR ?? "data"),
    opencodeUrl: env.OPENCODE_SERVER_URL ?? DEFAULT_OPENCODE_URL,
  };
}

/**
 * 读取本地配置。
 *
 * 文件缺失或字段异常时返回可用的默认值并给出警告，**不拒绝启动**：赛前最不需要
 * 的就是因为配置格式问题起不来。但黑名单为空必须明确警告 —— 空黑名单会让扫描
 * 结果看起来「没问题」，制造虚假的安全感，而违反格式规范第六条的代价是可能
 * 取消评奖资格。
 */
export async function loadLocalConfig(path: string): Promise<{ config: LocalConfig; warnings: string[] }> {
  const warnings: string[] = [];

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    warnings.push(
      `未找到 ${path}，身份黑名单为空。校名与姓名不会被检出，请复制 config.example.json 为 config.json 并填入校名、赛区名、三人姓名及拼音、学号。`,
    );
    return { config: structuredClone(DEFAULT_LOCAL_CONFIG), warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warnings.push(`${path} 不是合法 JSON，已回退为空配置：${error instanceof Error ? error.message : "解析失败"}`);
    return { config: structuredClone(DEFAULT_LOCAL_CONFIG), warnings };
  }

  const config = normalizeLocalConfig(parsed, warnings);

  if (config.identityBlacklist.length === 0) {
    warnings.push("身份黑名单为空。校名与姓名不会被检出，泄露扫描的覆盖面将严重受限。");
  }
  if (config.network.redDomains.length === 0) {
    warnings.push("红名单为空。参赛规则第 5 条点名的平台不会触发警告，建议至少填入 zhihu.com、csdn.net、github.com、tieba.baidu.com、xiaohongshu.com。");
  }

  return { config, warnings };
}

function normalizeLocalConfig(input: unknown, warnings: string[]): LocalConfig {
  if (typeof input !== "object" || input === null) {
    warnings.push("配置根节点不是对象，已回退为空配置。");
    return structuredClone(DEFAULT_LOCAL_CONFIG);
  }

  const source = input as Record<string, unknown>;
  const network = typeof source.network === "object" && source.network !== null ? (source.network as Record<string, unknown>) : {};

  return {
    identityBlacklist: readStringArray(source.identityBlacklist, "identityBlacklist", warnings),
    network: {
      greenDomains: readStringArray(network.greenDomains, "network.greenDomains", warnings),
      redDomains: readStringArray(network.redDomains, "network.redDomains", warnings),
    },
  };
}

function readStringArray(value: unknown, field: string, warnings: string[]): string[] {
  if (value === undefined) return [];

  if (!Array.isArray(value)) {
    warnings.push(`${field} 应为字符串数组，已忽略。`);
    return [];
  }

  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      warnings.push(`${field} 含非字符串项，已跳过。`);
      continue;
    }
    const trimmed = item.trim();
    if (trimmed !== "") result.push(trimmed);
  }

  return [...new Set(result)];
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`TOOLSTATION_PORT 非法：${raw}`);
  }
  return port;
}

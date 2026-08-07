import { resolve } from "node:path";

import type { AppConfig } from "./domain/types.ts";

const DEFAULT_PORT = 5178;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_OPENCODE_URL = "http://127.0.0.1:4096";

/**
 * 从环境变量装配配置。
 *
 * 密码只从环境变量读取，不落盘、不进 git、不写入日志。测试环境允许缺省，
 * 因为 startServer 会显式传入密码；生产环境缺密码必须拒绝启动 —— 工具站绑
 * 0.0.0.0，无密码等于把全部 AI 会话和论文暴露给同网段任意主机，而赛场机房
 * 是共享网段。
 */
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

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`TOOLSTATION_PORT 非法：${raw}`);
  }
  return port;
}

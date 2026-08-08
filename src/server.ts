import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import { DEFAULT_LOCAL_CONFIG, loadConfig, loadLocalConfig, type LocalConfig } from "./config.ts";
import { registerComplianceRoutes } from "./compliance/routes.ts";
import { createBasicAuth } from "./http/auth.ts";
import { PayloadTooLargeError, readBody } from "./http/body.ts";
import { createRouter, sendError, sendJson } from "./http/router.ts";
import { createStaticHandler } from "./http/static.ts";
import { registerIdentityRoutes } from "./identity/routes.ts";
import { registerMd5Routes } from "./md5/routes.ts";
import { Md5Registry } from "./md5/registry.ts";
import { AiLogStore } from "./opencode/ai-log.ts";
import { OpenCodeGateway } from "./opencode/client.ts";
import { registerOpenCodeRoutes } from "./opencode/routes.ts";
import { findUncoveredNetworkTools, SourceTracker } from "./opencode/network-policy.ts";
import { registerReportRoutes } from "./report/routes.ts";
import { UploadStore } from "./staging/upload-store.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, "..");
const PUBLIC_DIR = join(PROJECT_ROOT, "public");

/** 请求体上限 25MB。论文与支撑材料各限 20MB，留出编码开销。 */
const MAX_BODY_BYTES = 25 * 1024 * 1024;

export type ServerOptions = {
  host: string;
  port: number;
  password: string;
  dataDir: string;
  opencodeUrl?: string;
  /** 本地配置。未提供时从 configPath 读取，读不到则用空配置并给出警告。 */
  localConfig?: LocalConfig;
  configPath?: string;
};

export type RunningServer = {
  url: string;
  port: number;
  /** 启动自检的警告。调用方应显示给用户，尤其是黑名单为空这一条。 */
  warnings: string[];
  close: () => Promise<void>;
};

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const version = await readVersion();
  await mkdir(options.dataDir, { recursive: true });

  const warnings: string[] = [];
  let localConfig: LocalConfig;

  if (options.localConfig !== undefined) {
    localConfig = options.localConfig;
  } else if (options.configPath !== undefined) {
    const loaded = await loadLocalConfig(options.configPath);
    localConfig = loaded.config;
    warnings.push(...loaded.warnings);
  } else {
    localConfig = structuredClone(DEFAULT_LOCAL_CONFIG);
  }

  const authenticate = createBasicAuth(options.password);
  const serveStatic = createStaticHandler(PUBLIC_DIR);
  const router = createRouter();

  // 唯一提交暂存区。重启后必须恢复，否则会丢失已上传文件的引用。
  const uploadStore = new UploadStore(options.dataDir);
  await uploadStore.restore();
  const md5Registry = new Md5Registry(join(options.dataDir, "md5-registry.json"), join(options.dataDir, "submission"));
  await md5Registry.revalidateAll();
  const md5Timer = setInterval(() => {
    void md5Registry.revalidateAll().catch((error: unknown) => console.error("[md5] 复检失败:", error));
  }, 5000);
  md5Timer.unref();
  const openCodeGateway = new OpenCodeGateway(options.opencodeUrl ?? "http://127.0.0.1:4096");
  const aiLog = new AiLogStore(join(options.dataDir, "ai-log.json"), openCodeGateway);
  const sourceTracker = new SourceTracker(join(options.dataDir, "url-trace.json"));
  if (options.opencodeUrl !== undefined) {
    try {
      const uncovered = findUncoveredNetworkTools(await openCodeGateway.listToolIds());
      if (uncovered.length > 0) warnings.push(`红色警告：发现未被权限策略覆盖的联网工具：${uncovered.join("、")}`);
    } catch (error) {
      warnings.push(`红色警告：无法完成 OpenCode 联网工具权限覆盖自检：${error instanceof Error ? error.message : "未知错误"}`);
    }
  }

  router.get("/api/health", (_req, res) => {
    sendJson(res, 200, { ok: true, version });
  });

  // 回显端点仅用于验证体积上限与认证边界，后续任务会以真实端点取代。
  router.post("/api/echo", async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    sendJson(res, 200, { ok: true, bytes: body.length });
  });

  registerComplianceRoutes(router, uploadStore);
  registerIdentityRoutes(router, uploadStore, () => localConfig);
  registerMd5Routes(router, uploadStore, md5Registry);
  const openCodeRoutes = registerOpenCodeRoutes(router, openCodeGateway, aiLog, {
    getPolicy: () => localConfig.network,
    sourceTracker,
  });
  registerReportRoutes(router, aiLog, options.dataDir);

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      // 详情只进服务端日志，响应体不含堆栈。
      console.error("[server] 未捕获的请求错误:", error);
      if (!res.headersSent) sendError(res, 500, "服务器内部错误");
      else res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authenticate(req, res)) return;

    const url = new URL(req.url ?? "/", "http://localhost");
    const matched = router.match(req.method ?? "GET", url.pathname);

    if (matched) {
      try {
        await matched.handler(req, res, { params: matched.params, url });
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendError(res, 413, error.message);
          return;
        }
        throw error;
      }
      return;
    }

    if (req.method === "GET") {
      const result = await serveStatic(url.pathname, res);
      if (result === "served") return;
      if (result === "rejected") {
        sendError(res, 400, "非法路径");
        return;
      }
    }

    sendError(res, 404, "未找到");
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", rejectPromise);
      resolvePromise();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  const displayHost = options.host === "0.0.0.0" ? "127.0.0.1" : options.host;

  return {
    url: `http://${displayHost}:${port}`,
    port,
    warnings,
    close: async () => {
      clearInterval(md5Timer);
      openCodeRoutes.close();
      await new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) => (error ? rejectPromise(error) : resolvePromise()));
        server.closeAllConnections();
      });
    },
  };
}

async function readVersion(): Promise<string> {
  const raw = await readFile(join(PROJECT_ROOT, "package.json"), "utf8");
  return (JSON.parse(raw) as { version: string }).version;
}

/** 直接执行本文件时启动服务；被测试导入时不自动启动。 */
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const config = loadConfig(process.env);
  const running = await startServer({ ...config, configPath: join(PROJECT_ROOT, "config.json") });

  console.log(`工具站已启动：${running.url}`);
  console.log(`opencode 地址：${config.opencodeUrl}`);

  // 警告必须显眼。黑名单为空会让扫描结果看起来「没问题」，制造虚假安全感。
  for (const warning of running.warnings) {
    console.warn(`[警告] ${warning}`);
  }

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n收到 ${signal}，正在关闭…`);
    await running.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

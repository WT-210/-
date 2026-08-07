import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import { loadConfig } from "./config.ts";
import { registerComplianceRoutes } from "./compliance/routes.ts";
import { createBasicAuth } from "./http/auth.ts";
import { PayloadTooLargeError, readBody } from "./http/body.ts";
import { createRouter, sendError, sendJson } from "./http/router.ts";
import { createStaticHandler } from "./http/static.ts";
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
};

export type RunningServer = {
  url: string;
  port: number;
  close: () => Promise<void>;
};

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const version = await readVersion();
  await mkdir(options.dataDir, { recursive: true });

  const authenticate = createBasicAuth(options.password);
  const serveStatic = createStaticHandler(PUBLIC_DIR);
  const router = createRouter();

  // 唯一提交暂存区。重启后必须恢复，否则会丢失已上传文件的引用。
  const uploadStore = new UploadStore(options.dataDir);
  await uploadStore.restore();

  router.get("/api/health", (_req, res) => {
    sendJson(res, 200, { ok: true, version });
  });

  // 回显端点仅用于验证体积上限与认证边界，后续任务会以真实端点取代。
  router.post("/api/echo", async (req, res) => {
    const body = await readBody(req, MAX_BODY_BYTES);
    sendJson(res, 200, { ok: true, bytes: body.length });
  });

  registerComplianceRoutes(router, uploadStore);

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      // 详情只进服务端日志，响应体不含堆栈。
      console.error("[server] 未捕获的请求错误:", error);
      if (!res.headersSent) sendError(res, 500, "服务器内部错误");
      else res.destroy();
    });
  });

  async function handle(req: Parameters<Parameters<typeof createServer>[1]>[0], res: Parameters<Parameters<typeof createServer>[1]>[1]): Promise<void> {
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
    close: async () => {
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
  const running = await startServer(config);

  console.log(`工具站已启动：${running.url}`);
  console.log(`opencode 地址：${config.opencodeUrl}`);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n收到 ${signal}，正在关闭…`);
    await running.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

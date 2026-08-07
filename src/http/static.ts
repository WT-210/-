import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

/**
 * 静态文件服务。
 *
 * 路径穿越防护分两道，两道都必须有：
 *  1. 解码后检查是否含 .. 段。必须先解码 —— %2e%2e 与 ..%2f 解码后才是 ..，
 *     只查原始字符串会被绕过。
 *  2. 解析出绝对路径后，验证它仍在根目录内。这是兜底，防第一道有漏网写法。
 *
 * 只查其一都不够：单靠字符串检查会漏掉未来新增的编码变体，单靠前缀比对会被
 * 符号链接绕过。
 */
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

export type StaticResult = "served" | "not-found" | "rejected";

export function createStaticHandler(rootDir: string) {
  const root = resolve(rootDir);

  return async function serveStatic(pathname: string, res: ServerResponse): Promise<StaticResult> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return "rejected";
    }

    // 第一道：解码后不得出现 .. 段，也不得出现 NUL。
    if (decoded.includes("\0")) return "rejected";
    const segments = decoded.split(/[/\\]/);
    if (segments.some((segment) => segment === "..")) return "rejected";

    const relative = decoded === "/" || decoded === "" ? "index.html" : decoded.replace(/^\/+/, "");
    const target = resolve(join(root, normalize(relative)));

    // 第二道：解析结果必须仍在 root 内。比较时补分隔符，避免 publicX 被当成 public 的子路径。
    if (target !== root && !target.startsWith(root + sep)) return "rejected";

    let size: number;
    try {
      const info = await stat(target);
      if (!info.isFile()) return "not-found";
      size = info.size;
    } catch {
      return "not-found";
    }

    res.writeHead(200, {
      "content-type": MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream",
      "content-length": size,
      "cache-control": "no-store",
    });

    await pipeline(createReadStream(target), res);
    return "served";
  };
}

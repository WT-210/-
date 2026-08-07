import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * HTTP Basic 认证。
 *
 * 用户名固定为 opencode，只校验密码。比较用 timingSafeEqual 而非 ===，避免
 * 通过响应时间逐字节猜测密码；局域网内计时攻击完全可行。
 *
 * 认证失败一律返回相同的 401 与空体，不区分「用户名错」与「密码错」，
 * 也绝不回显收到的凭据。
 */
const USERNAME = "opencode";

export function createBasicAuth(password: string): (req: IncomingMessage, res: ServerResponse) => boolean {
  const expected = Buffer.from(`${USERNAME}:${password}`, "utf8");

  return function authenticate(req: IncomingMessage, res: ServerResponse): boolean {
    if (isAuthorized(req, expected)) return true;

    res.writeHead(401, {
      "www-authenticate": 'Basic realm="CUMCM Gatekeeper", charset="UTF-8"',
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end("需要认证\n");
    return false;
  };
}

function isAuthorized(req: IncomingMessage, expected: Buffer): boolean {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Basic ")) return false;

  let received: Buffer;
  try {
    received = Buffer.from(header.slice(6).trim(), "base64");
  } catch {
    return false;
  }

  // 长度不同直接失败。timingSafeEqual 要求等长入参，且长度本身不是秘密。
  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}

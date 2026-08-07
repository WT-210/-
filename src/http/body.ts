import type { IncomingMessage } from "node:http";

/**
 * 请求体读取，带硬上限。
 *
 * 上限必须在累积过程中检查，不能读完再判 —— 否则恶意或误操作的巨大请求会在
 * 拒绝之前先把内存吃光。声明的 content-length 超限时立即拒绝，省掉整次传输。
 */
export class PayloadTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`请求体超过 ${limit} 字节上限`);
    this.name = "PayloadTooLargeError";
    this.limit = limit;
  }
}

export async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > maxBytes) {
      req.destroy();
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

export async function readJson<T>(req: IncomingMessage, maxBytes: number): Promise<T> {
  const body = await readBody(req, maxBytes);
  if (body.length === 0) throw new Error("请求体为空");
  return JSON.parse(body.toString("utf8")) as T;
}

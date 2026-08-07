import type { IncomingMessage, ServerResponse } from "node:http";

import type { Handler, HttpMethod } from "../domain/types.ts";

/**
 * 精确路径路由。不支持模式匹配以外的花样，也不支持中间件链 —— 赛时需要的是
 * 一眼看懂全部路由表，不是可扩展性。
 *
 * 支持形如 /api/chat/sessions/:id/messages 的单段参数。
 */
type Route = {
  method: HttpMethod;
  segments: string[];
  handler: RouteHandler;
};

export type RouteContext = {
  params: Record<string, string>;
  url: URL;
};

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  context: RouteContext,
) => Promise<void> | void;

export class Router {
  private readonly routes: Route[] = [];

  add(method: HttpMethod, pattern: string, handler: RouteHandler): this {
    this.routes.push({ method, segments: split(pattern), handler });
    return this;
  }

  get(pattern: string, handler: RouteHandler): this {
    return this.add("GET", pattern, handler);
  }

  post(pattern: string, handler: RouteHandler): this {
    return this.add("POST", pattern, handler);
  }

  put(pattern: string, handler: RouteHandler): this {
    return this.add("PUT", pattern, handler);
  }

  /** 匹配成功返回处理器与路径参数；无匹配返回 undefined，由调用方决定回落行为。 */
  match(method: string, pathname: string): { handler: RouteHandler; params: Record<string, string> } | undefined {
    const actual = split(pathname);

    for (const route of this.routes) {
      if (route.method !== method) continue;
      if (route.segments.length !== actual.length) continue;

      const params: Record<string, string> = {};
      let matched = true;

      for (let index = 0; index < route.segments.length; index += 1) {
        const expected = route.segments[index]!;
        const received = actual[index]!;

        if (expected.startsWith(":")) {
          params[expected.slice(1)] = decodeURIComponent(received);
          continue;
        }
        if (expected !== received) {
          matched = false;
          break;
        }
      }

      if (matched) return { handler: route.handler, params };
    }

    return undefined;
  }
}

export function createRouter(): Router {
  return new Router();
}

function split(pathname: string): string[] {
  return pathname.split("/").filter((segment) => segment.length > 0);
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

/**
 * 错误响应。绝不把异常堆栈或内部路径发给浏览器 —— 局域网内任意主机都能触发
 * 错误路径，堆栈会泄露宿主机目录结构。详情只进服务端控制台。
 */
export function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { ok: false, error: message });
}

export type { Handler };

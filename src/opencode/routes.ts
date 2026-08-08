import type { Event } from "@opencode-ai/sdk";
import type { IncomingMessage } from "node:http";

import { readBody } from "../http/body.ts";
import { sendError, sendJson, type Router } from "../http/router.ts";
import type { AiLogStore } from "./ai-log.ts";
import type { OpenCodeGateway } from "./client.ts";
import { EventBuffer, serveEventStream } from "./events.ts";
import {
  classifyPermission,
  extractUrls,
  type NetworkDecision,
  type NetworkPolicy,
  type SourceTracker,
} from "./network-policy.ts";

const MAX_JSON_BYTES = 1024 * 1024;

export function registerOpenCodeRoutes(
  router: Router,
  gateway: OpenCodeGateway,
  aiLog: AiLogStore,
  options?: { getPolicy: () => NetworkPolicy; sourceTracker: SourceTracker },
): { close(): void } {
  const events = new EventBuffer();
  const pendingPermissions = new Map<string, NetworkDecision>();
  let gatewayUnsubscribe: (() => void) | undefined;

  const ensureGatewaySubscription = (): void => {
    if (gatewayUnsubscribe !== undefined) return;
    gatewayUnsubscribe = gateway.subscribe((event) => {
      events.publish(event);
      void handleNetworkEvent(event, gateway, aiLog, events, pendingPermissions, options).catch((error: unknown) => {
        console.error("[network] 权限或来源事件处理失败:", error);
      });
      const sessionId = eventSessionId(event);
      if (sessionId !== undefined) void aiLog.ingest(sessionId).catch((error: unknown) => console.error("[ai-log] 日志摄取失败:", error));
    });
  };

  router.get("/api/chat/models", async (_req, res) => {
    sendJson(res, 200, { ok: true, models: await gateway.listModels() });
  });

  router.get("/api/chat/sessions", async (_req, res) => {
    sendJson(res, 200, { ok: true, sessions: await gateway.listSessions() });
  });

  router.post("/api/chat/sessions", async (req, res) => {
    const body = await readJson(req);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    if (title === "") return sendError(res, 400, "缺少会话标题");
    sendJson(res, 201, { ok: true, session: await gateway.createSession(title) });
  });

  router.get("/api/chat/sessions/:id/messages", async (_req, res, context) => {
    const messages = await gateway.messages(context.params.id!);
    await aiLog.ingest(context.params.id!);
    sendJson(res, 200, { ok: true, messages });
  });

  router.post("/api/chat/sessions/:id/messages", async (req, res, context) => {
    const body = await readJson(req);
    const text = stringField(body, "text");
    const providerID = stringField(body, "providerID");
    const modelID = stringField(body, "modelID");
    if (text === "" || providerID === "" || modelID === "") return sendError(res, 400, "text、providerID 与 modelID 均为必填");
    const stage = stringField(body, "stage");
    if (stage !== "") aiLog.setStage(context.params.id!, stage);
    ensureGatewaySubscription();
    await gateway.prompt(context.params.id!, { text, providerID, modelID, agent: optionalString(body, "agent") });
    sendJson(res, 202, { ok: true });
  });

  router.post("/api/chat/sessions/:id/commands/:command", async (req, res, context) => {
    const body = await readJson(req);
    const stage = stringField(body, "stage");
    if (stage !== "") aiLog.setStage(context.params.id!, stage);
    ensureGatewaySubscription();
    await gateway.command(context.params.id!, context.params.command!, stringField(body, "arguments"), optionalString(body, "agent"), optionalString(body, "model"));
    sendJson(res, 202, { ok: true });
  });

  router.post("/api/chat/sessions/:id/abort", async (_req, res, context) => {
    await gateway.abort(context.params.id!);
    sendJson(res, 200, { ok: true });
  });

  router.get("/api/chat/events", (req, res) => {
    ensureGatewaySubscription();
    serveEventStream(req, res, events);
  });

  router.post("/api/chat/permissions/:id", async (req, res, context) => {
    const body = await readJson(req);
    const sessionId = stringField(body, "sessionId");
    const response = body?.response;
    if (sessionId === "" || (response !== "once" && response !== "reject")) {
      return sendError(res, 400, "sessionId 与合法 response 均为必填");
    }
    if (!pendingPermissions.has(context.params.id!)) return sendError(res, 409, "权限请求已处理或不存在");
    await gateway.answerPermission(sessionId, context.params.id!, response);
    await aiLog.recordPermission({ permissionId: context.params.id!, sessionId, response, decidedAt: new Date().toISOString() });
    pendingPermissions.delete(context.params.id!);
    sendJson(res, 200, { ok: true });
  });

  return {
    close: () => {
      gatewayUnsubscribe?.();
      gateway.close();
    },
  };
}

async function handleNetworkEvent(
  event: Event,
  gateway: OpenCodeGateway,
  aiLog: AiLogStore,
  events: EventBuffer,
  pendingPermissions: Map<string, NetworkDecision>,
  options: { getPolicy: () => NetworkPolicy; sourceTracker: SourceTracker } | undefined,
): Promise<void> {
  if (options === undefined) return;

  if (event.type === "permission.updated") {
    const permission = event.properties;
    const decision = classifyPermission(
      { tool: permission.type, type: permission.type, pattern: permission.pattern, metadata: permission.metadata },
      options.getPolicy(),
    );
    if (decision.level === "green") {
      await gateway.answerPermission(permission.sessionID, permission.id, "once");
      await aiLog.recordPermission({ permissionId: permission.id, sessionId: permission.sessionID, response: "once", decidedAt: new Date().toISOString() });
    } else if (decision.requiresUser) {
      pendingPermissions.set(permission.id, decision);
      events.publish({ type: "network.permission", properties: { permission, decision } });
    }
  }

  if (event.type !== "message.part.updated" || event.properties.part.type !== "tool") return;
  const part = event.properties.part;
  if (part.state.status !== "completed") return;
  for (const url of extractUrls(part.state.output)) {
    const decision = classifyPermission({ tool: part.tool, input: { url: url.href } }, options.getPolicy());
    if (decision.level === "not-network") continue;
    const trace = {
      sessionId: part.sessionID,
      messageId: part.messageID,
      toolId: part.id,
      url: url.href,
      level: decision.level,
      recordedAt: new Date().toISOString(),
    } as const;
    await options.sourceTracker.recordSource(trace);
    if (decision.level === "red") events.publish({ type: "network.source-warning", properties: trace });
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function stringField(body: Record<string, unknown> | undefined, field: string): string {
  return typeof body?.[field] === "string" ? body[field].trim() : "";
}

function optionalString(body: Record<string, unknown> | undefined, field: string): string | undefined {
  const value = stringField(body, field);
  return value === "" ? undefined : value;
}

function eventSessionId(event: Event): string | undefined {
  const properties = event.properties as Record<string, unknown>;
  if (typeof properties.sessionID === "string") return properties.sessionID;
  if (typeof properties.sessionId === "string") return properties.sessionId;
  if (typeof properties.info === "object" && properties.info !== null) {
    const info = properties.info as Record<string, unknown>;
    if (typeof info.sessionID === "string") return info.sessionID;
  }
  if (typeof properties.part === "object" && properties.part !== null) {
    const part = properties.part as Record<string, unknown>;
    if (typeof part.sessionID === "string") return part.sessionID;
  }
  return undefined;
}

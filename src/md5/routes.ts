import type { IncomingMessage, ServerResponse } from "node:http";

import { readBody } from "../http/body.ts";
import { sendError, sendJson, type Router } from "../http/router.ts";
import type { UploadStore } from "../staging/upload-store.ts";
import { getDeadlineState, type Md5Record, Md5Registry } from "./registry.ts";

const MAX_JSON_BYTES = 1024 * 1024;

export function registerMd5Routes(router: Router, uploadStore: UploadStore, registry: Md5Registry): void {
  router.post("/api/md5/register", async (req, res) => {
    const body = await readJson(req);
    if (body === undefined) {
      sendError(res, 400, "请求体必须是合法 JSON");
      return;
    }

    const id = typeof body.id === "string" ? body.id : "";
    const actor = typeof body.actor === "string" ? body.actor : "";
    const staged = uploadStore.find(id);
    if (staged === undefined) {
      sendError(res, 400, "无效的暂存文件 ID");
      return;
    }

    try {
      const record = await registry.register(staged.path, actor);
      sendJson(res, 201, { ok: true, record: describeRecord(record, staged) });
    } catch (error) {
      sendError(res, 400, error instanceof Error ? error.message : "MD5 登记失败");
    }
  });

  router.get("/api/md5", async (_req, res) => {
    const records = await registry.revalidateAll();
    sendJson(res, 200, { ok: true, records: records.map((record) => describeRecord(record, findStagedByPath(uploadStore, record.path))) });
  });

  router.post("/api/md5/revalidate", async (_req, res) => {
    const records = await registry.revalidateAll();
    sendJson(res, 200, { ok: true, records: records.map((record) => describeRecord(record, findStagedByPath(uploadStore, record.path))) });
  });

  router.get("/api/ready", async (_req, res) => {
    const records = await registry.revalidateAll();
    const reasons: string[] = [];
    for (const kind of ["paper", "support"] as const) {
      const staged = uploadStore.get(kind);
      if (staged === undefined) {
        reasons.push(`${kind}_missing`);
        continue;
      }
      const record = records.find((item) => item.path === staged.path);
      if (record === undefined) reasons.push("md5_missing");
      else if (!record.valid) reasons.push("md5_invalid");
    }
    sendJson(res, 200, reasons.length === 0 ? { ready: true } : { ready: false, reasons: [...new Set(reasons)] });
  });

  router.get("/api/deadlines", (_req, res) => {
    sendJson(res, 200, getDeadlineState());
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const body = await readBody(req, MAX_JSON_BYTES);
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function describeRecord(record: Md5Record, staged: ReturnType<UploadStore["find"]>): Record<string, unknown> {
  return {
    id: staged?.id,
    kind: staged?.kind,
    filename: staged?.filename,
    actor: record.actor,
    md5: record.md5,
    size: record.size,
    registeredAt: record.registeredAt,
    valid: record.valid,
    ...(record.invalidReason === undefined ? {} : { invalidReason: record.invalidReason }),
  };
}

function findStagedByPath(uploadStore: UploadStore, path: string): ReturnType<UploadStore["find"]> {
  return uploadStore.list().find((staged) => staged.path === path);
}

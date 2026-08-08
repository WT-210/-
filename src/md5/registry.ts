import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import { JsonStore } from "../storage/json-store.ts";

export type Md5Record = {
  path: string;
  actor: string;
  md5: string;
  size: number;
  mtimeMs: number;
  registeredAt: string;
  valid: boolean;
  invalidReason?: "file_changed" | "file_missing";
};

export type DeadlinePhase = "md5-window" | "file-window" | "closed";

export type DeadlineState = {
  now: string;
  md5Deadline: string;
  fileDeadline: string;
  phase: DeadlinePhase;
};

export const MD5_DEADLINE = "2026-09-13T20:00:00+08:00";
export const FILE_DEADLINE = "2026-09-14T14:00:00+08:00";

export class Md5Registry {
  private readonly store: JsonStore<Md5Record[]>;
  private readonly submissionDirectory: string;
  private recordsValue: Md5Record[] | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string, submissionDirectory: string) {
    this.store = new JsonStore<Md5Record[]>(filePath, []);
    this.submissionDirectory = resolve(submissionDirectory);
  }

  async register(filePath: string, actor: string): Promise<Md5Record> {
    return await this.runExclusive(() => this.registerNow(filePath, actor));
  }

  async revalidateAll(): Promise<Md5Record[]> {
    return await this.runExclusive(() => this.revalidateAllNow());
  }

  async list(): Promise<Md5Record[]> {
    return await this.runExclusive(async () => {
      const records = await this.load();
      return records.map((record) => ({ ...record }));
    });
  }

  private async registerNow(filePath: string, actor: string): Promise<Md5Record> {
    const normalizedActor = actor.trim();
    if (normalizedActor === "") throw new Error("缺少登记人");

    const normalizedPath = this.assertSubmissionPath(filePath);
    const info = await stat(normalizedPath);
    const digest = await md5(normalizedPath);
    const record: Md5Record = {
      path: normalizedPath,
      actor: normalizedActor,
      md5: digest,
      size: info.size,
      mtimeMs: info.mtimeMs,
      registeredAt: new Date().toISOString(),
      valid: true,
    };

    const records = await this.load();
    const retained = records.filter((item) => item.path !== normalizedPath);
    retained.push(record);
    this.recordsValue = retained;
    await this.store.write(retained);
    return record;
  }

  private async revalidateAllNow(): Promise<Md5Record[]> {
    const records = await this.load();
    let changed = false;

    for (const record of records) {
      if (!record.valid) continue;

      try {
        const info = await stat(this.assertSubmissionPath(record.path));
        const digest = await md5(record.path);
        if (info.size !== record.size || digest !== record.md5) {
          record.valid = false;
          record.invalidReason = "file_changed";
          changed = true;
        }
      } catch (error) {
        if (isMissing(error)) {
          record.valid = false;
          record.invalidReason = "file_missing";
          changed = true;
          continue;
        }
        throw error;
      }
    }

    if (changed) await this.store.write(records);
    return records.map((record) => ({ ...record }));
  }

  private async load(): Promise<Md5Record[]> {
    if (this.recordsValue === undefined) this.recordsValue = await this.store.read();
    return this.recordsValue;
  }

  private assertSubmissionPath(filePath: string): string {
    const normalized = resolve(filePath);
    const remainder = relative(this.submissionDirectory, normalized);
    if (remainder === "" || remainder.startsWith("..") || isAbsolute(remainder)) {
      throw new Error("MD5 登记文件必须位于 data/submission 目录内");
    }
    return normalized;
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function getDeadlineState(now: Date = new Date()): DeadlineState {
  const md5Deadline = new Date(MD5_DEADLINE);
  const fileDeadline = new Date(FILE_DEADLINE);
  const phase: DeadlinePhase = now.getTime() < md5Deadline.getTime() ? "md5-window" : now.getTime() < fileDeadline.getTime() ? "file-window" : "closed";

  return {
    now: now.toISOString(),
    md5Deadline: MD5_DEADLINE,
    fileDeadline: FILE_DEADLINE,
    phase,
  };
}

async function md5(filePath: string): Promise<string> {
  return createHash("md5").update(await readFile(filePath)).digest("hex");
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

import type { Message, Part, ToolPart } from "@opencode-ai/sdk";

import { JsonStore } from "../storage/json-store.ts";
import type { OpenCodeGateway } from "./client.ts";

export type AiLogEntry = {
  id: string;
  sessionId: string;
  messageId: string;
  partId: string;
  role: "user" | "assistant";
  providerID: string;
  modelID: string;
  timestamp: string;
  stage?: string;
  text?: string;
  toolCall?: { callID: string; tool: string; input: Record<string, unknown> };
  toolResult?: string;
  rawMessage: Message;
  rawPart: Part;
};

export type PermissionDecisionLog = {
  permissionId: string;
  sessionId: string;
  response: "once" | "always" | "reject";
  decidedAt: string;
};

type AiLogData = {
  entries: AiLogEntry[];
  permissionDecisions: PermissionDecisionLog[];
};

export class AiLogStore {
  private readonly store: JsonStore<AiLogData>;
  private readonly gateway: OpenCodeGateway;
  private readonly stages = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string, gateway: OpenCodeGateway) {
    this.store = new JsonStore<AiLogData>(filePath, { entries: [], permissionDecisions: [] });
    this.gateway = gateway;
  }

  setStage(sessionId: string, stage: string): void {
    const normalized = stage.trim();
    if (normalized !== "") this.stages.set(sessionId, normalized);
  }

  async ingest(sessionId: string): Promise<void> {
    await this.runExclusive(async () => {
      const messages = await this.gateway.messages(sessionId);
      const data = await this.store.read();
      const existing = new Map(data.entries.map((entry) => [entry.id, entry]));

      for (const message of messages) {
        for (const part of message.parts) {
          const entry = normalize(message.info, part, this.stages.get(sessionId));
          const previous = existing.get(entry.id);
          existing.set(entry.id, previous === undefined ? entry : { ...entry, stage: entry.stage ?? previous.stage });
        }
      }

      data.entries = [...existing.values()];
      await this.store.write(data);
    });
  }

  async recordPermission(decision: PermissionDecisionLog): Promise<void> {
    await this.runExclusive(async () => {
      const data = await this.store.read();
      const index = data.permissionDecisions.findIndex((item) => item.permissionId === decision.permissionId);
      if (index === -1) data.permissionDecisions.push(decision);
      else data.permissionDecisions[index] = decision;
      await this.store.write(data);
    });
  }

  async list(): Promise<AiLogEntry[]> {
    return await this.runExclusive(async () => (await this.store.read()).entries.map((entry) => structuredClone(entry)));
  }

  async listPermissionDecisions(): Promise<PermissionDecisionLog[]> {
    return await this.runExclusive(async () => structuredClone((await this.store.read()).permissionDecisions));
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
}

function normalize(message: Message, part: Part, stage: string | undefined): AiLogEntry {
  const model = message.role === "user"
    ? message.model
    : { providerID: message.providerID, modelID: message.modelID };
  const entry: AiLogEntry = {
    id: `${message.id}:${part.id}`,
    sessionId: message.sessionID,
    messageId: message.id,
    partId: part.id,
    role: message.role,
    providerID: model.providerID,
    modelID: model.modelID,
    timestamp: new Date(message.time.created).toISOString(),
    stage,
    rawMessage: structuredClone(message),
    rawPart: structuredClone(part),
  };

  if (part.type === "text") entry.text = part.text;
  if (part.type === "tool") addToolFields(entry, part);
  return entry;
}

function addToolFields(entry: AiLogEntry, part: ToolPart): void {
  entry.toolCall = { callID: part.callID, tool: part.tool, input: structuredClone(part.state.input) };
  if (part.state.status === "completed") entry.toolResult = part.state.output;
  if (part.state.status === "error") entry.toolResult = part.state.error;
}

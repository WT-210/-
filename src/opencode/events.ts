import type { IncomingMessage, ServerResponse } from "node:http";
import type { Event } from "@opencode-ai/sdk";
import type { NetworkDecision, SourceTrace } from "./network-policy.ts";

export type AppEvent = Event | {
  type: "network.permission";
  properties: { permission: unknown; decision: NetworkDecision };
} | {
  type: "network.source-warning";
  properties: SourceTrace;
};
export type BufferedEvent = { id: string; event: AppEvent };
type EventListener = (event: BufferedEvent) => void;

export class EventBuffer {
  private readonly limit: number;
  private readonly history: BufferedEvent[] = [];
  private readonly listeners = new Set<EventListener>();
  private sequence = 0;

  constructor(limit = 200) {
    this.limit = limit;
  }

  publish(event: AppEvent): BufferedEvent {
    this.sequence += 1;
    const buffered = { id: String(this.sequence), event };
    this.history.push(buffered);
    if (this.history.length > this.limit) this.history.shift();
    for (const listener of this.listeners) listener(buffered);
    return buffered;
  }

  since(lastId?: string): { missed: boolean; events: BufferedEvent[] } {
    if (lastId === undefined || lastId === "") return { missed: false, events: [...this.history] };
    const index = this.history.findIndex((event) => event.id === lastId);
    if (index === -1) return { missed: this.history.length > 0, events: [] };
    return { missed: false, events: this.history.slice(index + 1) };
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export function serveEventStream(req: IncomingMessage, res: ServerResponse, buffer: EventBuffer): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
  res.write(": connected\n\n");

  const rawLastId = req.headers["last-event-id"];
  const lastId = Array.isArray(rawLastId) ? rawLastId[0] : rawLastId;
  const replay = buffer.since(lastId);
  if (replay.missed) {
    res.write(`event: resync\ndata: ${JSON.stringify({ reason: "history_missed" })}\n\n`);
  } else {
    for (const event of replay.events) writeEvent(res, event);
  }

  const unsubscribe = buffer.subscribe((event) => writeEvent(res, event));
  req.once("close", unsubscribe);
}

function writeEvent(res: ServerResponse, event: BufferedEvent): void {
  res.write(serializeBufferedEvent(event));
}

export function serializeBufferedEvent(event: BufferedEvent): string {
  const eventName = event.event.type.startsWith("network.") ? event.event.type : "opencode";
  return `id: ${event.id}\nevent: ${eventName}\ndata: ${JSON.stringify(event.event)}\n\n`;
}

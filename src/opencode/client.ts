import {
  createOpencodeClient,
  type Event,
  type Part,
  type Session,
  type Message,
} from "@opencode-ai/sdk";

export type SessionRef = Pick<Session, "id" | "title" | "time">;

export type ModelRef = {
  providerID: string;
  modelID: string;
  name: string;
};

export type PromptRequest = {
  text: string;
  providerID: string;
  modelID: string;
  agent?: string;
};

export type MessageWithParts = { info: Message; parts: Part[] };
export type GatewayListener = (event: Event) => void;

export class OpenCodeGateway {
  private readonly client;
  private readonly listeners = new Set<GatewayListener>();
  private readonly eventAbort = new AbortController();
  private eventLoopStarted = false;

  constructor(baseUrl: string) {
    this.client = createOpencodeClient({ baseUrl, throwOnError: true });
  }

  async listModels(): Promise<ModelRef[]> {
    const response = await this.client.config.providers({ throwOnError: true });
    return response.data.providers.flatMap((provider) =>
      Object.values(provider.models).map((model) => ({
        providerID: provider.id,
        modelID: model.id,
        name: model.name,
      })),
    );
  }

  async listToolIds(): Promise<string[]> {
    const response = await this.client.tool.ids({ throwOnError: true });
    return response.data;
  }

  async listSessions(): Promise<SessionRef[]> {
    const response = await this.client.session.list({ throwOnError: true });
    return response.data.map(({ id, title, time }) => ({ id, title, time }));
  }

  async createSession(title: string): Promise<SessionRef> {
    const response = await this.client.session.create({ body: { title }, throwOnError: true });
    const session = response.data;
    return { id: session.id, title: session.title, time: session.time };
  }

  async messages(sessionId: string): Promise<MessageWithParts[]> {
    const response = await this.client.session.messages({ path: { id: sessionId }, throwOnError: true });
    return response.data;
  }

  async prompt(sessionId: string, request: PromptRequest): Promise<void> {
    await this.client.session.promptAsync({
      path: { id: sessionId },
      body: {
        model: { providerID: request.providerID, modelID: request.modelID },
        agent: request.agent,
        parts: [{ type: "text", text: request.text }],
      },
      throwOnError: true,
    });
  }

  async command(sessionId: string, command: string, args = "", agent?: string, model?: string): Promise<void> {
    await this.client.session.command({ path: { id: sessionId }, body: { command, arguments: args, agent, model }, throwOnError: true });
  }

  async abort(sessionId: string): Promise<void> {
    await this.client.session.abort({ path: { id: sessionId }, throwOnError: true });
  }

  async answerPermission(sessionId: string, permissionId: string, response: "once" | "always" | "reject"): Promise<void> {
    await this.client.postSessionIdPermissionsPermissionId({
      path: { id: sessionId, permissionID: permissionId },
      body: { response },
      throwOnError: true,
    });
  }

  subscribe(listener: GatewayListener): () => void {
    this.listeners.add(listener);
    this.startEventLoop();
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.eventAbort.abort();
    this.listeners.clear();
  }

  private startEventLoop(): void {
    if (this.eventLoopStarted) return;
    this.eventLoopStarted = true;
    void this.consumeEvents();
  }

  private async consumeEvents(): Promise<void> {
    try {
      const result = await this.client.event.subscribe({ signal: this.eventAbort.signal });
      for await (const event of result.stream) {
        for (const listener of this.listeners) listener(event);
      }
    } catch (error) {
      if (!this.eventAbort.signal.aborted) console.error("[opencode] 事件流中断:", error);
    }
  }
}

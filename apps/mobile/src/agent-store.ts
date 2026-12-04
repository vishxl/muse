import { API_URL, type MuseApi } from "./api";
import type { Page, Thread, ThreadListClient } from "./seams";

/** One saved conversation message — the AG-UI message shape the server folds to. */
export interface Message {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "developer";
  content?: string;
  name?: string;
  toolCalls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  toolCallId?: string;
}

/** One AG-UI protocol event as the server streams it. */
export type AgentEvent =
  | { type: "RUN_STARTED"; threadId: string; runId: string }
  | { type: "TEXT_MESSAGE_START"; messageId: string; role: string }
  | { type: "TEXT_MESSAGE_CONTENT"; messageId: string; delta: string }
  | { type: "TEXT_MESSAGE_END"; messageId: string }
  | { type: "TEXT_MESSAGE_CHUNK"; messageId: string; role?: string; delta: string }
  | { type: "TOOL_CALL_START"; toolCallId: string; toolCallName: string; parentMessageId?: string }
  | { type: "TOOL_CALL_ARGS"; toolCallId: string; delta: string }
  | { type: "TOOL_CALL_END"; toolCallId: string }
  | {
      type: "TOOL_CALL_RESULT";
      messageId: string;
      toolCallId: string;
      role?: string;
      content: string;
    }
  | { type: "RUN_FINISHED"; threadId: string; runId: string }
  | { type: "RUN_ERROR"; message: string; code?: string };

export type AgentListener = {
  onMessagesChanged?: (p: { messages: Message[] }) => void;
  onRunError?: (p: { message: string; code?: string }) => void;
};

/**
 * Fold streamed AG-UI events into the message list, the same reduction the
 * server's thread store applies to the saved log. Chunks append to their
 * messageId; tool calls attach to their parent assistant message.
 */
export function applyEvent(messages: Message[], event: AgentEvent): Message[] {
  switch (event.type) {
    case "TEXT_MESSAGE_START":
    case "TEXT_MESSAGE_CHUNK": {
      const messageId = event.messageId;
      const existing = messages.find((m) => m.id === messageId);
      if (existing) {
        if ("delta" in event && event.delta) {
          return messages.map((m) =>
            m.id === messageId ? { ...m, content: (m.content ?? "") + event.delta } : m,
          );
        }
        return messages;
      }
      const role = ("role" in event ? event.role : undefined) === "user" ? "user" : "assistant";
      return [...messages, { id: messageId, role, content: "delta" in event ? event.delta : "" }];
    }
    case "TEXT_MESSAGE_CONTENT": {
      const messageId = event.messageId;
      const existing = messages.find((m) => m.id === messageId);
      if (existing)
        return messages.map((m) =>
          m.id === messageId ? { ...m, content: (m.content ?? "") + event.delta } : m,
        );
      return [...messages, { id: messageId, role: "assistant", content: event.delta }];
    }
    case "TOOL_CALL_START": {
      const parentId = event.parentMessageId;
      const toolCall = {
        id: event.toolCallId,
        type: "function" as const,
        function: { name: event.toolCallName, arguments: "" },
      };
      if (parentId) {
        const parent = messages.find((m) => m.id === parentId);
        if (parent)
          return messages.map((m) =>
            m.id === parentId ? { ...m, toolCalls: [...(m.toolCalls ?? []), toolCall] } : m,
          );
        return [...messages, { id: parentId, role: "assistant", toolCalls: [toolCall] }];
      }
      // No parent: attach to the last assistant message, else a fresh one.
      const last = messages.at(-1);
      if (last?.role === "assistant")
        return messages.map((m, i) =>
          i === messages.length - 1 ? { ...m, toolCalls: [...(m.toolCalls ?? []), toolCall] } : m,
        );
      return [
        ...messages,
        { id: `call-${event.toolCallId}`, role: "assistant", toolCalls: [toolCall] },
      ];
    }
    case "TOOL_CALL_ARGS": {
      return messages.map((m) => {
        if (!m.toolCalls?.some((tc) => tc.id === event.toolCallId)) return m;
        return {
          ...m,
          toolCalls: m.toolCalls.map((tc) =>
            tc.id === event.toolCallId
              ? {
                  ...tc,
                  function: { ...tc.function, arguments: tc.function.arguments + event.delta },
                }
              : tc,
          ),
        };
      });
    }
    case "TOOL_CALL_RESULT": {
      const tool: Message = {
        id: event.messageId,
        role: "tool",
        toolCallId: event.toolCallId,
        content: event.content,
      };
      return [...messages, tool];
    }
    default:
      return messages;
  }
}

/**
 * One conversation's client state: the message list, run lifecycle, and the
 * SSE transport calls. The local AG-UI agent client for OpenMuse.
 */
export class ConversationAgent {
  private listeners = new Set<AgentListener>();
  private controller: AbortController | undefined;

  messages: Message[] = [];
  isRunning = false;
  /** Bumped on every change so React can subscribe via useSyncExternalStore. */
  version = 0;

  constructor(
    private readonly api: MuseApi,
    readonly threadId: string,
  ) {}

  subscribe(listener: AgentListener): { unsubscribe: () => void } {
    this.listeners.add(listener);
    return { unsubscribe: () => this.listeners.delete(listener) };
  }

  private emit() {
    this.version++;
    for (const listener of this.listeners)
      listener.onMessagesChanged?.({ messages: [...this.messages] });
  }

  private fail(error: unknown, code?: string) {
    const message = error instanceof Error ? error.message : String(error);
    for (const listener of this.listeners) listener.onRunError?.({ message, code });
    return message;
  }

  setMessages(messages: Message[]) {
    this.messages = [...messages];
    this.emit();
  }

  addMessage(message: Message) {
    this.messages = [...this.messages, message];
    this.emit();
  }

  /** Reads the SSE event stream and folds it into `messages`. */
  private async consume(stream: Response): Promise<void> {
    if (!stream.body) throw new Error("The server closed the connection without events");
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let runError: { message: string; code?: string } | undefined;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        let event: AgentEvent;
        try {
          event = JSON.parse(line.slice(6));
        } catch {
          continue;
        }
        if (event.type === "RUN_ERROR") {
          runError = { message: event.message, code: event.code };
          continue;
        }
        if (event.type === "RUN_STARTED" || event.type === "RUN_FINISHED") continue;
        this.messages = applyEvent(this.messages, event);
        this.emit();
      }
    }
    this.isRunning = false;
    this.emit();
    if (runError) throw new Error(this.fail(runError.message, runError.code));
  }

  /** Runs one turn: posts the message list to the run route and folds the stream. */
  async run(): Promise<void> {
    if (this.isRunning) throw new Error("The conversation is already running.");
    this.isRunning = true;
    this.emit();
    this.controller = new AbortController();
    try {
      const response = await fetch(`${API_URL}/api/agent/run`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.api.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ threadId: this.threadId, messages: this.messages }),
        signal: this.controller.signal,
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        const code = response.status === 409 ? "agent_thread_locked" : undefined;
        throw new Error(this.fail(payload.error ?? `Run failed (${response.status})`, code));
      }
      await this.consume(response);
    } catch (error) {
      this.isRunning = false;
      this.emit();
      if ((error as Error).name === "AbortError") return; // Stop: the caller knows.
      throw error;
    } finally {
      this.controller = undefined;
    }
  }

  /** Replays the thread's saved events (a reopened conversation's history). */
  async connect(): Promise<void> {
    this.isRunning = true;
    this.emit();
    try {
      const response = await fetch(`${API_URL}/api/agent/connect`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.api.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ threadId: this.threadId }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Replay failed (${response.status})`);
      }
      await this.consume(response);
    } finally {
      this.isRunning = false;
      this.emit();
    }
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    try {
      await this.api.request(`/api/agent/stop/${this.threadId}`, {});
    } catch {
      // The run route also aborts when the SSE reader closes; stop is best-effort.
    }
    this.isRunning = false;
    this.emit();
  }

  /** No active run to detach in this design; kept for call-site parity. */
  async detachActiveRun(): Promise<void> {}
}

/** Thread list over the native REST routes. */
export class RestThreadList implements ThreadListClient {
  constructor(private readonly api: MuseApi) {}

  /** Registry agent selection (milestone 1); "default" preserves old behavior. */
  selectedAgentId = "default";

  async list(o: {
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<Page<Thread>> {
    const params = new URLSearchParams({ agentId: this.selectedAgentId });
    if (o.includeArchived) params.set("includeArchived", "true");
    if (o.limit !== undefined) params.set("limit", String(o.limit));
    if (o.cursor) params.set("cursor", o.cursor);
    const page = await this.api.request<{ threads: Thread[]; nextCursor: string | null }>(
      `/api/threads?${params.toString()}`,
    );
    return { items: page.threads, cursor: page.nextCursor ?? undefined };
  }

  rename(id: string, name: string): Promise<void> {
    return this.api.request(`/api/threads/${id}`, { agentId: this.selectedAgentId, name }, "PATCH");
  }

  archive(id: string): Promise<void> {
    return this.api.request(
      `/api/threads/${id}/archive`,
      { agentId: this.selectedAgentId },
      "POST",
    );
  }

  restore(id: string): Promise<void> {
    return this.api.request(
      `/api/threads/${id}`,
      { agentId: this.selectedAgentId, archived: false },
      "PATCH",
    );
  }
}

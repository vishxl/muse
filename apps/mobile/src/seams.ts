// Handover §C. Step G.1 adds these interfaces only; each gets its native
// implementation in later steps with no behavior change.
//
// The mobile package has no @ag-ui/core dependency, so event payloads stay
// `unknown` here until step G.7 defines local `AgentEvent` types.

/** One thread's metadata, as the thread list and the client sheet show it. */
export interface Thread {
  id: string;
  name?: string | null;
  archived?: boolean;
  lastUpdatedAt?: string;
  createdAt?: string;
}

/** One page of a paginated list. `cursor` is absent when there are no more pages. */
export interface Page<T> {
  items: T[];
  cursor?: string;
}

// Client: the AG-UI agent client.
// Callers: chat.tsx:287-455. Adapter: new file next to api.ts.
export interface ClientTransport {
  run(threadId: string, msg: unknown, signal: AbortSignal): AsyncIterable<unknown>;
  connect(threadId: string): AsyncIterable<unknown>; // replay on reopen
  stop(threadId: string): Promise<void>;
}

// Client: replaces useRenderTool/useRenderToolCall.
// Callers: chat.tsx:61-148,644. Adapters: the existing *-tool-card.tsx files.
export type ToolCardRegistry = Record<
  string,
  (p: { args: unknown; result?: unknown; loading: boolean }) => React.JSX.Element
>;

// Client: replaces the hosted thread-list hook.
// Callers: threads.tsx:115.
export interface ThreadListClient {
  list(o: {
    owner: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<Page<Thread>>;
  rename(id: string, name: string): Promise<void>;
  archive(id: string): Promise<void>;
  restore(id: string): Promise<void>;
}

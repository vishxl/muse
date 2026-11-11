import type { BaseEvent } from "@ag-ui/core";
import type { z } from "zod";

// Handover §C. Step G.1 adds these interfaces only; each gets its native
// implementation in later steps with no behavior change.
//
// Events stay AG-UI `BaseEvent` in this transitional commit; step G.7 defines
// local `AgentEvent` types and may rename fields or event kinds then.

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

/** Generic conversation input carried through any agent run. */
export type RunInput = {
  threadId: string;
  runId: string;
  messages: unknown[];
  state?: unknown;
  context?: unknown;
  tools?: { name: string }[];
  forwardedProps?: Record<string, unknown>;
};

// Server: replaces BuiltInAgent/AbstractAgent/HttpAgent.
// Callers: app.ts:341 route, engine/model.ts:335 (worker).
// Adapter: engine/tanstack-agent.ts + engine/conversation.ts.
export interface AgentRunner {
  run(input: RunInput, signal: AbortSignal): AsyncIterable<BaseEvent>;
}

// Server: replaces CopilotKitIntelligence.
// Callers: app.ts:227 (/api/main-thread) and the copilotkit/threads routes.
// Adapter: app.ts + db.ts (conversation-settings, conversations).
export interface ThreadStore {
  getOrCreate(o: { threadId: string; owner: string }): Promise<Thread>;
  list(o: {
    owner: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<Page<Thread>>;
  rename(owner: string, id: string, name: string): Promise<void>;
  setArchived(owner: string, id: string, archived: boolean): Promise<void>;
  append(owner: string, id: string, events: BaseEvent[]): Promise<void>;
  messages(owner: string, id: string): Promise<BaseEvent[]>;
}

// Server: replaces defineTool.
// Callers: conversation.ts:149-380, model.ts. Adapters: computer-tools.ts, jev/tools.ts.
export interface ToolContext {
  owner: string;
  threadId?: string;
  runId?: string;
  signal?: AbortSignal;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: z.ZodType;
  execute(args: unknown): Promise<unknown>;
}

/** Local `defineTool`: identity — the object literal is the tool (handover §G.3). */
export function defineTool(tool: ToolDef): ToolDef {
  return tool;
}

export interface ToolRegistry {
  tools(ctx: ToolContext): ToolDef[];
}

// Client: replaces useThreads.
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

import type { AGUIEvent } from "@ag-ui/core";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

/** A message as the client's replay and history render it. */
export interface Message {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content?: string;
  toolCalls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  toolCallId?: string;
  name?: string;
}

/** One thread's metadata, as the thread list and the client sheet show it. */
export interface Thread {
  id: string;
  name?: string | null;
  archived?: boolean;
  createdAt?: string;
  lastUpdatedAt?: string;
  /** Registry agent this thread runs as (milestone 1); absent = default. */
  agentId?: string | null;
}

/** One page of a paginated list. `cursor` is absent when there are no more pages. */
export interface Page<T> {
  items: T[];
  cursor?: string;
}

/**
 * Fold an AG-UI event log to messages, matching the client's replay. Pure so the
 * chat continuation chain can fold its in-memory link events without re-reading
 * the store.
 */
export function foldEvents(events: AGUIEvent[]): Message[] {
  const messages: Message[] = [];
  const byId = new Map<string, Message>();
  const toolCallParent = new Map<string, string>();
  for (const event of events) {
    switch (event.type) {
      case "TEXT_MESSAGE_START": {
        const message: Message = {
          id: event.messageId,
          role: event.role === "developer" ? "system" : event.role,
        };
        byId.set(event.messageId, message);
        messages.push(message);
        break;
      }
      case "TEXT_MESSAGE_CONTENT": {
        const message = byId.get(event.messageId);
        if (message) message.content = (message.content ?? "") + event.delta;
        break;
      }
      case "TEXT_MESSAGE_CHUNK": {
        // Model runs stream CHUNKs (the client transforms them into
        // brackets); the fold treats each new messageId as a new message.
        const id = event.messageId as string;
        let message = byId.get(id);
        if (!message) {
          message = {
            id,
            role: event.role === "developer" ? "system" : (event.role ?? "assistant"),
          };
          byId.set(id, message);
          messages.push(message);
        }
        message.content = (message.content ?? "") + (event.delta ?? "");
        break;
      }
      case "TOOL_CALL_START": {
        const toolCall = {
          id: event.toolCallId,
          type: "function" as const,
          function: { name: event.toolCallName, arguments: "" },
        };
        const parentId = event.parentMessageId ?? `call-${event.toolCallId}`;
        const message = byId.get(parentId);
        if (message) message.toolCalls = [...(message.toolCalls ?? []), toolCall];
        else {
          const parent: Message = {
            id: parentId,
            role: "assistant",
            toolCalls: [toolCall],
          };
          byId.set(parentId, parent);
          messages.push(parent);
        }
        toolCallParent.set(event.toolCallId, parentId);
        break;
      }
      case "TOOL_CALL_ARGS": {
        const message = byId.get(toolCallParent.get(event.toolCallId) ?? "");
        if (message?.toolCalls?.[0]) message.toolCalls[0].function.arguments += event.delta;
        break;
      }
      case "TOOL_CALL_RESULT": {
        const message: Message = {
          id: event.messageId,
          role: "tool",
          toolCallId: event.toolCallId,
          content: event.content,
        };
        messages.push(message);
        break;
      }
      default:
        break;
    }
  }
  return messages;
}

/** Thread metadata plus the AG-UI event log, folded to messages for replay. */
export interface ThreadRecord {
  id: string;
  owner: string;
  /** Null while unnamed — the CAS anchor for atomic first naming. */
  name?: string | null;
  archived: boolean;
  /** Registry agent for this thread (milestone 1); absent = default. */
  agentId?: string | null;
  createdAt: string;
  lastUpdatedAt: string;
}

const PAGE_SIZE = 20;

/** Cursor: `page-<n>`; the client treats it as opaque and sends it back. */
function pageCursor(offset: number) {
  return `page-${offset}`;
}

function parseCursor(cursor: string | undefined) {
  const match = /^page-(\d+)$/.exec(cursor ?? "");
  return match ? Number(match[1]) : 0;
}

/**
 * Native thread persistence on the existing `records` table. Replaces hosted
 * Threads live on the server's own database, scoped
 * by owner, with the AG-UI event log folded to messages for replay.
 */
export class NativeThreadStore {
  constructor(private readonly db: Store) {}

  async getOrCreate(o: { threadId: string; owner: string }): Promise<Thread> {
    const existing = await this.db.get<ThreadRecord>(o.owner, "threads", o.threadId);
    if (existing) return this.toThread(existing);
    const now = new Date().toISOString();
    const record: ThreadRecord = {
      id: o.threadId,
      owner: o.owner,
      // Canonical unnamed state: name is an explicit null so the atomic
      // renameIfUnnamed CAS can match it exactly.
      name: null,
      archived: false,
      createdAt: now,
      lastUpdatedAt: now,
    };
    await this.db.insertIfAbsent(o.owner, "threads", record);
    // A concurrent creator may have won; either way one row exists for this owner.
    return this.toThread(record);
  }

  async list(o: {
    owner: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<Page<Thread>> {
    const all = (await this.db.list<ThreadRecord>(o.owner, "threads")).filter(
      (thread) => o.includeArchived || !thread.archived,
    );
    const offset = parseCursor(o.cursor);
    const limit = Math.min(Math.max(o.limit ?? PAGE_SIZE, 1), 100);
    const page = all.slice(offset, offset + limit);
    const next = offset + limit;
    return {
      items: page.map((thread) => this.toThread(thread)),
      ...(next < all.length ? { cursor: pageCursor(next) } : {}),
    };
  }

  async rename(owner: string, id: string, name: string): Promise<void> {
    const thread = await this.db.get<ThreadRecord>(owner, "threads", id);
    if (!thread) throw new AppError("Thread not found", 404);
    await this.db.put(owner, "threads", {
      ...thread,
      name,
      lastUpdatedAt: new Date().toISOString(),
    });
  }

  /**
   * Name a thread only while it is unnamed: two concurrent runs cannot
   * overwrite each other or a name set after the check, because the write is
   * keyed on the thread still having no name.
   */
  async renameIfUnnamed(owner: string, id: string, name: string): Promise<boolean> {
    const thread = await this.db.get<ThreadRecord>(owner, "threads", id);
    if (!thread || thread.name) return false;
    // The expected record pins the observed name state: a concurrent rename (or
    // any other edit that sets a name) fails the subset match, so the write
    // never clobbers it. A missing name is stored as null, not as an absent key.
    const updated = await this.db.compareAndSwap<ThreadRecord>(
      owner,
      "threads",
      id,
      { ...thread, name: null },
      { name, lastUpdatedAt: new Date().toISOString() },
    );
    return Boolean(updated);
  }

  async setArchived(owner: string, id: string, archived: boolean): Promise<void> {
    const thread = await this.db.get<ThreadRecord>(owner, "threads", id);
    if (!thread) throw new AppError("Thread not found", 404);
    await this.db.put(owner, "threads", {
      ...thread,
      archived,
      lastUpdatedAt: new Date().toISOString(),
    });
  }

  /** Select the registry agent this thread runs as (milestone 1). */
  async setAgent(owner: string, id: string, agentId: string | null): Promise<void> {
    const thread = await this.db.get<ThreadRecord>(owner, "threads", id);
    if (!thread) throw new AppError("Thread not found", 404);
    await this.db.put(owner, "threads", {
      ...thread,
      agentId,
      lastUpdatedAt: new Date().toISOString(),
    });
  }

  /** Append AG-UI events to a thread's event log; replay re-folds them. */
  async append(owner: string, id: string, events: AGUIEvent[]): Promise<void> {
    const log = await this.db.get<{ id: string; events: AGUIEvent[] }>(owner, "thread-events", id);
    const merged = [...(log?.events ?? []), ...events];
    await this.db.put(owner, "thread-events", { id, events: merged });
    const thread = await this.db.get<ThreadRecord>(owner, "threads", id);
    if (thread)
      await this.db.put(owner, "threads", {
        ...thread,
        lastUpdatedAt: new Date().toISOString(),
      });
  }

  /** Fold the thread's event log to messages, matching the client's replay. */
  async messages(owner: string, id: string): Promise<Message[]> {
    const log = await this.db.get<{ id: string; events: AGUIEvent[] }>(owner, "thread-events", id);
    if (!log) return [];
    return foldEvents(log.events as AGUIEvent[]);
  }

  async remove(owner: string, id: string): Promise<void> {
    await this.db.remove(owner, "threads", id);
    await this.db.remove(owner, "thread-events", id);
  }

  /** One thread's metadata, or null when the owner has no such thread. */
  async get(owner: string, id: string): Promise<Thread | null> {
    const record = await this.db.get<ThreadRecord>(owner, "threads", id);
    return record ? this.toThread(record) : null;
  }

  /** The raw AG-UI event log, oldest first — replay re-emits it as stored. */
  async log(owner: string, id: string): Promise<AGUIEvent[]> {
    const row = await this.db.get<{ id: string; events: AGUIEvent[] }>(owner, "thread-events", id);
    return row?.events ?? [];
  }

  private toThread(record: ThreadRecord): Thread {
    return {
      id: record.id,
      name: record.name ?? null,
      archived: record.archived,
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      agentId: record.agentId ?? null,
    };
  }
}

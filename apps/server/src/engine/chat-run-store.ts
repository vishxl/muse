import type { Store } from "../db.ts";

/**
 * Durable continuation state for a chat run chain. One record per thread (id =
 * threadId): the unit manifest the model declared via report_progress, how many
 * continuation links the chain has run, and whether the model did tool work.
 * Written by the report_progress tool and the chain operator; read by the
 * continuation evaluator. This is the host-side state that survives turn ends —
 * the model's own context is not trusted for completion (benchmark R1).
 */
export type ChatUnit = { name: string; state: "pending" | "done" | "failed" };
export type ChatRunState = {
  id: string;
  threadId: string;
  /** Continuation links run for the current user turn (reset per run). */
  chainCount: number;
  /** The model used at least one tool in this chain (task-ness evidence). */
  sawToolWork: boolean;
  manifest?: { goal?: string; units: ChatUnit[] };
  /** Latest report_progress status; advisory evidence for the checker. */
  reported?: "running" | "waiting" | "completed";
  status: "running" | "completed" | "stalled" | "waiting";
  /** User messages that arrived while a run was active, injected at the next link boundary. */
  pendingUserTexts?: string[];
  updatedAt: string;
};

const now = () => new Date().toISOString();

export async function readChatRun(
  store: Store,
  owner: string,
  threadId: string,
): Promise<ChatRunState | null> {
  return store.get<ChatRunState>(owner, "chat-runs", threadId);
}

export async function initChatRun(
  store: Store,
  owner: string,
  threadId: string,
): Promise<ChatRunState> {
  const existing = await readChatRun(store, owner, threadId);
  if (existing) return existing;
  const state: ChatRunState = {
    id: threadId,
    threadId,
    chainCount: 0,
    sawToolWork: false,
    status: "running",
    updatedAt: now(),
  };
  await store.put(owner, "chat-runs", state);
  return state;
}

export async function saveChatRun(store: Store, owner: string, state: ChatRunState): Promise<void> {
  await store.put(owner, "chat-runs", { ...state, updatedAt: now() });
}

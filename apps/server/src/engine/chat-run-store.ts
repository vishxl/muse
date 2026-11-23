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
  status: "running" | "completed" | "stalled" | "waiting" | "waiting_takeover";
  /** User messages that arrived while a run was active, injected at the next link boundary. */
  pendingUserTexts?: string[];
  /** A requested human takeover parks the run here until the release lands.
   * Cleared with an explicit null: a jsonb merge cannot delete a key whose
   * value is undefined (JSON.stringify strips it before the `||` merge). */
  takeover?: { requestedAt: string; sessionId: string; reason: string } | null;
  /** One-shot note (captured page state) injected on the takeover resume. */
  takeoverResume?: { reason: string; pageText: string } | null;
  /**
   * Execution lease (Rakazo run-row pattern): whichever caller — an HTTP run or
   * the background chat worker resuming an interrupted chain — holds a live
   * lease owns the run. A record whose lease expired is resumable as a
   * background job; a record whose status left "running" never resumes.
   */
  leaseId?: string | null;
  leaseUntil?: string | null;
  /** Background resumes this chain has consumed (bounds crash loops). */
  resumeCount?: number;
  updatedAt: string;
};

const now = () => new Date().toISOString();
/** One link can hold a browser tool for minutes; the lease far outlives it and
 * is renewed at every link settle and throttled during links (CHAT_RENEW_MS). */
export const CHAT_LEASE_MS = 600_000;
/** Minimum spacing between mid-link lease renewals. */
export const CHAT_RENEW_MS = 60_000;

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
    leaseId: null,
    leaseUntil: null,
    updatedAt: now(),
  };
  await store.put(owner, "chat-runs", state);
  return state;
}

export async function saveChatRun(store: Store, owner: string, state: ChatRunState): Promise<void> {
  await store.put(owner, "chat-runs", { ...state, updatedAt: now() });
}

/**
 * Fenced save: the write only lands while `leaseId` still owns the record. A
 * null return means a background resume took the run over — the caller must
 * stop emitting and executing (the claim fence, Rakazo executor.ts:221).
 */
export async function saveChatRunFenced(
  store: Store,
  owner: string,
  state: ChatRunState,
  leaseId: string,
): Promise<ChatRunState | null> {
  return store.compareAndSwap<ChatRunState>(
    owner,
    "chat-runs",
    state.id,
    { leaseId },
    { ...state, updatedAt: now() },
  );
}

/**
 * Claim the execution lease for a run on this thread (CAS, no double
 * execution). Refused while a live lease is held elsewhere; an expired or
 * absent lease is stolen, and a record in a settled state is re-activated for
 * the new turn. Null means "another owner is running this thread" — the caller
 * queues its message instead. The fence is the observed `updatedAt` snapshot:
 * it changes on every write, so two racing claimants serialise (the Rakazo
 * continueRunClaimFence pattern over jsonb, where a missing key cannot be
 * matched by the `@>` subset check).
 */
export async function claimChatRun(
  store: Store,
  owner: string,
  threadId: string,
  leaseId: string,
  leaseMs = CHAT_LEASE_MS,
  extra?: Partial<ChatRunState>,
): Promise<ChatRunState | null> {
  const state =
    (await readChatRun(store, owner, threadId)) ?? (await initChatRun(store, owner, threadId));
  if (
    state.status === "running" &&
    state.leaseId &&
    state.leaseUntil &&
    Date.parse(state.leaseUntil) > Date.now()
  )
    return null;
  return store.compareAndSwap<ChatRunState>(
    owner,
    "chat-runs",
    threadId,
    { status: state.status, updatedAt: state.updatedAt },
    {
      status: "running",
      leaseId,
      leaseUntil: new Date(Date.now() + leaseMs).toISOString(),
      updatedAt: now(),
      ...extra,
    },
  );
}

/** Renew (or hand back) the lease of the owner identified by `leaseId`. */
export async function renewChatRun(
  store: Store,
  owner: string,
  threadId: string,
  leaseId: string,
  leaseMs = CHAT_LEASE_MS,
): Promise<boolean> {
  const saved = await store.compareAndSwap<ChatRunState>(
    owner,
    "chat-runs",
    threadId,
    { leaseId, status: "running" },
    { leaseUntil: new Date(Date.now() + leaseMs).toISOString(), updatedAt: now() },
  );
  return Boolean(saved);
}

/** Release the lease when the chain settles into a non-running state. */
export async function releaseChatRun(
  store: Store,
  owner: string,
  threadId: string,
  leaseId: string,
  status: ChatRunState["status"],
): Promise<void> {
  await store.compareAndSwap(
    owner,
    "chat-runs",
    threadId,
    { leaseId },
    { status, leaseId: null, leaseUntil: null, updatedAt: now() },
  );
}

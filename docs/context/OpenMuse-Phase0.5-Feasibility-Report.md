# Phase 0.5 — Implementation Feasibility Report (TanStack-First Hardening Plan)

**Date:** 2026-11-20 · **Scope:** verify every Phase 1-4 item of the hardening plan against the
current `copilotkit-decoupling` source. Verdicts: ✅ approved as-is · ⚠️ needs modification ·
❌ not feasible as stated.

## 1. Verdict summary

| Plan item | Verdict |
|---|---|
| Phase 1.1 chat-runs lease + heartbeat | ⚠️ needs modification — heartbeat/lease is unnecessary custom orchestration for chat; persist continuation state only |
| Phase 1.2 pendingFollowUps CAS on the run record | ⚠️ needs modification — split into a separate per-thread follow-up record (no CAS contention with the run writer) |
| Phase 1.3 continuation vs TanStack chat()/AG-UI | ⚠️ needs modification — chain continuation **inside the same SSE response**; server-initiated second runs would break the client contract |
| Phase 1.4 report_progress unit manifest | ✅ approved with a conservative fallback — never the sole completion signal |
| Phase 2 TaskCheckpoint + resume brief | ✅ approved as-is |
| Phase 2 task↔thread binding (`task-threads`) | ✅ approved as-is (pattern: `chat-browsers`, browser.ts:288) |
| Phase 3 `Store.transaction(fn)` | ✅ approved as-is — additive; PGlite verified (`transaction<T>` pglite-CntadC_p.d.ts:493) |
| Phase 3 memory injection layer | ✅ approved as-is — server-side prompt assembly (conversation.ts:461-476) is the correct layer; TanStack has no native memory mechanism |
| Phase 4a compaction checkpoint-before-fold | ❌ **not feasible as stated — evidence required.** There is no context-compaction mechanism anywhere in the codebase (client "compact" = responsive-UI layout only). Reframe (see §3) |
| Phase 4b interactive browser tools | ✅ approved as-is — zero worker changes needed (§2) |

## 2. Verified mechanics (with code locations)

**Worker browser already exposes everything the interactive tools need.**
`apps/worker/src/server.ts:74` routes `/sessions/:id/(navigate|close|screenshot|read|input|
downloads)`; `apps/worker/src/browser.ts:345-377` implements `input` (click via x/y, `insertText`,
key press, wheel) with coordinate guards. The server already talks to the worker over this HTTP
surface (`apps/server/src/browser.ts:98 request()`), and the thread↔session binding already
exists (`chat-browsers`, browser.ts:288-317). The Phase 4b chat tools are therefore thin
server-side wrappers — **no worker changes**.

**Continuation vs TanStack.** `chat()` settles when the model produces text without tool calls
(tanstack-agent.ts:212-233); `shouldContinue` is only checked *between model turns*
(model.ts:485). Two feasible continuation designs:

- **(a) Chain inside the same SSE response (recommended).** In the `agent-routes.ts:185-210`
  generator, after the agent stream completes, evaluate continuation criteria; if met, emit a
  synthetic user TEXT event ("continue") into the thread and run another `ConversationAgent` turn
  within the same generator before yielding RUN_FINISHED. The client contract is untouched (it
  sees one long SSE with more chunks); no client changes; abort/Stop keeps working (same
  AbortController); the inactivity/30-min budgets wrap the whole chain.
- (b) Server-initiated second runs: breaks the client contract — the mobile client only consumes
  SSE from its own POST and locks sending while a run is active (conversation-run.ts:31-36). A
  run the client never started would be invisible or desynchronize its lock. Rejected.

**pendingFollowUps safety.** `Store.compareAndSwap` (db.ts:125-137) is single-statement SQL with
a subset-containment guard; PGlite serializes writes in-process. But the run loop and the HTTP
handler would both CAS the same record — contention is real (low-frequency, but needs retry
loops). Cleaner: a separate `chat-followups` record per thread (append-only list, owned by the
HTTP handler; drained+cleared by the continuation chain). No shared-field contention, and the
run record stays single-writer.

**Chat-run lease.** The in-memory `activeRuns` lock is per-process; a crashed server loses it —
but the run also dies with the process, so there is nothing to fence. What needs persisting is
the **continuation state** (pending follow-ups, unit manifest, chain count) — not a lease. A
heartbeat would be custom orchestration with no failure mode it fixes (single-process
deployment; the TaskWorker's lease exists because worker tasks outlive the SSE connection —
chat runs do not). Verdict: keep `activeRuns` in memory; persist only the continuation-state
record.

**report_progress manifest.** The model may forget to call it, or call it optimistically
(CHG-01-style "done" without verification). The completion checker must therefore combine:
explicit `finish`/`report_progress` state + artifact verification (files actually exist via
computer commands) + pending delegated tasks + queued follow-ups. If no manifest was declared,
continuation triggers only on queued follow-ups/pending tasks — conservative, no
continuation-from-prose.

**Store.transaction(fn).** PGlite supports it (verified); the `pg` Pool path needs the usual
client-checkout transaction. Additive method — existing single-statement callers unaffected.
Only the memory revisions and the effect/outbox records need it today.

**Memory injection.** Server-side prompt assembly (conversation.ts:461-476 static prompt;
`systemPrompts` passed to chat at tanstack-agent.ts:124-128) is the only injection layer —
TanStack/pi-ai have no memory concept. Verified feasible.

## 3. Reframe: there is no compaction to fix (Phase 4a)

Grep across server and client finds **no context-compaction mechanism** — the mobile "compact"
flags are responsive-layout props. The AUT-03 "compaction event" was the model's own narrative
of losing in-flight state at a turn boundary, not a code path. Consequences for the plan:

- Phase 4a "checkpoint-before-fold" is not enforceable — there is no fold to hook.
- The real R7 gap: **long runs have no context management at all** (context grows until
  maxSteps/provider limits; in-flight state lives only in the model's context). The correct fix,
  in order: (1) durable state in checkpoints/DB injected every turn (Phases 2-3 already do
  this — after them, a lost context cannot lose *durable* work); (2) only if evidence shows
  context overflow on long tasks, implement actual compaction (summarize old turns + pin
  checkpoint state) as a new feature. Acceptance test for (1) is the IR-04/AUT-04 restart
  scenario; (2) is deferred until measured.
- Evidence required: reproduce the obsidian.md loss (AUT-03 rerun scenario) on the hardened
  build; if durable-state injection prevents it, R7 closes without a compaction feature.

## 4. Exact code locations that change

| Change | Location |
|---|---|
| Continuation chain in the SSE generator + synthetic continue event | `apps/server/src/engine/agent-routes.ts:185-210` |
| Follow-up record + ack (replace 409) | `agent-routes.ts:146-184`; new `engine/chat-run-store.ts` |
| `report_progress` chat tool + completion checker | `conversation.ts:150-453` (tool list), new `engine/continuation.ts` |
| Memory injection into chat prompt | `conversation.ts:461-476` |
| Memory injection into task prompt (replace JSON dump) | `model.ts:469-486` |
| `Store.transaction(fn)` (PGlite + pg paths) | `apps/server/src/db.ts:8-11, 210-231` |
| TaskCheckpoint workspace inventory + resume brief | `engine/worker.ts:15`, `model.ts` checkpoint call sites |
| Task↔thread binding | `engine/model.ts` task creation; `threads.ts` untouched |
| Interactive browser chat tools (server-side wrappers over worker HTTP) | `conversation.ts` tool list + `apps/server/src/browser.ts` |
| Takeover parking | `model.ts` needs_attention path + new tool |

## 5. Missing tests / acceptance criteria (to add with the phases)

1. Client-contract test: a chained continuation run emits one continuous SSE (no RUN_FINISHED
   between chain links) and the mobile client renders all chunks — guards the (a)-design choice.
2. Concurrent follow-up test: message posted while a run is active → acked → drained by the
   continuation chain exactly once.
3. No-manifest fallback test: model never calls `report_progress`, follow-ups empty → run
   settles after one continuation attempt, no infinite loop.
4. Budget test: `maxChatContinues` honored; exhaustion parks `needs_attention{stalled}` with a
   precise reason (supervisor parity).
5. Duplicate-effect test (Phase 2): lease-loss requeue after a confirmed effect → the op cache +
   resume brief prevent a repeat; count must be 0.
6. Memory scope test (Phase 3): user-scope crosses threads; task-scope does not; forget persists
   across restart; concurrent update → last-write with revision visible.
7. R7 reproduction test (Phase 4 pre-work): reproduce the obsidian.md loss on the current build
   to pin the actual loss mechanism before closing R7.

## 6. Plan deltas (incorporate before Phase 1)

1. Drop chat-run lease/heartbeat; keep in-memory lock + persisted continuation-state record.
2. Split follow-up queue into its own per-thread record (no shared CAS).
3. Chain continuations inside one SSE response (no server-initiated second runs).
4. Manifest is advisory; conservative continuation fallback is normative.
5. Phase 4a reframed: durable-state injection first; actual compaction deferred pending the R7
   reproduction test.

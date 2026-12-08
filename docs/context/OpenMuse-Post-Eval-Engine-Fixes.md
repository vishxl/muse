# OpenMuse Post-Eval Engine Fixes

**Date:** 2026-12-04
**Branch:** `copilotkit-decoupling`
**Commit:** `55ee441` — 6 files, +324/−114
**Status:** Committed. `tsc --noEmit` passes clean on the tree.

## What prompted this

The v3 benchmark evaluation run surfaced a set of engine failures observed live:

- Every chat browser action (`browser_type`/`click`/`press`) hung forever.
- Long-lived chat threads accumulated 30–128KB tool/page dumps per message;
  a replayed request reached **1.33M tokens**, the provider 400'd it forever,
  and the thread was bricked.
- glm/openrouter returned empty or stalled completions when the history
  carried empty-content assistant turns (reasoning-only turns with `null`
  content).
- Model streams stopped emitting mid-run with no error and no socket close —
  the run wedged silently (finding 13).
- Models ended turns with tool work but zero text — the user saw silence.
- Maintenance re-appended every parked task's "[Delegated task update]"
  message to its chat thread **every minute** — thousands of duplicates.
- A takeover parking write that hung left `chat()` awaiting the tool forever.
- Degenerate computer-tool retry loops (4–6 identical commands per burst)
  escaped the repeat guard because the model regenerates `operationId`
  per call.

## The fixes (per file)

### `apps/server/src/browser.ts` — serial-queue deadlock
`execute()` nested `this.input()` (which wraps the same per-session serial
queue) inside its own `this.serial(id, ...)` block. The inner op waits behind
the outer, the outer waits for the inner — deadlock. The input HTTP call is
now made inline and saved directly.

### `apps/server/src/engine/tanstack-agent.ts` — history budget, hygiene, watchdog
- **Budget:** `MAX_MESSAGE_CHARS = 24_000` per stored message (truncation note
  appended), `MAX_HISTORY_CHARS = 400_000` total for the replayed history.
  Oldest messages are dropped first; assistant `tool_calls` whose results were
  dropped are stripped so the provider never sees an unanswered tool_call; a
  `[N earlier message(s) omitted]` marker is unshifted on top.
- **Empty-turn hygiene:** empty text-only assistant turns (glm/openrouter
  wedge trigger) are dropped from the replayed history; empty tool results get
  an explicit `(empty tool result)` placeholder.
- **Stall watchdog:** one `AbortController` per `chat()` attempt. Any attempt
  that produces no stream events for 120s (`INACTIVITY_MS`) is aborted and
  restarted from the live transcript (which the loop now maintains: every
  assistant text delta, tool call, and tool result is appended to `history`
  as it streams). Up to `MAX_STALL_RECOVERIES = 3` recoveries; beyond that an
  explicit `RUN_ERROR` tells the user to say "continue" (which resumes via the
  chat-run chain) instead of hanging forever.
- **Silent-finish guard:** if the model finished with tool work but never
  emitted text, the loop yields a fallback message surfacing the last tool
  result (first 400 chars) before `RUN_FINISHED`.
- **Repeat guard hardening:** volatile per-call ids (`operationId`, `opId`,
  `requestId`) are stripped before fingerprinting, so degenerate computer-tool
  retry loops are caught by the existing REPEAT_RUN_LIMIT machinery.

### `apps/server/src/engine/service.ts` — outcome delivery fence
`publishOutcome` is called once per settle by the worker **and** re-run by
maintenance for every task each minute; its thread-append sink was the one
unfenced effect (the notify sinks were already fenced via `insertIfAbsent`
keys). Now gated behind:

```ts
insertIfAbsent(owner, "outcome-posts", {
  id: hash(`outcome:${task.id}:${task.attempts}:${task.status}`), ...
})
```

`attempts` identifies the run that settled; a retry that parks again gets a
new `attempts` and legitimately publishes again.

### `apps/server/src/engine/conversation.ts` — bounded parking write
The takeover `park` tool's `saveChatRun`/`saveChatRunFenced` write is now
raced against a 5s timeout. A hung or unresolvable save can no longer wedge
the tool loop; the release route or the user's next message resumes the run
even if the parking is lost.

### `apps/server/src/engine/model.ts` — stalled-attention summary
`summary: (text || task.prompt).slice(0, 400)` — the old code sliced the
`text ||` fallback before slicing, so when `text` was empty the summary was
`undefined.slice(...)` (crash/garbage path). Now the prompt is used and sliced.

### `apps/server/src/config.ts` — MAX_CHAT_CONTINUES
`maxChatContinues` (default 3, `MAX_CHAT_CONTINUES` env) caps the chat
continuation chain consumed by `conversation.ts` (`maxChain`).

## Compatibility

No route, event schema, DB model, or tool contract changed. `outcome-posts`
is a new record store namespace consumed only by the fence. All changes are
backward-compatible extensions; the existing architecture (CopilotKit
decoupling, SSE/AG-UI, durable execution, takeover, delegation) is untouched.

## Left out

- `scripts/seed-eval.mts` — untracked 7-line eval-harness scratch (seeds a
  `/tmp/openmuse-eval` database), deliberately left uncommitted.

# OpenMuse — Native Run/Connect/Replay

How the native agent API (post-CopilotKit-decoupling) streams runs and replays history.
Code: `apps/server/src/engine/agent-routes.ts` (server), `apps/mobile/src/agent-store.ts` (client), `apps/server/src/threads.ts` (store). Commit `319157f` (run API), `60ffa91` (client), `537fef1` (ThreadStore).

## Why replay exists

Chat history lives as a saved **AG-UI event log** per thread in the local records DB — not as plain messages. When a user reopens a conversation (new device, app restart, reconnect), the client needs the history rebuilt. Old CopilotKit did this from hosted Intelligence cloud storage; the native version replays the server's own event log as SSE and the client folds it back into messages. Same mechanism serves two cases: initial history load, and reconnect/resume after the client was away (events persisted as they stream, so replay works even after a server restart).

## Server side (`agent-routes.ts`)

**`POST /api/agent/run`** — body `{threadId, runId?, messages[]}` (zod `passthrough` so tool-call fields on replayed history survive stripping — orphaned/empty ids sanitized in `convertInput` before the provider call).

1. 409 `Thread is locked` if a run is already active for the thread (`activeRuns: Map<threadId, AbortController>` — one active run per thread per process).
2. `threads.getOrCreate` (owner-scoped; owner comes from `auth.owner(bearer)`, never a client-supplied userId).
3. Auto-names unnamed threads from the first user message (fences/links/markdown stripped, 60-char ellipsis) via CAS `renameIfUnnamed`.
4. Persists the new user message immediately as a `TEXT_MESSAGE_START/CONTENT/END` bracket pair — so replay folds it back like any other message.
5. Picks the agent: `ConversationAgent` (local runner, default) or `HttpAgent` (AG-UI passthrough backend, `AGENT_BACKEND=agui`).
6. Streams the run as **SSE**: each event → `data: {json}\n\n` frame via a `ReadableStream`. An rxjs `Observable` from the agent pipeline is bridged into an `AsyncIterable` (`ObservableQueue`) so one `for await` drains it.
7. In the generator's `finally`: releases the run lock and appends the **whole collected event list** to the thread store (best-effort `.catch(() => {})` — persistence never breaks the run).
8. On error mid-stream, the SSE bridge still emits a terminal `RUN_ERROR` frame so the client always stops reading (never hangs on a dead stream).

**`POST /api/agent/connect`** — body `{threadId}` only. 404 if the thread doesn't exist for this owner; otherwise loads `threads.log(owner, threadId)` (the saved AG-UI event log) and yields each event straight back over the **same SSE framing**. No model call, no run lock — it's a pure storage read streamed as if it were a live run.

**`POST /api/agent/stop/:threadId`** — looks up the thread's `AbortController` in `activeRuns` and aborts. The run's generator `finally` still runs → lock released, events collected so far persisted (a stopped turn keeps its partial output in replay).

## Client side (`agent-store.ts`)

One `ConversationAgent` per thread; state (`messages`, `isRunning`, `version`) read by React via `useSyncExternalStore`.

**`consume(stream)`** (shared by run and connect): reads the response body with `getReader()`, buffers, splits frames on `\n\n`, takes the `data: ` line, `JSON.parse`s the event. `RUN_STARTED`/`RUN_FINISHED` are skipped (lifecycle only); `RUN_ERROR` is captured and thrown after the stream ends; everything else goes through **`applyEvent`**, which folds AG-UI events into the message list:

- `TEXT_MESSAGE_START/CHUNK/CONTENT` → create or append-delta by `messageId` (this is why chunked streaming folds correctly).
- `TOOL_CALL_START` → attach a toolCall to its `parentMessageId` assistant message (or the last assistant message, or a fresh one).
- `TOOL_CALL_ARGS` → append the delta to that `toolCallId`'s arguments string (args arrive as incremental deltas — never `JSON.parse` in render; that was the white-screen bug).
- `TOOL_CALL_RESULT` → new `role: "tool"` message keyed by `toolCallId`.

**`run()`**: guards double-run (`isRunning`), POSTs `{threadId, messages}` with bearer token + `AbortController`, maps 409 to `agent_thread_locked` for the queue layer to treat as "held", then `consume()`. `AbortError` from stop is swallowed (caller knows it stopped).

**`connect()`**: POSTs `{threadId}` and `consume()`s the replay — identical fold path, so a reopened conversation is rebuilt from the exact same event stream a live run would have produced. Folding the same way in both paths is the design guarantee: replay output is bit-identical in structure to a live run.

## Flow summaries

```
Live turn:
  client run() ──POST /api/agent/run {threadId, messages}──▶
    server: lock → getOrCreate → auto-name → persist user msg → agent.run()
            → AGUIEvent stream ──SSE data: frames──▶ client applyEvent() fold → UI
    finally: unlock, append(collected events) → ThreadStore

Replay:
  client connect() ──POST /api/agent/connect {threadId}──▶
    server: 404 if unknown → log(owner, threadId) ──SSE──▶ same applyEvent() fold

Stop:
  client ──POST /api/agent/stop/:threadId──▶ abort controller
    → stream ends, partial events persisted, lock released
```

## Key invariants / gotchas

- Exactly one terminal frame (`RUN_FINISHED` or `RUN_ERROR`) even on failure/abort — client never hangs.
- Events persisted **as collected at stream end**, not per-event — a crash mid-run loses that turn's events (acceptable trade; note it).
- User message persisted as events, not rows — the fold treats it uniformly.
- 409-vs-lock: second concurrent run on a thread is refused, client's conversation queue treats `agent_thread_locked` as "held" (shows in queue, doesn't error).
- `passthrough()` on message zod schema keeps `tool_calls`/`toolCallId` in replayed history intact.
- Owner scoping on every path (run, connect, log) comes from bearer auth, never client-sent userId.

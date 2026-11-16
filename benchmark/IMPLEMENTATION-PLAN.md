# Benchmark improvement plan — OpenMuse (spec: pasted task, 6 phases)

Repo: `/Users/vishal/personal_agent/openmuse`, branch `copilotkit-decoupling`.
Node 24 required (`~/.nvm/versions/node/v24.21.0/bin`). Env vars read in `apps/server/src/config.ts`.

## Ground truth (verified)

| Spec item | Where it lives today |
|---|---|
| 5-min run timeout | `engine/model.ts:474-506` — `runBudgetMs` 300000 (900000 with subtasks), setTimeout aborts `agent.abortRun()` and rejects |
| "reached the end of this run" | `model.ts:507-513` — fallback outcome `waiting_input` |
| "Task needs attention" | `engine/worker.ts:227` (event) + `worker.ts:233-241` (task → `failed`); also `service.ts:987`, `service.ts:912`, `service.ts:105/119` |
| Browser sessions | `browser.ts` — `openOwned` with `SESSION_LIMIT` retry → `closeStale` (10-min idle, uncommitted), worker caps concurrency; "Close an active session before opening another (limit 3)" comes from worker (apps/worker) |
| Notifications | in-app `AgentNotification` rows (`routes.ts:147`), written by service; no push channel |
| Task statuses | `packages/domain/src/agent.ts` — TaskStatus includes `waiting_input`, `waiting_approval`, `failed`; **no `needs_attention`** |
| Threads | `threads.ts` NativeThreadStore; `rename()` at :95; naming already in `agent-routes.ts:129` (uncommitted, simplistic) |
| Routines | **do not exist**; nearest analog = Monitors (`active/paused`, `nextRunAt`, service maintenance loop) |
| Connectors | `google-auth.ts` (own Google OAuth client), workspace adapters; token encryption via `TOKEN_ENCRYPTION_KEY` already exists |

Dirty tree: 47 modified files = decoupling step 6 (aimock swap), unrelated to this spec. Must be committed separately first so phase commits stay clean.

## Phase commits

### Phase 0 — housekeeping (one commit, before Phase 1)
Commit the pending decoupling step-6 work as its own commit on `copilotkit-decoupling` (or a fresh branch off it). Files: the 47 already-modified files. No new code.

### Phase 1 — Task supervisor + completion handling + notifications
Files:
- `packages/domain/src/agent.ts` — add `needs_attention` to `TaskStatus`; add `attention?: { reason: "stalled"|"blocked"|"awaiting_input"|"failed", summary?: string }` to `AgentTask` (optional field — **no migration**, records are JSON documents in the `records` table).
- `apps/server/src/config.ts` — `RUN_INACTIVITY_TIMEOUT_MS` (default 600000), `RUN_MAX_DURATION_MS` (600000), `MAX_AUTO_CONTINUES` (3), `MAX_COMPLETION_NUDGES` (2).
- `engine/model.ts` — replace fixed setTimeout with two timers: inactivity (reset on every TEXT_MESSAGE_CHUNK / tool event) and total cap. On timeout: checkpoint `task.state` (already durable via `ctx.checkpoint`) and return a `continue` outcome instead of rejecting, up to `MAX_AUTO_CONTINUES` tracked in `task.state.autoContinues`.
- `engine/worker.ts` + `engine/service.ts` — on non-terminal run end without `finish_task`: append a follow-up user message ("You stopped without confirming completion…") and re-run, ≤ `MAX_COMPLETION_NUDGES` (tracked in `task.state.completionNudges`). Then `needs_attention` + structured reason + last summary instead of bare `failed`. New UI copy in `apps/mobile/src` task detail screen + Mark done / Continue / Cancel actions (routes for Mark done already exist as cancel/succeed paths — verify).
- `engine/service.ts` — notification emit on transition to `failed`/`needs_attention`/`awaiting_input` with title, reason, deep link; dedupe by (taskId, reason) — check existing notification rows before insert.
- Tests: `tests/model-outcome.test.ts` extension + new `tests/task-supervisor.test.ts`.

### Phase 2 — Self-recovery layer
Files:
- New `apps/server/src/engine/recovery.ts` — `classify(error)` → `transient | resource | agent_fixable | fatal`; `retryPolicy` (exp backoff + jitter, max 3); per-task recovery budget `MAX_TASK_RECOVERIES` (6) in `task.state.recoveryCount`; loop detection = same tool + same args hash failing twice (key via existing `createHash` pattern from `model.ts`).
- `engine/model.ts` — wrap the `tool()` execute path (the `serial()` block) with the recovery layer: transient → auto-retry; resource (e.g. `SESSION_LIMIT`) → run remediation (browser `closeStale`) then retry; agent-fixable → return structured `{ error, hint: "diagnose and try a different approach" }` to the model (already the shape the model sees). Budget exhausted → throw so worker escalates to `needs_attention` with a "what was tried" summary.
- Task log records via `ctx.event("step", "Recovered after N retries", …)`.
- Tests: `tests/recovery.test.ts` (each class + budget + loop) and a test that unrecoverable failure triggers the Phase-1 notification.

### Phase 3 — Browser sessions
Files:
- `apps/server/src/config.ts` — `MAX_BROWSER_SESSIONS` (3), `BROWSER_IDLE_TTL_MS` (180000).
- `apps/server/src/browser.ts` — replace hard-coded 10-min `closeStale` with TTL config; LRU eviction of the oldest-idle session when the limit is hit; only surface the limit error if all sessions are active; error message lists open session IDs + last-used times so the agent can self-remediate.
- `apps/worker/src` — make the worker-side cap read the same limit from its env (it owns the real Chromium cap).
- Leak audit: ensure `engine/model.ts` browser tool paths and `computer.ts` close sessions on failure/cancel (finally paths).
- Tests: `tests/browser.test.ts` extensions.

### Phase 4 — Thread names
Files:
- `engine/agent-routes.ts:129` — harden existing code: markdown/newline strip, 60-char ellipsis, attachment-only → first filename, skip threads named "Untitled conversation", race-safe via `rename()` CAS semantics (check `NativeThreadStore.rename` compare logic).
- Tests: `tests/threads.test.ts` extensions.

### Phase 5 — Routines (diagnose first)
Nothing to fix: no routine code exists. Diagnosis = the feature is absent; lifecycle through chat can't be blocked by a bug. Deliverable becomes:
- Root-cause write-up (this file + commit message) with evidence (`grep -rn 'routine' apps/server` → 0 hits).
- Minimal implementation reusing the Monitor machinery (`active/paused` + `nextRunAt` + worker tick) and `set_plan`-style chat tools: `create_routine`, `update_routine` (incl. pause/resume), `delete_routine`.
- Test: chat-tool path create/edit/pause/delete.

### Phase 6 — Gmail & Calendar via Composio/Pipedream
Files:
- New `apps/server/src/connectors.ts` — provider adapter: Composio (`COMPOSIO_API_KEY`) preferred, Pipedream Connect (`PIPEDREAM_CLIENT_ID/SECRET/PROJECT_ID/ENVIRONMENT`) fallback. Design adapted from Rakazo (`docs/self-host-integrations.md` design: managed catalogs off by default, credentials encrypted server-side, never returned by API). NOTICE file if any code is reused (Rakazo is Apache-2.0 — adapt, don't copy).
- `apps/server/src/config.ts` — new optional env keys.
- Connect flow routes (`/api/connectors/*`: list apps, start connect, complete connect) + mobile UI screen.
- Tools in `engine/model.ts`: gmail read/search/draft/send (send via existing prepare/approval pipeline — **no new send path**), calendar list/create/update via existing event-draft approval flow where mutation is involved.
- Token storage: existing `TOKEN_ENCRYPTION_KEY` encryption (`google-auth.ts` pattern).
- Tests: connector adapter with mocked provider HTTP.

### Not started (per spec): Phases 7+.

## Gates per phase
`pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm build:web`, one commit per phase ending `Co-Authored-By: Claude Code <noreply@anthropic.com>`.

## Benchmark mapping (final deliverable)
- AUT-01..06 → Phase 1 (supervisor, completion handling, notifications)
- ERR-02/03/04 → Phase 2 (recovery classes, budget, escalation)
- IR-04 → Phase 4 (thread naming)
- BR-04 → Phase 3 (browser sessions)
- SCH-07 → Phase 5 (routines)
- E2E-03 → Phase 6 (connectors) + Phase 1 notification path

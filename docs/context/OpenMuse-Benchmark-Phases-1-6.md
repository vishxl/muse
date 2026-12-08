# Benchmark phases 1–6: execution record for OpenMuse (supervisor, recovery, browser, threads, routines, connectors)

## Status (updated 2026-11-18 — all six phases done + live-mail follow-ups)

Branch `copilotkit-decoupling` (same line of work as the decoupling handoff, which is done through step 6). Every phase is committed, gated, and machine-verified. Latest commit `9c04e82`. Gate at time of writing: **538 tests / 533 pass**, the 5 failures are the same pre-existing baseline (2 × rate-limit X-Forwarded-For bucketing, 3 × demo/aimock) that predates this work — do not chase them; the gate is "no more than 5, same names". Lint, typecheck, `build:server`, `build:web` green. Node 24 required: `export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"` (Node 20 silently breaks typecheck).

| Phase | Commit | Spec item |
| --- | --- | --- |
| 1. Task supervisor | `4fc4a57` (+ nudge loop `8db4ea8`) | Inactivity/total-cap run timeouts, auto-continue, completion nudges, `needs_attention` status, deduped notifications, Mark done/Continue/Cancel UI |
| 2. Self-recovery | `2eafe8b` | Tool-error classification, retries with backoff, remediation, per-task budget, loop detection, escalation |
| 3. Browser sessions | `4b599e1` (+ retry-escape fix `86b9d28`) | Configurable session limit + idle TTL, LRU eviction, self-remediable limit error, leak guard |
| 4. Thread names | `563885a` | Markdown-safe 60-char naming from first user message, atomic, attachment filenames |
| 5. Routines | `702aa32` | Diagnosis first (feature was absent), then minimal routines with full chat lifecycle |
| 6. Connectors | `bd8e8eb` (+ `79eab1d`, `725ce5f`, `d952ecf`, `dc60ac2`, `280ace3`, then live-mail follow-ups `09dc9b4`, `9c04e82`) | Gmail/Calendar without a Google Cloud project via Composio MCP gateway |
| post: run API 400 | `4ed4745` | Follow-up turns in tool-using threads failed ("tool messages must include a non-empty string tool_call_id") |
| post: store hardening | `fe94a12` | Lone surrogates in model-written payloads killed writes ("unsupported Unicode escape sequence") |
| post: browser/NAT64 | `978e100` | Worker's SSRF guard blocked every site behind a NAT64/DNS64 resolver |

Phase 7+ (browser take-over resume, direct Google OAuth *rework*, wide-research planner) was explicitly excluded and not started.

### Changelog — 2026-11-18 (live-mail hardening after real-world testing)

| Commit | What |
| --- | --- |
| `09dc9b4` | **Drafts**: new `save_draft` chat tool (`workspace.saveDraft` → gateway `POST gmail/v1/users/me/drafts`, base64url MIME via the shared `gmailRaw` helper). No approval by design — a draft is a private, reversible write; *sending* is the reviewed action. Chat system prompt now routes sends through `delegate_task` explicitly. Verified live: draft landed in the real mailbox's Drafts folder (`draftId r6585847321274170377`). |
| `9c04e82` | **Approvals on the managed path**: three stacked gates assumed native Google OAuth and broke every `prepare_email`/`prepare_event` under Composio. (a) `service.prepare`'s connection-identity check compared `undefined !== null` → "Google connection changed during this task"; task creation now pins `workspace.sourceConnectionId()` (returns `"composio"` when a managed connection is active) and the check compares like-for-like, tolerating pre-existing tasks recorded as `null`. (b) `workspace.connected()` now counts a managed connection. (c) `app.ts` ActionService wiring accepts the managed identity (`{id: "composio"}`) as a connection. Sample-mode semantics preserved in `sourceSections` (its branch order keys on `nativeConnected` in live mode; the sample toggle keeps its own meaning). Verified live: the user's real send task reached `waiting_approval` with a review card. |
| operational | **PGlite crash + full recovery** (not a commit): two force-kills mid-write destroyed the checkpoint record — `PANIC: could not locate a valid checkpoint record`. PGlite's wasm cannot recover, and native postgres refuses the cluster ("USE_FLOAT8_BYVAL" build-flag mismatch), but Docker's `pg_resetwal -f` works against it. Full recipe in "Database crash recovery" below. Data recovered: 56 threads, 18 tasks, goals, settings. |

**Composio send path status**: read, search, draft — verified live end-to-end. Send — prepared and awaiting the user's approval card in the app (the one leg not yet observed completing through the gateway).

## 0. How to use this file

- Repo: `/Users/vishal/personal_agent/openmuse`, branch `copilotkit-decoupling`. The spec for this work was a pasted 6-phase benchmark task (2026-11-16); the plan doc lives at `benchmark/IMPLEMENTATION-PLAN.md` (committed), evidence at `/Users/vishal/personal_agent/benchmark/` (`DIVISION-SHEET.md` — who runs what, statuses; `SCRIPT-PHASES-1-6.md` — manual scripts; `orchestrated/` — the machine-verified harness, 10/10 PASS).
- Fresh install: follow "From-scratch recipe" below, then the phase sections for behavior details. Every env knob is optional with a default; nothing requires a database migration (all state is JSON documents in the `records` table).
- All verification: `pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm build:web`.

## 1. Task supervisor (engine/model.ts, engine/worker.ts, domain, mobile)

**Mechanism.** `executeModelTask` runs the model through a `runOnce()` wrapper holding two cutoffs: an **inactivity timer** (`config.runInactivityTimeoutMs`, env `RUN_INACTIVITY_TIMEOUT_MS`, default 600 000 ms) that resets on *every* observed run event (model tokens, tool calls, results), and a **total cap** (`config.runMaxDurationMs`, env `RUN_MAX_DURATION_MS`, default 1 800 000 ms; ×1.5 for parents with subtasks). On timeout `agent.abortRun()` fires and the catch discriminates by message text (`/timed out|went silent/` — interrupt errors are not timeouts): if `task.state.autoContinues < config.maxAutoContinues` (env `MAX_AUTO_CONTINUES`, default 3) it checkpoints `task.state` (the durable `operations` cache means a continued run never redoes finished tool work) and re-runs `runOnce()` — `tanstackAgent().run()` is re-callable, it makes a fresh AbortController per call.

**Completion nudges.** When a run ends with no outcome (no `finish_task`/`ask_user`/prepare), a loop appends the follow-up user message ("You stopped without confirming completion. Either report completion with a summary (call finish_task), say what is blocking you (call ask_user), or continue the remaining steps.") and re-runs, up to `config.maxCompletionNudges` (env `MAX_COMPLETION_NUDGES`, default 2), then returns `{status:"needs_attention", attention:{reason:"stalled", summary}}`. Watch out: an obedient model gets talked into finishing by the nudge (verified live — it overrode a "do not call finish_task" instruction), so the parked card is by-design rare with the default budget; set `MAX_COMPLETION_NUDGES=0` when you need to see the card.

**Domain.** `TaskStatus` gained `"needs_attention"`; `AgentTask` gained optional `attention?: {reason: "stalled"|"blocked"|"awaiting_input"|"failed", summary?}`. No migration (records are jsonb documents). Worker's catch now parks execution failures as `needs_attention` with reason `"failed"` instead of `failed`, so they stay in "In progress" with act buttons. `service.control` gained a `"complete"` action (Mark done → `succeeded`, result "Marked done by you. …"), `retry` accepts parked tasks, `parked = {needs_attention, waiting_input}` joins the terminal sets in `terminalChild`/`terminal` logic.

**Notifications.** `publishOutcome` notifies on park via `notify(...)` with key `task-attention:{taskId}:{reason}` — `insertIfAbsent` makes it dedupe per task+reason forever. Failed and waiting_input branches unchanged.

**UI** (`apps/mobile/src/agent-ui.tsx`): orange `needs_attention` card with the copy "The agent stopped before marking this task done. It may already be finished — review the result, or tell it to continue.", the attention summary, and Mark done / Continue / Cancel buttons. `activeTask()` leaves `needs_attention` in "In progress".

**Tests.** `tests/task-supervisor.test.ts` (nudge-then-park with request counting, notification dedupe across retries, auto-continue after a hanging provider stream with tiny inactivity config).

## 2. Self-recovery (engine/recovery.ts, engine/model.ts)

`classify(message)` → `transient` (network, ECONN*, timeout, 5xx, 429, rate limit, "timed out"), `resource` (SESSION_LIMIT, "too many open", "already in use"), `agent_fixable` (invalid/not found/command not found/exit codes/permission), `fatal` (anything else). `withRecovery(run, ctx)`: transient retries up to `TRANSIENT_MAX_RETRIES=3` per call with `backoffMs = base·2^attempt ± 25%` jitter; resource runs a `remediate()` hook once then retries; agent-fixable returns `{recovered:false, class, error, hint:"diagnose … try a different approach"}` to the model; fatal throws. Budget: `MAX_TASK_RECOVERIES` (env, default 6) total per task, persisted in `task.state.recoveryCount`; **loop detection** = same tool+args fingerprint (sha256 of tool:args) failing twice (`task.state.recentFailures`) → throw "The same call failed repeatedly". Counters live in `task.state` so they survive checkpoints.

**Critical integration rule (learned the hard way):** the model SDK turns a thrown tool error into a failed run — so the tool wrapper in `model.ts` must park via `outcome = {status:"needs_attention", error: … + "What was tried: <recoveryLog>", attention:{reason:"failed"}}` and return a structured `{error, unrecoverable:true, hint:"Stop working on the task."}` to the model instead of rethrowing. **One exception:** `LostLeaseError` is pause/cancel/takeover — rethrow it untouched. Recovery events land in the timeline as "Recovered after N retr(y|ies)". Remediation hook = `browser.closeIdleSessions(owner)` (fires on session-limit messages).

**Tests.** `tests/recovery.test.ts` (11): every class, backoff band, fingerprint stability, budget cap, loop detection, remediation retry, and integration (unrecoverable → parked task + the Phase-1 notification).

## 3. Browser sessions (server/browser.ts, server/config.ts, worker/index.ts, workspace leak guard)

Env: `MAX_BROWSER_SESSIONS` (default 3, read by server **and** worker — worker previously hardcoded 3/30 min), `BROWSER_IDLE_TTL_MS` (default 180 000; worker idle timeout now defaults to it too). On a worker `SESSION_LIMIT` 409, `openOwned` runs a ladder: `closeIdle` (sessions idle past TTL) → retry; else `evictLruIdle` (oldest-updated `status:"idle"`) → retry; if the retry *also* 409s, fall through to the detailed error: `All N browser sessions are active. Close one before opening another: <id8> (last used <updatedAt>), …` so the agent can self-remediate. Dead `closeStale` was deleted.

**Leak guard:** `publishOutcome` (the settle choke point) closes the task's `state.browserId` session when the task settled as `failed`, `cancelled` or `needs_attention`; paused/waiting runs keep theirs for a cheap resume.

**Tests.** `tests/browser.test.ts` (+2): TTL eviction spares fresh idle sessions; the all-active error lists ids + times.

## 4. Thread names (engine/agent-routes.ts, threads.ts)

`threadName(content)`: strings only after normalization — code fences and image markdown dropped, link markdown reduced to its text, `#*_~`>-punctuation collapsed, whitespace normalized, 60-char cap with `…`; attachment-only content (array with `{filename}`) names from the first filename; empty/markdown-only → no name. Store gained `renameIfUnnamed(owner, id, name)` — a CAS whose expected record **pins the observed thread including `name: null`**: `getOrCreate` now writes `name: null` canonically (ThreadRecord.name is `string | null`), because jsonb subset-match (`data @> expected`) with an absent key matches anything and would let concurrent runs clobber. The route calls `renameIfUnnamed` and never touches threads with any name (including "Untitled conversation", which is client-side fallback text, not server state).

**Tests.** `tests/threads.test.ts` (+2): naming unit cases; atomic-rename race (first write wins, stale writer loses, manual rename sticks).

## 5. Routines (domain/agent.ts, engine/service.ts, engine/conversation.ts)

**Diagnosis (the spec demanded it first):** `grep -rn routine apps/server/src` = zero hits — the feature never existed; chat lifecycle was "blocked" by absence, not a bug. Nearest machinery: Monitors (`active/paused`, `nextRunAt`, worker tick).

Built on the existing task worker: `Routine` record `{id, taskId, title, prompt, intervalMinutes (≥5), status "active"|"paused", nextRunAt, createdAt}` in the `routines` kind. `createRoutine` (idempotent) backs it with one held `kind:"agent"` task carrying `input.routineId`, then resumes it. `updateRoutine` edits prompt/interval or pauses/resumes (pause pauses the task, resume requeues; prompt edits are written onto the task). `deleteRoutine` removes the record and cancels the task. `publishOutcome` **reschedules**: an active routine's settled task goes back to `scheduled` + `nextRunAt = now + interval` instead of notifying, so each run requeues itself forever; parked/waiting states stay inspectable. Chat tools: `create_routine`, `update_routine`, `delete_routine`, `list_routines`.

**Tests.** `tests/routines.test.ts`: create → pause (task pauses) → edit interval → resume → run to completion → observe reschedule → delete (task cancelled), through the chat tool path.

## 6. Connectors — the long one (server/connectors.ts, workspace.ts, app.ts, mobile)

**What it is:** Gmail + Google Calendar for a local install without a Google Cloud project, through **Composio's MCP gateway**. Credentials (OAuth tokens) live and refresh at Composio; this server stores only `{toolkit → connectedAccountId, status}` in `connector-accounts` and reaches the provider through the gateway's proxy tool. `NOTICE` credits Rakazo's integration design (Apache-2.0; no code copied).

**The wire contract (learned live against the real gateway — 2026-11-17):**
- Endpoint: env `COMPOSIO_BASE_URL` (default `https://connect.composio.dev/mcp`). Auth: the dashboard **"Sessions & API Key"** key in the `x-consumer-api-key` header — NOT the old `x-api-key`/backend.composio.dev platform API. The gateway is stateless with key auth: `tools/call` works with no initialize handshake or session id.
- Requests: MCP streamable HTTP, `POST` JSON-RPC `{method:"tools/call", params:{name, arguments}}`, header `Accept: application/json, text/event-stream`. Responses are SSE: parse **`data:` frames**, take `result.content[0].text`, `JSON.parse` it.
- `COMPOSIO_MANAGE_CONNECTIONS` `{toolkits:[{name, action}]}`: `add` → `{successful, data:{results:{<toolkit>:{status:"initiated", redirect_url}}}}` — the **hosted auth link**; `list` → `results.<toolkit>.accounts[]` (`{id, status: "active"|"initializing"|"failed", is_default, user_info:{summary}}`); `remove` needs `account_id`.
- `COMPOSIO_PROXY_EXECUTE` `{toolkit_slug, endpoint, method, body}` → **double-wrapped**: `{successful, data:{status, headers, data}}` — the provider's JSON is at `data.data` and the provider HTTP status at `data.status`. Relative endpoints resolve against the toolkit's API base (works for gmail: `gmail/v1/users/me/...`); Google Calendar's relative path 404s — use the absolute `https://www.googleapis.com/calendar/v3/...`.
- Public interface (unchanged from the REST design): `configured()`, `status(owner)`, `connect(owner, toolkit)` → `{authUrl}`, `refresh(owner, toolkit)`, `disconnect`, `proxy(owner, toolkit, method, endpoint, body)`, `active(owner, toolkit)`.

**Workspace integration (live mode only):** when native Google OAuth is absent (`!await googleAuth.tokens(owner)`) and the toolkit is active, `searchMail`, `thread` and `eventsPage` route through Composio (relative gmail paths, absolute calendar path, `gmailToMail` mapper, `cacheMail(..., "composio")` so imports/attachments still work). Approved writes (`prepare_email` → send; `calendar.create`) execute via `composioExecute` through the gateway — sends still require the existing action review, and the whole approval chain is managed-path aware: `workspace.sourceConnectionId()` (native id or `"composio"`) is what task creation pins and `service.prepare` validates, `workspace.connected()` counts a managed connection, and the ActionService wiring in `app.ts` accepts `{id: "composio"}` as a connection. Drafts need no review: the chat `save_draft` tool → `workspace.saveDraft` → `POST gmail/v1/users/me/drafts` (shared `gmailRaw` MIME helper with the send path). **Calendar update/delete are NOT wired** for the Composio path (prepare's reviewEvent needs native Google) — the one known functional gap. **Sample mode never consults Composio** — real data requires `WORKSPACE_MODE=live`.

**Config plumbing (bit us once):** `composioApiKey`/`composioBaseUrl` were once added to the `Config` interface but their `readConfig()` reads were silently lost — real deployments reported `configured:false` while object-built tests passed. Fixed; `tests/config.test.ts` now has a plumbing regression that runs `readConfig` against real env vars. **Rule: every new env knob gets a `readConfig` test.**

**Routes:** `/api/connectors` (status), `/:toolkit/connect`, `/:toolkit/refresh`, `/:toolkit/disconnect`. **UI:** Connections sheet → "Managed connection — no Google Cloud project needed" section (per-toolkit status chip, Connect opens the auth link in a browser, Check re-polls, copy names the exact env var).

**Tests.** `tests/connectors.test.ts`: an MCP-gateway stub (SSE frames mirroring the captured live shapes, including the double wrap) covering connect link, refresh → active (account id + summary), Gmail read mapping, approved send through PROXY_EXECUTE, secret-free records, 503 without key, 409 without active account.

## Post-plan fixes worth knowing about

- **Follow-up 400 (`4ed4745`):** `runInputSchema` (agent-routes.ts) stripped `toolCalls`/`toolCallId` from replayed messages (zod drops unknown keys), so every follow-up turn in a tool-using thread sent an unpaired `{role:"tool"}` and OpenAI 400'd. Schema now `.passthrough()`; and `convertInput` (tanstack-agent.ts) sanitizes history before the provider call — orphaned/empty tool results are dropped, so a corrupted log can never wedge a thread.
- **Lone surrogates (`fe94a12`):** a model-written computer command with an unpaired `\uXXXX` escape failed its receipt write ("unsupported Unicode escape sequence" on Postgres, "invalid input syntax for type json" on PGlite). `wellFormed()` (String.prototype.toWellFormed, tsconfig lib ES2024) is applied to every payload in `put`/`insertIfAbsent`/`compareAndSwap` — the single write choke point.
- **NAT64/DNS64 (`978e100`):** behind VPN/carrier resolvers, `dns.lookup` returns synthesized `64:ff9b::/96` IPv6 ahead of real addresses; the worker's SSRF guard blocked any hostname with one non-public answer, so every site failed ("Only public HTTP(S) destinations on ports 80 and 443 are allowed"). NAT64 forms are filtered before the private-IP check; genuinely-private records and NAT64-only hostnames still block. Chat tools also accept bare hosts now (`webAddress` in browser.ts — server-side twin of the mobile address bar).

## From-scratch recipe (fresh OpenMuse install)

1. Install/verify Node 24; `pnpm install --frozen-lockfile`; check out `copilotkit-decoupling` (or merge to main first).
2. Baseline: `pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm build:web` — expect 538/533 with the 5 known failures.
3. `.env` (all optional, defaults shown in `.env.example`):
   ```
   WORKSPACE_MODE=live                      # real data; sample pins bundled mail/calendar
   OPENMUSE_ACCESS_KEY=<openssl rand -hex 16>
   TOKEN_ENCRYPTION_KEY=<openssl rand -base64 32>
   MODEL=openai/… or gateway model          # + provider key (OPENAI_API_KEY etc.)
   OPENAI_CHAT_COMPLETIONS=true             # only if the endpoint lacks the Responses API
   COMPOSIO_API_KEY=<dashboard "Sessions & API Key" key>
   COMPOSIO_BASE_URL=                       # only if not connect.composio.dev/mcp
   MAX_BROWSER_SESSIONS=3                   # browser worker reads it too
   BROWSER_IDLE_TTL_MS=180000
   RUN_INACTIVITY_TIMEOUT_MS=600000
   RUN_MAX_DURATION_MS=1800000
   MAX_AUTO_CONTINUES=3
   MAX_COMPLETION_NUDGES=2
   MAX_TASK_RECOVERIES=6
   TASK_WORKER_ENABLED=true                 # or run pnpm dev:worker separately
   ```
4. Start: `pnpm dev` (server), `pnpm dev:mobile`/`dev:web`, browser worker per setup guide. Sign in with the access key.
5. Connect Gmail/Calendar: Connections → managed section → Connect → hosted sign-in → Check → `active`. Composio account needs the Google apps authorized once (their OAuth, no cloud project).
6. Verify each phase: `benchmark/DIVISION-SHEET.md` (Y-items are paste-and-look) and `node --import tsx benchmark/orchestrated/scenarios.ts` from the repo root (expects 10/10 PASS; per-scenario transcripts land in `benchmark/orchestrated/O-XX/`).

## Database crash recovery (PGlite dirty shutdown — proven 2026-11-18)

PGlite's wasm build cannot recover a cluster whose checkpoint record was destroyed by force-kills (`kill -9`) mid-write. Symptoms and the full procedure, all verified live:

1. Server fails to boot with `RuntimeError: Aborted()` from `createStore` → check for a stale `postmaster.pid` in the data dir first; remove it and retry (that alone fixed the first occurrence).
2. If it still aborts (repeat force-kills mid-write), capture the real PG error with `new PGlite(dir, {debug: 5})` — expect `PANIC: could not locate a valid checkpoint record at <LSN>`.
3. `pg_resetwal` is the fix, but native postgres refuses the cluster (`USE_FLOAT8_BYVAL` build-flag mismatch) — only its **resetwal tool** runs: `docker run --rm -v <dir>:/var/lib/postgresql/data postgres:17 bash -c 'chown -R postgres:postgres /var/lib/postgresql/data && gosu postgres pg_resetwal -f /var/lib/postgresql/data'` (delete `postmaster.pid` first; `-f` needed for the unclean shutdown).
4. `pg_resetwal -f` keeps the data files as of the last checkpoint and writes a fresh WAL — anything after that checkpoint is lost (here: nothing of value; 56 threads / 18 tasks / goals / settings all survived).
5. Verify on a **copy** before swapping in; keep the damaged dir archived. Then start the server and re-run the connector `refresh` calls (their local records survive, but statuses re-confirm against the gateway).

Prevention: stop the server with Ctrl+C (clean close checkpoints PGlite); never `kill -9`. Also note `tsx watch` only restarts on *file changes* — a killed child stays dead until a file is touched, and two concurrent watchers fight over the data dir.

## Gotchas (live-learned, non-obvious)

- The model SDK converts a **thrown** tool error into a failed run: park via `outcome` at the tool boundary, never rethrow (except `LostLeaseError`).
- zod strips unknown keys — wire schemas carrying AG-UI history need `.passthrough()`.
- PGlite (jsonb) aborts the process on unpaired surrogate escapes; Postgres raises 22P05-style errors. Sanitize at the store layer.
- `data @> expected` jsonb containment: an absent key matches anything — pin explicit `null`s when CAS-ing "unset" fields.
- `tanstackAgent().run()` is re-callable (fresh AbortController) — auto-continue just re-subscribes.
- `check_subtasks` polls silently for up to 240 s — keep `RUN_INACTIVITY_TIMEOUT_MS` comfortably above it.
- `tsx watch` survives `kill` of the node child and respawns (writes a fresh PGlite `postmaster.pid`); a killed-then-locked PGlite dir needs the stale pid file removed, and two concurrent watchers will fight over the data dir.
- Publishing env docs: `pnpm lint` has pre-existing noise (biome.json schema version, mobile chat.tsx unused imports) — gate on *new* findings only.

## What is left

- Calendar `update`/`delete` via the Composio path (prepare's reviewEvent needs native Google) — create + send work.
- Pipedream Connect adapter (spec allowed "and/or"; documented, not implemented).
- Composio toolkit coverage is gmail + googlecalendar only; more toolkits are a config array away (`TOOLKITS` in connectors.ts).
- Real-device/mobile verification of the new UI bits; **send-with-approval observed completing through the gateway** (the task reached `waiting_approval` live; the user approving the card is the last unobserved step).
- Phases 7+ (excluded by spec): browser take-over resume, direct-Google OAuth rework, wide-research planner.

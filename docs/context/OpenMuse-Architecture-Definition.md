# OpenMuse Architecture Definition Document

**Status:** For review — read-only definition phase, no implementation performed
**Date:** 2026-11-20 · **Sources verified from local checkouts:** OpenMuse `copilotkit-decoupling`
@ 280ace3 · Pi @ cb1205e4 (v1.6.0, cloned `refs/pi`) · DeepSeek `dsh-superagent` (cloned
`refs/dsh-superagent`) · Rakazo (local repo) · Benchmark evidence in `benchmark/evidence/OpenMuse-v2/`

**Guiding principles (owner-binding):** evidence over preference; maximum reuse of proven
infrastructure; minimum custom orchestration; preserve OpenMuse application capabilities; improve
benchmark reliability/autonomy/efficiency; coherent and extensible over feature-complete. Pi and
DeepSeek are **candidates to validate, not conclusions**; every Rakazo pattern is a candidate
evaluated independently; repos are references, not mandatory sources.

---

## A. Pi capability audit (pi-agent-core @ v1.6.0, source-verified)

### A.1 What pi-agent-core provides (verified from source)

| Capability | Provides | Where |
|---|---|---|
| Agent loop (LLM ↔ tools feedback) | ✅ | `agent-loop.ts:172-330` — two-level: inner (tools + steering), outer (follow-ups) |
| Tool execution + JSON-schema validation | ✅ | `agent-loop.ts:518-913`; parallel by default, sequential override |
| `beforeToolCall` / `afterToolCall` hooks (block/terminate/field-override) | ✅ | `agent-loop.ts:737-764, 862-905` — `beforeToolCall` is the natural approval/fence gate |
| Steering — mid-run message injection before next LLM request | ✅ | `agent-loop.ts:185, 213-215, 304`; `Agent.steer()` `agent.ts:308` |
| Follow-up scheduling — polled only when the agent would otherwise stop | ✅ | `agent-loop.ts:311-316`; `Agent.followUp()` `agent.ts:313` |
| `finishTurn` continuation hook `{action:"end"\|"continue"}` | ✅ | `agent-loop.ts:295-307`; "continue" guarantees exactly one more request |
| Streaming event surface (`AgentEvent` union) | ✅ | `types.ts:528-551`; host is the sink via `subscribe()` |
| Abort (signal threaded, tools honor it; aborted tool calls get results) | ✅ | `agent-loop.ts:254, 717-724` |
| Nested tool-to-tool calls with the same hook chain | ✅ | `agent-loop.ts:814` (`runToolCall`) |
| Provider adapters | ✅ via `pi-ai` | ~40 providers incl. openai/anthropic/google/gemini (OpenMuse's exact three) + deepseek, bedrock, azure, vertex…; multimodal images typed |
| Thinking-level control | ✅ | `types.ts:349` |

### A.2 What pi-agent-core does NOT provide (OpenMuse must implement)

| Capability | Status | OpenMuse implementation item |
|---|---|---|
| Session persistence / restore | **NO** (grep-confirmed; only a `sessionId` provider-cache key) | Host serializes `AgentMessage[]` (returned at `agent_end`) into the records DB |
| Compaction | **NO** — hook points only (`transformContext`, `prepareNextTurn`, explicitly designed for "long-running" compaction) | Host compaction inside `prepareNextTurn` |
| Memory manager | **NO** | Stage: memory (OpenMuse `memory.ts`) |
| MCP client | **NO** (separate `@earendil-works/pi-mcp`, coding-agent-only) | OpenMuse keeps its existing MCP surface (Composio gateway) — no pi-mcp needed |
| Built-in tools (bash/edit/read…) | **NO** | Deliberately not adopted — OpenMuse has its own 17-tool set |
| System prompt text | **NO** | Host writes it (existing prompt + new memory block) |
| Message store / transcript | **NO** | OpenMuse thread store (already exists) |

**Boundary conclusion:** pi-agent-core is a loop + lifecycle engine, not a platform. Adopting it
does NOT drag in pi-coding-agent's 2038-line session manager, extension system or tools. The
"recreate pi-coding-agent" risk is contained: OpenMuse must implement exactly three host
responsibilities it already has infrastructure for — persistence (records DB), memory (new,
Stage: memory), compaction (new, wraps existing fold).

### A.3 Integration surface an embedder must supply

1. `StreamFn` — pi-ai's `Models.streamSimple` via a provider factory + `setDefaultStreamFn()`
   (or per-Agent); contract: never throw, encode failures as `stopReason: "error"|"aborted"`.
2. `getApiKey(provider)` — from OpenMuse config.
3. `convertToLlm` — required; identity pass-through works for OpenMuse's four roles.
4. `AgentTool[]` — OpenMuse's 17 `defineTool` tools adapted; `beforeToolCall` doubles as the
   effect-fence + approval gate.
5. Steering/follow-up queue backing — the built-in `Agent` class queues suffice.
6. Message store + event sink — OpenMuse thread store + AG-UI bridge.

**Fragility notes:** packages are exact-pinned in lockstep (1.6.0); hook/event semantics changed
recently (check `packages/agent/CHANGELOG.md` on upgrades); `getDefaultStreamFn()` throws at
runtime if unset; `stopReason:"length"` fails the whole tool batch by design.

---

## B. OpenMuse backend-contract inventory (source-verified)

The contract any runtime must satisfy (from `tanstack-agent.ts` + client):

| Contract element | Where | Detail |
|---|---|---|
| `AgentRunner.run(input) → AG-UI event stream` | `tanstack-agent.ts:305-327` | Observable; `abortRun()` 300-304 |
| AG-UI events the client consumes | `runEvents()` 129-233 | RUN_STARTED, TEXT_MESSAGE_CHUNK (START/END suppressed), TOOL_CALL_START/ARGS/END/RESULT, RUN_ERROR, RUN_FINISHED |
| Tool registration | `defineTool(...).server()` 145-151 | 17 tools (computer, mail, calendar, browser, delegate_task, routines, remember_fact, …) |
| Model providers | `adapter(spec)` 19-52 | openai (Responses or Chat-Completions via `OPENAI_CHAT_COMPLETIONS`), anthropic, gemini/google — base URLs + `MODEL_MAX_RETRIES` retries |
| System prompt assembly | conversation.ts:461-476 (static literal) | **no memory injection today** — the store-yes/apply-no gap's exact location |
| Memory read | **task path only**: model.ts:474-486 | chat path never reads `memories` |
| Run settle + persist | agent-routes.ts:185-210 | lock delete + `threads.append`; **no continuation check** |
| Second-run handling | agent-routes.ts:144, 154 | in-memory `activeRuns` Map; 409 "Thread is locked" |
| Task worker durability | worker.ts:51-245 | lease + heartbeat + CAS `checkpoint()` + lease-loss requeue + `needs_attention`; model.ts calls `checkpoint()` ~20×, idempotent op cache sha256(name:args) |
| Supervisor budgets | model.ts:515-634 | inactivity 600s, wall-clock 1800s (×1.5 parents), auto-continue ≤3, completion nudges ≤2 |
| PGlite | 0.3.16 | **`transaction<T>(cb)` exists** (pglite-CntadC_p.d.ts:493) — OpenMuse's `Store` (db.ts:8-11, single-statement `query`) simply doesn't expose it |
| CAS primitive | db.ts:125-137 | `data @> $4` subset check + `data \|\| $5` merge — usable as a fence |

---

## C. Compatibility matrix (TanStack today vs Pi target)

| Feature | TanStack (current) | Pi (pi-agent-core) | Gap handling if Pi adopted |
|---|---|---|---|
| Streaming text deltas | ✅ TEXT_MESSAGE_CHUNK | ✅ `message_update` events → bridge to AG-UI chunks | thin adapter in `pi-agent.ts` |
| Tool calls (17 OpenMuse tools) | ✅ via `toolDefinition().server()` | ✅ `AgentTool.execute` + hooks | adapt wrappers; `beforeToolCall` = approval/fence gate |
| Providers openai/anthropic/google | ✅ | ✅ via `pi-ai` providers | map `MODEL` env → pi-ai factory; `OPENAI_CHAT_COMPLETIONS` toggle needs an explicit Chat-Completions factory (exists in pi-ai api/) |
| Other providers (deepseek, bedrock, …) | ❌ (openai-compatible only via base URL) | ✅ ~40 factories | net capability gain |
| Multimodal (images) | ✅ tool results as multimodal parts | ✅ typed ImageContent in messages + tool results | parity |
| Cancellation | ✅ AbortController | ✅ AbortSignal threaded | parity |
| Thread replay | ✅ (thread store, independent of runtime) | ✅ (host persists messages) | parity — store is runtime-agnostic |
| Mid-run steering | ❌ (409 lock; client queues) | ✅ native `steer()` | **capability gain** — fixes IR-06-class steering |
| Follow-up continuation | ❌ (run settles; client retries) | ✅ native follow-up polling + `finishTurn:{continue}` | **capability gain** |
| Continuation-until-complete | ❌ (no host check) | ⚠️ hook only — host completionChecker still required | Stage item (host logic either way) |
| Session persistence | ❌ (events appended post-run) | ❌ (host) | host either way |
| Compaction | ❌ | ⚠️ hook only (`prepareNextTurn`) | host implements either way |
| Memory | ❌ in chat path | ❌ (host) | host either way |
| MCP | ✅ via Composio gateway (HTTP, runtime-agnostic) | ❌ native (separate pkg) | keep Composio path — no pi-mcp |

**Matrix conclusion:** Pi fills two capability gaps natively (steering, follow-up semantics),
covers all provider/multimodal/cancel needs via pi-ai, and leaves persistence/compaction/memory/
completion as host work — which the Stage plan already contains. No unfilled cell requires
recreating pi-coding-agent.

---

## D. DeepSeek work-model evaluation + side-effect safety spec

### D.1 What the DSH prototype actually does (source-verified)

- **Engine = single transactional mutation boundary** for Triggers/Threads/Tickets/Assignments:
  every public method wraps mutations in `repo.atomic()` (nested SAVEPOINTs); cross-aggregate
  invariants enforced inside one atomic block; typed `UserError` reason codes make invalid states
  unrepresentable. Role-scoped access via `Pick` types (EngineForExecutor, EngineForMainSession…).
- **Transactional vs eventual split:** state mutations are transactional; all side effects
  (launch worker, deliver inputs, send messages) are queued through `Executor`/`Outbox` ports and
  run later from a durable effect queue ("stored first, done afterwards").
- **Ticket state is derived, not stored:** no `status` field — open/ended + a computed stage
  classifier ("first matching row wins": person/delivery → answer → review → blocked/failed →
  working/queued → idle). Explicitly rejects inferring state from report free text.
- **Report vocabulary** `progress|waiting|ready|blocked|failed|dropped` is a validated type with
  behavior wired per value (blocked/failed hold automated inputs; ready/dropped end the ticket;
  waiting makes it idle-pollable); question XOR result enforced.
- **Delivered-vs-read inputs:** per-input `deliveredAt` and `readAt`; on assignment replacement,
  only never-read inputs are requeued; automated inputs are held while a human is required.
- **Mandate:** an immutable authorization object bound into the ticket, **revalidated against
  current policy before any resumed work**; ended tickets resume on human input with a `resumed`
  marker and a fresh assignment — no new authorization.
- **Fencing without leases:** executor callbacks are dropped unless `runningAssignment(ticket).id
  === assignmentId`; deterministic assignment IDs + deterministic message/effect IDs give
  idempotence. **No heartbeats; single-process directory lock** — liveness is event-driven
  (`agent/status: idle`), recovery is restart-driven (`resume()` distinguishes mid-work vs settled
  and injects a recovery note: "do not repeat an already completed external operation").
- **Honest prototype flags:** events are not a durable outbox (emitted synchronously; crash can
  lose fan-out), in-memory health maps lost on crash, whole-aggregate JSON last-writer-wins,
  no multi-host story.

### D.2 Independent evaluation vs OpenMuse's existing TaskWorker

The existing TaskWorker already has: lease + heartbeat (stronger than DSH's no-lease model),
CAS checkpoints, sha256(name:args) idempotent operation cache, lease-loss requeue,
`needs_attention` parking with structured reasons, backoff retries, 100-active-task cap.

**What DSH adds (ranked candidates):**
1. **Two-axis status:** worker `ReportState` (6 validated values with behavior wired) separate
   from a derived orchestration stage — more expressive than the single `waiting_approval`.
2. **Delivered/read input tracking + requeue-untaken** — prevents duplicate work after lease loss
   beyond the op cache.
3. **Wake policy for parked tasks** — human input lifts blocked/failed; automated inputs held.
4. **Deterministic IDs + outbox receipts for outbound effects** (messages/notifications).
5. **Recovery-note restart path** — distinguish mid-work vs settled on lease loss; inject
   "inspect state, don't repeat completed external operations".
6. **Mandate/revalidate** — only if tasks are long-lived across config/policy changes.

**What the baseline already covers (do not import):** concurrency control (lease+heartbeat is
stronger), crash-atomic progress (CAS checkpoints ≈ DSH transactional core for worker state),
duplicate-op suppression (op cache is the general form), retry/backoff, parking shape.

**Go/no-go recommendation:** adopt a **subset** — structured ReportState + delivered/read input
tracking + wake policy + recovery-note restart — layered on the existing TaskWorker rather than
the full DSH Engine with Eval/gate/admission machinery (the most deployment-specific third).
The full Engine's single-transactional-boundary discipline is preserved by extending the existing
CAS/transactional store (see D.3). Final call after the efficiency baseline: if the subset fixes
the IR-04/AUT-04/LR-02 failure classes on the current worker, the full Engine is not justified.

### D.3 PGlite transactions — claim verified

`PGliteInterface.transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T>` exists
(pglite-CntadC_p.d.ts:493). OpenMuse's `Store` (db.ts:8-11) exposes only single-statement
`query` — **the limitation is the Store abstraction, not PGlite**. Consequence: real
transactional mutations and a transactional outbox (state change + event/effect row in one
transaction) are feasible by extending `Store` with `transaction(fn)`. The DSH atomic+SAVEPOINT
pattern ports directly (PGlite transactions support SAVEPOINTs via SQL).

### D.4 Side-effect safety and reconciliation spec (definitive)

Exactly-once is **only** guaranteed where the external provider supports idempotency or
authoritative lookup; everywhere else the guarantee is at-least-once + reconciliation, with
ambiguity surfaced for human intervention:

1. **Fence at dispatch:** every effect carries the assignment's monotonic `fence` token; checked
   (a) at effect creation in the Engine, (b) at the dispatch point, (c) again inside the
   executing tool/browser boundary. Stale fence → effect marked `superseded`, never fired.
2. **Idempotency key:** `effectId = ticketId:unitId:effectKind:logicalOp`; row written `pending`
   (with fence) **before** dispatch — stored first, done afterwards; receipt persisted after.
3. **Per-provider classes:** (a) provider-native idempotency keys → retry safe, exactly-once by
   provider contract; (b) authoritative lookup possible (does the object exist?) → reconcile on
   claim; (c) neither (irreversible sends/payments) → never auto-retry; `ambiguous` → human
   intervention via the approval flow.
4. **Reconciliation on claim/resume:** all `pending` effects for the ticket are reconciled
   (by receipt, lookup, or ambiguity) before new units start.
5. **Outbox for notifications:** external messages (mail/send) get deterministic IDs +
   `INSERT OR IGNORE` receipts (DSH replies.ts pattern) — a worker never double-sends.

---

## E. Rakazo reuse / retain / exclude map (candidates, evaluated independently)

| Rakazo capability | Candidate evaluation | Disposition to decide in implementation review |
|---|---|---|
| Run state machine + `run.continue` wake jobs | Overlaps TaskWorker poll + Stage-1 continuation; adopt only if wake semantics beat `leaseUntil` re-claim | evaluate |
| Turn checkpoint + claim fence | Feeds the D.4 spec; OpenMuse CAS + (new) transactions may suffice | evaluate |
| MemoryStore (remove/revisions/scope) | Feeds Stage: memory; compare against minimal scoped CRUD on records | evaluate |
| `waiting_takeover`/`waiting_input` statuses | Feeds takeover design | evaluate |
| Computer recovery / home hydration | OpenMuse computer sandbox already recovers; likely retain | retain (verify) |
| Prisma/Postgres/Graphile, bot tenancy, skills, messaging channels, API/worker stack | Different stack and scope | exclude |
| `admissionMemory` (memory-based run admission) | Nice-to-have; OpenMuse has a 100-task cap instead | exclude unless needed |

## F. Efficiency benchmark protocol + controlled conditions

**Controlled conditions (both runtimes, identical):** same MODEL string from `.env` (recorded in
the report), same provider base URLs/keys, same machine, same server build commit, sequential
runs (no parallel tests during measurement), N=3 per scenario for variance, fresh workspace
folders per run, fixtures fixed (Cedar seeded where relevant), no other load, disk/memory state
recorded before each run.

**Scenarios:** the 7 defect classes (batch completion, restart-resume, memory injection, memory
deletion, context isolation, interactive web, compaction mid-task) + concurrency (2 runs/1
thread), stale-worker fencing (kill mid-effect), duplicate-effect prevention, partial completion +
resume, context overflow + mid-task compaction, long delegated task (25-repo audit).

**Quantitative metrics:** task wall-clock p50/p95 (s), tokens per task (in/out), per-tool-call
overhead (ms), concurrent-run throughput (tasks completed/min at maxParallel), server RSS under
load (MB), recovery time after kill (s), continuation turns per task, duplicate-effect count
(must be 0).

**Go/no-go thresholds:**

| Criterion | Threshold |
|---|---|
| Functional parity | every compatibility-matrix cell filled or explicitly handled; all 7 defect-class scenarios pass on the candidate runtime |
| Latency | wall-clock p50 within +25% of TanStack baseline (overhead tolerance for the adapter) |
| Token efficiency | tokens/task within +15% (no systematic prompt bloat) |
| Tool overhead | added per-call dispatch overhead < 500 ms |
| Reliability | 0 duplicate effects; recovery after kill completes without redoing confirmed work |
| Resource | server RSS within 2× TanStack under the same load |
| Complexity accounting | LOC delta + new dependencies + integration surface reported alongside — the trade-off between performance, reliability and implementation complexity is explicit in the go/no-go |

---

## Traceability matrix — benchmark failures → root cause → capability → solution → acceptance test

Reconciliation: the research report's "seven defects" (D1-D7) cover the eight behavioral symptom
rows in `context/OpenMuse-Benchmark-Findings-and-Gaps.md` §3 (its D1 merges turn-end + save-step,
D3/D4/D7 merge the three memory rows); row 9 (browser profile brick) was infrastructure and is
already fixed on this branch.

| Req | Benchmark failures (rows) | Root cause (verified in code) | Required capability | Architectural solution | Acceptance test |
|---|---|---|---|---|---|
| **R1** Turn continuation + save | AUT-02, AUT-04, AUT-05, IR-06, LR-01, LR-02, WEB-01, WEB-02, PLAN-01 (first passes) | loop ends on final text; no host continuation check (tanstack-agent.ts:212-233); no server-side follow-up queue (409 lock) | completion criteria + continuation + steering/follow-ups | Pi `finishTurn`/`steer`/`followUp` (or host equivalent on TanStack) + `report_progress` unit manifest + bounded continuation | batch task completes all declared units across turn-ends; LR-02-style research writes its CSV |
| **R2** Post-restart discovery | IR-04 ×2, AUT-04 ×2 | no resume protocol; progress-note never re-read; wrong-task state checks | durable checkpoint + resume brief | TaskCheckpoint (inventory/nextAction) + restart injection + task↔thread binding (`chat-browsers` pattern) | IR-04 completes without redoing confirmed units; AUT-04 resumes from its progress-note |
| **R3** Memory injection | CHG-03 ×2, MEM-06 ×2, MEM-03 rerun | chat prompt (conversation.ts:461-476) contains no memories | injection at prompt assembly every turn | `memory-context` block appended to system prompt, all turns incl. continuations/resumes | language/style preferences applied in later turns without reminders |
| **R4** Memory deletion | MMY-03 ×2, MEM-02 ×2 | append-only store; no delete tool | memory CRUD | `MemoryStore.remove/supersede` + `forget_memory` tool | "forget X" → gone; new session does not recall |
| **R5** Context isolation | CHG-01, CHG-04, IR-02, AUT-05, LR-02 wrong-save | no scoping; task inventories/rules leak | scoped memory + per-task state | scope keys (user/thread/task) enforced at load; task notes stay local | no foreign thread/task content in any reply or save |
| **R6** Interactive web + takeover | WEB-03 ×2, BR-02 ×2 | chat web tool read-only; no takeover | interactive tools + human takeover | worker Playwright primitives as gated chat tools + `waiting_takeover` state + live view | selenium form filled without submit; takeover parks and resumes cleanly |
| **R7** Compaction state loss | AUT-03 rerun (obsidian.md) | compaction folds chat without pinning durable state | compaction preserves state | checkpoint before compaction; re-inject pinned state after | written-but-unverified file survives compaction and is completed |
| — infra | LR-05 blocked | browser 20-profile brick | session pool eviction | **already fixed on branch** (browser.ts LRU) — commit pending | LR-05 retest passed |

---

## Decision criteria (go/no-go — independent, evidence-based)

1. **Pi:** adopt iff (a) audit table A.1 confirms the loop/steering/follow-up/tool-lifecycle
   coverage without forking Pi, (b) every unfilled compatibility-matrix cell has an OpenMuse-side
   implementation cheaper than the capability is worth, (c) efficiency thresholds (§F) are met.
   Otherwise: keep TanStack; implement steering/follow-up host-side.
2. **DeepSeek work model:** adopt the evaluated subset (ReportState + delivered/read inputs +
   wake policy + recovery-note + deterministic outbound IDs) on the existing TaskWorker if it
   fixes R1/R2 failure classes; adopt the full transactional Engine only if the subset proves
   insufficient after the efficiency run. PGlite transactions make the full Engine feasible if
   warranted.
3. **Rakazo patterns:** individually, where they beat both of the above; otherwise references.
4. **Sequencing:** implementation is gated on approval of this document; the Pi spike is gated on
   Stage definitions; benchmark verification (§F protocol) gates every claim of "fixed".

## Phased implementation (contingent on approval of this document)

- **Phase 1:** `AGENT_BACKEND=pi` spike (pi-agent-core only) — fills matrix §C with real data,
  produces the efficiency baseline, Pi go/no-go.
- **Phase 2:** durable work model per the DeepSeek decision (subset or full Engine on PGlite
  transactions) — R1/R2.
- **Phase 3:** memory scoped CRUD + injection — R3/R4/R5.
- **Phase 4:** compaction pinning — R7.
- **Phase 5:** interactive browser + takeover — R6.
- **Phase 6:** full benchmark per §F protocol on both runtimes where applicable; workbook update.

Each phase: full gate (`pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm
build:web` + worker typecheck/`pnpm test:browser` where relevant) + dedicated tests. Commit the
pending `browser.ts` LRU patch before Phase 1.

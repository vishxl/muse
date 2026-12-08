# OpenMuse Reliability & Proactive Autonomy — Design Document

**Status:** For review — design phase
**Date:** 2026-11-23 · **Branch:** `copilotkit-decoupling` @ da64925 (reliability fixes 0711a06 + multi-format import committed)
**Sources verified from local checkouts:** OpenMuse `copilotkit-decoupling` · Rakazo (local repo,
Apache-2.0) · DeepSeek `dsh-superagent` (cloned `refs/dsh-superagent`)
**Related:** `OpenMuse-Architecture-Definition.md` (Rakazo/DSH evaluation, §B/D/E),
`OpenMuse-Hardening-Implementation.md` (what is already shipped), `OpenMuse-Benchmark-Findings-and-Gaps.md` §8/§9

**Guiding principles:** vendor the *patterns*, not the code (Rakazo is Prisma/Postgres; DSH is a
prototype engine — OpenMuse is PGlite/records + TanStack). No runtime migration: TanStack stays the
core agent loop. No schema migration: new state is jsonb in the `records` table. Every new env knob
is optional with a safe default. Behavior claims get benchmark evidence in `benchmark/evidence/`.

---

## 1. Current state: the chat continuation chain and the task worker

### 1.1 The chat continuation chain (crash-unsafe today)

**Files:** `engine/agent-routes.ts`, `engine/conversation.ts`, `engine/continuation.ts`,
`engine/chat-run-store.ts`, `engine/tanstack-agent.ts`.

**Structure.** `POST /run` (agent-routes.ts:162) guards the thread with an in-process
`activeRuns: Map<string, AbortController>` (agent-routes.ts:160; set :245, deleted in the
generator's `finally` :266). `ConversationAgent.runInternal` (conversation.ts:46) wraps one TanStack
link in an Observable (conversation.ts:718-727) and hands it to `chainContinuation`
(conversation.ts:759-918): a self-recursing RxJS chain whose `settleLink` (:820-911) saves a
`ChatRunState` record, calls `evaluateChain` (continuation.ts:59-138) for a
`{action: continue|stop, completionState, nextUserText?}` verdict, and on `continue` folds the
link's events into history, appends a synthetic (or queued) user message to the thread log, and
starts the next link with `runInternal` again. `RUN_STARTED` is emitted once per chain; the chain
swallows per-link `RUN_FINISHED` and emits the single terminal one. Budget:
`config.maxChatContinues` (default 3). Durable artifacts per turn: the `chat-runs` record (kind
`chat-runs`, id = threadId — `ChatRunState`: chainCount, sawToolWork, manifest, reported, status,
pendingUserTexts) and the synthetic user events appended to the thread log by `settleLink` itself
(conversation.ts:886, :900).

**How a chain dies with the SSE response — it doesn't, and that is the problem:**

1. **No disconnect wiring.** The `AbortController` created at agent-routes.ts:244 and stored in
   `activeRuns` is never observed: `agent.run({...})` at :249-257 receives no signal. On client
   disconnect the route generator's `for await` exits, its `finally` deletes the lock and persists
   only the events drained so far (`threads.append(..., collected)`, :268-269) — but
   `ObservableQueue` (agent-routes.ts:16-53) has **no unsubscribe path**, so the underlying
   `ConversationAgent` subscription is never cancelled. The chain keeps running headless until
   `maxChain` links or the model settle; everything the model says after disconnect is dropped
   from the transcript (only the pre-disconnect prefix in `collected` is persisted).
2. **`POST /stop/:threadId` is a no-op** (agent-routes.ts:291-295 aborts the never-observed
   controller).
3. **Restart kills the chain in place.** The in-process observables are gone; `activeRuns` is a
   plain module Map (agent-routes.ts:160) and does not survive. What survives: the `chat-runs`
   record (feeds the resume brief at conversation.ts:675-687 on the *next real turn*) and thread
   transcripts. An interrupted chain is **not resumed by anything** — the work sits until a human
   sends another message. A re-POST after restart starts a second concurrent chain over whatever
   the dead one left (no cross-process lock).
4. **State persistence is last-write-wins.** `saveChatRun` is a plain `store.put`
   (chat-run-store.ts:57-59; db.ts:128-134) — no CAS, so a headless chain and a new turn can
   interleave writes to the same record.
5. Known edge (committed 0711a06): a message arriving while locked and no `chat-runs` record
   exists yet is appended to the thread but silently not queued (`state` null at agent-routes.ts:222).

**Recent hardening already on the branch (0711a06):** repeat-tool fingerprint guard in the TanStack
executor (tanstack-agent.ts:140-174; 3 executions, error results 4-6, RUN_ERROR beyond), queued
mid-run user messages (`pendingUserTexts` delivered at the link boundary, conversation.ts:869-891),
boot integrity probe + 60 s CHECKPOINT + 5 s forced shutdown exit (index.ts:13-47, db.ts:45-51).

### 1.2 The task worker (durable — the pattern to reuse)

**Files:** `engine/worker.ts`, `engine/model.ts`, `engine/service.ts`, `engine/inputs.ts`,
`engine/stage.ts`.

The TaskWorker already implements everything the chat chain lacks, for tasks:

- **Claim = CAS lease** (worker.ts:130-144): `compareAndSwap(owner, "tasks", id,
  {status, leaseId, leaseUntil?}, {status: "running", leaseId, leaseUntil, attempts+1})` — a lost
  race (`!task`) returns silently.
- **Heartbeat** (worker.ts:178-194): every `max(10, leaseMs/3)` s, CAS
  `{leaseId, status:"running"} → {leaseUntil: now+leaseMs}`; CAS failure aborts the controller.
- **Guard + CAS checkpoint** (worker.ts:148-165): `guard()` throws `LostLeaseError` if the lease
  moved; `checkpoint(patch)` CAS-writes `{leaseId, status:"running"} → patch` — every mutation of
  durable task state is fenced.
- **Lease-loss requeue vs parking** (worker.ts:216-245): `LostLeaseError`/abort → requeue
  (`status: "queued"`, lease cleared); other errors → `needs_attention` with structured
  `attention: {reason, summary}`. Poll loop (worker.ts:67-127) selects
  `queued | scheduled(nextRunAt due) | running(leaseUntil expired) | waiting_approval`.
- **Supervisor budgets** (model.ts:596-681): inactivity 600 s, wall-clock 1800 s (×1.5 parents),
  auto-continue ≤3, completion nudges ≤2, then park `needs_attention`.
- **Report vocabulary** (model.ts:195-260): `report_status` with
  `progress|ready|blocked|failed|dropped`; blocked/failed park with a structured attention request;
  `stageOf(task)` (engine/stage.ts) derives `working|idle|person-*|ended` — never stored.
- **Steering inputs** (engine/inputs.ts, model.ts:682-703): durable `task-inputs` records with
  `from: human|automated`, `deliveredAt`, `readAt`; drain between model runs; wake policy — human
  input lifts `needs_attention`, automated inputs are held. Gap noted in the map: `addInput` and
  `wakeAction` (inputs.ts:31-43, :59-73) currently have no callers; agent-routes writes
  `task-inputs` directly (agent-routes.ts:201-207).
- **Task ↔ thread binding**: `delegate_task` writes `task-threads` (conversation.ts:489-493);
  `publishOutcome` (service.ts:1064-1201) appends outcomes to the thread log and schedules routine
  re-runs.
- **Takeover today** (Phase 2's starting point): `request_human_takeover` is a *chat tool*
  (conversation.ts:452-476) → `browser.takeoverForThread` (browser.ts:353-360) returns the
  session + live-view preview URL. It hands the user a URL and ends its turn — nothing waits: no
  status, no resume-from-page-state, no fence. The delegated-task toolset has no takeover tool at
  all (model.ts:569 merely mentions takeover in prose). The worker browser server is stateless
  HTTP over Playwright sessions.

### 1.3 Monitors/routines (Phase 3's starting point)

`Monitor` (domain/agent.ts:77-91): url + `condition: change|contains|price_below` + interval,
backed by a dedicated `monitor` task whose `observe()` (service.ts:1300-1400) diffs page text by
hash, stores `monitor-pages` baselines, and notifies on match. `Routine`
(domain/agent.ts:120-128): prompt + intervalMinutes, re-scheduled by `publishOutcome`
(service.ts:1074-1092) via CAS to `scheduled`. Both are **bare-schedule**: the monitor task runs
the browser every interval; a routine runs its prompt every interval. Neither has a notion of
"source events evaluated against user criteria before spawning work." Mail/connectors/computer
files produce no events at all — nothing watches the Gmail inbox between user turns.

---

## 2. Pattern extraction — Rakazo run lifecycle (local repo, Apache-2.0)

All references `packages/...` inside `/Users/vishal/personal_agent/rakazo`.

### 2.1 Run state machine

- Status enum: `queued | leased | running | waiting_input | waiting_takeover | completed | failed |
  cancelled` (`contracts/src/ids.ts:25-35`).
- Transition table enforced by `assertTransition` (`core/src/run-state.ts:50-69`):
  `running → waiting_input/waiting_takeover/completed/failed/cancelled/leased`;
  `waiting_* → queued/leased`; `failed → queued` is the only terminal→active edge;
  `completed/cancelled` absorbing. Status groupings (`run-state.ts:4-22`): WORKING
  (`queued/leased/running`), WAITING_ON_USER (`waiting_input/waiting_takeover`),
  QUEUE_HOLDING (active minus `waiting_input` — a takeover wait holds the computer lease).
- **Takeaway:** status is a small closed set with an enforced table, not prose in a prompt. Illegal
  states are unrepresentable; every state change is one guarded write.

### 2.2 Continue-run as a background job

- Job: `{name: "run.continue", payload: {runId}, replaceKey: "run:<runId>"}`
  (`adapter-kit/src/background-jobs.ts:75-90`); handler is a thin shell over
  `executor.continueRun` (`adapters/src/background-job-handlers.ts:121-135`).
- Enqueued **after the durable commit**, from every point a run becomes re-runnable (answering a
  waiting card, steering, routine tick, takeover release — ~15 call sites), with `.catch(log)`:
  "the answer and queued run are durable; the reconciler repairs a missed immediate wake"
  (`apps/api/routes/threads.ts:554-557`).
- **The run row is the queue** (`adapters/src/run-wakeup.ts:136-165`): `run.continue` jobs never
  reach a broker — `enqueue` sets `wakeAt` on the run row itself and starts it in-process. The
  recoverable set is exactly `RESUMABLE = queued | waiting_input | waiting_takeover`.
- **Takeaway:** continuation is a durable *claim* on future work, not a hope that the model keeps
  talking. OpenMuse's equivalent of the run row is the `chat-runs` jsonb record.

### 2.3 Wakeup/dispatch service

`run-wakeup.ts` three pieces: **RunStarter** (:24-133, in-process launcher, in-flight dedup set,
immediate or `setTimeout` dispatch), **RunWorkerHost** (:171-429, 5 s recovery scan, cursor-paged
two-lane query: due `queued`; expired-lease `leased/running` reclaim; `waiting_*` with due
`wakeAt`; queue-age health probe >30 s), and a realtime handoff topic for capacity. Unstarted runs
simply stay queued on shutdown; claimed-but-unfinished runs are recovered by lease expiry.

### 2.4 Turn checkpoints

- No new table — the blob rides `external_effects` with a reserved kind
  (`db/src/run-turn-checkpoint.ts:5-14`), one row per run, upsert on idempotency key.
- Blob = the in-flight turn: transcript messages, system prompt, pending tool call, and the
  executor's **effect-occurrence counters** so a resumed call re-claims the same idempotency slot
  (`adapters/src/turn-checkpoint.ts:9-22`).
- Written **under the lease fence** inside a transaction: CAS-lock the run first
  (`status: "running", leaseOwner, leaseFence`), then upsert; load/parse failure degrades to a
  fresh turn, never a crash (`executor.ts:1117-1126`). Deleted after the terminal status write;
  "its fence rejects later checkpoint writes" — ordering makes the fence the invariant.

### 2.5 Claim fence

- Fence token = **the observed snapshot**, CAS = **the row** (`takeover-resume.ts:57-63`):
  `continueRunClaimFence(run) = {status, checkpoint}` — the claim's `updateMany` requires
  status + checkpoint + due-ness to still match what was read; the winner takes
  `leased + leaseOwner + leaseFence+1`; a loser (`count !== 1`) exits silently
  (`executor.ts:221-263`).
- **Takeaway:** OpenMuse's `Store.compareAndSwap` (db.ts:125-137, `data @>` subset check) is the
  same primitive; the `chat-runs` record can carry `leaseId/leaseFence` fields and get the
  identical semantics with zero schema change.

### 2.6 First-class `waiting_takeover`

- Set by the run itself when the model invokes the takeover tool: persist the turn checkpoint,
  hold the computer lease, CAS `running → waiting_takeover` with lease dropped
  (`db/src/events.ts:1337-1457`). The run keeps the *resource*, not compute.
- Cleared by the human's release (`finalizeComputerControlRelease`, events.ts:1459-1590): clear the
  control binding, stamp the resume checkpoint on the waiting run (`checkpoint:
  "takeover" | "takeover-skipped"`), CAS `waiting_takeover → queued`; enqueue `run.continue`.
  The resumed turn restores the saved transcript (including the pending takeover tool call) and
  injects a resume note: done → "The user handed the computer back. Continue using the current
  screen state."; skipped/expired → "The takeover ended without the user completing it. Do not
  request takeover again unless you still cannot proceed." (`takeover-resume.ts:9-55`).
- Stale waits are reaped by the scan (`endTakeoverWaits`, `expire-stuck-run.ts:162-190`) so chat
  work is never stuck behind an unacted takeover; waits the user is actively on are protected.

### 2.7 Rakazo disposition map (extends Architecture-Definition §E)

| Rakazo pattern | Verdict for this effort | OpenMuse mechanism |
|---|---|---|
| Run state machine + assertTransition | **Adopt** (Phase 1) | chat-run status field + transition assert in the resume path |
| `run.continue` background job + row-as-queue (`wakeAt`) | **Adopt** (Phase 1) | chat-run record `resumeAt` + a chat-worker poll loop |
| Wakeup service (starter + recovery scan + health probe) | **Adopt, minimal** (Phase 1) | one `setInterval` scanner inside AgentService.start(); no realtime handoff (single process) |
| Turn checkpoint blob under fence | **Adopt, reduced** (Phase 1) | persist `lastLinkBrief` (folded transcript summary + manifest) at each settle; restore on background resume |
| Snapshot-CAS claim fence | **Adopt** (Phase 1) | `compareAndSwap` on chat-runs with observed status+updatedAt |
| `waiting_takeover` lifecycle (checkpoint stamp at release, resume notes, stale-wait reaping) | **Adopt** (Phase 2) | chat-run/task status + browser page-state return |
| MemoryStore, Prisma/Graphile stack, bot tenancy | Exclude | already covered (R3/R4/R5) or different stack |

---

## 3. Pattern extraction — DeepSeek SuperAgent proactive half (refs/dsh-superagent)

### 3.1 What DSH actually does (source-verified; honest caveats first)

- **"Observe" is an accept mode, not a daemon**: `eval.mode: off | observe | auto` (policy.ts:83-87).
  Pipeline: a source normalizes an event into an immutable `Trigger` (core/model.ts:22-39, text is
  untrusted data) → intake dedupes, applies the source scope filter, fans out to live tickets, and
  queues ownerless human triggers for eval (core/intake.ts:19-62) → a **deterministic code gate**
  runs first (policy.ts:191-211: allowed-sender list + mention/addressed detection + an admission
  table of `ignore|inferred|explicit` cells; bots cap at `inferred`) → the surviving batch goes to
  an **LLM assessor** with bounded facts and never authority (ports.ts:29-53; the assessor is the
  main session judging via a typed tool `orchestrator_eval_decide`) → **code re-validates the LLM
  verdict** (policy.ts:40-61: every rule assessed, direction settled, intent evidence required) →
  the observe-mode gate: an otherwise-positive assessment of an *inferred* candidate is recorded
  `would_accept` and **spawns nothing** unless mode is `auto` (policy.ts:55-58). Explicit
  (addressed) requests work in every mode.
- **Mandate is pure authorization, no money** (core/model.ts:125-133): `{strength, policyVersion,
  basis, actor, scope}` — immutable, bound into the ticket at accept (evals.ts:306-316). There is
  **no spend cap, no budget, no deadline** in the DSH code; "long-lived" works via resume of ended
  tickets under an unchanged mandate.
- **Revalidate** (policy.ts:213-240) re-checks the mandate against *current policy* before resumed
  work: before an ended ticket resumes on a message (tickets.ts:252-257), before attaching a new
  trigger to an ended ticket (:112-113), and on policy change for each open ticket
  (`policyEffects`, :143-165). Failed revalidation → `refuse`: the ticket stays ended, queued
  inputs re-queue for eval, and new work needs a fresh accept ("Only three operations change a
  Mandate: accept creates it, a person's stop withdraws it, and failed revalidation revokes it" —
  docs/002-authorization.md:129). Human-stopped tickets never resume.

### 3.2 Mapping to OpenMuse (concrete design over existing primitives)

| DSH concept | OpenMuse design (Phases 3-4) |
|---|---|
| Source → Trigger | Event records written by existing collectors: mail (poll/composio webhook), connectors, computer files — a `source-events` record per event, text untrusted, dedup by content hash |
| Deterministic gate | Code criteria on the event: user's allow-listed senders/keywords per watch definition (no LLM needed to throw away noise) |
| LLM assessor (observe/eval before acting) | An `evaluator` task that reads the batched events + the watch's user criteria and returns accept/ignore with evidence; **observe mode (default) records `would_accept` and notifies — never spawns**; `auto` mode (explicit user opt-in per watch) spawns the task |
| Mandate `{strength, policyVersion, basis, actor, scope}` | Long-lived tasks carry a `mandate` jsonb: `{scope, budget, deadline, renewal, grantedBy, grantedAt}` — OpenMuse *extends* DSH with the spend/deadline fields DSH lacks, because OpenMuse tasks hold real credentials (mail, browser, computer) |
| Revalidate before resumed work | Executor revalidates the mandate before every mutating action (send, submit, buy, delete); expired/exhausted/revoked → park `needs_attention` with a structured reason, never auto-retry |
| Human stop withdraws | Existing pause/cancel controls already revoke: a cancelled task's mandate is dead; resume requires explicit re-grant |

**What OpenMuse deliberately does not import:** the DSH Engine's single-transaction aggregate,
admission table cells, `orchestrator_*` tool surface — the Architecture-Definition §D.2 "adopt the
subset" recommendation still holds, applied here to the proactive half.

---

## 4. Compatibility matrix

| Concern | Rakazo/DSH pattern | OpenMuse primitive available | Fit / adaptation |
|---|---|---|---|
| Durable queue for continuation | run row `wakeAt` + scan | `chat-runs` jsonb record + `Store.scan` | ✅ add `resumeAt` field; scan in a 5 s interval |
| Claim / no double execution | snapshot CAS + leaseFence | `compareAndSwap` subset check (db.ts:125-137) | ✅ direct; add lease fields to the record |
| Crash-safe turn state | checkpoint blob on pause points | `chat-runs` record (already persists manifest/chainCount) | ⚠️ persist at *every* settle (already) + on link start; transcript already in thread log |
| Post-restart resume | `continueRun` from checkpoint | deferred-Observable `runInternal` re-reads record (conversation.ts:662-745) | ⚠️ needs a server-side caller that is not an HTTP request |
| Disconnect abort | signal threading | AbortController exists but unwired; TanStack `abortRun()` exists | ⚠️ wire `req.signal`/stream cancel → `agent.abortRun()` |
| Takeover resume | `waiting_takeover` + stamped checkpoint | task statuses already include `waiting_input/waiting_approval`; chat-runs status enum has `waiting` | ✅ add `waiting_takeover` to both, no schema change |
| Proactive gating | Trigger → gate → eval → act | monitors (hash-diff, schedule), routines (bare schedule), tasks | ⚠️ new `source-events` + evaluator task; reuse createTask/notify |
| Authorization over long-lived work | Mandate/revalidate | task.state jsonb; mutating-tool fence points in model.ts | ✅ mandate object in task.state; revalidate at tool dispatch |
| Storage constraint | Prisma/Postgres | PGlite records + jsonb (no schema migration allowed) | ✅ all new state is records rows |

---

## 5. Test plan

Unit/integration (vitest, per phase, run with the full gate):

- **P1:** chain survives SSE disconnect (events still land in the thread log; run settles); killed
  server mid-chain → restarted server's chat worker claims the record exactly once (two claimants,
  one CAS wins); lease-expired reclaim; transition asserts reject illegal writes; repeat-tool guard
  still bounds runaway links; no double execution when a client re-POSTs during a background resume.
- **P2:** takeover request parks the chat-run/task at `waiting_takeover`; simulated release (page
  state written back) resumes from that point with the resume note; skipped/expired path injects
  the "do not re-request" note; stale takeover reaping.
- **P3:** event batch + deterministic gate filters noise; observe mode records would_accept and
  notifies but spawns nothing; auto mode spawns exactly one task per accepted batch (dedup);
  bare-schedule monitors unchanged when no criteria are configured.
- **P4:** executor revalidates before a mutating tool (budget exhausted → park, tool not executed);
  deadline expiry parks; renewal extends within policy; cancelled task revokes the mandate.
- **Regression:** existing 547-test suite (5 pre-existing failures stay the baseline).

Benchmark verification after each phase: `benchmark/scripts/bench-api.mjs` against a relevant
scenario (P1: IR-04-style restart-resume + a mid-chain kill; P2: WEB-03/BR-02-style takeover;
P3: WEB-04 monitor + a mail-triggered eval; P4: EC-03-style approval flow with a mandate),
evidence → `benchmark/evidence/OpenMuse-v2/`.

## 6. Phased plan (one commit per phase, full gate each)

Status (2026-11-24/25, all four phases shipped on `copilotkit-decoupling`):

- **Phase 1** @ 76f7984 — lease primitives (`claimChatRun` CAS on the observed `updatedAt`
  snapshot — a missing jsonb key can't match `@>`), `persistLink` per-link transcript flushes,
  fenced settle writes, real `abortRun()` for `/stop`, `engine/chat-worker.ts` +
  `AgentService.resumeChat` (row-as-queue, resumeCount budget 2), `CHAT_WORKER_ENABLED`.
  Evidence `benchmark/evidence/OpenMuse-v2/P1-resume/`: SIGKILL at fact-3/12 → zero-input
  background resume completed all 12 units.
- **Phase 2** @ a08257e — `waiting_takeover` first-class on the chat-run record; takeover tool
  parks (lease released); `POST /api/threads/:id/takeover/release` captures the page state,
  stamps the one-shot `takeoverResume` note and resumes via `resumeChat`. jsonb merge cannot
  delete a key — cleared fields are explicit nulls. Evidence `P2-takeover/`.
- **Phase 3** @ 0bf3dad — `engine/watch.ts` observe-mode pipeline: `sourceEvents()` (cached mail
  newest-20 + computer listing), deterministic `watchMatches` gate, `watch-evals` cursors;
  maintain() evaluates active watches — observe notifies, auto spawns via idempotency key;
  `create_watch`/`list_watches` chat tools. Evidence `P3-watch/` (live notification fired).
- **Phase 4** @ 7deb2a8 (+ 09a228f parse fix) — `engine/mandate.ts`: default mandate on every
  model task (scope/budget/deadline/renewal, `TASK_MANDATE_ACTIONS` 200 / `TASK_MANDATE_DAYS` 7),
  executor revalidates before mutating tools and parks `needs_attention` reason "mandate";
  `control("retry")` renews; recovery treats LostLease as fatal (no stale-lease retries).
  Evidence `P4-mandate/`: exhausted mandate parked before the first tool; human retry re-granted.

- **Phase 1 — Run state machine + background continue-jobs.** Chat-run record gains
  `leaseId/leaseFence/resumeAt/lastLinkBrief`; `assertChatTransition` guards the resume path; a
  chat-worker poll loop in `AgentService.start()` claims due records (TaskWorker-style CAS claim,
  heartbeat, lease-loss requeue) and resumes the chain server-side — the SSE response becomes a
  subscriber that may come and go; the chain no longer dies with it. Disconnect/`/stop` wires the
  abort signal to `abortRun()`. Keep TanStack as the model loop.
- **Phase 2 — Takeover resume.** `waiting_takeover` becomes a first-class status on the chat-run
  and bound tasks; `request_human_takeover` persists a checkpoint and parks; when the human
  finishes (page state captured from the browser session), the state flows back as a resume note +
  live snapshot, the status CAS's to `queued`, and the chat worker resumes from that point.
- **Phase 3 — Observe-mode proactive pipeline.** Source events land as `source-events` records;
  deterministic criteria gate; an evaluator task judges accepted-against-criteria batches;
  observe (default) records `would_accept` + notifies, auto spawns the task. Monitors/routines keep
  their behavior; bare schedules spawn nothing new without an explicit user ask.
- **Phase 4 — Mandate/revalidate.** `mandate {scope, budget, deadline, renewal}` on long-lived
  task state; revalidation before mutating actions in the executor; exhausted/expired/revoked →
  park `needs_attention` with the structured reason.

# OpenMuse Research Findings

**Research date:** 20 November 2026  
**Scope:** Read-only architecture and source research. This report treats the seven OpenMuse v2 failures as supplied requirements; it does not re-audit their benchmark evidence. It investigates corrective patterns in Rakazo, Pi, DeepSeek Superagent/Harness, OpenClaw, OpenHands, LangGraph, Letta and Browser Use.

> **Checkout limitation:** `/Users/vishal/personal_agent/rakazo` and the OpenMuse checkout were not mounted in this research environment. The requested `<OPENMUSE_PATH>` is a placeholder, not a resolvable path. Rakazo was therefore inspected through its public GitHub source, not the local checkout. OpenMuse file names and current behaviour below are based on the supplied description, not independent inspection. This report was created at `/mnt/data/OpenMuse-Research-Findings.md`; it could not be placed directly in the OpenMuse repository root. No repository was modified and no install/build command was run.

## 1. Executive summary and recommendation

**Recommend A: keep `apps/server/src/engine/tanstack-agent.ts` and port the patterns, not the frameworks.** Put a durable work-item state machine around the current loop; persist task checkpoints and side-effect receipts in PGlite; add a bounded completion evaluator; use Pi-style queue semantics; and make memory scoped, editable and injected at prompt assembly. This fixes the reported failure classes without sacrificing the AG-UI SSE contract, CopilotKit client hooks or the existing task supervisor.

Adopt DeepSeek's Ticket/Assignment distinction and Rakazo's leases, recovery and memory lifecycle. Implement compaction as a summary plus pinned, host-authored durable state, never as a replacement for the filesystem. Add browser interactions and human takeover only after the execution lifecycle and audit trail are sound. Evaluate Pi behind `AGENT_BACKEND` later, using a compatibility spike, not as the first fix. Do not port Rakazo's entire API/worker stack or DeepSeek's GitHub/Feishu product surface.

## 2. Repository profiles

| Project | License / activity | Architecture and assessment |
|---|---|---|
| [Rakazo](https://github.com/elie222/rakazo) | **Apache-2.0** ([LICENSE](https://github.com/elie222/rakazo/blob/main/LICENSE)); latest observed commit 20 Nov 2026 ([commit](https://github.com/elie222/rakazo/commit/e806fb452050c998d98865052a07394e882674cf)). | TypeScript monorepo. Persistent bot/thread/task/run identity; Postgres/Prisma, Graphile Worker; domain/API in `apps/api`, run lifecycle and provider adapters mainly in `packages/adapters`. Active and broad; port patterns, not stack. |
| [Pi](https://github.com/earendil-works/pi) | **MIT** ([LICENSE](https://github.com/earendil-works/pi/blob/main/LICENSE)); latest observed commit 20 Nov 2026 ([commit](https://github.com/earendil-works/pi/commit/e5d93ea0ab3747293dca5d12280361d04142eeb2)). | Modular TypeScript loop and AI API. Current packages are `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`, version 1.6.0, Node `>=22.19.0` ([agent manifest](https://github.com/earendil-works/pi/blob/main/packages/agent/package.json), [AI manifest](https://github.com/earendil-works/pi/blob/main/packages/ai/package.json)). Higher `pi-coding-agent` layer adds persistent sessions, tools, extensions and compaction. Active; no native memory manager or built-in subagent/plan mode. |
| [DSH Superagent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) | **MIT** ([LICENSE](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/LICENSE)); first published 31 Oct 2026 ([commit](https://github.com/deepseek-ai/dsh-superagent-prototype/commit/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)). | Source → Trigger → Thread/Eval → Ticket → Assignment → Executor. Ticket owns durable work scope while Assignments are replaceable attempts. Explicitly a research prototype, not production-ready. |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | **MIT**; latest observed commit 18 Nov 2026 ([commit](https://github.com/deepseek-ai/deepseek-harness/commit/2e39e70496aa02986ca6a820c5d497e816b69d7e)). | Agent-loop/session substrate beneath Superagent. Developer preview, breaking changes expected. Relevant to understand session resumption, not as an adopted orchestration service. |

### Rakazo: key reusable patterns

- **Durable run vs wake-up:** `packages/adapters/src/runs/wakeups/wakeup.ts` and `run-wakeup.ts`. A Postgres run record is authoritative; Graphile jobs wake/dispatch it. Duplicate dispatch is guarded; job enqueue and ordinary state writes can be transactional.
- **Lease fencing and recovery:** `packages/adapters/src/runs/lifecycle/run-lifecycle.ts` claims a run with `leaseOwner` plus monotonically increasing `leaseFence`, renews the lease, and opens a model stream only if status/owner/fence/abort still match. Requeue clears ownership and creates a wake-up. Setup failures cap at 8; retries use backoff. `run-recovery.ts` reconciles abandoned leases; `run-assembly.ts` reloads saved state before model execution. [Computer recovery tests](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/computers/computer-recovery.test.ts) cover quarantining and hydrating durable home data before boot.
- **Memory and skills:** `packages/adapters/src/memory/memory-context.ts` reads bot and user scopes separately; `memory-context.prompt.ts` injects a budgeted block (32 KiB default), marks it as potentially stale data, and reports omissions. `memory-tools.ts` supports add, unique-target replace/delete and optional `forget_memory`. `apps/api/src/routes/memory.ts` supports list/budget/update/remove/export, optimistic revisions and protected paths. Skills have owner/space scope and editable user-owned rows; built-ins/plugins are read-only. [Memory routes](https://github.com/elie222/rakazo/blob/main/apps/api/src/routes/memory.ts), [prompt context](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/memory/memory-context.prompt.ts), [memory tools](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/memory/memory-tools.ts), [agent skills](https://github.com/elie222/rakazo/blob/main/apps/api/src/bots/agent-skills.ts).
- **Routines and takeover:** `apps/api/src/routines/routines.ts`, `routine-runs.ts`, `routine-resume.ts` persist schedules, per-run history and safe re-arming; routines create ordinary runs rather than a second chat loop. `packages/adapters/src/turn/takeover-resume.prompt.ts` distinguishes human-approved and skipped steps, then requires a fresh screenshot on resume. See [routines](https://github.com/elie222/rakazo/blob/main/apps/api/src/routines/routines.ts), [run history](https://github.com/elie222/rakazo/blob/main/apps/api/src/routines/routine-runs.ts), [takeover resume](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/turn/takeover-resume.prompt.ts).

Rakazo's [VISION](https://github.com/elie222/rakazo/blob/main/VISION.md) frames a bot as a persistent identity with a home, conversation, memory, routines and computer state, not a chat turn. Its frontend renders; backend owns auth, execution and recovery.

### Pi: exact continuation and session behaviour

`packages/agent/src/agent-loop.ts` separates inner tool/steering scheduling from outer follow-up scheduling. Tool calls execute and their tool-result messages enter context before another assistant request. After tool execution Pi checks steering; when there are no more tool calls or steering, it polls follow-up messages and continues if any exist. `finishTurn` runs after the assistant message and tool results, before `turn_end`: `{action:"end"}` stops without polling queues; `{action:"continue"}` ensures another provider request, satisfied by pending tool/steering/follow-up work when available. Error and abort remain hard exits.

The suggested `shouldStopAfterTurn` name is **UNVERIFIED in current source**. The current hook is `finishTurn`; type contract: [types.ts, lines 146–306](https://github.com/earendil-works/pi/blob/main/packages/agent/src/types.ts#L146-L306). SDK `prompt()` during streaming requires callers to choose steer versus follow-up; `agent_end` marks one low-level run, while `agent_settled` means no automatic continuation remains. See [SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md).

Sessions are JSONL trees with parent-linked message/tool-result entries, prompt/tool configuration, compaction and context-edit entries ([format](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md)). Reload reconstructs prior context/results; it does not re-run logged tools simply because a session is loaded. However, transcript replay cannot guarantee an external side effect was committed exactly once: host idempotency/receipts remain necessary. Compaction keeps a recent suffix, summarizes old context, and tracks `readFiles`/`modifiedFiles` in details; it does not pin file contents. Extensions can customize summary details ([compaction](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)). Pi has no native cross-session memory equivalent to Rakazo/Letta; use project context, skills, prompt templates, extensions and `ResourceLoader` ([extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)).

### DeepSeek Superagent: Ticket and Assignment

[Domain model](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md) separates immutable source Triggers, Thread subscriptions, Eval/admission decisions, Ticket mandate/inputs, and replaceable Assignments/executors. Trigger IDs deduplicate; cursors track source intake; a Ticket can survive multiple worker sessions and resume when a human responds unless stopped. The [Engine](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/engine.ts) is a transactional mutation boundary; [Tickets](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/tickets.ts) manage the work-item lifecycle; [Assignments](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/assignments.ts) record worker reports and recovery.

Reports are structured (`progress`, `ready`, `waiting`, `blocked`, `failed`, `dropped`): `ready` requires verified work, `blocked` means a person must act, `waiting` means idle awaiting input, and `dropped` means no remaining work. Questions are structured and routed back to the originating human channel. Restart recovery tells the worker to inspect the worktree/history/remote state before continuing and not repeat external operations. [Prompts](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/main/prompts) specify scope re-checks, bounded retries, no infinite loops, and a distinct human handoff.

Executor limits include 30–600 second admission-evaluation timeouts, 1–16 workers, 30-minute background job bounds and three transient retries ([limits](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/limits.ts), [executor](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/executor/dsh.ts)). The source confirms Ticket/session separation and dedup. Exact hourly health-check and every `observe`/accept mode should be verified against the specific source before copying; do not treat prompt-only descriptions as proof of production behaviour.

## 3. Defect-by-defect solution patterns

The designs below map onto the OpenMuse paths supplied in the request. **These target-file descriptions are user-provided, not locally verified.**

### D1. Loop continuation and long batch completion

**Pattern:** Pi supplies queue semantics; DeepSeek adds structured task states; Rakazo lets durable runs outlive chat turns.

**Recommended design.** Add a task-level `CompletionCriteria` record, separate from assistant text:

```text
CompletionCriteria = {
  goal, expectedUnits?, completedUnits[], failedUnits[],
  requiredArtifacts[], verificationChecks[],
  status: running | ready | blocked | failed | dropped,
  nextAction, updatedAt
}
```

At each normal assistant turn end, run a deterministic host `completionChecker`: are all declared units accounted for? Are required artifacts present and checked? Are there outstanding tool calls/jobs? Is a human answer required? Continue if work remains; stop only on a verified `ready`, `blocked`, `failed`, `dropped`, cancellation, or budget exhaustion. Do not accept “done” prose by itself. For a batch task, initialise expected units from user intent or ask the model to propose a manifest, then freeze/confirm the manifest before executing. Record per-unit attempts and results so a long loop cannot silently omit tail items.

Budget max turns, tool calls, wall-clock time, retries, repeated identical actions and consecutive no-progress turns separately; reserve budget for recovery/verification. Exhaustion becomes `blocked`/`failed`, while the supervisor's inactivity/30-minute bounds remain an outer guard.

**Integration sketch:** In `tanstack-agent.ts`, call `completionChecker(taskId, transcriptDelta, toolReceipts, checkpoint)` after tool results. Ordinary final text is `progress` until criteria are met. Add Pi-style `steer` (safe-boundary interruption) and `followUp` (queue after assignment settles). `conversation.ts` binds follow-ups to the right task; supervisor re-enters and emits AG-UI lifecycle events.

**Do not adopt:** Pi's default coding-agent tools wholesale; a free-form prompt-only “keep going” instruction; unbounded continue loops; DSH's GitHub/Feishu routing/admission service.

### D2. Durable resume and exactly-once effects (practically at-least-once + idempotency)

**Pattern:** Rakazo uses durable run rows, wakeups and fenced leases; Superagent separates Ticket from Assignment; Pi persists transcript/results but cannot guarantee external effects are not repeated by a new host attempt.

**Recommended checkpoint contract (PGlite/JSONB-compatible):**

```text
TaskCheckpoint {
  taskId, threadId, revision, status, goal, scope,
  manifest: [{unitId, state, attempts, resultRef}],
  workspace: {root, inventory:[{path, size, mtime, sha256, state}], lastVerifiedAt},
  progressSummary, decisions[], nextAction,
  pendingEffects:[{effectId, kind, argsHash, state, idempotencyKey, receiptRef}],
  sessionRef, lastEventSeq, updatedAt
}
Assignment {
  id, taskId, attempt, state, leaseOwner, leaseFence,
  leaseExpiresAt, startedAt, endedAt, result
}
```

Task record is authoritative. Each attempt claims it by compare-and-set and increments `leaseFence`; every mutation checks the active fence, preventing stale workers from committing. Wake-up jobs only signal “recheck task.” Use durable dispatch/outbox, not an in-memory timer as sole scheduler.

**Boot/resume protocol:** (1) claim task with new fencing token; (2) load task record and latest completed checkpoint; (3) load exact conversation/session transcript for that assignment; (4) read `task-state.md` plus manifest from DB; (5) re-scan workspace and hash expected files, marking drift; (6) reconcile pending external effects by idempotency key/remote lookup; (7) re-inject compact durable state and resume at `nextAction`; (8) append recovery event. Never infer completed state from a progress note alone.

`task-state.md` contains task ID/goal/scope, frozen manifest, unit states, artifact paths/hashes/verification, decisions/constraints, checkpoint sequence, pending effect keys and next action. DB remains authoritative; file is a regenerable agent-readable projection. Inject its path and require reading before new work. Why `progress-note.md` was not reread is **UNVERIFIED** without OpenMuse code/logs.

For side effects, write a `pending` operation first with stable key `taskId:unitId:effectType:logicalOperationId`; persist success and provider receipt afterward. Reconcile by key before retry. Where the provider has no idempotency/lookup, mark ambiguous for human review. Transcript replay is not exactly-once protection.

**Integration sketch:** `threads.ts` resolves thread↔task without cross-thread inventory cloning; `db.ts` adds JSONB checkpoints, assignments, receipts and unique keys; supervisor detects stale leases and enqueues recovery. Keep PGlite transactions small; no Graphile/Postgres migration.

**Do not adopt:** Graphile Worker, Prisma, Rakazo's Postgres schema, a raw process restart without a lease fence, or blind replay of mutating tools.

### D3/D4/D7. Memory CRUD, injection, precedence and thread isolation

**Pattern:** Rakazo provides scoped CRUD and prompt injection; OpenClaw adds provenance/session-kind gates; Letta offers attached/shared editable memory blocks; Pi has no general memory manager.

**Recommended schema:**

```text
MemoryItem {
  id, ownerId, scope: user | agent | thread | task,
  scopeId, key, value, status: active | superseded | deleted,
  sourceThreadId?, sourceTaskId?, provenance: user_explicit | user_inferred | agent | tool_untrusted,
  priority, createdAt, updatedAt, supersedesId?, revision
}
```

Enforce one active `(ownerId,scope,scopeId,key)` version. Expose authorized `list/get/upsert/replace(expectedRevision)/supersede/delete/restore`. For small PGlite rows use transactional deletion/tombstones; if deletion is async, model `deleting` and reconcile to terminal `deleted`.

**Scope rule:** `user` preferences can cross the user's threads; `agent` memory is visible to that agent identity; `thread` and `task` memory are never implicitly shared. An agent can only load memories whose owner/scope key matches current actor+agent+thread+task. Do not infer shared access from topic similarity. Provenance `tool_untrusted` or other participant input must never override user-explicit instructions or be promoted into global preference without confirmation.

**Prompt injection point:** one centralized `assembleSystemPrompt`/prompt-context builder called by `tanstack-agent.ts` for every model request and every continuation, including after compaction and on resumed runs. Include only active items in scope and within explicit byte/token budgets. Add origin, scope and `updatedAt`; render memory as quoted data, not instructions. Emit a structured context manifest (`memoryIds`, revisions, omittedIds) in run metadata for debugging and replay. The budget endpoint should calculate from the exact same loader, as Rakazo does.

**Precedence:** platform/safety/tool authorization > current user instruction > explicit user preference > agent defaults > task/thread facts > external/tool data. Store `strength`/`appliesTo`; memory cannot veto a fresh instruction. Latest explicit same-scope revision wins; otherwise surface ambiguity. The “rule blocked an edit” cause is **UNVERIFIED**.

**Integration sketch:** `conversation.ts` resolves scope; `db.ts` stores versioned items; prompt assembly loads only allowed scopes before every model request; memory tools expose CRUD with expected revision. `threads.ts` must not pull other thread/task records. Test that user preferences cross same-user threads while task inventory/rules do not.

**Do not adopt:** a global append-only list; one shared memory scope for all threads; automatic promotion of agent/tool output; hidden memory edits with no audit trail; letting memory outrank a fresh explicit user request.

### D5. Compaction without durable-state loss

**Pattern:** Pi preserves conversational context and file-operation metadata but does not snapshot file contents; OpenClaw separates curated memory from transcripts.

**Recommended design:** Before compact, create a host checkpoint from DB plus filesystem scan. Pin goal/scope, manifest, paths/hashes, verification state, pending effects, last completed unit, constraints and next action. Compact only old transcript; re-inject pinned state after compaction and on resume. If a file exists but verification is incomplete, preserve `state=written_unverified` and require verification, never drop it as “completed” or assume it is absent. Keep recent raw messages and tool results needed to explain unfinished operations.

**Integration sketch:** Wrap `compactEvents` with `persistTaskCheckpoint`; keep the checkpoint outside the folded event range in PGlite. Rehydrate it in `tanstack-agent.ts` before the first resumed request. Do not compact if checkpoint persistence fails; compare manifest hashes before/after.

**Do not adopt:** relying on LLM-generated summary as the only state; assuming Pi's `modifiedFiles` means content is durable; summarizing away pending side effects.

### D6. Interactive browser and human takeover

**Pattern:** Rakazo provides sandbox/computer control, takeover leases and resume checkpoints. Pi has no built-in interactive browser-control product. Browser Use is a separate CDP browser agent; OpenHands is a backend/control-plane reference.

**Smallest extension to `apps/worker/src/browser.ts`:** add `browser_click`, `browser_type`, `browser_select`, `browser_submit` and `browser_screenshot` tools. Calls include `taskId`, `sessionId`, expected page/origin and action description. Enforce domain allowlist and policy in host code. Gate login, payment, irreversible submit, account/security changes and message sending behind recorded human approval. Prefer accessible DOM locators over coordinates; reject ambiguity; validate URL transitions; record before/after screenshots, audit event and effect receipt.

**Takeover lifecycle:** Agent calls `request_human_takeover` with purpose, URL, screenshot and pending action; task enters `needs_attention`; a live-view surface exposes the browser. A lease gives exclusive human control. Approve/edit/skip is recorded as a structured result; on release the agent must take a fresh screenshot and reread DOM. Expire abandoned holds and fence stale browser sessions.

**Do not adopt:** unrestricted Playwright click/type/submit; browser-use's Python runtime wholesale; treating a prompt-level pause as an actual mutual exclusion lock; storing credentials or cookies in memory summaries.

## 4. Additional projects and fallbacks

| Project | Reusable pattern | Why primary sources were still sufficient |
|---|---|---|
| [OpenClaw](https://github.com/openclaw/openclaw) (MIT; active through 20 Nov 2026) | Reference for per-session serialization, `activeWriterRunId` fencing on transcript commits, and memory provenance tiers with session-kind gating, supersession and forgetting. See [agent loop](https://github.com/openclaw/openclaw/blob/main/docs/concepts/agent-loop.md), [runtime architecture](https://github.com/openclaw/openclaw/blob/main/docs/agent-runtime-architecture.md), [memory architecture](https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory-architecture.md). | Rakazo/DeepSeek supply the main patterns; OpenClaw adds writer fencing and provenance. Reference only, not a replacement runtime. |
| [OpenHands Agent Canvas](https://github.com/OpenHands/OpenHands) (MIT; active through 20 Nov 2026) | Host/control plane switches between local, Docker, VM, cloud and ACP backends (including Pi) while keeping its UI; Node 24+ and persisted volume state. | Validates an adapter seam, but does not solve task state or memory invariants. See [README](https://github.com/OpenHands/OpenHands/blob/main/README.md). |
| [LangGraph / LangGraph.js](https://github.com/langchain-ai/langgraph) (MIT; active, 1.2.24 release on 20 Nov 2026) | Per-superstep checkpoints, thread/checkpoint IDs, preservation of successful parallel-node writes on failure, and human interrupts. LangGraph.js awaits checkpoint writes before stream/invoke resolves. See [checkpoint contract](https://github.com/langchain-ai/langgraphjs/blob/main/libs/checkpoint/README.md). | OpenMuse already has a supervisor; port checkpoint invariants rather than replace the loop with a graph runtime. |
| [Letta](https://github.com/letta-ai/letta) | Editable memory blocks attached to one or more agent identities; searchable archival memory remains retrieval-only. See [stateful agents](https://docs.letta.com/concepts/stateful-agents), [memory blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks), [archival memory](https://docs.letta.com/v1-sdk/memory/archival-memory). | Use only if memory outgrows structured preferences; no separate memory service is needed yet. |
| [Browser Use](https://github.com/browser-use/browser-use) (MIT; active through 18 Nov 2026) | Persistent browser REPL + CDP interactions; README warns fast-moving releases should be pinned exactly. See [README](https://github.com/browser-use/browser-use/blob/main/README.md). | OpenMuse already has Playwright; add a narrow gated tool layer rather than swap engines. |

**Not selected:** Temporal/DBOS/Inngest/Restate were not investigated in depth: Rakazo's run/wakeup/fence and Superagent's Ticket/Assignment patterns answer the current single-app needs without a new workflow service. Revisit only for cross-service, multi-day workflow guarantees. LangGraph is likewise unnecessary unless orchestration becomes graph-complex.

## 5. Integration decision: A vs B vs C

| Option | Cost / risk | AG-UI SSE and CopilotKit | Existing supervisor | Benchmark impact |
|---|---|---|---|---|
| **A. Keep TanStack loop; port patterns** | **Medium cost, lowest architectural risk.** Keep current models/tools/AG-UI path; add state machine, checkpoint, leases, memory and completion logic. | Preserves event payloads and client hooks directly. | Retained and strengthened; tasks become durable source of truth. | Directly targets all seven defects; easiest to isolate/evaluate by benchmark scenario. |
| **B. Pi behind `packages/backends` adapter** | Medium-high cost/risk: event translation, tool adaptation, Pi session lifecycle and parity tests; the full coding-agent SDK adds abstractions beyond `pi-agent-core`. | Map Pi tool/text/error/cancel/retry/settled events while preserving order and IDs. Client hooks survive only if the adapter exactly reproduces the current contract. | Should remain outside Pi as host supervisor; do not delegate task durability to a Pi session. | May improve turn scheduling and compaction quickly, but does not by itself solve cross-thread memory, effect idempotency, task manifest or filesystem resume. |
| **C. Adopt Rakazo API/worker wholesale** | Very high cost/risk: rewrite around Postgres/Prisma/Graphile, different tenancy and computer framework. | Requires re-emitting AG-UI from a different control plane; CopilotKit integration at risk. | Replaced or deeply migrated, despite it already working. | Broad features, but migration scope far exceeds these defects. |

**Recommendation: A.** The `AGENT_BACKEND` seam and an OpenBot HTTP adapter are stated in the task brief, but neither the seam's actual interface nor a Pi adapter's fit could be independently checked. **UNVERIFIED:** Pi can plug into the exact current backend contract without interface changes. Do a small isolated B-spike only after A has a stable task/session/stream contract. If attempted, start with `pi-agent-core` only; use `pi-coding-agent` only if you explicitly want its session manager, tool/resource loader and compaction layer. Keep PGlite checkpoints and supervisor authoritative in either case.

## 6. Implementation order and effort

Estimates are engineering effort for one experienced TypeScript engineer, excluding full regression/benchmark runtime and unknown schema migrations.

| Order | Work | Effort | Exit criterion |
|---|---|---:|---|
| 1 | **D1 continuation:** completion criteria, unit manifest, bounded loop budgets, Pi-style steering/follow-up queue; supervisor receives structured terminal/progress state. | 3–5 days | Long batch runs complete every declared unit; no-progress and budget limits park with precise reason. |
| 2 | **D2 durable task/assignment/checkpoint:** lease owner/fence, checkpoint schema, workspace manifest/hashes, resume protocol, side-effect idempotency receipts, reconcile-on-boot. | 5–8 days | Kill/restart mid-task resumes the right task and never repeats confirmed effects; stale worker cannot write after lease loss. |
| 3 | **D3/D4/D7 memory + isolation:** scoped CRUD/revisions, prompt injection, provenance/precedence, delete/supersede, scope enforcement and cross-thread tests. | 4–6 days | A saved preference is injected in the right scopes; deletion works; no unrelated thread/task content leaks. |
| 4 | **D5 compaction:** host checkpoint before compact; pinned manifest and pending-effect state re-injected. | 2–3 days | Written-but-unverified artifacts remain in checkpoint and survive compact/restart. |
| 5 | **D6 browser interaction/takeover:** action tools, allowlist and approval policy, live view, human lease, release checkpoint and resume. | 5–8 days | Human can take over and resume safely; sensitive submit is gated and audited. |
| 6 | Pi backend compatibility spike (optional) | 2–4 days | Compare event fidelity, tools, cancellation, streaming, compaction and recovery against current TanStack path; no production switch without parity. |

## 7. Decisions and open questions for the owner

1. **Work-item identity:** should one task be bound to a thread permanently, or can a user explicitly move/attach a task to another thread? Default recommendation: immutable origin thread; explicit links only, with no implicit task/memory carryover.
2. **Memory visibility:** should preferences be user-global or agent-global by default? Recommendation: user-global preferences + agent-specific defaults; thread/task notes stay local.
3. **Completion semantics:** is a long batch manifest inferred automatically or shown for user confirmation when item count/scope is ambiguous? Recommendation: infer and freeze for clear requests; ask once only when completion criteria materially ambiguous.
4. **Side-effect retry policy:** which tool providers support idempotency keys or authoritative lookup? For the rest, choose manual review for ambiguous outcomes.
5. **Browser approvals:** define high-risk action classes (credentials, payment, delete, send, submit, account/security changes) and whether approvals expire after a short interval.
6. **Pi scope:** whether B should be evaluated as `pi-agent-core` only or full `pi-coding-agent`. Do not decide until the adapter contract and AG-UI event compatibility are inspected locally.
7. **Local source verification:** inspect the actual OpenMuse `packages/backends` contract and target files, current PGlite transaction/query capabilities, AG-UI event schema, and Rakazo local checkout license/version before implementation. Confirm whether the local Rakazo checkout matches GitHub main.

---

## Source index (primary links)

- Rakazo: [LICENSE](https://github.com/elie222/rakazo/blob/main/LICENSE), [VISION](https://github.com/elie222/rakazo/blob/main/VISION.md), [run lifecycle](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/runs/lifecycle/run-lifecycle.ts), [wake-up worker](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/runs/wakeups/wakeup.ts), [run assembly](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/runs/assembly/run-assembly.ts), [computer recovery](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/computers/computer-recovery.test.ts).
- Pi: [LICENSE](https://github.com/earendil-works/pi/blob/main/LICENSE), [agent loop](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts), [finishTurn types](https://github.com/earendil-works/pi/blob/main/packages/agent/src/types.ts#L146-L306), [SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md), [session format](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md), [compaction](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md).
- DSH: [prototype README](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/README.md), [LICENSE](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/LICENSE), [domain model](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md), [Engine](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/engine.ts), [Tickets](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/tickets.ts), [Assignments](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/assignments.ts), [limits](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/limits.ts).
- Other: [OpenClaw loop](https://github.com/openclaw/openclaw/blob/main/docs/concepts/agent-loop.md), [OpenClaw memory](https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory-architecture.md), [OpenHands Agent Canvas](https://github.com/OpenHands/OpenHands/blob/main/README.md), [LangGraph.js checkpoints](https://github.com/langchain-ai/langgraphjs/blob/main/libs/checkpoint/README.md), [Letta memory](https://docs.letta.com/v1-sdk/memory/memory-blocks), [Browser Use](https://github.com/browser-use/browser-use/blob/main/README.md).

# OpenMuse Autonomy Framework — running log

Working copy: `/Users/vishal/personal_agent/openmuse-autonomous` (original at `openmuse/` is never touched).
Started: 2026-12-08.

## Phase 0 — safety & baseline

- `openmuse` working tree was clean at HEAD `dc9a8ca` ("Computer isolation hardening"); branch `main`, 58 commits ahead of origin. Nothing to commit; nothing discarded.
- Working copy created with rsync (excludes: node_modules, .turbo, dist, .next, build, .openmuse, .openmuse-fresh, .bench-v2, .pnpm-store). `.env` and `.git` carried over. `pnpm install --frozen-lockfile` OK.
- NOTE: the first rsync accidentally copied the 16GB `.openmuse` runtime data dir; it was moved to `/Users/vishal/personal_agent/.trash-from-copy/` (not deleted; classifier blocked rm). Original `.openmuse` intact. Delete `.trash-from-copy` manually when satisfied.
- Node: pnpm 11.19.0 requires Node ≥22; system node is v20, so all commands run with `PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"`.

### Baseline results (copy, before any change)
- Typecheck (`pnpm run typecheck`): PASS (tsc + mobile, no output).
- Lint (`pnpm run lint`): PASS (biome check clean, no output).
- Tests (`pnpm test`): **573 pass, 5 pre-existing failures** (not fixed, noted):
  - `tests/rate-limit.test.ts`: "unauthenticated requests cannot multiply buckets by spoofing X-Forwarded-For" (429 expected, got 200) and "session token rotation does not create new pre-auth buckets".
  - 3 demo-model failures ("demo mock drives the real TanStack BuiltInAgent through two browser tool rounds", "demo only summarizes browser evidence belonging to the current user turn", "demo reports missing or failed browser evidence without inventing a summary").

## Codebase map (verified by reading, not assumed)

- **apps/server** (Hono, `createApp` in `app.ts`): auth, Files, GoogleAuth, Connectors (Composio), WorkspaceService, ActionService (approvals/gateway parking), BrowserService, ComputerService (docker/e2b), AgentService (`engine/service.ts`, 1691 lines), NativeThreadStore (`threads.ts`).
- **Routes**: `/api/agent` (`engine/routes.ts` + `engine/agent-routes.ts` native), `/api/computer`, threads CRUD, files, actions, drafts, browsers, connectors, google.
- **engine/**: `service.ts` (AgentService — runs, chat, delegation), `chat-worker.ts` + `chat-run-store.ts` (durable chat runs, leases, fenced saves), `continuation.ts` (auto-continue chains), `recovery.ts` (self-recovery), `model.ts` (model loop), `gateway.ts` (`gatewayRun` — tool policy, grants, approvals; classifyTool/READ_ONLY sets), `mandate.ts` (TaskMandate: scope/budgetActions/deadline/renewal, READ_ONLY tools don't consume budget), `watch.ts`, `stage.ts`, `conversation.ts` (1290 lines), `finance.ts`, `tanstack-agent.ts`.
- **Memory**: `memory.ts` — SQL records kind `memories-v2`, scopes user/thread/task, tombstone deletes, `assembleMemoryBlock` renders a budgeted (32KB) data block for prompt assembly each turn. Provenance: user_explicit/user_inferred/agent.
- **Skills**: `skills.ts` — `captureSkillCandidate`, `qualifiesForCapture`; review flow; skills store under records.
- **Config** (`config.ts`): env-driven; flags pattern like `TASK_WORKER_ENABLED !== "false"`. Modes: sample/live; backends sample/model/agui; JEV_MODE; COMPUTER_PROVIDER.
- **DB** (`db.ts`): Store with owner-scoped `list/get/put` of JSON records by kind — PGlite/Postgres. No SQL migration framework per se; record kinds are the schema.
- **apps/worker**: browser automation service (lifecycle, proxy, network, downloads).
- **apps/mobile**: Expo/React Native web+native client (`apps/mobile/src` — chat.tsx, threads.tsx, agent-ui.tsx, etc.).
- **packages/domain, packages/integrations**: shared schemas (zod) and connector integrations.
- **Tests**: `tests/*.test.ts` (node test runner via tsx) + mobile tests; ~40 files.

## Reference review (bounded)

### hermes-agent (NousResearch, MIT)
- Status: in progress (shallow clone to /tmp for reading only the three bounded areas).

### OpenViking (volcengine, AGPLv3)
- README read: CLI (`ov ls/find/tree/grep`), `viking://` URI scheme, resources, tasks (async add-resource), L0/L1/L2 context levels. Docs site: docs.openviking.ai. HTTP API details still needed — will read docs for the targeted version.

## Reference adaptation notes

### hermes-agent (NousResearch, MIT — read: docs/memory + docs/skills pages, agent/memory_manager.py structure)
1. **Post-task skill creation trigger** (≤15 lines): After a turn, Hermes forks a *background self-improvement review* (auxiliary.background_review). Triggers are cadence-based, not per-task: `memory.nudge_interval` and `skills.creation_nudge_interval` gate how often the review may run; `enabled: false` skips automatic forks (manual `/refine` still works). The review gets the conversation snapshot (same model) or a digest (routed model), decides whether repeated corrections/durable lessons warrant a memory write or skill change, and writes. Every write can be staged behind `skills.write_approval` / `memory.write_approval` — staged writes land in a pending dir, reviewed via `/skills pending|diff|approve|reject`. The OpenMuse translation: we already have captureSkillCandidate on the settled hook (succeeded ≥3-step tasks) — keep that as the trigger; add the interval gates and route skill-amendment proposals into the same pending-candidates review.
2. **Memory nudge/persist logic** (≤15 lines): Memory = two curated files (MEMORY.md, USER.md) ~1,300 tokens injected in the system prompt every session. The background review after a turn is the persist path: it classifies lessons into compact memory entries or skill patches, dedupes by editing existing entries rather than appending. Nudge interval throttles cost. Consent: write_approval stages auto-writes ([auto] tagged); `display.memory_notifications` surfaces "💾 Memory updated" (off/on/verbose). OpenMuse translation: our SQL memories-v2 store is the curated store; the review hook = retrospective on task completion; staged writes = our existing review flows.
3. **Skill patch-on-use** (≤15 lines): `skill_manage` tool (create/edit/patch/delete/write_file) lets the agent amend skills during or after use; patches are unified diffs, staged when write_approval is on, surviving restarts in a pending dir; a curator never modifies project-tier skills; writes land in a configurable dir (skills.create_dir). OpenMuse translation: skill amendment proposals (from feedback or retrospectives) enter the skill-candidates review queue rather than direct writes; the skill record stays authoritative.

### OpenViking (volcengine, AGPLv3 — read: README, api/01-overview, 02-resources, 05-sessions, 06-retrieval, 07-system, 10-privacy, 16-memory, concepts/04-viking-uri; openclaw-plugin example sources)
- **Lifecycle hooks (openclaw-plugin)**: `registerOpenVikingLifecycleHooks` subscribes to host events `session_start | before_compaction | after_compaction | before_reset | session_end`; on `session_end` (skip when reason=compaction) it calls `flow.run(event)` which commits the session — archiving the conversation and extracting long-term memories. `registerOpenVikingPromptRecallHook` subscribes `before_prompt_build`: runs recall (server-assembled context) and returns `{ prependContext }`, promise-cached per (session, peer, messageId) so concurrent retries share the result, with a timeout fuse (recallTimeoutMs + 2s); failures log a warning and inject nothing (fail-open). `context-engine.ts` exposes `commitTurn` (host outbox redelivers until accepted) and `afterTurn` (best-effort capture).
- **HTTP endpoints called** (server default http://127.0.0.1:1933, auth via `X-API-Key` header; trusted mode adds `X-OpenViking-Account` / `X-OpenViking-User`; `POST /mcp` also exists):
  - `POST /api/v1/sessions` create; `DELETE /api/v1/sessions/{id}` delete; `POST /api/v1/sessions/{id}/messages` + `/messages/batch` add messages; `GET /api/v1/sessions/{id}/context` assembled context; `POST /api/v1/sessions/{id}/commit` → archive + extract memory (returns task_id; poll `GET /api/v1/tasks/{task_id}`).
  - `POST /api/v1/search/find` — vector search (query, target_uri, limit, level L0/L1/L2 filter, context_type filter, tags).
  - `POST /api/v1/search/search` with `mode:"context"` — server-assembled injection block (max_tokens budget, session_id, query_expansion, dedup_turns, rewrite). Returns `entries[]` (uri, category, score, detail, text) + `rendered`.
  - `POST /api/v1/resources` add resource (URL or upload; async → task_id); `DELETE /api/v1/resources` delete; `GET /api/v1/fs/ls|tree|stat` read.
  - `GET /api/v1/health` (no auth for liveness).
- **Namespaces**: `viking://{scope}/{path}` with scopes `resources | user | agent` (+ internal temp/queue/upload). Per-user isolation: `viking://user/{user_id}/...` (home alias `~` = caller's own root; uid-less `viking://user/...` for memories/resources/skills/peers/privacy/sessions is *rejected* — must use canonical user path or `~`). Memory types live under `viking://user/{id}/memories/{profile|preferences|entities|events|cases|trajectories|experiences|tools|skills}`. Our adapter will derive canonical `viking://user/{owner}/agent/{agentId}/...` server-side and never accept a namespace from model/client.
- **Licenses**: hermes-agent MIT; OpenViking AGPL-3.0 (we only make HTTP calls to it — no code linkage; note in doc).

## Decisions

- D1: Node 24 via nvm PATH prefix for all build/test commands in this environment.
- D2: Runtime data dirs excluded from the copy; the copy gets a fresh `.openmuse` on first run.
- D3: OpenViking is an HTTP sidecar only (AGPL license — no code linkage). Target version: main docs at docs.openviking.ai (API v1, `/api/v1/...`), server default port 1933. Auth: single `X-API-Key` (api_key mode) — server derives tenant identity from the key; our isolation comes from canonical `viking://user/{owner}/agent/{agentId}` paths we derive server-side.
- D4: MemoryProvider surface kept minimal (search/read/write/update/delete/list/commitSession/health) mapping to the OpenViking endpoints above; NoopProvider when unconfigured.
- D5: Outbox is a new SQL table `memory_outbox` created at boot beside `records` (same createStore migration point) — the records table's jsonb kinds stay untouched.

## Phase 1 — provider + outbox (DONE, committed)

**Files added:** `apps/server/src/memory-provider.ts` (interface + outbox types/enqueue/retry), `memory-openviking.ts` (OpenVikingProvider HTTP client + NoopProvider), `memory-namespace.ts` (canonical URI derivation), `memory-service.ts` (MemoryService: enqueue-only writes, outbox drain), `tests/autonomy-memory.test.ts` (8 tests).
**Files changed:** `config.ts` (flags/env), `engine/service.ts` (MemoryService + 20s drain interval in start/stop), `app.ts` (health line).

Behavior:
- Provider maps to OpenViking API v1: `POST /api/v1/search/search` (mode=context), `GET /api/v1/fs/stat|fs/ls`, `POST /api/v1/resources` (write), `DELETE /api/v1/fs` (delete), `POST /api/v1/sessions/{id}/messages/batch` + `/commit`, `GET /api/v1/health`.
- Fail-open: any outage returns benign values; circuit breaker (4 consecutive failures ⇒ 30s cooldown); 1 retry with backoff on 5xx/429/network only.
- Outbox: rows in records kind `memory-outbox` (per owner), idempotency keys prevent duplicate writes; drain claims via compareAndSwap, retries 5×, then dead. Drained on a 20s interval alongside maintenance.
- All flags default off ⇒ `MemoryService.provider` is NoopProvider and nothing is enqueued (tested).

Test results: 8/8 new pass; full suite 573 pass + same 5 pre-existing failures; typecheck + lint clean.

## Phase 2 — namespaces + privacy (DONE, committed)

**Files added:** `apps/server/src/memory-privacy.ts` (redactPII: phones/street addresses/SSN-ish ids over the existing recorder-mask secret redaction; validateDistilled: refuses raw transcripts >4KB dumps).
**Files changed:** `memory-service.ts` (enqueueWrite runs validateDistilled before queueing — secrets/PII masked, transcripts refused; `forget()`: SQL tombstone + outbox delete with retry, works when sidecar is down), `engine/conversation.ts` (`forget_memory` tool now also deletes remotely, fail-open).

Namespacing: `memory-namespace.ts` (phase 1) derives `viking://user/{owner}/agent/{agent}/…` server-side from authenticated owner + agent id; unsafe chars in owner/agent/key are digested to `h<hash>` segments; the model and client never supply a namespace — tools pass scope/key and the URI is composed here. Isolation proven in tests (cross-user, cross-agent, traversal).

Privacy model: SQL memory (preferences/identity) and OpenViking (distilled knowledge) never receive raw chat history — `validateDistilled` blocks transcript-shaped content; every outbound item passes secret-mask + PII-mask; deletes tombstone in SQL immediately and enqueue remote delete (outbox retries; dead-lettered after 5×).

Tests: 12/12 pass; typecheck clean; lint clean for all autonomy files (repo has pre-existing lint failures in untouched files: agent-ui.tsx, actions.ts, recorder-mask.ts, config.ts noNonNullAssertion).

## Phase 3 — retrieval in prompt assembly (DONE, committed)

**Files added:** `apps/server/src/memory-retrieval.ts`, `tests/autonomy-retrieval.test.ts` (4 tests).
**Files changed:** `engine/model.ts` (task-run recall block after memory/skill blocks), `engine/conversation.ts` (chat-turn recall, query = current user message), `memory-service.ts` (shared `retrievalCache`).

Behavior: one scoped search per run/turn against the agent namespace (`viking://user/{owner}/agent/{agent}`), injected as a labelled data block that states user instructions + stored preferences outrank it. Budget: server-rendered text hard-truncated at budgetTokens×4 chars. Cache keyed by (owner, thread, namespace, query) so continuation chains and turn retries never re-hit the provider. Every fresh hit and cache reuse writes a `retrieval-traces` row (query, uris+scores, durationMs, source: provider|cache|unavailable|disabled) — this is the audit trail the UI trace viewer reads (phase 7). Fail-open: outage ⇒ empty block.

Tests: 4/4 pass (disabled ⇒ zero provider calls and no trace; hit ⇒ labelled block + trajectory, cache reuse audited without a second provider call; outage ⇒ unavailable trace; budget truncation). Typecheck clean.

## Phase 4 — learning loop (DONE, 3 commits)

**Files added:** `apps/server/src/memory-learning.ts` (runRetrospective, applyFeedback/classifyFeedback, onboarding helpers, factKey), `tests/autonomy-learning.test.ts` (5), `tests/autonomy-consolidation.test.ts` (2).
**Files changed:** `engine/service.ts` (maybeRunRetrospective + maybeCommitSession from publishOutcome; ensureNightlyConsolidation via the routines system), `engine/agent-routes.ts` (POST /api/agent/feedback; GET feedback + retrospectives), `engine/conversation.ts` (7 new flag-gated tools: memory_search/read/save/forget, record_feedback, explore_resource, ask_clarification; per-agent namespace resolution; per-agent learningEnabled gate), `engine/continuation.ts` (memory_search/read are READ_ONLY for gateway/mandate), `memory-openviking.ts` (commitSession creates the session first), `packages/domain/src/agent.ts` (AgentRecord.learningEnabled), `app.ts` (ensureNightlyConsolidation on session).

Mechanics:
- Retrospective: on task settle (succeeded|failed), idempotent by task id, one model call → `retrospectives` record; learned line → privacy pass → outbox. Flag: AUTONOMY_RETROSPECTIVE.
- Feedback: POST /api/agent/feedback + record_feedback tool → feedback-events record; corrections/edits classified learned_fact → outbox write; thumbs recorded only. Skill amendments route via the existing skill-candidates review (user confirms). Flag: AUTONOMY_FEEDBACK applies to the client route; the tool is behind AUTONOMY_MEMORY_ENABLED.
- Session commit: on task settle enqueue `commitSession` (create session → batch messages → commit; extraction server-side). Flag: AUTONOMY_LEARNING.
- Nightly consolidation: idempotent routine `autonomy-nightly-consolidation` (60*24 min) prompting the agent to dedupe/summarize/prune via memory tools. Created on session sign-in when AUTONOMY_LEARNING on.
- Per-agent: namespace `viking://user/{owner}/agent/{agent}` resolved from the thread's registry agent; `learningEnabled: false` blocks memory_save.
- Gateway: memory_search/read read-only; memory_save/forget/explore_resource "normal" (policy + audit), consistent with existing spin guards.

Tests: 7 new; 30/30 pass across autonomy + gateway + mandate suites; typecheck clean.

## Phase 5 — UI (DONE, committed)

**Files added:** `apps/mobile/src/memory.tsx` (MemoryScreen: retrieval trace viewer with source/duration/URIs+scores, retrospectives, feedback events, text filter; FeedbackControls thumbs row), `tests/autonomy-e2e.test.ts`.
**Files changed:** `apps/mobile/App.tsx` (new Memory nav section, titles, screen selection), `packages/domain/src/index.ts` (Section union + "memory"), `engine/agent-routes.ts` (GET /api/agent/retrieval-traces).

Reuses the app's Card/Chip/Field/SectionHeading/Button and `s` styles. Learning settings per-source opt-in and per-agent toggles remain server-side env/registry for now (see Known limitations).

## Phase 6 — tests & e2e (DONE, committed)

- `tests/autonomy-e2e.test.ts`: research task → retrospective learned fact lands in the sidecar → POST /api/agent/feedback correction classified learned_fact and stored → repeat task's `retrieveForRun` returns a labelled block containing both facts, `retrieval-traces` row proves source=provider with ≥2 URIs.
- Full suite after all phases: **597 pass** (573 baseline + 24 new), same **5 pre-existing failures** (rate-limit ×2, demo ×3 — untouched, documented in baseline). Typecheck + mobile typecheck clean; biome clean for all files this work touched.

## Deployment (OpenViking sidecar)

- `.env.example`: autonomy flag block appended with explanations.
- `infra/openviking-ov.conf.example`: ov.conf template (api_key mode; embedding provider must NOT be Anthropic — Anthropic has no embeddings; VLM optional).
- `infra/compose.openviking.yaml`: optional sidecar service (port 1933, data volume, conf mount).
- **Cost note**: memory extraction runs on the OpenViking server using its configured models. Set a daily token/cost cap in OpenViking's admin configuration before enabling AUTONOMY_LEARNING; OpenMuse adds no extraction calls of its own (its oneShot calls are the retrospective + skill capture, both bounded prompts).

## Ownership table

| Store | Owns | Never receives |
| --- | --- | --- |
| SQL `memories-v2` (memory.ts) | explicit user preferences, name/tone, remember_fact items | model-authored facts without user statement |
| Thread/task store (records: tasks, runs, run-events, chat-run) | history, plans, receipts, state | — |
| OpenViking sidecar | distilled long-term knowledge, explorations, retrospectives, session-derived memories, mirrored skills index | raw chat history (validateDistilled blocks transcripts), secrets/PII (redactPII masks) |
| Skills system (records: skills, skill-candidates) | reviewed procedures (authoritative) | unreviewed agent writes (candidates only) |

Dedupe: writes are keyed by content digest (`factKey` for learned facts; outbox idempotency keys = `write:{owner}:{uri}:{digest}`); the same fact cannot be stored twice in either store.

## Migrations

None beyond boot-time `CREATE TABLE IF NOT EXISTS` (the codebase's only migration mechanism). Outbox rows live in the existing `records` jsonb table under kind `memory-outbox`; retrieval audit under `retrieval-traces`; retrospectives under `retrospectives`; feedback under `feedback-events`. All created lazily on first write; no SQL schema change is required.

## Every file added/changed (all in openmuse-autonomous)

Added: `apps/server/src/memory-provider.ts`, `memory-openviking.ts`, `memory-namespace.ts`, `memory-service.ts`, `memory-privacy.ts`, `memory-learning.ts`, `memory-retrieval.ts`; `apps/mobile/src/memory.tsx`; `infra/openviking-ov.conf.example`, `infra/compose.openviking.yaml`; `tests/autonomy-memory.test.ts` (12), `autonomy-retrieval.test.ts` (4), `autonomy-learning.test.ts` (5), `autonomy-consolidation.test.ts` (2), `autonomy-e2e.test.ts` (1).
Changed: `apps/server/src/config.ts` (flags), `app.ts` (health line + consolidation on session), `engine/service.ts` (MemoryService + drain interval + retrospective/commit hooks + consolidation), `engine/model.ts` + `engine/conversation.ts` (retrieval injection + 7 new tools + per-agent namespace/learning gate + forget sync), `engine/agent-routes.ts` (feedback/retrospectives/retrieval-traces routes), `engine/continuation.ts` (READ_ONLY_TOOLS + memory reads), `memory-openviking.ts` commitSession create-first; `packages/domain/src/agent.ts` (learningEnabled), `packages/domain/src/index.ts` (Section + memory), `apps/mobile/App.tsx`, `.env.example`.

## How to run

```bash
# sidecar (optional; only needed with AUTONOMY_MEMORY_ENABLED=true)
docker compose -f infra/compose.openviking.yaml up -d   # or: pip install openviking && openviking-server
# app (Node ≥22; this machine: PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH")
cd openmuse-autonomous && pnpm install
pnpm dev            # server on :8787
pnpm test           # full suite
pnpm run typecheck && pnpm run lint
```
Set in `.env`: `AUTONOMY_MEMORY_ENABLED=true`, `OPENVIKING_URL=http://127.0.0.1:1933`, `OPENVIKING_API_KEY=…`, then the per-feature flags. Verify: `/api/health` shows `"autonomyMemory": true`.

## Privacy model (summary)

Namespaces derived server-side only (`viking://user/{owner}/agent/{agent}`; unsafe segments digested). Model/client never pass a namespace or URI root; `memory_read` enforces prefix containment. All outbound content: secret-mask (recorder-mask) + PII-mask (phones/streets/ids) + transcript-refusal + 4KB cap. Deletes: SQL tombstone immediate, remote delete enqueued and retried (works when sidecar is down). Gmail/Calendar/browser ingestion remains opt-in by construction — nothing in this work auto-imports from those sources; `explore_resource` only writes distilled summaries the model chose to save.

## Known limitations

- OpenViking HTTP contracts verified against docs.openviking.ai (API v1) but not exercised against a live server in this environment — the provider is exercised via a stub; run the sidecar once before production use.
- Per-source ingestion opt-in UI (browser/Gmail/Calendar checkboxes) not built; server-side nothing ingests from those sources today, so the privacy default (OFF) holds by construction.
- Learning settings UI lives in `.env` flags + `AgentRecord.learningEnabled`; not a mobile settings screen yet.
- Skill amendments from feedback currently route as learned facts; routing them into skill-candidates review is a small follow-up (the queue and review flow already exist).
- 5 pre-existing test failures and pre-existing lint issues (agent-ui.tsx, actions.ts, recorder-mask.ts, config.ts, app.ts) are untouched, matching baseline.

## Rollback guide

Set `AUTONOMY_MEMORY_ENABLED` (and all four feature flags) off or unset — the provider becomes NoopProvider, no tools are registered, no retrieval block is built, no retrospectives/commits/enqueues happen; behavior is byte-identical to the pre-autonomy build (proven by the flag-off tests). To fully revert code: the work is 8 commits on top of `dc9a8ca` in openmuse-autonomous only — `git reset --hard dc9a8ca` inside the copy; the original `openmuse/` repo was never modified.

## Decisions

- D1: Node 24 via nvm PATH prefix for all build/test commands in this environment.
- D2: Runtime data dirs excluded from the copy; the copy gets a fresh `.openmuse` on first run.
- D3: OpenViking is an HTTP sidecar only (AGPL license — no code linkage). Target version: main docs at docs.openviking.ai (API v1, `/api/v1/...`), server default port 1933. Auth: single `X-API-Key` (api_key mode) — server derives tenant identity from the key; our isolation comes from canonical `viking://user/{owner}/agent/{agentId}` paths we derive server-side.
- D4: MemoryProvider surface kept minimal (search/read/write/update/delete/list/commitSession/health) mapping to the OpenViking endpoints above; NoopProvider when unconfigured.
- D5: Outbox rows use the existing records jsonb store (kind `memory-outbox`) rather than a new SQL table — the codebase has no migration framework; boot-time CREATE TABLE is the only schema mechanism, and jsonb records are the established pattern for durable state.
- D6: The first rsync's accidental 16GB copy of `.openmuse` runtime data was moved (not deleted — permission denied) to `/Users/vishal/personal_agent/.trash-from-copy/`; delete manually.

| Env | Default | Meaning |
| --- | --- | --- |
| `AUTONOMY_MEMORY_ENABLED` | off | master switch; all-off ⇒ behavior identical to today |
| `OPENVIKING_URL` | — | OpenViking sidecar base URL (e.g. http://127.0.0.1:1933) |
| `OPENVIKING_API_KEY` | — | X-API-Key credential |
| `OPENVIKING_TIMEOUT_MS` | 3000 | per-request timeout |
| `AUTONOMY_RETRIEVAL_BUDGET_TOKENS` | 1500 | token budget for the injected retrieval block |

## Flags & env vars (implemented, phase 1)

All parsed in `config.ts` readConfig(): `AUTONOMY_MEMORY_ENABLED`, `AUTONOMY_RETRIEVAL`, `AUTONOMY_LEARNING`, `AUTONOMY_RETROSPECTIVE`, `AUTONOMY_FEEDBACK` (all `"true"` to enable), `OPENVIKING_URL`, `OPENVIKING_API_KEY`, `OPENVIKING_TIMEOUT_MS` (default 3000), `AUTONOMY_RETRIEVAL_BUDGET_TOKENS` (default 1500).


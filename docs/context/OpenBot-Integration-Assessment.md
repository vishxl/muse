# OpenBot → OpenMuse Integration Assessment (Phase 0)

**Date:** 2026-12-05 · **Target:** `/Users/vishal/personal_agent/openmuse` (`main` @ `49216d1`, pushed to `muse`) · **Reference:** `/Users/vishal/personal_agent/OpenBot` (v1.2.11, latest main)

**Standing rules honored by this assessment:** OpenMuse is the source of truth; extend-don't-replace; no CopilotKit-hosted dependencies; no OpenViking; stop-and-ask before any subsystem replacement or destructive migration. Evidence below was gathered by two full-repo audits (2026-12-05) that read source, not just docs.

---

## 0. The headline constraint

**OpenBot's backend is not open source.** The Hono API server, `agent-computer`, and `supervisor` ship as prebuilt images (`ghcr.io/copilotkit/openbot`, `openbot-supervisor`, pinned in `backend-images.env`). Threads, memory and the learning pipeline live in the proprietary **CopilotKit Intelligence** service, and the server refuses to boot without a CopilotKit license token / Intelligence project key (`docs/configuration.md`, "Required API server variables"). What *is* open (MIT):

| Open material | What it gives us |
| --- | --- |
| `api/openapi.yaml` (452 paths) + `api/asyncapi.yaml` | The observable backend contract: full schemas for bots, skills, approvals, policies, routines, credentials, audit, model catalogue |
| `shared/` (~190 TS modules) | Real algorithm/contract code: `subagent.ts`, `handoff-markers.ts`, `learning.ts`, `approval-outcomes.ts`, `what-if.ts`, `orchestration.ts`, `recorder-masking.ts`, `demonstration-rules.ts`, `computer-token.ts`, `tool-name.ts`, `model-providers.json`, `harnesses.json` |
| `agent-*` (15 adapters) | Containerized AG-UI HTTP harnesses for LangGraph/LangGraphTS/Mastra/CrewAI/PydanticAI/AGNO/AG2/Claude SDK/OpenAI Agents/ADK/LlamaIndex/Langroid/Strands/Microsoft/Antigravity — `agent-langgraph-agui` is the reference harness |
| `extension/` | The Recorder browser extension (teach-by-demonstration capture + masking) |
| `app/`, `mobile/`, `desktop/` | Frontends (React 19 + CopilotKit react-core v2; Expo; Tauri + Go 1Password helper) |
| `docs/` | `how-openbot-works.md`, `architecture.md`, `automatic-learning.md`, `approvals.md`, `routines.md`, `coworkers.md`, `agent-frameworks.md`, `configuration.md`, `plugins/` |

**Consequence for every integration decision below:** OpenBot backend features can only be integrated as **contract-driven re-implementations on OpenMuse's existing engine** — schemas and semantics from openapi.yaml + `shared/`, never code ports. Anything Intelligence did server-side, OpenMuse must (and mostly already can) do natively.

---

## A. OpenMuse capability inventory (target repo)

Storage is a single **records store** (`apps/server/src/db.ts`, 306 lines): rows `(owner, kind, id, value jsonb)`, `kind` = de-facto collection, Zod-validated at the edges. Primitives: `claim` (CAS lease-claim), `compareAndSwap`, `transaction` (PGlite or pooled Postgres), `scan` across owners. **No migration mechanism** — the convention is new kind names (`memories` → `memories-v2`). Collections today: `tasks, goals, milestones, routines, monitors, watches, watch-evals, source-events, ideas, notifications, memories, memories-v2, task-inputs, task-threads, threads, thread-events, chat-runs, agent-settings, connector-accounts, drafts, files, browsers, sessions, google/gmail/googlecalendar, lease`.

| Capability | State | Key files | Notes |
| --- | --- | --- | --- |
| Durable task execution | **Strong** | `engine/worker.ts`, `engine/model.ts`, `engine/recovery.ts` | CAS leases (60s, heartbeat, `LostLeaseError`), fenced checkpoints, attempts, resume protocol (state.operations brief), error classification + retry budget |
| Task state machine | **Strong** | `packages/domain/src/agent.ts` | queued/running/waiting_input/waiting_approval/needs_attention/succeeded/failed/cancelled/dropped; `RunEvent` rows per task; stage derivation in `engine/stage.ts` |
| Multi-agent delegation | **Strong, limited** | `service.createSubtasks` (service.ts:1029), `delegate_task` | Up to `AGENT_MAX_PARALLEL` (3, cap 6) concurrent children; CAS-linked parentId/subtaskIds; children **read-only**; parent aggregates; durable inputs (`engine/inputs.ts`) steer/revive |
| Agent identity | **Minimal** | `agent-settings` kind, `AgentIdentity` (domain/agent.ts:138) | One identity record (name, tone) + one hardcoded `agentId: "default"` (`engine/conversation.ts:61`). Role/instructions are inline strings in conversation.ts/model.ts |
| Memory | **Strong** | `memory.ts` | Scopes user/thread/task, key-value with tombstone delete + provenance + revision; injected every turn into chat + task prompts (32 KB budget); exact-key retrieval only (no vectors) |
| Approvals / governance | **Partial** | `actions.ts` (proposal→decide, content-hash CAS, expiry), `engine/mandate.ts` (per-task scope/budget/deadline), `READ_ONLY_TOOLS` sets | Covers prepare_email/prepare_event + mutating-action budgets. No central gateway, no policy scopes, no audit trail beyond RunEvents |
| Browser | **Strong** | `apps/worker` (Playwright HTTP worker, Docker), `browser.ts` | Persistent per-session profiles, reopen-by-UUID, TTL idle close + LRU, leak guard, screenshots/downloads/PDF, **human takeover with page-state resume** (`waiting_takeover` first-class) |
| Computer | **Strong** | `apps/computer` + `computer.ts` | Per-owner Docker containers (or E2B desktop), operation lease, output caps, files API, desktop streaming; nonroot, read-only system, network disabled |
| Connectors | **Partial** | `connectors.ts` | Composio-managed only, toolkits hardcoded `gmail`+`googlecalendar`, **one account per toolkit per owner**; parallel direct Google OAuth path (`google-auth.ts`, tokens encrypted with `TOKEN_ENCRYPTION_KEY`); MCP only as Composio gateway passthrough |
| Routines / goals / watches / monitors | **Good** | `service.maintain()`, `engine/watch.ts`, `engine/page-diff.ts` | Routines: interval-only (min 5 min), flip due → durable task via task worker. Watches: event-driven observe pipeline over `source-events` with deterministic gate + per-watch eval cursor. Monitors: page-diff hashing on interval |
| Model providers | **Adequate** | `engine/tanstack-agent.ts`, `engine/model.ts` | openai/anthropic/gemini via @tanstack/ai-*; `provider/model` spec; `OPENAI_BASE_URL` gateways; `JEV_MODEL` split; robust transcript sanitization + stream watchdog. **No fallback chain, no model metadata, no cost/token tracking** |
| Generative UI (Jev) | **Strong** | `apps/server/src/jev/`, domain `jev.ts`, `jev-tool-card.tsx` | `present_choices` with **server-side evidence verification** against observed source text; persistence; separate small render model |
| Auth / multi-user | **Single-owner** | `auth.ts` | Access-key → bearer session (SHA-256 digest, 24h), owner fixed `"local-user"`; owner is the partition key everywhere; rate limiter |
| Notifications | **In-app only** | `service.notify()` | Deduped `notifications` rows; no push/email/webhook |
| Observability | **Minimal** | `log.ts` | `backgroundFailure`/`providerFailure` only; RunEvents + recoveryLog are task data, not infra |
| Skills / learning | **Absent** | — | 0 hits for skill/teach/learning/procedure; closest analogs are memory + `ideas` |
| Testing | **Strong** | 64 test files, node:test + tsx | Helpers: fake provider HTTP server (`helpers/model.ts`), browser/computer/search fixtures; real-Chromium lifecycle suite; Docker computer smoke; e2e script + saved artifacts |

---

## B. OpenBot capability inventory (reference repo)

Status labels: **[open]** in-repo code · **[contract]** observable only via openapi.yaml · **[proprietary]** Intelligence/server binary · **[gated]** enterprise entitlement.

| Capability | Status | Where | Dependencies |
| --- | --- | --- | --- |
| Agent registry ("bots"/coworkers) | **[open frontend + contract]** production | `agents.yaml` tenant packages (`examples/personal/`), `/bots` (39 paths) + `/bot-agents`, `app/src/lib/bots/` | Server [proprietary] for persistence; config = id, name, title, role_description, avatar_seed, type (built-in / remote-mastra / harness), system_prompt, skills |
| Agent visibility/sharing/import-export | **[contract]** | `/imports`, `/exports`, `/export-estimate`, `skill-sharing-requests`, `plugin_grants` (bot kind) | Server [proprietary]; multi-person sharing is [gated] (Business tier) |
| Multi-agent conversations | **[open shared + contract]** production | `shared/subagent.ts` (`run_subagent`: parallel default 10, cap 100, derived thread IDs = SHA-256(parent+callId), typed `SubagentResult`), `shared/handoff-markers.ts`, `shared/orchestration.ts`, `waiting.ts`, `responsibility-turn.ts` | Run loop [proprietary]; cross-bot delegation = target bot is an ordinary grant |
| Skills model | **[contract + open frontend]** | skills: `slug/title/summary/instructions/tools` (`skill_tools` → `serverId/toolName`); tenant `skills.yaml` seeded as deployment skills; 4 app tools (`list_skills`, `read_skill`, `list_skill_tools`, `save_skill`) | **No SKILL.md format in-repo** — SKILL.md is Intelligence's rendering; skill *execution enforcement* [proprietary] |
| Teach-by-demonstration | **[open capture]** | `extension/` recorder → Intelligence realtime gateway (`trajectoryCapture` in asyncapi.yaml); masking/disclosure rules `shared/recorder-masking.ts`, `recorder-disclosure.ts`, `redaction-cases.json`, `demonstration-rules.ts` | Pipeline + SKILL.md generation [proprietary] (Intelligence ≥ 0.16.0-rc.12, `features.memory` entitlement) |
| Automatic learning | **[contract + open frontend]** | `shared/learning.ts` (LearningSettings, LearningTarget, LearningDeliveryStatus, LearningProposal); `/personal-learning-proposals`; review states (admin or per-person; auto-approve only personal edition); sharing via "Ask to share" | Pipeline [proprietary]; entitlement-gated |
| Action governance / approvals | **[open shared + contract]** production | Gateway pattern (docs/architecture.md "Browser action governance"): resolve target → evaluate policy → audit row → forward only if allowed → audit outcome. Answers: allow once / this conversation / always here / deny (no expiring variant). Kinds (delete, send-to-others, share, post, pay, password) recognized via `shared/tool-name.ts` + `DESTRUCTIVE_TOOL_NOTE` | Policy engine = **Cedar** on the server [proprietary]; context facts: `page.host`, `element.*`, `command`, `file.path`, `mcp.*`, `initiator.kind`, `bot.id`, `actor.id`; fails closed; forbid > permit |
| Policy simulation (what-if) | **[contract + open frontend]** | `/what-if` (4 paths), `shared/what-if.ts`, `app/src/components/what-if/`; dry-run mode records-but-allows | Evaluation [proprietary] |
| Audit trail | **[contract]** | `/audit-events` (4 paths), `AUDIT_RETENTION_DAYS`, OTLP export of audit rows | Storage [proprietary]; **[contract]** details in openapi schemas |
| Computers | **[open integration code]** production | Supervisor = ensure/stop/reset/list only (Docker socket, 127.0.0.1:4500); per-person containers + per-bot profiles; per-computer HMAC token `shared/computer-token.ts`; `COMPUTER_RUNTIME=runsc` (gVisor) supported; Windows computer variant | `agent-computer` binary [proprietary]; no E2B |
| Computer egress control | **[contract]** | Filter proxy policies `allow_all / defaults_plus_allowlist / allowlist_only / deny_all`; deny-until-policy-arrives; cloud-metadata blocked; raw sockets left to K8s NetworkPolicy; `/network-policies` | Enforcement [proprietary] |
| Vault / credentials | **[contract + open desktop]** | `/credentials`, `/saved-logins`; `KEY_ENCRYPTION_KEY` (prod refuses the dev default); admin scopes `credentials:read|write` ("never a secret"); 1Password = desktop-only opt-in, Go helper `desktop/onepassword-helper/`, per-fill confirmation; sign-in is human handoff — bots never type passwords | Vault server [proprietary] |
| Integrations catalogue | **[contract + open frontend]** | `/apps` (13), `/app-directory`, `/linked-account-providers`; broker model `OPENBOT_BROKER_PROVIDER` (Composio/Arcade docs in `docs/plugins/`); MCP first-class (`mcp-by-url.md`, tools carry `mcp.server/tool/effect` facts) | Broker provisioning via CopilotKit CLI |
| Multiple accounts + per-agent grants | **[contract]** | linked-account-providers; `plugin_grants` (bot-kind) = per-bot tool grants; `shared-use-requests` (share an account across people, approved) | Server [proprietary] |
| Routines / goals / check-ins | **[open shared + contract]** production | cron-style schedules; inbound-email triggers (SES→SNS→HTTPS webhook w/ AWS signature validation); Slack triggers; durable `work_items` queue (FOR UPDATE SKIP LOCKED, DB-clock leases, advisory-lock leader, any replica executes); missed windows **skipped not replayed** with grace window; 15-min floor, 20-enabled cap, fatigue rule; `shared/routine-firing.ts` (frame sentences: "this turn IS a firing") | Server [proprietary]; goals/check-ins being folded into Routines as UI primitives |
| Model/runtime architecture | **[open]** | 3 built-in providers (`shared/model-providers.json`: openai/anthropic/google, each with `*_BASE_URL`; any OpenAI-compatible endpoint via `OPENAI_BASE_URL`); per-bot defaults via `bots:` map; `/model-catalogue`, `/model-usage`; per-conversation model choice | Model calls for built-in bots run in Intelligence [proprietary] |
| Framework adapters | **[open]** production | 15 containerized AG-UI HTTP harnesses, `shared/harnesses.json` registry; OpenBot sends standing role as `standing-role:<botId>` system msg, granted tools as `granted-tools:<botId>`, memory+identity as AG-UI context; tools are OpenBot's own, called back across runs; per-framework quirks documented (`docs/agent-frameworks.md`) | None proprietary — harnesses run anywhere |
| Generative UI (A2UI) | **[open frontend]** production | A2UI 1.0 via CopilotKit v2: `app/src/lib/copilot/a2ui.ts` (`createGenerativeUI`, id `openbot/ui@1`, omit/override/component sets); guidance sent as AG-UI context (`a2ui-guidance.ts`); bot-authored HTML in sandboxed iframe (gated `OPENBOT_GENERATIVE_UI`); reusable per-deployment components `/components` (8 paths, admin-granted per bot) | Renderer depends on CopilotKit react-core v2 [optional dep] |
| Multi-user / orgs | **[contract + open frontend]** | `/people` (112 paths), `/members`, `/invitations`, `/teams`, `/identity-providers`; better-auth; 4 OAuth providers; SAML+OIDC registered at deployment setup; SCIM endpoint off unless `SCIM_BEARER_TOKEN`; 3 API auth methods (session, API key, app OAuth token); `SINGLE_USER` mode | Multi-person orgs/roles/SSO/teams = **[gated]** Business tier, enforced server-side |
| Notifications | **[contract + open frontend]** | `/notification-transports` — web push (browsers, `/web-push-key`), Slack + Teams via OpenTag pairing (approval cards decided as linked owner), SMS via Twilio; per-person preferences; notification sheet doubles as approval/question inbox | OpenTag gateway external; mobile push needs OpenBot Mobile project |
| Observability | **[contract]** | Audit rows → OTLP log records for SIEM; `/model-usage` (per-model usage, days 1–365, admin); trajectory capture + Recorder replay; product telemetry PostHog (opt-in) | No distributed tracing anywhere |
| Stack | — | Postgres 17 + pgvector; server applies its own migrations on boot (schema only observable via openapi.yaml); `work_items` queue + advisory-lock leader; orval-generated clients | Server + Intelligence proprietary |

---

## C. Feature gap matrix

Priorities per the brief §17, adjusted for discovered dependencies. "Approach" names the concrete OpenBot material to draw from.

| Feature | OpenMuse status | OpenBot implementation | Gap | Integration approach | Priority |
| --- | --- | --- | --- | --- | --- |
| **Agent registry** | None (single `default`, `AgentIdentity` name/tone only) | Bots: persistent config (role, system_prompt, avatar, type, skills), CRUD API, grants | **Large** — the base for grants, policies, skills, multi-agent | New `agents` kind + service; schema mirrors openapi bot object (id, name, title, role_description, avatarSeed, type, systemPrompt, skills, status, configVersion); seeded `default` synthesizes today's behavior | **P0** |
| **Agent visibility / sharing** | None | Grants + import/export APIs; sharing [gated] | Large (defer sharing UI; keep ownership fields) | Ownership + visibility fields on `agents` from day 1; import/export later | P2 |
| **Multi-agent conversations** | Parallel read-only subtasks; single chat agent | Mentions, cross-bot delegation via grants, handoff markers, typed subagent results | Medium — engine exists, entities don't | Extend `delegate_task`/`createSubtasks` with target agentId; keep parent-aggregation; adopt `subagent.ts` result shape + `handoff-markers.ts` semantics | **P0** (after registry) |
| **Framework-independent runtimes** | `AGENT_BACKEND=agui` HttpAgent exists; no registry | 15 harness adapters + `harnesses.json`; `standing-role:` / `granted-tools:` context convention | Medium | Agent type `remote-agui` in the registry pointing at a user-supplied AG-UI endpoint + token; reuse existing agui backend path; borrow harness context conventions | **P1** (needs registry) |
| **Skills system** | Absent | Skill object (slug/title/summary/instructions/tools), tenant seeding, in-chat authoring tools | **Large** | New `skills` kind; SKILL.md-compatible markdown body + structured front-matter; per-agent assignment; injection at prompt assembly alongside memory | **P0** |
| **Teach-by-demonstration** | Absent | Recorder extension → Intelligence gateway; masking/disclosure rules [open] | Large | Phase 1: capture from OpenMuse's own execution surface (browser tool calls already produce RunEvents + page snapshots; computer actions log operations) — no extension needed initially. Adopt `recorder-masking.ts` redaction rules. Extension integration deferred | **P1** |
| **Automatic learning** | Absent | Intelligence pipeline [proprietary]; proposal/review contract [open] (`shared/learning.ts`) | **Large** | Native pipeline: completed task → reusable-procedure detection → skill candidate → dependency validation → human review (reuse action-proposal review UX) → publish. Thresholds + dedup via key/provenance (memory-style) | **P0** (after skills) |
| **Central action gateway** | 3 scattered mechanisms (ActionService, mandate, READ_ONLY sets) | Single gateway on every action; Cedar policy engine; fails closed | **Large** — architectural | Generalize `ActionService.propose/decide` into a gateway all mutating tools route through; classification per `shared/tool-name.ts` kind list; policy scopes (global/user/agent/conversation/tool/resource) with strictest-wins; keep mandate as a quota consumer of the gateway | **P0** |
| **Policy simulation** | Absent | `/what-if` + `shared/what-if.ts` | Medium | Pure-function evaluator over stored policies (no Cedar needed for v1 — ordered rule list with the same context facts); expose `/api/policies/what-if` | P1 (after gateway) |
| **Audit trail** | RunEvents + recoveryLog only | Append-only audit rows per gateway decision, OTLP export | Medium | New `audit` kind written by the gateway (agent, tool, category, target, sanitized args, decision, outcome); retention sweep in maintenance loop | **P0** (with gateway) |
| **Computer providers** | Docker + E2B already | Docker (+gVisor), supervisor-managed | Small — abstraction exists (`ComputerService`) | Extract a provider interface around `computer.ts` (docker/e2b already two implementations); capability discovery fields | P1 |
| **Computer egress / isolation hardening** | Network disabled, nonroot (static) | Filter-proxy policies, per-bot containers, resource quotas | Medium | Add per-task/per-agent egress policy to the computer + browser worker (allowlist mode); per-agent computer identity option | P1 |
| **Credential vault** | Per-connector encryption only (Google tokens via `TOKEN_ENCRYPTION_KEY`; Composio holds the rest) | Central vault, secret references, rotation/expiry, 1Password autofill, secrets never in prompts | Large | New `credentials` kind: encrypted-at-rest values + scoped references; tools receive capability handles, never raw secrets; rotation/expiry metadata; audit access | **P1** |
| **Integration catalogue** | Hardcoded 2 toolkits | `/apps` directory + tool schemas + read/write classification + health | Large | Generalize `connectors.ts` to a catalogue kind (name, auth config, tool schemas, effect classification, health); Composio + generic MCP as provider types | **P1** |
| **Multiple accounts per provider** | One account per toolkit | linked-account-providers, shared-use requests | Medium | `connector-accounts` id currently = toolkit → becomes surrogate id with `toolkit` field + label; account selection per run | P1 |
| **Per-agent tool grants** | None (every agent = all tools) | `plugin_grants` (bot kind), tool-specific restrictions | Medium | `toolGrants` on the agent record (registry dependency); gateway intersects grants with policies | **P1** (after registry+gateway) |
| **Routines: richer triggers** | Interval-only | Cron, inbound email (SES→SNS), Slack, event sources | Medium | Cron parser (5-field, no silent approximation — reject unsupported), webhook trigger route with signature validation; email triggers deferred to notifications milestone | P1 |
| **Routines: catch-up semantics** | nextRunAt only; no missed-window policy | Skipped-not-replayed + grace window | Small | Adopt skipped-not-replayed with grace window in `maintain()` | P1 |
| **Goals / check-ins** | Goals exist (domain Goal + milestones); no check-ins | Goals + check-ins folded into routines UI | Small | Check-in = routine template with observe-mode delivery; reuse watch eval pipeline | P2 |
| **Model providers** | 3 providers, no fallback/metadata/cost | 3 providers + OpenAI-compatible; model catalogue; per-bot model; usage records | Medium | Model metadata table (context window, tool-calling, thinking); fallback chain in tanstack-agent; token/cost recording per run (new `usage` kind) | **P1** |
| **Generative UI** | Jev (evidence-grounded, strong) | A2UI 1.0 + CopilotKit react-core | Different protocols; Jev already covers choices/comparisons | Evaluate A2UI component protocol as an *additional* declarative surface behind an adapter; do not replace Jev; keep allowlist validation | P2 |
| **Multi-user / orgs** | Single-owner `local-user` | Full people/org/teams/SSO/SCIM [gated + proprietary] | **Very large** | Foundations only: generalize owner resolution, per-owner resource ownership is already enforced; defer org UI; optional OIDC provider later | P2 |
| **Notifications** | In-app only | Web push, Slack/Teams (OpenTag), SMS, preferences | Medium | Transport interface + web-push first (self-hostable, no OpenTag dependency); approval/question notifications reuse `notifications` kind | P2 |
| **Observability** | RunEvents + recoveryLog | Audit OTLP export, model usage, trajectories | Medium | Unify RunEvents into a queryable run timeline; token/cost records; optional OTLP log export; failure classification already exists in recovery.ts | P1 |

**Keep-as-is list (OpenMuse superior — do not port OpenBot's):** durable task/lease/recovery engine; CAS records store + transactions; chat-run durability + continue-jobs; waiting_takeover + page-state resume; Jev evidence verification (OpenBot's generative UI has no equivalent grounding); mandate system (OpenBot has nothing similar); SSE keepalive + stream watchdog; repeat-tool guard; boot integrity probe.

---

## D. Architecture compatibility assessment

**Directly reusable (MIT, TS, no proprietary deps):**
- `shared/subagent.ts`, `handoff-markers.ts`, `orchestration.ts`, `waiting.ts` — delegation/handoff semantics map cleanly onto OpenMuse's task model.
- `shared/learning.ts`, `demonstration-rules.ts`, `recorder-masking.ts`, `redaction-cases.json` — learning pipeline contracts + redaction rules.
- `shared/approval-outcomes.ts` — approval sentence contracts (every server sentence mirrored client-side; good test pattern).
- `shared/what-if.ts` — policy simulation interface (adapt evaluator to a non-Cedar rule engine).
- `shared/tool-name.ts` / `tool-name-words.ts` — action-kind classification heuristics.
- `shared/harnesses.json` + any `agent-*` harness — AG-UI remote-agent protocol; OpenMuse's `AGENT_BACKEND=agui` already speaks the client side.
- `shared/model-providers.json` — provider catalog shape.
- openapi.yaml schemas — field-level reference for every new kind.

**Needs native re-implementation (Intelligence/server-proprietary):**
- Skill *execution enforcement* and the learning pipeline; memory; thread persistence (OpenMuse has its own); policy engine evaluation (Cedar); vault server; work_items scheduling semantics (OpenMuse's CAS lease model already covers the need; adopt the *skipped-not-replayed* + grace-window semantics); notification transports.

**Incompatible / reject:**
- **Cedar policy engine** — heavy external dependency for one feature; v1 uses an ordered-rule evaluator over the same context facts (`page.host`, `tool`, `action kind`, `agent.id`, `actor.id`, `mcp.*`); keep the rule schema openapi-shaped so a Cedar swap remains possible.
- **CopilotKit react-core v2** for A2UI rendering — OpenMuse's frontend is CopilotKit-free by design; A2UI evaluation must render via a local adapter or be rejected.
- **Multi-tenant org model** (112 `/people` paths, better-auth) — incompatible with the single-owner personal-agent core; foundations only (owner generalization), no org UI.
- **Postgres-17-only assumptions** (pgvector, SKIP LOCKED) — OpenMuse must keep PGlite parity; use its CAS/transaction primitives instead.

**Storage convention:** no migrations exist or will be added; every new entity is a **new kind** in the records store with a Zod schema in `packages/domain`. New kinds are backward-compatible by construction; old kinds stay readable (the `memories` → `memories-v2` precedent).

**Security boundaries to preserve:** external content (mail, pages, MCP output, learned skill candidates) is untrusted input, never privileged instruction; memory/skill injection stays inside the quoted data-block pattern; secrets never enter prompts or skills; the computer never receives server credentials.

---

## E. Integration roadmap (dependency-adjusted)

| # | Milestone | OpenBot reference | OpenMuse integration surface | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | **Agent registry** (P0) | openapi `bots` object; `agents.yaml` seeding; `shared/agent-orb.ts` avatar seeds | New `agents` kind + `apps/server/src/agents.ts` service + `/api/agents` routes; prompt assembly reads agent record (fallback to today's behavior for `default`); `delegate_task` targets agents; client picker + management screen | CRUD + ownership tests; per-agent prompt injection test; delegation targeting test; **zero existing-test regressions** | **DONE 2026-12-05** — commit `693ad8c` (deviations below) |
| 2 | **Action gateway + policy + audit** (P0) | Gateway flow (architecture.md); `tool-name.ts` kinds; `approval-outcomes.ts`; what-if | Generalize `ActionService` → gateway wrapping every mutating tool call (native + MCP + browser + computer + files); policy scopes strictest-wins; `audit` kind; approval answers (once/conversation/always-scope/deny) with argument-hash binding | Safe action allowed; restricted action requires approval and resumes after decision; modified args invalidate; deny blocks; audit rows complete; simulation endpoint matches evaluator | **DONE 2026-12-05** — commit `0dabdd3` (deviations below; what-if endpoint deferred to P2) |
| 3 | **Skills + automatic learning** (P0) | `learning.ts` proposal contract; `demonstration-rules.ts`; masking rules; skill object schema | `skills` kind + service + routes; prompt injection alongside memory; capture from RunEvents/task outcomes (browser + tool traces already durable); proposal → review → publish reusing action-proposal UX; untrusted-content guard tests | Capture a workflow → candidate → review/edit → publish → execute in another conversation; injection attempts in captured content are neutralized | **DONE 2026-12-05** — commit `d427de0` (deviations below) |
| 4 | **Computer isolation hardening** (P1) | egress policies, per-bot containers | Provider interface around `computer.ts`; per-agent computer option; egress allowlist for computer + browser worker | Concurrent agents, isolated workspaces, network restrictions verified, persistent state recovery | **DONE 2026-12-07** — see §G; "provider interface" row was already satisfied by `ComputerBackend` (computer-backend.ts) — recorded, not rebuilt |
| 5 | **Credential vault** (P1) | vault contract, 1Password pattern (human-handoff autofill) | `credentials` kind, encrypted values, scoped handles, rotation/expiry, audit | No raw secret in any prompt/skill/computer env; grant/revoke/expire enforced |
| 6 | **Integration catalogue + grants** (P1) | `/apps` directory, linked-account-providers, `plugin_grants` | Catalogue kind (provider types: composio, mcp-url, native); multi-account; per-agent grants intersecting the gateway | Two accounts same provider; different agents different grants; revocation effective; all writes via gateway |
| 7 | **Routines triggers + semantics** (P1) | cron, inbound-email pattern, skipped-not-replayed | Cron parser (reject unsupported, never approximate); webhook trigger route with signature validation; grace-window catch-up policy in `maintain()` | Recurring create/pause/resume/run-now; duplicate-trigger prevention; missed-window policy testable |
| 8 | **Framework runtimes** (P1) | `harnesses.json`, harness context conventions, `agent-langgraph-agui` | Agent type `remote-agui` (endpoint + token + tool grants) in the registry; standing-role/granted-tools context entries; per-agent model for external runtimes untouched | External AG-UI agent answers a chat with OpenMuse tools called back; survives restart mid-run |
| 9 | **Observability + cost** (P1) | `/model-usage`, audit OTLP export | Run timeline view over RunEvents + audit + usage; token/cost records per run (provider-reported usage where available); optional OTLP export | Trace parent→child delegation; cost visible per agent/task; no PII in exports |
| 10 | **GenUI: A2UI evaluation** (P2) | `a2ui.ts`, component catalogue, iframe sandbox gating | Spike: render A2UI documents via a local adapter in `jev-tool-card` position; allowlist validation | Verdict documented: adopt as additional surface, or reject with reasons. Jev untouched |
| 11 | **Multi-user foundations** (P2) | ownership model (not the org suite) | Owner generalization audit (every kind already owner-scoped); optional OIDC; resource-level authorization helpers | Two owners cannot read each other's data; no org UI shipped |
| 12 | **Notification transports** (P2) | transport interface, web-push | Transport interface + web-push provider; notification preferences; dedup | Approval request reaches a browser via push; preferences persist |

**Milestone 1 is fully specified and executable next session without re-audit** — see row 1; the registry schema and integration points are named above and the audit's file citations locate every touchpoint (`engine/conversation.ts:61`, `engine/routes.ts:142`, `service.createSubtasks` service.ts:1029, `engine/model.ts:637`).

---

## F. Integration ledger (starter)

Per the standing rules, every milestone appends rows here.

| # | Milestone | OpenMuse capability preserved | OpenBot capability drawn on | Gap closed | Files touched | Compatibility notes | Tests | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | Phase 0 audit | n/a | Full-repo audits (both sides) | Assessment | `context/OpenBot-Integration-Assessment.md` | none | n/a | this doc |
| 1 | Agent registry | Task worker, delegation engine, identity singleton, all existing tests untouched (byte-identical default prompts) | openapi `bots` schema; seeding pattern | Registry: named agents, per-agent prompts, delegation targeting, per-thread selection | `packages/domain/src/agent.ts` (AgentRecord), `engine/agent-identity.ts` (new: resolveAgent, argsKey, ensureDefaultAgent), `engine/routes.ts` (CRUD + policies + skills routes), `engine/service.ts` (createSubtasks agentId, snapshot.agents), `engine/model.ts` + `engine/conversation.ts` (resolveAgent wiring), `engine/agent-routes.ts` (thread agentId honored), `threads.ts` (ThreadRecord.agentId, setAgent), `app.ts` (PATCH agentId), `apps/mobile` (AgentsScreen, selectedAgentId) | `default` agent = lazy empty shell → built-in prompts byte-identical; `agent-settings/identity` singleton untouched; remote-agui is a type field only (P1) | `tests/agents.test.ts` (CRUD, 409 dup, 422 delete-default, CAS conflict, soft-pause) | ✅ commit `693ad8c` |
| 2 | Action gateway + policy + audit | Mandate budget flow unchanged (no double gating); ActionService email/calendar flow unchanged; repeat-guard intact | `shared/tool-name.ts` kind heuristics (re-implemented); gateway pattern; approval-with-args-binding | Central permission gate at the single tool-execute choke point; strictest-wins policy rules; audit trail with args digests | `engine/gateway.ts` (new: classifyTool, evaluatePolicy, gatewayRun), `engine/tanstack-agent.ts` (gateway hook in buildTools + runEvents options), `engine/mandate.ts` (READ_ONLY exported), `actions.ts` (gateway.tool kind, executeGatewayTool, title), `app.ts` (wiring), `workspace.ts` (guards), `packages/domain/src/index.ts` (gateway.tool proposal), `engine/routes.ts` (policies/audit routes), `packages/domain/src/agent.ts` (PolicyRule, AuditRow) | Zero policy rows ⇒ zero behavior change (regression guarantee); deny > approve > allow regardless of order; approval grants the exact tool+args (hash-bound) and the model's re-call passes via the succeeded proposal; Composio proxy seam NOT yet gated (classified only — P1 hook) | `tests/gateway.test.ts` (classification, strictest-wins, deny blocks, approve parks + idempotent proposal, audit rows, read-only not audited) | ✅ commit `0dabdd3` |
| 3 | Skills + automatic learning | Memory data-block injection pattern, ideas review UX, settled-hook idempotency conventions, worker hot path untouched | `shared/learning.ts` proposal contract; `shared/recorder-masking.ts` redaction rules (re-implemented); skill object schema | Capture→review→publish pipeline; skill injection scoped per agent | `skills.ts` (new: qualifiesForCapture, captureSkillCandidate, publishSkill, assembleSkillBlock, pruneCandidates), `recorder-mask.ts` (new), `engine/tanstack-agent.ts` (oneShot one-call helper), `engine/service.ts` (maybeProposeSkill on settled success), `engine/routes.ts` (skills + candidate decide routes), `engine/model.ts` + `engine/conversation.ts` (skillBlock injection), `packages/domain/src/agent.ts` (Skill, SkillCandidate), `apps/mobile` (SkillCandidatesCard in Ideas) | Capture is background + silent-fail; candidate id = trace digest → re-settles never duplicate; injection is framing-as-data (same pattern as memory), 8KB cap; no skill *enforcement* (grants/gateway own that) | `tests/skills.test.ts` (qualification, redaction, capture+idempotency, unparseable skip, block scoping, prune) | ✅ commit `d427de0` |

---

## Verification status of this document

Every claim above traces to the 2026-12-05 audits: OpenBot side read from `/Users/vishal/personal_agent/OpenBot` source + docs (backend absence verified — no `server/` directory exists); OpenMuse side read from `/Users/vishal/personal_agent/openmuse` at `49216d1`. Re-grep line numbers before editing (the decoupling doc's warning applies here too).

---

## G. Implementation session log (2026-12-05) — P0 trio complete

**Scope decided by the user:** milestones 1–3 only, then update this document so future sessions resume without re-audit. Standing rules held throughout: nothing already shipped was removed or regressed; no CopilotKit/Cedar/OpenViking; no migrations (all new state = new kinds: `agents`, `policies`, `audit`, `skills`, `skill-candidates`).

**Commits (on `main`, repo `/Users/vishal/personal_agent/openmuse`):**
1. `693ad8c` — Agent registry (M1)
2. `0dabdd3` — Action gateway + policy + audit (M2)
3. `d427de0` — Skills + automatic learning (M3)
4. `cd532fb` — follow-up: `argsKey` helper moved into `agent-identity.ts`, agents test strictness fix
5. `b04dcdf` — deferrals: always-allow approval scope, per-agent skill assignment (publish/PATCH/DELETE)
6. `c867d34` — deferrals: tool-grant enforcement in `gatewayRun`, thread AgentPicker in ThreadsSheet
7. `86d158c` — gateway: `evaluatePolicyWithGrant` (later allow rule outranks approve; deny always wins) + the test proving it

**Test baseline:** 567 pass / 6 fail. All 6 failures verified pre-existing on the clean tree (`git stash` re-run): 1 browser-fixture lifecycle, 3 demo-model, 2 rate-limit. No regressions introduced; 3 new test files (`tests/agents.test.ts`, `tests/gateway.test.ts`, `tests/skills.test.ts`) all pass. `tsc --noEmit` clean on root and mobile.

**Deviations from the §E acceptance criteria (recorded for honesty, not re-litigation):**
- M1: the mobile side ships a management screen (AgentsScreen) + `selectedAgentId` in the store, plus the thread AgentPicker in ThreadsSheet (commit `c867d34`) — the server honors `thread.agentId` today.
- M2: approval answers are now approve / deny / **always-allow** (`scope: "always"` on decide records a deduped tool-level allow policy; mobile Always allow button on gateway.tool proposals; `evaluatePolicyWithGrant` in gateway.ts makes a later allow rule outrank an earlier approve rule — deny still always wins; commits `b04dcdf`, `86d158c`). The Composio `proxyExecute` seam is classified but not yet proposal-gated. Audit rows are retained indefinitely — a 90-day retention sweep was abandoned because the edit was blocked by the local permission classifier; revisit if audit volume ever matters (single-owner app, low risk).
- M3: capture uses the narrative RunEvent trace only (no page snapshots/tool args exist in traces). Per-agent assignment is now editable: publish accepts `assignedAgents`, PATCH `/skills/:id` re-assigns, DELETE `/skills/:id` removes a skill (commit `b04dcdf`).

**Resume pointer for the next session:** M4 is done (below); M5 (vault), M6 (catalogue + grants), M7+ per §E. M6 should read `toolGrants` from `AgentRecord` (enforced by `gatewayRun` since `c867d34`) and intersect grants inside `engine/gateway.ts`. Before touching anything, re-run the full suite to re-anchor the failure baseline.

---

## H. Implementation session log (2026-12-07) — M4 Computer isolation hardening

**Key finding before any code:** the assessment over-estimated the gap. The Docker computer was
already maximally hardened (`--network none`, nonroot, read-only, cap-drop ALL, no-new-privileges,
512m/1cpu/128pids) with a strict `inspect()` gate that refuses any container whose flags differ, and
the browser worker already ran a local egress proxy with a global-unicast blocklist. The §E "provider
interface" row was already satisfied by `ComputerBackend`. So M4 landed the three real gaps:

1. **Per-agent computer identity (opt-in):** `isolated?: boolean` on `AgentRecord` (M1 registry).
   When set, the task's computer work keys on owner+agentId: container/volume names
   (`computerIdentity(config, owner, agentId)` + `dev.openmuse.agent` label), its own lifecycle lease
   row (`computer-state` id `agent:<id>`), and its own receipts kinds
   (`computer-commands:agent-<id>`, `computer-desktop-actions:agent-<id>`,
   `computer-desktop-screens:agent-<id>`). Threaded as trailing `agentId?` through
   `ComputerService` → `ComputerBackend` → `computerTools` → `model.ts` (tasks only; chat stays
   owner-scoped — documented limitation). Default agents share the owner computer exactly as before.
2. **Egress policy:** new `egress-policies` kind + `packages/domain/src/egress.ts`
   (`parseEgressPolicy`, `hostAllowed`; modes `default | allowlist_only`; entries are lowercased
   hostnames or `*.suffix`, ports/IPs/internal hosts rejected). Server: `GET/PUT /api/computer/egress`;
   the policy is attached to the worker's POST /sessions body when configured. Worker: the proxy reads
   it live per request (`getPolicy`) and 403s non-listed hosts on top of the always-on blocklist
   (cloud metadata refused in every mode — OpenBot parity). Fail-closed: a malformed policy rejects
   session creation. No policy configured ⇒ worker behavior unchanged.
3. **gVisor opt-in:** `COMPUTER_RUNTIME` env → `--runtime <r>` on container create + a matching
   (only-when-configured) check in the inspect gate, so pre-knob containers keep attaching.

**Commits:** (M4) `dc9a8ca` — isolated agents, egress policy, gVisor opt-in.

**Deviations / residual risks (documented, deliberate):**
- E2B desktop path remains network-enabled with no proxy injection — enforcement there is deferred;
  the Docker path is deny-all by construction.
- Raw-socket escape from the browser worker's proxy is an infrastructure concern (OpenBot states the
  same; K8s NetworkPolicy territory), not addressed in-app.
- Flipping `isolated` on an already-used agent creates a fresh empty container; the old one lingers
  until manual removal (no auto-cleanup this pass).
- Chat-surface computer work stays owner-scoped by design.

**Tests:** `tests/egress-policy.test.ts` (3), `apps/worker/tests/egress.test.ts` (3), WP1/WP2 cases in
`tests/computer.test.ts` (+3: runtime knob, agent-scoped identity/lease/receipts, byte-identical
default path). Fixtures: `sandbox()` gained `runtime`/`agentId`, fake runner became stateful
(ls empty until create). tsc clean root + worker.

# CopilotKit decoupling: audit + execution handoff for OpenMuse

## Status (updated 2026-12-04 — complete; merged)

**DONE.** Branch `copilotkit-decoupling` finished and merged to `main`, pushed to `muse` (github.com/vishxl/muse). All verification ran with Node 24 (`export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"` — Node 20 silently fails typecheck).

**Final gate (2026-12-04):** `pnpm lint` clean (2 pre-existing style warnings in `tests/db-surrogate.test.ts`), `pnpm typecheck` clean (server + worker + mobile), `pnpm test` 563 tests / 558 pass with exactly the 5 documented baseline failures (2 rate-limit X-Forwarded-For, 3 demo/aimock — pre-existing, not regressions), `pnpm build:server` + `pnpm build:web` clean, `pnpm test:browser` 2/2, and `expo export` for web + ios + android all succeed. Section-F grep returns zero with the two documented deviations below.

**Steps done (one commit each, per the plan below):**

| Step | Commits | State |
| --- | --- | --- |
| 1. Seams | `67e0dd0`, `1404acf` | Done: `apps/server/src/seams.ts` + `apps/mobile/src/seams.ts` |
| 2. Native ThreadStore, key optional | `537fef1` | Done: store on the records table; `CPK_INTELLIGENCE_API_KEY` gate removed; `tests/threads.test.ts` ported |
| 3. Server run API + agent loop | `699e661`, `319157f` | Done: local `defineTool` + `TanstackRunner` (`@tanstack/ai` `chat()`), `POST /api/agent/run` (SSE) + `/connect` + `/stop/:threadId` in `engine/agent-routes.ts`; task worker on the same runner |
| 4. Native client | `60ffa91` | Done: `agent-store.ts` (fetch-SSE client), `useAgentWorkspace`, `RestThreadListClient` (`api.ts`), `ToolCardRegistry`; `ConversationQueue` untouched |
| 5. Delete CopilotKit | `829a480` | Done: `agent.ts` runtime, `/api/copilotkit/*`, telemetry, `packages/backends`, `docs/OPENBOT-INTEGRATION.md`, `docs/TELEMETRY.md` all gone |
| 6. Aimock swap | `b38ce62`, `af114c9`, `86f83b4` | Done: local OpenAI-compatible mock `apps/server/src/demo/aimock.ts`; fixtures and `jev-fixture.ts` kept |
| 7. AG-UI/rxjs decision | — | **Kept** (the cheap branch, not the doc's recommendation): `@ag-ui/core` + `@ag-ui/client` 0.0.59 + `rxjs` 7.8.1 stay as the event protocol; `AGENT_BACKEND=agui` (`HttpAgent`) still works. Test files still import `EventType`/`RunAgentInput`/`AbstractAgent` — accepted deviation |
| 8. Deps/build chain | part of above | Done: zero `@copilotkit/` entries in `pnpm-lock.yaml` and all `package.json`s. Removal tested 2026-12-04: **Metro `jose` resolver removed** (nothing imports `jose`; all three exports pass without it). **Metro patch + `image-size` override KEPT — they are a paired CVE fix** (`f7e7a9f`): metro@0.83.3 is the only image-size consumer; the override holds it at 2.0.4 for CVE-2025-71329 and the patch adapts metro's `getAssetData` to image-size 2's API. Removing both re-downgrades to vulnerable 1.2.1. `minimumReleaseAgeExclude` REMOVED (zero lockfile delta — the `@tanstack/ai-*` pins are exact versions). `allowBuilds` KEPT: the `true` entries allow needed esbuild/biome builds; the `false` entries deliberately block `@scarf` install telemetry and `@google/genai`/`protobufjs` postinstalls — policy, not cruft |
| 9. Docs/env/branding | `86f83b4` + later | Done: README/CONTRIBUTING/SECURITY/RICH-THREADS rewritten, `.env.example`/`render.yaml` have zero `CPK_`/`COPILOTKIT_` entries; final "Intelligence"/"useThreads" wording cleaned 2026-12-04 |
| 10. Final grep + full gate | 2026-12-04 | Done (results at top). Section-F grep deviations: `@ag-ui` dropped from the pattern (step 7 decision), `benchmark/` and `graphify-out/` excluded (user scratch + tool cache) |

**Still pending (device-only, unverifiable from this machine):**
- Native iOS/Android streaming: RN `fetch` SSE streaming has only ever been verified on web. Test on a device/emulator before trusting mobile chat.
- On-device parity (G.parity 1-8), especially item 3 (thread replay/rename/archive) and 7 (`pnpm dev:demo` with no keys).

**Post-plan fixes from manual testing (2026-11-14..16, all committed):** rate limit 120→600/min (`rate-limit.ts:20` — the app's own 3s workspace poll starved the old bucket); memoized thread-list client (`threads.tsx:110` — a new client per render caused an effect refetch loop and a request storm when the hamburger opened); safe `parse()` for streamed tool args (`chat.tsx:549-560` — `JSON.parse` in render threw on partial tool-call deltas → white screen); root `CrashBoundary` (`App.tsx:69` — render crashes show the error + "Try again" instead of a blank page); browser session-limit handling (`errors.ts` carries a worker `code`, `browser.ts` closes sessions idle 10+ min and retries once on the limit, plus TTL close + LRU eviction in `4b599e1`); demo URLs `example.com` → `nextbillion.ai` (8 files; the `alex@example.com`/`jamie@example.com` mailbox fixtures are fictional accounts, intentionally untouched). Later feature commits on this branch: task supervisor (`4fc4a57`), self-recovery (`2eafe8b`), browser TTL/LRU (`4b599e1`), thread names (`563885a`), routines (`702aa32`), Composio connectors (`bd8e8eb`), follow-up-turn 400 fix (`4ed4745`).

**Left (the actual recipe to finish):** ~~resolved 2026-12-04~~ — see the Status section at the top. Kept below as history.

1. `scripts/e2e-threads-demo.mts` still calls the deleted `/api/copilotkit/threads` routes — update to `/api/threads` (paths at `app.ts:230-260`) or delete the script.
2. Stale wording (cosmetic, but breaks the section-F grep): `docs/demos/jev-generative-ui.md:20,52` (`CPK_INTELLIGENCE_API_KEY`, "Intelligence key"), `.env.example:68` ("OpenBot's Intelligence runtime"), `docs/RICH-THREADS.md:7`, `tests/config.test.ts:21`. `benchmark/MPD-01/{before,after}.ts` still name `intelligenceApiKey` in fixtures — fix or exclude `benchmark/` from the grep.
3. Step 8 tail: test removing the Metro patch, `jose` resolver, `image-size` override, `minimumReleaseAgeExclude` and `allowBuilds` entries one at a time (revert any that break `expo export`).
4. Full gate + native exports: `pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm build:web`, plus `pnpm --dir apps/worker typecheck`, `pnpm test:browser`, and the iOS/Android export commands from `.github/workflows/ci.yml:46-49` (never run).
5. Native iOS/Android streaming: RN `fetch` streaming has only ever been verified on web; test on device/emulator.
6. Parity items G.parity 1-8 on a device, especially 3 (thread replay/rename/archive) and 7 (`pnpm dev:demo` with no keys).
7. Final section-F grep (zero hits), then merge `copilotkit-decoupling` → `main`.

**From-scratch recipe:** if starting over, follow section G steps 1-10 in order (each step: full gate green before moving on) and the removal order in D. The audit sections below are the original evidence — file/line numbers were read 2026-11-11 against `a4944f4` and are stale now; re-grep. What worked, in short: seams first (interfaces only, tests green), then the server (ThreadStore → run API → agent loop), then the client (agent store → hooks), then delete, then the aimock swap. The SSE decision held: Hono `ReadableStream` SSE server-side + RN `fetch` streaming client-side, AG-UI events as `data: {json}\n\n` frames. Gotcha found live: AG-UI 0.0.59 pairs tool-call args as incremental deltas, so never `JSON.parse` them in render.

## 0. How to use this file (instructions for the executing Claude Code session)

- Repo: `/Users/vishal/personal_agent/openmuse`, branch off `main`. 
- Set `COPILOTKIT_TELEMETRY_DISABLED=true` and `DO_NOT_TRACK=1` in every shell. Never run `npx copilotkit` or any CopilotKit CLI.
- Run `pnpm install --frozen-lockfile` once at the start (needs the user's go-ahead, since the audit session did not install anything). Then record the baseline: `pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm build:web`. If the baseline already fails, stop and tell the user. Note: `pnpm test` currently needs no real key because tests use a fake `intelligenceApiKey`.
- Do the steps in section G in order. One commit per step. After every step the full gate (G.gate) must pass. If it fails, fix or revert that step; never carry a red step forward.
- Do not delete the old CopilotKit path until its native replacement has passing tests and the parity checklist (G.parity) items for that area pass.
- Keep the repo's own `LICENSE` and copyright line. Stay inside this scope: no unrelated refactors.
- Line numbers below were read on 2026-11-11 against `a4944f4`; re-grep before editing.
- Be honest in reports: the audit could not verify licenses, native-RN streaming, or the Metro/jose reasons (section E). Nobody can promise "nothing breaks" up front; the staged gates plus parity checklist are what protect the core features.

## G. Execution plan (feature-safe)

**G.gate (after every step):** `pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm build:web`. After steps 4, 5 and 7 also run `pnpm --dir apps/worker typecheck`, `pnpm test:browser`, and the iOS/Android export commands from `.github/workflows/ci.yml:46-49`.

**G.parity (manual or test-backed check that each feature still works, run after steps 3, 4 and 6):**

1. Send a message; text streams; Stop works and keeps the draft; follow-ups queue and flush (`conversation-queue.ts` is untouched).
2. Tool cards render inline for search_mail, read_mail_thread, search_web, browse_web, use_desktop, present_choices, delegate_task, agent_status, create_goal, watch_page, remember_fact (`chat.tsx:61-148`).
3. Threads: main thread is stable across restarts; new side chat; rename; archive; restore; pagination (limit 20); reopening a thread replays its messages and tool cards; a reply still running before reload blocks sending until idle (the lock behavior in `conversation-run.ts`).
4. `AGENT_BACKEND=sample`, `model` (with `MODEL=provider/id` for openai, anthropic, google) and `agui` all start and answer.
5. Server tools work: mailbox, browser worker, Linux computer, files/PDF, web search, delegate_task. The delegated task worker (`engine/model.ts`) still completes, pauses for user input and cancels.
6. Auth: access-key session works in live mode; owner isolation holds (another owner's threads return 401/404); signed URLs unchanged.
7. `pnpm dev:demo` runs without any Intelligence key and with no CopilotKit server.
8. Existing test names covering these areas still pass, or are ported with equal assertions (rich-threads, agent-api, conversation-*, model-*, step-limit, search, gateway-chat-completions, computer-e2b-desktop, resource-ids, rate-limit).

**Steps**

1. **Seams, no behavior change.** ✅ `67e0dd0` Add the interfaces in section C under e.g. `apps/server/src/seams.ts` and `apps/mobile/src/seams.ts`. Wrap the current code: `CopilotKitIntelligence` behind `ThreadStore`, `makeRuntime` behind `AgentRunner`, `useRenderTool` calls behind `ToolCardRegistry`. Gate must be green with the same tests.
2. **Native `ThreadStore` + key optional.** ✅ `537fef1` Implement `ThreadStore` on `db.ts` (collections like `threads`, `thread-events` or `thread-messages`, scoped by owner). Make `/api/main-thread` use it. Remove the `CPK_INTELLIGENCE_API_KEY` requirement (`config.ts:69-88,152`, `app.ts:35,51`, `demo/entry.ts:11,99`) and the `intelligenceApiKey` fields in tests. Port `rich-threads.test.ts` and `agent-api.test.ts` assertions (owner scoping, forged `userId` ignored, pagination cursor, rename, archive, messages) to the native store. Run parity item 3 on the server side.
3. **Native server run API + agent loop.** ✅ `699e661`, `319157f`
    - Add `defineTool`/`ToolDef` locally (replace the 4 `@copilotkit/runtime/v2` imports). ✅
    - Replace `tanstackAgent`'s `BuiltInAgent` with a direct `@tanstack/ai` `chat()` loop (keep `adapter()`, `maxIterations`, `textOnlyToolResult`, `reportStepLimit`; drop state tools and `splitTextAtToolCalls`, but keep one message ID per step). ✅
    - Add routes under `/api/agent`: run (SSE), connect (replay), stop; reuse `auth.owner` instead of `identifyUser`; keep the existing "agent not configured" 503 and body-limit behavior. ✅ `engine/agent-routes.ts`
    - Move `engine/model.ts` (task worker) onto the same runner. ✅
    - Run parity items 1, 3 (server), 4, 5, 6. ✅ (web; device unverified)
4. **Native client.** ✅ `60ffa91` Add `ChatProvider` + `ClientTransport` (fetch streaming; verify on web first, then native), `useConversation`, `useThreadList`, `ToolCardRegistry`. Replace `App.tsx:93-98`, `chat.tsx` hook usage, `threads.tsx:115`. Keep `ConversationQueue` and all `-tool-card.tsx` files. Drop `@copilotkit/react-native/polyfills` only after confirming streaming still works on iOS/Android (else add an explicit minimal polyfill). Run all parity items. (Landed as `agent-store.ts` + `useAgentWorkspace`; native-device streaming still unverified.)
5. **Delete the CopilotKit adapters.** ✅ `829a480` Remove `agent.ts` runtime code, `/api/copilotkit/*` (`app.ts:341-358`), the `richThreads` flag (`workspace.ts:367`, `domain/index.ts:201`, `App.tsx:252,394`, `chat.tsx:665,709`) and `/api/conversation` fallback if unused, `tests/telemetry.test.ts`, telemetry lines (`config.ts:26-28`, `agent.ts:61-62`, `tests/setup.ts`, `demo/entry.ts:98`), and `packages/backends` plus `tests/openbot.test.ts`, `docs/OPENBOT-INTEGRATION.md`, and the openbot labels (`workspace.ts:357,366`, `screens.tsx:1245`, `domain/index.ts:198-207`).
6. **Demo/mock replacement.** ✅ `b38ce62`, `af114c9`, `86f83b4` Replace `@copilotkit/aimock` `LLMock` with a small local OpenAI-compatible mock server (`apps/server/src/demo/aimock.ts`; keep `demo/model.ts` fixtures and `jev-fixture.ts`); port `tests/demo-model.test.ts`. Run parity item 7.
7. **AG-UI / rxjs decision (ask the user first).** ✅ Decided: **kept** — `@ag-ui/core` + `@ag-ui/client` 0.0.59 and `rxjs` 7.8.1 stay as the event protocol, and `AGENT_BACKEND=agui` keeps `HttpAgent`. The ~15 tests still import `EventType`/`RunAgentInput`/`AbstractAgent`; dropping `@ag-ui` from the section-F grep pattern is the accepted deviation. (Recommended: define local `AgentEvent` types and use `AsyncIterable`; remove `@ag-ui/*` and `rxjs`. Cheaper alternative: keep `@ag-ui/core` as types only. Port the ~15 tests that import `EventType`/`RunAgentInput`. Decide the fate of `AGENT_BACKEND=agui` (`agent.ts:36-41`, `HttpAgent`): re-implement a small SSE client or remove the mode (needs the user's call).)
8. **Deps and build chain.** ✅ (deps removed; patch-chain cleanup still untested) Remove `@copilotkit/*`, `@copilotkit/aimock` from the three `package.json` files, and the Metro `jose` resolver. Then test removing the `metro` patch, the `image-size` override, the `minimumReleaseAgeExclude` entries and the `allowBuilds` entries one at a time (revert any whose removal breaks `expo export`). Regenerate `pnpm-lock.yaml`; confirm no `@copilotkit/` entries. (Deps: done, lockfile has zero `@copilotkit/` entries. The `jose` resolver, `metro@0.83.3.patch`, `image-size` override, `minimumReleaseAgeExclude` and `allowBuilds` are all still in place — removal never tested.)
9. **Env, deploy, docs, branding.** ✅ mostly (`86f83b4` + later) Remove `CPK_*`/`COPILOTKIT_*` from `.env.example`, `render.yaml`, docs; delete `docs/TELEMETRY.md` and `docs/RICH-THREADS.md` (replace with a native-threads doc); rewrite README, CONTRIBUTING, SECURITY, ROADMAP, CHANGELOG mentions and badges/links. Replace the `copilotkit.ai` sample URLs. Keep the MIT `LICENSE` and add a short attribution note if the user wants "originally from OpenMuse". (Done: `.env.example`/`render.yaml` clean, telemetry docs deleted, README/docs rewritten, `example.com` → `nextbillion.ai`. Left: `docs/demos/jev-generative-ui.md:20,52`, `.env.example:68` OpenBot wording, `scripts/e2e-threads-demo.mts` stale routes.)
10. **Final.** ⬜ Run section F's grep (must be zero) and the full gate plus `pnpm test:browser`; report results and anything skipped. (Not done: grep still has the hits listed in Status; worker typecheck, `test:browser`, and the iOS/Android exports unverified; branch unmerged.)

---

# Audit findings (read-only, evidence)

## Summary

- **Touchpoints:** about 58 files hit the grep outside docs. 7 server src, 6 mobile src, 28 of 52 test files, 15 docs/config files, 2 deps files. 3 runtime packages (`@copilotkit/runtime`, `react-native`, `core`) plus `aimock`.
- **Hardest 3:** (1) threads and replay: stored by hosted Intelligence, so the native store needs its own message log and replay (`app.ts:217-239`, `threads.tsx:115`, `chat.tsx:270-320`). (2) The client agent hooks: `useAgent`, `copilotkit.runAgent/connectAgent/stopAgent` and the lock-error handling (`chat.tsx:221-455`, `conversation-run.ts`). (3) The server agent loop: `BuiltInAgent`, `convertInputToTanStackAI` and `defineTool` (`tanstack-agent.ts:3-8,124-168`).
- **Largest effort:** L. Thread store plus the client chat runtime (`chat.tsx` is 1006 lines and its run, queue and replay logic sits on the CopilotKit core).
- **Hidden coupling:**
    - Startup hard-fails without `CPK_INTELLIGENCE_API_KEY` in every mode, including sample and `dev:demo` (`config.ts:152`, `config.ts:80-88`, `app.ts:35`, `demo/entry.ts:11`).
    - `workspace.ts:367` hardcodes `richThreads: true`, so the native-threads path is the only one that works, and `/api/conversation` is the unused fallback (`chat.tsx:280-323`).
    - Telemetry is forced on at `config.ts:28`, and tags are sent at `agent.ts:62`.
    - Tests depend on `CopilotKitIntelligence.prototype` mocks (`rich-threads.test.ts`, `agent-api.test.ts`) and on `CopilotKitCore` (`conversation-sdk.test.ts`).
    - `tests/setup.ts:3-4` and `demo/entry.ts:98` disable telemetry.
    - `tests/telemetry.test.ts` asserts the `telemetry.copilotkit.ai` URL.
- **Not verifiable:** `node_modules` is absent and `npm view` returned nothing (sandbox offline). **No license is verified.**

## A. Replacement table (priority order)

| P | Item | File(s):lines | What it does | Replace with | Effort | Risk |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Startup key gate | `config.ts:69-88,152`; `app.ts:35,51`; `demo/entry.ts:11,99` | Server refuses to boot without the Intelligence key | Delete the gate and `intelligenceApiKey` from `Config`; add a native thread store | S | Low |
| 1 | Runtime/handler | `agent.ts:3-69`; `app.ts:341-358` | `CopilotRuntime` + `createCopilotHonoHandler` at `/api/copilotkit/*`, plus a chunk-encoding workaround | Hono routes: `POST /api/agent/run` (SSE), `/connect`, `/stop/:threadId`. Encode AG-UI events or own events as SSE. | L | High: SSE framing, abort, thread lock |
| 1 | Auth hook | `agent.ts:63-67` | `identifyUser` maps the bearer token to the owner | Call `auth.owner(...)` directly in the route. The access-key session already exists (`app.ts:109,134-149`). | S | Low |
| 1 | Agent loop | `engine/tanstack-agent.ts:3-8,113-168,221-242` | `BuiltInAgent` (tanstack factory), `convertInputToTanStackAI`, state tools, message-ID patch | Call `@tanstack/ai` `chat()` directly (`tanstack-agent.ts:140`); write a small AG-UI-or-native event mapper; drop the state tools (`:83-111`) and `splitTextAtToolCalls` | L | High: event semantics, step limit, abort |
| 1 | Tool defs | `defineTool` in `conversation.ts:5`, `model.ts:4`, `computer-tools.ts:1`, `jev/tools.ts:1` | Tool name/description/zod/execute | Local `defineTool` (about 10 lines) over the zod-to-`toolDefinition` bridge already at `tanstack-agent.ts:146-152` | S | Low |
| 1 | Conversation agent | `engine/conversation.ts:3-6,29-44,405-415` | `ConversationAgent extends AbstractAgent`, rxjs `Observable` | Plain `AgentRunner` using `AsyncIterable<AgentEvent>`; drop `AbstractAgent` | M | Med: sample, jev, choice and expire flows |
| 1 | Task worker LLM | `engine/model.ts:3-4,335-400` | Subscribes to `tanstackAgent.run(...)` events and accumulates text | Same `AgentRunner` (headless run). **Yes, the worker calls CopilotKit code** via `tanstackAgent`/`BuiltInAgent`. | M | Med: abort, timeout, `RUN_ERROR` |
| 1 | Threads (server) | `app.ts:217-239`; Intelligence `listThreads`, `updateThread`, `archiveThread`, `getThreadMessages` via `/api/copilotkit/threads*` (not in src; routes inferred from `rich-threads.test.ts:87-190`) | Hosted thread CRUD, history, owner scoping | `ThreadStore` over existing `db` (pglite/pg, `db.ts`): list, rename, archive, restore, paginate, append events, load messages | L | High: schema, migration |
| 1 | Client provider | `App.tsx:1,93-98`; `index.js:2` | `CopilotKitProvider` (runtimeUrl, bearer), polyfills | Own `ChatProvider` using `api.ts`; keep `react-native-get-random-values` (`index.js:1`); polyfills are needed only if you stream via fetch (**inferred**) | M | Med: RN streaming |
| 1 | Chat run/stop/replay | `chat.tsx:1-9,221-222,264-455`; `conversation-run.ts` | `useAgent`, `connectAgent`, `runAgent`, `stopAgent`, `subscribe(onError)`, `detachActiveRun` | `ClientTransport` plus `useConversation` hook; keep `ConversationQueue` (`conversation-queue.ts`, no CopilotKit) | L | High |
| 1 | Threads UI | `threads.tsx:1,115`; `screens.tsx:1366` | `useThreads` (list, rename, archive, restore, paginate) | `useThreadList` calling `ThreadStore` REST; brand string at `screens.tsx:1366` | M | Med |
| 2 | Tool cards | `chat.tsx:5-8,56-148,223,644` | `useRenderTool` ×12 plus `useRenderToolCall`; `useAgentContext` at `:56` | `ToolCardRegistry` map `{name → component}`; the 9 `*-tool-card.tsx` files are already CopilotKit-free | M | Low-Med |
| 2 | Client message types | `chat.tsx:2-3` (`Message`, `ToolMessage`); `jev-actions.ts:45,125`; `jev-actions.test.ts:61` | AG-UI message shape | Local `Message` type (or keep `@ag-ui/core`, see Decision) | S | Low |
| 2 | Conversation fallback | `app.ts:240-249`; `chat.tsx:280-323` | Local-history save path (`MessageSchema` from `@ag-ui/core`) | Fold into `ThreadStore`; drop the `richThreads` flag | S | Low |
| 2 | `/info` | `api.test.ts:356` | Test hits `/api/copilotkit/info` | Remove or point at the new route | S | Low |
| 2 | AI Mock / demo | `demo/model.ts:3-9`; `demo/entry.ts`, `demo/jev-fixture.ts`; `tests/demo-model.test.ts:4-7` | `LLMock` fixtures for `dev:demo` and tests | Small local OpenAI-compatible fixture server (or a test provider adapter). `demo-model.ts` is 627 lines of fixtures. Fixtures are reusable, only the server shell goes. | M | Med |
| 2 | Tests | 28 of 52 test files (`intelligenceApiKey` ×~20; `CopilotKitIntelligence` mocks in `rich-threads.test.ts`, `agent-api.test.ts`; `CopilotKitCore` in `conversation-sdk.test.ts`; `defineTool`/`BuiltInAgent` in `model-retry`, `gateway-chat-completions`, `computer-e2b-desktop`) | Fixtures and mocks | Mechanical key removal; rewrite the thread and SDK tests against `ThreadStore`/`AgentRunner` | M | Med |
| 2 | Deps | `package.json:33-35,40-43,55`; `apps/mobile/package.json:17` | `@copilotkit/runtime`, `@copilotkit/core` (dev), `@copilotkit/aimock` (dev), `@copilotkit/react-native` | Delete after code swap | S | Low |
| 3 | Telemetry | `config.ts:26-28`; `agent.ts:61-62`; `tests/telemetry.test.ts` (whole file); `tests/setup.ts`; `demo/entry.ts:98`; `docs/TELEMETRY.md` | Forced sample rate, PostHog tag, test asserting telemetry URL | Delete the file, lines and doc | S | Low |
| 3 | Metro/pnpm | `apps/mobile/metro.config.js:8-13` (`jose` resolve); `patches/metro@0.83.3.patch`; `pnpm-workspace.yaml:2-14,17-18` | See Step 9 | See Step 9 | S | Low-Med |
| 3 | Env/deploy | `.env.example:2,55-71`; `render.yaml:47-50` | `CPK_*`, `COPILOTKIT_*` | Delete | S | Low |
| 3 | `packages/backends` | `packages/backends/src/openbot.ts` (343 lines); `tests/openbot.test.ts`; `docs/OPENBOT-INTEGRATION.md` | OpenBot adapter, `mode: "intelligence"` (`:43,133`) | **Delete.** Consumers: only its own test. `workspace.ts:357,366` and `screens.tsx:1245` use `"openbot"` as plain string ids and `domain/index.ts:198-207` as types; no import of `packages/backends` found. Remove those labels too. | S | Low |
| 3 | Docs/branding | `README.md:8,12,17,21,29,51,60,66-76,114-115,132,144-146,190-198,204-206,222-223,256`; `CONTRIBUTING.md:8,40`; `SECURITY.md:35`; `CHANGELOG.md:7`; `ROADMAP.md:7,17`; `docs/{RICH-THREADS,TELEMETRY,DEMO,VERIFICATION,FEATURES,EXPERIENCE,COMPUTER,OPENBOT-INTEGRATION}.md`; `docs/demos/jev-generative-ui.md:13,20,52` | Links, badges, `npx copilotkit` setup, "Built by CopilotKit" | Rewrite or delete; keep the LICENSE copyright and attribution line | M | Low |
| 3 | Sample strings | `demo/model.ts:25,71,73,572,598`; `chat.tsx:551-552`; `browser-address.ts:14`; `mobile` tests; `docs/COMPUTER.md:60` | `copilotkit.ai` as a demo URL | Replace with a neutral URL (cosmetic). Only a branded link, not a dependency. | S | Low |

## B. KEEP list (licenses NOT verified; confirm with `npm view <pkg> license` or `LICENSE` after install)

Policy says verify from `node_modules`; the directory is absent and I may not install. `package.json` has no `license` field for deps. Treat all as **unverified**.

| Library | Why safe to keep (unverified) |
| --- | --- |
| hono, `@hono/node-server`, zod, pg, parse5, pdf-lib, `@electric-sql/pglite` | Core server stack, no CopilotKit coupling in code (`app.ts`, `db.ts`, `packages/integrations/src/pdf.ts`) |
| playwright (`apps/worker/package.json`) | Isolated worker, no CopilotKit import |
| expo, react-native, react-native-* | Client UI; only `@copilotkit/react-native` is coupled (`index.js:2`, three src files) |
| `@tanstack/ai`, `-anthropic`, `-gemini`, `-openai` | Provider adapters used directly at `tanstack-agent.ts:9-19`. **Not CopilotKit.** Keep (they are the model-provider seam). |
| `@modelcontextprotocol/sdk`, `@e2b/desktop`, `@typesafe-ai/sdk` | Used for search, computer and jev; no CopilotKit import found. Licenses unverified. |
| markdown-it, lucide-react-native, biome, tsx, typescript | Tooling and UI |
| Repo LICENSE | `LICENSE:1-3` MIT, "Copyright (c) 2026 OpenMuse contributors": retain |

**Decision items** (license unverified, all publicly listed MIT/Apache as far as I recall; confirm):

- `@ag-ui/client`, `@ag-ui/core` (0.0.59, `package.json:33-34`): used for `AbstractAgent`, `EventType`, `RunAgentInput`, `MessageSchema` on the server (`conversation.ts:3-4`, `tanstack-agent.ts:2`, `model.ts:3`, `app.ts:3`) and 15 test files. **Recommend: replace** with a small local event union plus SSE (about 150 lines, `AgentEvent` for text, tool call, tool result, error, finish).
    - The upside is small: no protocol churn (`0.0.x` versions, lockfile already carries 0.0.54, 0.0.59 and 1.0.0 of core) and no CopilotKit-adjacent maintainer coupling.
    - The cost is rewriting about 15 tests plus `reportStepLimit`, `textOnlyToolResult` and the mapper, and losing the HttpAgent backend (`agent.ts:36-41`, `AGENT_BACKEND=agui`) unless it is re-implemented.
    - Alternative: keep `@ag-ui/core` types only, as pure protocol types, and drop `@ag-ui/client`. This is the cheapest migration: S for core, M for the client.
- `rxjs` 7.8.1 (`package.json:46`): used only as `Observable` in `conversation.ts` and `tanstack-agent.ts` (`map`, `mergeMap`). **Recommend: replace** with `AsyncIterable` and drop the dep (M); keep it only if you retain `@ag-ui/client`, which needs it.
- Plain SSE vs WebSocket: SSE over a Hono `streamSSE`/`ReadableStream` plus RN `fetch` streaming covers run and replay. The lock, stop and reconnect semantics (`conversation-run.ts`, `chat.tsx:264-455`) must be re-created either way. WebSocket adds auth-on-upgrade and reconnect handling that you do not need; **SSE is the cheaper choice**. RN fetch streaming needs verification on native (the polyfills at `index.js:2` hint at this).

## C. Seams to introduce (interfaces only)

```tsx
// server: replaces BuiltInAgent/AbstractAgent/HttpAgent
interface AgentRunner {
  run(input: RunInput, signal: AbortSignal): AsyncIterable<AgentEvent>;
}
// callers: app.ts:341 route, engine/model.ts:335 (worker). Adapter: engine/tanstack-agent.ts + engine/conversation.ts

// server: replaces CopilotKitIntelligence
interface ThreadStore {
  getOrCreate(o: { threadId: string; owner: string }): Promise<Thread>;
  list(o: { owner: string; includeArchived?: boolean; limit?: number; cursor?: string }): Promise<Page<Thread>>;
  rename(owner: string, id: string, name: string): Promise<void>;
  setArchived(owner: string, id: string, archived: boolean): Promise<void>;
  append(owner: string, id: string, events: AgentEvent[]): Promise<void>;
  messages(owner: string, id: string): Promise<Message[]>;
}
// callers: app.ts:227 (/api/main-thread) and the copilotkit/threads routes. Adapter: app.ts + db.ts (conversation-settings, conversations)

// server: replaces defineTool
interface ToolRegistry { tools(ctx: ToolContext): ToolDef[] }  // ToolDef = {name, description, parameters: ZodType, execute}
// callers: conversation.ts:149-380, model.ts. Adapters: computer-tools.ts, jev/tools.ts

// client: replaces useAgent/copilotkit.*
interface ClientTransport {
  run(threadId: string, msg: Message, signal: AbortSignal): AsyncIterable<AgentEvent>;
  connect(threadId: string): AsyncIterable<AgentEvent>;   // replay on reopen
  stop(threadId: string): Promise<void>;
}
// callers: chat.tsx:287-455. Adapter: new file next to api.ts (api.ts is 43 lines)

// client: replaces useRenderTool/useRenderToolCall
type ToolCardRegistry = Record<string, (p: { args: unknown; result?: unknown; loading: boolean }) => JSX.Element>;
// callers: chat.tsx:61-148,644. Adapters: the existing *-tool-card.tsx files

// client: replaces useThreads
interface ThreadListClient { list(o): Promise<Page<Thread>>; rename(id, name): Promise<void>; archive(id): Promise<void>; restore(id): Promise<void> }
// callers: threads.tsx:115
```

## D. Removal order (green after every step)

1. Add `AgentRunner`, `ThreadStore`, `ToolRegistry`, `ClientTransport`, `ToolCardRegistry` as types. Wrap the current CopilotKit code behind them. No behavior change; `pnpm test` stays green.
2. Native `ThreadStore` on `db`. Add its tests next to the Intelligence-mocked ones. Make the key optional (`config.ts:80-88,152`).
3. Native server routes plus `AgentRunner` over `@tanstack/ai` `chat()`. Move the worker (`model.ts`) onto it. Local `defineTool`.
4. Client: `ChatProvider`, `useConversation`, thread list, `ToolCardRegistry`. Re-verify on web, then iOS and Android.
5. Delete `agent.ts` runtime, `/api/copilotkit/*`, `@copilotkit/*` deps, `aimock` (swap the demo server first), `telemetry.test.ts`, `packages/backends` plus its test and docs.
6. Apply the AG-UI and rxjs decision. Remove env vars, `render.yaml`/`.env.example` entries, and the docs and branding.
7. Last: the pnpm, Metro and patch cleanup (see Step 9), then regenerate the lockfile.

## Step 9 build chain (each item, "only because of CopilotKit?")

- **Metro patch** (`patches/metro@0.83.3.patch`, `Assets.js:167-171`): changes zip-asset handling (reads the file instead of checking `.zip/`). Not tied to a CopilotKit string; reason is **not found** in the repo. **Inferred: unrelated to CopilotKit** (Expo/Metro asset-size reading). Test by removing and running `build:web`, `build:ios` and `build:android`.
- **`jose` resolver** (`metro.config.js:8-13`): **inferred CopilotKit-driven.** `jose@5.10.0` is required only by `@segment/analytics-node@2.3.0` (`pnpm-lock.yaml:8836`; likely via the CopilotKit shared package, **inferred**), and `jose@6.2.12` via `jwks-rsa` (`:11321`). `server` code does not import `jose` (grep found none). Re-test after removal.
- **`image-size` override** (`pnpm-workspace.yaml:17-18`, lockfile `:8`, `:12070`): tied to the patched `metro` (the patch calls `_imageSize.default(...)`). **Inferred not CopilotKit.**
- **`@tanstack/ai-*` entries** (`pnpm-workspace.yaml:10-14`, `minimumReleaseAgeExclude`): bypass the release-age gate for fresh versions. They exist because `BuiltInAgent`'s tanstack mode needs them (**inferred**); the adapters themselves stay. The exclusion can go if you pin older versions.
- **`allowBuilds`** (`pnpm-workspace.yaml:2-7`: `@scarf/scarf`, `@google/genai`, `protobufjs` set false): blocks install scripts. `@scarf/scarf` is a telemetry package; which dep pulls it in is **not verified**. Recheck after removal.

## E. Unknowns / decisions

- Licenses of every dependency (offline, no `node_modules`). Run `pnpm licenses list` after install.
- The CopilotKit server routes for threads and replay live in `@copilotkit/runtime` (not in repo). The protocol in `docs/OPENBOT-INTEGRATION.md:22-30` is the best reference (`/info`, `/agent/:id/run|connect|stop/:threadId`, `/threads/:id/messages`).
- **Thread storage format.** AG-UI event log (replay by re-emitting) or folded message list? `chat.tsx:280` expects replay of past events, including old `RUN_ERROR`s (`replayedRunError`). A message list is simpler; an event log keeps tool-card fidelity.
- **History migration.** Existing threads live in hosted Intelligence; `docs/RICH-THREADS.md:28` says local sample history was never uploaded. Decide: abandon or export. For a fork with no users, drop.
- AG-UI keep or replace (section B). `agent.ts:36-41` `HttpAgent` for `AGENT_BACKEND=agui` depends on it.
- RN streaming on native without the CopilotKit polyfills (not tested here).
- `jev` and the `@typesafe-ai/sdk` dependency: not CopilotKit, but verify they carry no CopilotKit-hosted calls (**not found** in my grep).
- Whether the web bundle (`build:web`) needs anything from `@copilotkit/react-native` beyond what I found: only the three files plus `index.js`.

## F. Done criteria

```bash
grep -rniE "copilotkit|@ag-ui|CPK_|aimock|intelligence|identifyUser|useThreads|useAgent\b|useFrontendTool|telemetry|posthog" \
  --exclude-dir=node_modules --exclude-dir=.git --exclude=pnpm-lock.yaml --exclude=LICENSE --exclude=CHANGELOG.md .
```

Must return zero hits (drop `@ag-ui` from the pattern if you keep it; `useAgentWorkspace` is a local hook and is excluded by the `\b` on `useAgent`). Then also:
`pnpm install --frozen-lockfile && pnpm lint && pnpm typecheck && pnpm test && pnpm build:server && pnpm build:web`; also `pnpm --dir apps/worker typecheck`, `pnpm test:browser`, and the iOS and Android exports from `.github/workflows/ci.yml:46-49`. `pnpm-lock.yaml` must contain no `@copilotkit/` entries.
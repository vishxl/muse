# OpenMuse-v2 Benchmark — Findings, Gaps & Reference
*Canonical reference doc. Generated 2026-11-19 from two benchmark passes + 21 re-runs.
Related: `OpenMuse-Loop-Research-Prompt.md` (research brief), `OpenMuse-CoPilotKit-Decoupling.md`,
`OpenMuse-Benchmark-Phases-1-6.md`, evidence in `benchmark/evidence/OpenMuse-v2/`,
machine-readable results in `benchmark/scripts/bench-state.json`.*

## 1. Run summary

- **Build under test:** branch `copilotkit-decoupling` @ 280ace3 (+ uncommitted browser.ts LRU patch)
- **First pass (2026-11-17, API-driven):** 46 automated tests — 28 Pass / 8 Partial / 16 Fail / 1 Blocked
- **User manual runs (2026-11-18, UI + live Composio):** 7 Integration tests — INT-01 Pass, INT-02 Partial,
  INT-03 Blocked (Cedar fixture never seeded), EC-01 Pass, EC-02 Partial, EC-03 Pass, E2E-01 Partial
- **Re-run campaign (2026-11-19):** all 20 non-Pass cases re-tested + AUT-02 re-run manually by user.
  **3 Fail→Pass (IR-07, MEM-04, AUT-02) · 2 Fail→Partial (AUT-05, LR-01) · 1 Partial→Fail (MEM-03) · 15 unchanged**
- **Authoritative final:** 31 Pass / 9 Partial / 12 Fail / 1 Blocked (re-run verdicts win)
- **Workbook:** `benchmark/OpenMuseV2_Benchmark/OpenMuse_Benchmark_Workbook_V2_2026-11-17.xlsx`
  (column order: Test ID, Test Name, Description, Origin/inspiration, OpenMuse changes, Test relevance,
  OpenMuse — Performance, OpenMuse Verdict, v2 performance, v2 verdict, v2 re-run verdict,
  v2 re-run changed verdict?, v2 re-run summary, Rakazo, Muse; category rows + colors preserved)

## 2. Architecture: what the decoupling changed (and what the external analysis got right)

An external review correctly described the **old** stack: agent loop = `BuiltInAgent` from
MIT-licensed `@copilotkit/runtime`, driven by TanStack AI's `chat()`; "Intelligence" = separate
hosted persistence/memory/learning service (open-core). That was the build the Nov-4 benchmark ran.

**Current build (post-decoupling):** `@copilotkit/*` — 0 lockfile entries; Intelligence — 0 server
references. The loop now lives in `apps/server/src/engine/tanstack-agent.ts` ("The agent loop,
formerly BuiltInAgent"), still driving `@tanstack/ai`'s `chat()` but with an OpenMuse-owned run
lifecycle, AG-UI event mapping, task supervisor and self-recovery wrapped around it.

So the external thesis holds: **the regression was never "losing to CopilotKit Intelligence" — it is
gaps in the native reimplementation of the services that sat around the model.** The benchmark is the
itemized list of which ones.

## 3. Confirmed defects (each reproduced at least twice unless noted)

| # | Defect | Evidence | Root area |
|---|---|---|---|
| 1 | **Early turn-end on long batch tasks** — model stops after ~2-5 items; run settles; worker may continue but chat stops steering | AUT-02/04/05, LR-01/02, WEB-01/02, IR-07 first passes | `engine/tanstack-agent.ts` loop semantics |
| 2 | **Save-step gap** — excellent research never written to the deliverable | LR-02 (259KB GitHub-API evidence, 0 writes), WEB-02, AUT-05 | turn-end + no completion criteria |
| 3 | **Post-restart state discovery failure** — "No existing files" with 4 present; own progress-note.md never re-read | IR-04, AUT-04 (restart tests, twice) | supervisor/resume |
| 4 | **Memory store-yes/apply-no** — preferences saved but not injected on later turns; injection inconsistent | CHG-03 ×2, MEM-06 ×2 (vs MMY-01/MEM-05 which worked) | memory pipeline |
| 5 | **Append-only memory** — no delete/update; deletion job queued but cannot complete | MMY-03 ×2, MEM-02 ×2 (MEM-02 rerun queued a deletion job — mechanism emerging) | db/records + tools |
| 6 | **Cross-thread context bleed** — other threads' files/rules surface in replies; wrong-task saves | CHG-01/04, IR-02/07, AUT-05, LR-02 | conversation/context scoping |
| 7 | **Read-only interactive web** — no click/type/submit, no takeover (old build had a takeover console) | WEB-03 ×2, BR-02 ×2 | worker/browser tools |
| 8 | **Compaction data loss** — mid-task compaction dropped an unverified written file | AUT-03 rerun (obsidian.md) | compaction path |
| 9 | **Browser worker 20-profile brick** — FIXED on branch (LRU eviction, uncommitted); session leak (39 active) documented | LR-05 blocked → passed after fix | apps/worker/src/browser.ts |

## 4. Non-deterministic (not product bugs — protocol/timing)

Interrupt-answer + auto-resume (AUT-02 manual Pass; IR-07 accurate when batch finished pre-question);
memory store-write firing (MEM-04 rerun). **One true regression:** MEM-03 — with the calendar now
connected the agent trusted an empty calendar over stored trip dates (Partial→Fail).

## 5. Genuinely better in v2

Live Gmail/Calendar (Composio), approval-gated sends (EC-03 flawless), monitors (WEB-04),
self-recovery, durable worker tasks, native streaming; MEM-01 and WEB-01 improved over old Partials.
Factual accuracy and honesty were excellent in every pass (never fabricated; refused stale data;
budget ledger in LR-05; MMY-02 Cedar conflict resolution 6/6).

## 6. Open questions / not run

- INT-03 Blocked — Cedar fixture email never seeded
- Remaining EC/E2E variants, MEM cross-session (2h+) gap variants
- **Model not recorded in the Nov-4 run** — confirm same MODEL before strict old-vs-v2 A/B
- Old-vs-v2 fairness analysis: `benchmark/evidence/OpenMuse-v2/fairness-analysis.md`
  (11 overlapping tests: 4 same, 2 better, 5 worse — 2 converged to Pass under the old interactive protocol)

## 7. Recommended fix order (highest benchmark impact first)

1. Loop continuation until completion (+ completion criteria, turn budgets) — fixes #1/#2, the long-task killer
2. Durable resume with checkpoint re-read — fixes #3
3. Memory: inject-on-turn + delete/update + thread scoping — fixes #4/#5/#6
4. Interactive browser tools + takeover — fixes #7
5. Compaction that preserves durable state — fixes #8

Research brief with candidate libraries: `context/OpenMuse-Loop-Research-Prompt.md`
(note: vendoring/adapting MIT-licensed BuiltInAgent from `@copilotkit/runtime` is itself a legitimate
candidate for #1 — see §2 discussion).


## 8. How Rakazo solves the same problems (local repo: /Users/vishal/personal_agent/rakazo, Apache-2.0)

Rakazo is the prime reference implementation — same domain, TypeScript, and it solves every gap:

| OpenMuse gap | Rakazo mechanism | Files |
|---|---|---|
| Early turn-end | A run is a **state machine** (`assertTransition`); continuation is a **background job** (`run.continue`), not a hope the model keeps talking. A wakeup service dispatches `run.continue` the moment a run is due, each run its own task | `packages/adapters/src/run-wakeup.ts`, `run-execution.ts`, `executor.ts` (`continueRun` L221) |
| Post-restart resume | **Turn checkpoints** persisted per run (`runtime_checkpoint` in external_effects), `loadRunTurnCheckpoint` on resume, `continueRunClaimFence` = CAS claim so a run resumed on another worker can't double-execute | `packages/db/src/run-turn-checkpoint.ts`, `packages/adapters/src/takeover-resume.ts` |
| Append-only memory | `MemoryStore` interface with **remove()** (deleteMany), **revisions** + optimistic-concurrency conflict errors, search, export; `MarkdownMemoryStore` on Postgres | `packages/memory/src/index.ts`, `packages/adapter-kit/src/interfaces.ts` |
| Cross-thread bleed | Memory scoped by `spaceId` + `userId` in every query; per-run state machines | `packages/memory` throughout |
| Read-only web / takeover | `waiting_takeover` and `waiting_input` are **first-class run statuses**; `endTakeoverWaits`, `settleReleasedTakeoverCards` | `packages/contracts/src/ids.ts`, `run-wakeup.ts` |
| Turn budget | `maxTurns` caps in the executor; memory-admission control before accepting runs | `executor.ts` L898, `run-execution.ts` `admissionMemory` |

Implication: the fastest credible fix path may be porting Rakazo's run-state-machine + turn-checkpoint +
continue-job pattern (Apache-2.0, same language) rather than inventing one — vendor the *patterns*,
not the code (its stack is Prisma/Postgres vs OpenMuse's PGlite/records).

## 9. Hardened-build re-run findings (2026-11-21)

New defect observed on the hardened build during the MEM-03 re-run (batch-1 evidence,
`benchmark/evidence/OpenMuse-v2/MEM-03/transcript-hardened.txt`):

- **report_progress runaway loop.** During the memory-update step the model issued
  **404 `report_progress` calls** with identical goal ("Actualizar el recuerdo…") before
  finally calling `remember_fact` (revision 2). Run wall-clock inflated to ~9 min
  (07:09–07:18Z) for what is a one-tool-call update. Root cause to verify in code: the
  continuation chain re-enters the link while completion criteria are not yet met, and
  `report_progress` (a non-mutating tool) neither advances state nor trips any per-tool
  call budget — the loop is unbounded. Fix direction: dedupe identical consecutive
  `report_status`/`report_progress` calls and count them against the continuation-turn
  budget. Not yet reproduced on the batch-2 re-run (MEM-03-H2 pending).
- **Chat to a running thread → HTTP 409 "Thread is locked".** Observed on AUT-05: the
  scope-change prompt sent while the step-1 continuation chain was still running was rejected
  with 409 instead of being queued as a steering input. The Phase-B steering path delivers
  task-inputs at model-turn boundaries for *bound tasks*, but the chat route itself still
  hard-rejects concurrent sends. Product gap: messages to a running thread should queue
  (delivered at the next boundary), matching the DSH wake-on-message contract.
- **PGlite TOAST corruption from kill -9 → boot spin (critical, infrastructure).** Killing the
  server with SIGKILL during a PGlite write tore the TOAST table (`missing chunk number 0 for
  toast value 50371 in pg_toast_16384`, heaptoast.c heap_fetch_toast_slice). Symptom: after the
  first hard kill, every subsequent boot pinned one CPU at ~100% with the event loop blocked
  inside `execProtocolRawSync`/`$standard_ExecutorRun`/`$pg_usleep` — health endpoint never
  came up, SSE clients hit BodyTimeoutError. Boot-time scan detoasts the poisoned rows and
  spins. Salvage (2026-11-21): 2486/2504 rows recovered into a fresh data dir
  (`.openmuse/postgres`), 18 unreadable rows dropped (recent thread transcripts, browser-session
  metadata, 1 chat-run record — bench debris; evidence lives in files). Corrupted dir preserved
  at `.openmuse/postgres.corrupt-20261121-toast`, pre-salvage copy at `postgres.bak-20261121-poison`,
  full dump at `/tmp/pglite-salvage/records-good.json`. Fix direction: graceful-shutdown
  checkpoint on SIGTERM before exit, periodic checkpoint cadence, and a boot-time integrity probe
  (try detoast of every row, fail fast with a clear error instead of spinning).

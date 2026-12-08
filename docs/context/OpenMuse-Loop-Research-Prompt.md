# Research Prompt: Open-Source Patterns for OpenMuse's Missing Agent Capabilities

Copy everything below this line into Claude.

---

You are researching open-source implementations to fix confirmed defects in **OpenMuse**, a
self-hosted personal AI agent (TypeScript / Node 24 / pnpm monorepo). Do **research only** — produce
an implementation-ready report, do not write code.

## Current architecture (verified, post-decoupling)

- **Agent loop:** `apps/server/src/engine/tanstack-agent.ts` — a hand-written loop (comment says
  "The agent loop, formerly BuiltInAgent") that drives `@tanstack/ai`'s `chat()`: model → tool call →
  result → repeat until the model answers in text. Emits AG-UI protocol events over SSE.
- **Conversation/persistence:** `apps/server/src/engine/conversation.ts`, thread store in
  `apps/server/src/threads.ts`, single-table records DB (`apps/server/src/db.ts`, PGlite, jsonb).
- **Task supervisor:** `apps/server/src/` (worker + task records) — inactivity timeout, 30-min total
  cap, auto-continue (max 3), completion nudges, `needs_attention` parking. Added recently; works.
- **Self-recovery:** retry/backoff wrapper around tool calls, transient/fatal classification.
- **Browser worker:** `apps/worker/src/browser.ts` — Playwright persistent contexts, egress proxy,
  session pool + TTL sweep. The *chat-side* web tool is read-only (page text only).
- **Computer:** sandboxed container with `/workspace`, file read/write/commands over HTTP.
- **Memory:** jsonb records, append-only preference store; no injection into the model's system
  prompt on later turns; no delete/update; a `compactEvents` fold exists for chat history.

## Confirmed defects (two full benchmark passes + manual runs; evidence in
`benchmark/evidence/OpenMuse-v2/`)

1. **Early turn-end on long batch tasks.** The model ends its turn after ~2-5 items of a
   "write 12 files in order" task; the run settles; a durable worker task may keep going but the
   chat loop stops steering. Needs: loop-continuation semantics that keep the agent working until
   the task's completion criteria are met (or an explicit handoff), with turn budgets.
2. **Stop-and-resume / state discovery.** After a process restart mid-task, the resumed turn
   declares "No existing files" (4 exist) or checks an unrelated task's state. A written
   `progress-note.md` checklist (which the agent itself produces!) is never re-read. Needs:
   durable execution + deterministic resume-from-checkpoint, agent-readable task state.
3. **Memory store-yes/apply-no.** Preferences are saved to the store but not injected into later
   turns (or injected inconsistently); one stored rule even *blocked* an edit ("don't rewrite
   files"). Cross-thread bleed: preferences from one task leak into unrelated replies.
4. **Append-only memory.** No delete/update of stored facts; the agent can only supersede.
   Deletion jobs get queued but can't complete.
5. **Context compaction data loss.** A mid-task compaction event dropped a file the agent had
   written but not yet re-verified; it had to reconstruct from memory. Compaction needs to
   preserve durable state (files/checkpoints), not just chat tokens.
6. **Read-only interactive web.** The agent can browse/read but not click/type/submit, and there is
   no human-takeover surface (an older build had one). Cart/checkout and form-filling tests fail
   on this alone.
7. **Cross-thread context isolation.** Other threads' file inventories and stored rules appear in
   replies and wrong-task saves.

## Research questions — for each, find 2-4 mature open-source implementations

For each candidate: repo + license, core mechanism (how it actually works), maintenance health,
TypeScript/Node fit, and what it would take to adopt *inside this codebase* (which module it
replaces, migration cost). Prefer libraries we can adopt over papers.

1. **Loop continuation until task completion** — how do production agents keep a single logical
   task alive across turn ends? Look at: **Rakazo (local: /Users/vishal/personal_agent/rakazo, Apache-2.0) — run state machine,
   run.continue background jobs, turn checkpoints, claim fences (packages/adapters/src/)**, Claude Code's stop-hook/auto-continue pattern, OpenHands' event loop, Aider's driver loops, LangGraph's loop-with-interrupt, Mastra agents, OpenAI Agents
   SDK, Cursor/Windsurf agent modes (any writeups), Smolagents. Specifically: continuation prompts,
   completion criteria, step budgets, and how they avoid infinite loops.
2. **Durable execution + resume** — checkpointed agent state that survives process restarts and
   resumes with full context: LangGraph checkpointing, Temporal workflow agents (typescript-sdk),
   DBOS Transact, Mastra workflows, Inngest agent steps, Restate. How do they persist tool results
   and replay without re-executing side effects? Which work with SQLite/PGlite-style storage?
3. **Agent memory with injection + deletion** — **Rakazo packages/memory (MemoryStore: read/search/commit/remove/revisions, spaceId+userId scoped)**, mem0, Letta (MemGPT), Zep (graphiti), LangMem, cognee. How do they inject the right memories into the system prompt each turn, support
   delete/update/forget, scope memories per user/thread, and avoid cross-thread bleed?
4. **Context compaction that preserves state** — Claude Code's compaction, Letta's memory paging,
   Anthropic's context-editing API, any "summarize but keep durable artifacts" pattern.
5. **Interactive browser tools + human takeover** — browser-use, Skyvern, Stagehand (Browserbase),
   Playwright MCP server, Chrome DevTools MCP. Which give an LLM safe click/type/submit primitives
   with allowlists, and a takeover/live-view handoff?
6. **Task-scoped context isolation** — sub-agent architectures (Claude Code subagents, LangGraph
   state scoping, OpenHands microagents): how do production systems keep one task's files/rules
   from leaking into another thread's replies?

## Deliverable

`OpenMuse-Research-Findings.md` with one section per gap:
- candidates table (repo, license, stars/activity, mechanism summary, TS fit)
- the recommended pick per gap with a concrete integration sketch against the file paths above
- what to NOT adopt (overkill/abandonware), and any license gotchas
- a suggested implementation order (highest benchmark impact first: 1, 2, 3 are the long-task
  killers; 6 and 4 come free with the right memory design)

Ground every claim in the referenced repo (file/PR/doc link). Flag anything that only exists as a
blog post.

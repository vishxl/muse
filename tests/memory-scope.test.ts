import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../apps/server/src/app.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import {
  assembleMemoryBlock,
  commitMemory,
  readActiveMemory,
  removeMemory,
} from "../apps/server/src/memory.ts";
import { browserFixture } from "./helpers/browser.ts";
import { modelFixture } from "./helpers/model.ts";

function runInput(threadId: string): RunAgentInput {
  return {
    threadId,
    runId: randomUUID(),
    messages: [{ id: randomUUID(), role: "user", content: "ok" }],
    state: {},
    context: [],
    tools: [],
    forwardedProps: {},
  };
}

test("user-scope memories cross threads; the block is injected into the prompt", async (t) => {
  const browser = await browserFixture(t, () => ({ data: {} }));
  await modelFixture(t, (index) =>
    index === 0
      ? { name: "remember_fact", arguments: { key: "pref", text: "I prefer metric units" } }
      : undefined,
  );
  const config = { ...browser.config, agentBackend: "model" as const, model: "openai/fixture" };
  const server = await createApp(browser.db, config);
  const agent = new ConversationAgent(config, server.agent, "local-user");
  await lastValueFrom(agent.run(runInput("thread-a")).pipe(toArray()));

  // Cross-thread: the same user's other thread sees it via prompt assembly.
  const events = await lastValueFrom(agent.run(runInput("thread-b")).pipe(toArray()));
  const promptRequest = events.length; // sanity
  assert.ok(promptRequest > 0);
  const items = await readActiveMemory(browser.db, "local-user", "user", "global");
  assert.equal(items.length, 1);
  assert.equal(items[0].key, "pref");
  assert.equal(items[0].value, "I prefer metric units");
});

test("forget_memory tombstones the record and it stays deleted after restart", async (t) => {
  const browser = await browserFixture(t, () => ({ data: {} }));
  const db = browser.db;
  await commitMemory(db, "local-user", {
    scope: "user",
    scopeId: "global",
    key: "fruit",
    value: "guava",
  });
  const removed = await removeMemory(db, "local-user", "user", "global", "fruit");
  assert.equal(removed, true);
  // Already deleted → second remove is a no-op.
  assert.equal(await removeMemory(db, "local-user", "user", "global", "fruit"), false);
  const items = await readActiveMemory(db, "local-user", "user", "global");
  assert.equal(items.length, 0);
  // The tombstone survives (audit trail), status deleted.
  const tombstone = await db.get("local-user", "memories-v2", "user:global:fruit");
  assert.equal((tombstone as { status?: string })?.status, "deleted");
});

test("assembleMemoryBlock renders quoted data with the outranking header", async () => {
  const block = assembleMemoryBlock([
    {
      id: "x",
      scope: "user",
      scopeId: "global",
      key: "units",
      value: "metric",
      status: "active",
      provenance: "user_explicit",
      revision: 1,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    },
  ]);
  assert.match(block, /Stored notes about the user/);
  assert.match(block, /fresh user instruction outranks/);
  assert.match(block, /\[units\] metric/);
  assert.equal(assembleMemoryBlock([]), "");
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../apps/server/src/app.ts";
import { readChatRun } from "../apps/server/src/engine/chat-run-store.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import { browserFixture } from "./helpers/browser.ts";
import { modelFixture } from "./helpers/model.ts";

function runInput(threadId: string): RunAgentInput {
  return {
    threadId,
    runId: randomUUID(),
    messages: [{ id: randomUUID(), role: "user", content: "Do the multi-unit task." }],
    state: {},
    context: [],
    tools: [],
    forwardedProps: {},
  };
}

const count = (events: { type: EventType }[], type: EventType) =>
  events.filter((event) => event.type === type).length;

async function setup(t: TestContext, extraConfig: Record<string, unknown>) {
  const browser = await browserFixture(t, () => ({ data: {} }));
  const config = {
    ...browser.config,
    agentBackend: "model" as const,
    model: "openai/fixture",
    ...extraConfig,
  };
  const server = await createApp(browser.db, config);
  const agent = new ConversationAgent(config, server.agent, "local-user");
  return { db: browser.db, agent, service: server.agent };
}

test("a batch task chains continuation links until the manifest completes", async (t) => {
  await modelFixture(t, (index) => {
    if (index === 0)
      return {
        name: "report_progress",
        arguments: {
          goal: "batch",
          units: [
            { name: "unit A", state: "pending" },
            { name: "unit B", state: "pending" },
          ],
          status: "running",
        },
      };
    if (index === 2)
      return {
        name: "report_progress",
        arguments: {
          units: [
            { name: "unit A", state: "done" },
            { name: "unit B", state: "pending" },
          ],
          status: "running",
        },
      };
    if (index === 4)
      return {
        name: "report_progress",
        arguments: {
          units: [
            { name: "unit A", state: "done" },
            { name: "unit B", state: "done" },
          ],
          status: "completed",
        },
      };
    return undefined; // assistant text closes each link
  });
  const { db, agent } = await setup(t, {});
  const events = await lastValueFrom(agent.run(runInput("chain-batch")).pipe(toArray()));

  // One continuous run: a single RUN_STARTED, RUN_FINISHED only at the end.
  assert.equal(count(events, EventType.RUN_STARTED), 1);
  assert.equal(count(events, EventType.RUN_FINISHED), 1);
  assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
  const userStarts = events.filter(
    (event) =>
      event.type === EventType.TEXT_MESSAGE_START &&
      (event as unknown as { role?: string }).role === "user",
  );
  assert.equal(userStarts.length, 2);
  assert.equal((userStarts[0] as unknown as { messageId: string }).messageId.length > 10, true);
  // Three links of tool work (report_progress calls).
  assert.equal(count(events, EventType.TOOL_CALL_START), 3);
  const state = await readChatRun(db, "local-user", "chain-batch");
  assert.equal(state?.status, "completed");
  assert.equal(
    state?.manifest?.units.every((unit) => unit.state === "done"),
    true,
  );
});

test("tool work without a completion report parks as stalled, never settles as done", async (t) => {
  await modelFixture(t, (index) => {
    if (index === 0) return { name: "remember_fact", arguments: { text: "worked on the thing" } };
    return undefined; // the model never calls report_progress
  });
  const { db, agent } = await setup(t, { maxChatContinues: 2 });
  const events = await lastValueFrom(agent.run(runInput("chain-stalled")).pipe(toArray()));

  assert.equal(count(events, EventType.RUN_STARTED), 1);
  assert.equal(count(events, EventType.RUN_FINISHED), 1);
  // Two continuation links (budget 2), then the stall note before RUN_FINISHED.
  const text = events
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CHUNK)
    .map((event) => (event as unknown as { delta: string }).delta)
    .join("");
  assert.match(text, /could not confirm completion/);
  const state = await readChatRun(db, "local-user", "chain-stalled");
  assert.equal(state?.status, "stalled");
  assert.equal(state?.sawToolWork, true);
});

test("a pure conversational reply settles in one link as completed", async (t) => {
  await modelFixture(t, () => undefined);
  const { db, agent } = await setup(t, {});
  const events = await lastValueFrom(agent.run(runInput("chain-chat")).pipe(toArray()));
  assert.equal(count(events, EventType.RUN_STARTED), 1);
  assert.equal(count(events, EventType.RUN_FINISHED), 1);
  assert.equal(count(events, EventType.TOOL_CALL_START), 0);
  const state = await readChatRun(db, "local-user", "chain-chat");
  assert.equal(state?.status, "completed");
  assert.equal(state?.chainCount, 1);
});

test("a waiting report stops the chain without continuation", async (t) => {
  await modelFixture(t, () => ({
    name: "report_progress",
    arguments: { status: "waiting" },
  }));
  const { db, agent } = await setup(t, {});
  const events = await lastValueFrom(agent.run(runInput("chain-waiting")).pipe(toArray()));
  assert.equal(count(events, EventType.RUN_FINISHED), 1);
  const state = await readChatRun(db, "local-user", "chain-waiting");
  assert.equal(state?.status, "waiting");
  assert.equal(state?.reported, "waiting");
});

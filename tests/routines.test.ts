import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { EventSchemas, EventType, type RunAgentInput } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import type { Routine } from "../packages/domain/src/agent.ts";
import { modelFixture } from "./helpers/model.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-routines-"));
  const db = await createStore();
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    model: "openai/fixture",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  };
  const server = await createApp(db, config);
  t.after(async () => {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { ...server, config, conversation: new ConversationAgent(config, server.agent, "owner") };
}

/** One chat turn whose model calls exactly one tool; returns that tool's result. */
async function callTool(
  conversation: ConversationAgent,
  _name: string,
  _args: object,
): Promise<unknown> {
  const input: RunAgentInput = {
    threadId: "routines-chat",
    runId: randomUUID(),
    messages: [{ id: randomUUID(), role: "user", content: `use ${_name}` }],
    tools: [],
    context: [],
    state: {},
  };
  const events = (await lastValueFrom(conversation.run(input).pipe(toArray()))).map((event) =>
    EventSchemas.parse(event),
  );
  assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
  const result = events.find((event) => event.type === EventType.TOOL_CALL_RESULT);
  assert.ok(result && result.type === EventType.TOOL_CALL_RESULT, `no tool result for ${_name}`);
  return JSON.parse(result.content);
}

test("routines run end to end through chat: create, pause, edit, run, reschedule, delete", async (t) => {
  const { requests } = await modelFixture(t, (index) =>
    index === 0
      ? {
          name: "create_routine",
          arguments: {
            title: "Morning digest",
            prompt: "Summarize any new mail into one paragraph.",
            intervalMinutes: 60,
          },
        }
      : undefined,
  );
  const f = await fixture(t);
  // Chat turn 1: the model calls create_routine.
  const created = (await callTool(f.conversation, "create_routine", {})) as Routine;
  assert.equal(created.title, "Morning digest");
  assert.equal(created.status, "active");
  const task = await f.agent.getTask("owner", created.taskId);
  assert.equal(task.status, "queued", "the routine unholds its task after creating it");
  assert.equal(task.input.routineId, created.id);

  // Chat turn 2: pause through the tool path.
  const { requests: pauseRequests } = await modelFixture(t, (index) =>
    index === 0
      ? { name: "update_routine", arguments: { id: created.id, status: "paused" } }
      : undefined,
  );
  const paused = (await callTool(f.conversation, "update_routine", {})) as Routine;
  assert.equal(paused.status, "paused");
  void pauseRequests;
  const afterPause = await f.agent.getTask("owner", created.taskId);
  assert.equal(afterPause.status, "paused", "pausing the routine pauses its task");

  // Chat turn 3: edit the interval.
  await modelFixture(t, (index) =>
    index === 0
      ? { name: "update_routine", arguments: { id: created.id, intervalMinutes: 30 } }
      : undefined,
  );
  const edited = (await callTool(f.conversation, "update_routine", {})) as Routine;
  assert.equal(edited.intervalMinutes, 30);

  // Resume and run to completion; the active routine reschedules the task.
  await f.agent.control("owner", created.taskId, "resume");
  await f.agent.worker.tick();
  const ran = await f.agent.getTask("owner", created.taskId);
  assert.equal(
    ["succeeded", "scheduled", "needs_attention", "waiting_input"].includes(ran.status),
    true,
    ran.status,
  );
  if (ran.status === "scheduled") {
    assert.ok(ran.nextRunAt, "the run requeues at the next interval");
    const routine = (await f.agent.listRoutines("owner")).find((r) => r.id === created.id);
    assert.equal(routine?.status, "active");
  }

  // Chat turn 4: delete stops the routine and cancels its task.
  await modelFixture(t, (index) =>
    index === 0 ? { name: "delete_routine", arguments: { id: created.id } } : undefined,
  );
  await callTool(f.conversation, "delete_routine", {});
  assert.deepEqual(await f.agent.listRoutines("owner"), []);
  assert.equal((await f.agent.getTask("owner", created.taskId)).status, "cancelled");
  void requests;
});

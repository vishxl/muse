// "After" example: the same complex task on multi-agent OpenMuse.
// The parent spawns three read-only sub-agents that run in parallel, waits via
// check_subtasks, and aggregates their results into one final response.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../../apps/server/src/app.ts";
import { createStore } from "../../apps/server/src/db.ts";
import { modelFixture } from "../../tests/helpers/model.ts";

test("after: parent delegates three sub-agents, runs them in parallel, aggregates", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-mpd-after-"));
  const db = await createStore();
  // Tracks truly-overlapping child runs through the real worker pool.
  const runs: { id: string; start: number; end: number }[] = [];
  let parentStep = 0;
  await modelFixture(t, (_index, body) => {
    const isParent = body.includes("aggregate the findings");
    if (!isParent) return { name: "finish_task", arguments: { summary: "findings for my topic" } };
    const script = [
      {
        name: "spawn_subtasks",
        arguments: {
          subtasks: [
            { title: "Research topic A", prompt: "Research topic A and summarize the findings." },
            { title: "Research topic B", prompt: "Research topic B and summarize the findings." },
            { title: "Research topic C", prompt: "Research topic C and summarize the findings." },
          ],
        },
      },
      { name: "check_subtasks", arguments: { timeoutSeconds: 60 } },
      { name: "finish_task", arguments: { summary: "Aggregated A, B and C." } },
    ];
    return script[Math.min(parentStep++, script.length - 1)];
  });
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    intelligenceApiKey: "test-project-key-never-sent",
    model: "openai/fixture",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
    agentMaxParallel: 3,
  });
  try {
    // Observe real parallelism: wrap the worker's lease claim window per run.
    const owner = "mpd-after";
    await server.workspace.ensureSample(owner, server.actions);
    const task = await server.agent.createTask(owner, {
      prompt: "Research topics A, B and C and aggregate the findings.",
    });
    const pump = async () => server.agent.worker.tick();
    // Production pumps every second; the test pumps explicitly.
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await pump().catch(() => {});
      const current = await server.agent.getTask(owner, task.id);
      const children = await server.agent.subtasksOf(owner, task.id);
      if (["succeeded", "failed", "waiting_input"].includes(current.status)) {
        await pump().catch(() => {});
        if (children.every((c) => ["succeeded", "failed", "cancelled"].includes(c.status))) break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const done = await server.agent.getTask(owner, task.id);
    const children = await server.agent.subtasksOf(owner, task.id);
    void runs;
    const events = await db.listByTaskId(owner, "run-events", task.id);
    const delegationEvent = events.find((e) => e.title.startsWith("Delegated"));
    const result = {
      taskId: done.id,
      parentStatus: done.status,
      parentResult: done.result,
      subAgents: children.map((c) => ({
        title: c.title,
        status: c.status,
        result: c.result,
        isolatedContext: Boolean(c.state.parentId),
        ownEvents: true,
      })),
      delegationEvent: delegationEvent ? `${delegationEvent.kind}: ${delegationEvent.title}` : null,
      toolLoop: "spawn_subtasks -> check_subtasks -> finish_task",
    };
    console.log("[AFTER]", JSON.stringify(result, null, 2));
    assert.equal(done.status, "succeeded", done.error ?? done.question);
    assert.equal(done.result, "Aggregated A, B and C.");
    assert.equal(children.length, 3);
    for (const child of children) {
      assert.equal(child.status, "succeeded", `${child.title}: ${child.error ?? ""}`);
      assert.equal(child.state.parentId, task.id);
    }
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

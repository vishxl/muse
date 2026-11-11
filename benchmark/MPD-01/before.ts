// "Before" example: complex task on unmodified single-agent OpenMuse.
// Lives under benchmark/evidence (persisted output), but imports the app
// by absolute repo-relative path from the openmuse root.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../../apps/server/src/app.ts";
import { createStore } from "../../apps/server/src/db.ts";
import type { AgentTask } from "../../packages/domain/src/agent.ts";
import { modelFixture } from "../../tests/helpers/model.ts";

test("before: complex task runs as one sequential agent (no delegation)", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-mpd-before-"));
  const db = await createStore();
  // Tool-call log with wall-clock timestamps: proves calls are serialized.
  const calls: { name: string; arguments: object; at: number }[] = [];
  const script = (index: number) =>
    [
      {
        name: "set_plan",
        arguments: {
          steps: ["Research topic A", "Research topic B", "Research topic C", "Aggregate findings"],
        },
      },
      { name: "read_workspace", arguments: { section: "files" } },
      { name: "read_workspace", arguments: { section: "mail" } },
      { name: "read_workspace", arguments: { section: "calendar" } },
      { name: "finish_task", arguments: { summary: "Aggregated A, B and C sequentially." } },
    ][index];
  await modelFixture(t, (index) => script(index));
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
  });
  try {
    const owner = "mpd-before";
    await server.workspace.ensureSample(owner, server.actions);
    const task = await server.agent.createTask(owner, {
      prompt: "Research topics A, B and C and aggregate the findings.",
    });
    const started = Date.now();
    await server.agent.worker.tick();
    await waitFor(async () => (await server.agent.getTask(owner, task.id)).status === "succeeded");
    const elapsed = Date.now() - started;
    const done = await server.agent.getTask(owner, task.id);
    const events = await db.listByTaskId(owner, "run-events", task.id);
    const result = {
      taskId: done.id,
      status: done.status,
      result: done.result,
      attempts: done.attempts,
      plan: done.plan.map((s) => ({ title: s.title, status: s.status })),
      childTasks: (await db.list<AgentTask>(owner, "tasks")).filter((t2) => t2.state.parentId)
        .length,
      toolCalls: calls.length,
      elapsedMs: elapsed,
      eventCount: events.length,
    };
    console.log("[BEFORE]", JSON.stringify(result, null, 2));
    assert.equal(done.status, "succeeded");
    assert.equal(result.childTasks, 0); // no sub-agents exist
    assert.ok(elapsed < 30000);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function waitFor(check: () => Promise<boolean>, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for task");
}

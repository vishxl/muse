import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { modelFixture } from "./helpers/model.ts";

const baseConfig = {
  mode: "sample" as const,
  port: 8787,
  host: "127.0.0.1",
  publicUrl: "http://localhost:8787",
  agentBackend: "model" as const,
  intelligenceApiKey: "test-project-key-never-sent",
  model: "openai/fixture",
  googleRedirectUri: "http://localhost:8787/api/google/callback",
  allowedOrigins: [] as string[],
  agentMaxParallel: 3,
};

/** Tests set this so waitFor can pump the worker like production's 1 s interval. */
let pump: (() => Promise<void>) | undefined;

async function waitFor(check: () => Promise<boolean>, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    if (pump) await pump().catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for condition");
}

async function setup(t: import("node:test").TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-subagents-"));
  const db = await createStore();
  const server = await createApp(db, { ...baseConfig, dataDir: directory });
  pump = () => server.agent.worker.tick();
  t.after(async () => {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { db, server };
}

const childFinding = { name: "finish_task", arguments: { summary: "findings for my topic" } };
const spawnCall = {
  name: "spawn_subtasks",
  arguments: {
    subtasks: [
      { title: "Research topic A", prompt: "Research topic A and summarize the findings." },
      { title: "Research topic B", prompt: "Research topic B and summarize the findings." },
      { title: "Research topic C", prompt: "Research topic C and summarize the findings." },
    ],
  },
};

test("spawn_subtasks creates child tasks that finish and aggregate", async (t) => {
  const { db, server } = await setup(t);
  // One fixture provider serves parent and children; the request body tells
  // them apart because each task's prompt is the first user message.
  let parentStep = 0;
  await modelFixture(t, (_index, body) => {
    const isParent = body.includes("aggregate the findings");
    if (!isParent) return childFinding;
    const script = [
      spawnCall,
      { name: "check_subtasks", arguments: { timeoutSeconds: 30 } },
      { name: "finish_task", arguments: { summary: "Aggregated A, B and C." } },
    ];
    return script[Math.min(parentStep++, script.length - 1)];
  });
  const owner = "parallel";
  await server.workspace.ensureSample(owner, server.actions);
  const task = await server.agent.createTask(owner, {
    prompt: "Research topics A, B and C and aggregate the findings.",
  });
  await server.agent.worker.tick();
  await waitFor(async () => {
    const done = await server.agent.getTask(owner, task.id);
    return ["succeeded", "failed", "waiting_input"].includes(done.status);
  });
  // Pump until every child settles too; the parent finishing first is normal
  // because check_subtasks reports children that are still queued as-is.
  await waitFor(async () => {
    const children = await server.agent.subtasksOf(owner, task.id);
    return children.length === 3 && children.every((c) => c.status === "succeeded");
  });
  const done = await server.agent.getTask(owner, task.id);
  assert.equal(done.status, "succeeded", done.error ?? done.question);
  assert.equal(done.result, "Aggregated A, B and C.");
  const children = await server.agent.subtasksOf(owner, task.id);
  assert.equal(children.length, 3);
  for (const child of children) {
    assert.equal(child.status, "succeeded", `${child.title}: ${child.error ?? ""}`);
    assert.equal(child.state.parentId, task.id);
    assert.match(child.result ?? "", /findings/);
    // Children keep their own durable event trail.
    const events = await db.listByTaskId(owner, "run-events", child.id);
    assert.ok(events.length >= 2, `${child.title} recorded events`);
  }
});

test("a cancelled subtask does not fail the parent; the rest still aggregate", async (t) => {
  const { server } = await setup(t);
  let parentStep = 0;
  await modelFixture(t, (_index, body) => {
    const isParent = body.includes("Do parts one and two");
    if (!isParent) return childFinding;
    const script = [
      {
        name: "spawn_subtasks",
        arguments: {
          subtasks: [
            { title: "Sub one", prompt: "Do part one and report." },
            { title: "Sub two", prompt: "Do part two and report." },
          ],
        },
      },
      { name: "check_subtasks", arguments: { timeoutSeconds: 20 } },
      { name: "finish_task", arguments: { summary: "Aggregated what succeeded." } },
    ];
    return script[Math.min(parentStep++, script.length - 1)];
  });
  const owner = "partial";
  await server.workspace.ensureSample(owner, server.actions);
  const task = await server.agent.createTask(owner, { prompt: "Do parts one and two." });
  // Pump via waitFor so the parent runs, spawns and children get claimed.
  await waitFor(async () => (await server.agent.subtasksOf(owner, task.id)).length === 2, 30000);
  const children = await server.agent.subtasksOf(owner, task.id);
  await server.agent.control(owner, children[0].id, "cancel");
  await waitFor(async () => {
    const done = await server.agent.getTask(owner, task.id);
    return ["succeeded", "failed", "waiting_input"].includes(done.status);
  }, 30000);
  const done = await server.agent.getTask(owner, task.id);
  assert.equal(done.status, "succeeded", done.error ?? done.question);
  // The freed worker slot claims the remaining child one tick later.
  await waitFor(async () => {
    const after = await server.agent.subtasksOf(owner, task.id);
    return after.every((c) => ["succeeded", "failed", "cancelled"].includes(c.status));
  });
  const after = await server.agent.subtasksOf(owner, task.id);
  assert.deepEqual(
    after.map((c) => c.status).sort(),
    ["cancelled", "succeeded"],
    after.map((c) => `${c.title}=${c.status}`).join(", "),
  );
});

test("cancelling the parent cascades to sub-agents", async (t) => {
  const { server } = await setup(t);
  await modelFixture(t, () => childFinding);
  const owner = "cascade";
  await server.workspace.ensureSample(owner, server.actions);
  const task = await server.agent.createTask(owner, { prompt: "Delegate this work." });
  // Direct service-level spawn keeps this test focused on the cascade.
  await server.agent.createSubtasks(owner, task, [
    { title: "Child A", prompt: "Part A." },
    { title: "Child B", prompt: "Part B." },
  ]);
  await server.agent.control(owner, task.id, "cancel");
  await waitFor(async () => {
    const children = await server.agent.subtasksOf(owner, task.id);
    return children.every((c) => c.status === "cancelled");
  });
  const children = await server.agent.subtasksOf(owner, task.id);
  assert.equal(children.length, 2);
  for (const child of children) assert.equal(child.status, "cancelled");
  assert.equal((await server.agent.getTask(owner, task.id)).status, "cancelled");
});

test("createSubtasks caps live subtasks at six per parent", async (t) => {
  const { server } = await setup(t);
  const owner = "cap";
  await server.workspace.ensureSample(owner, server.actions);
  const task = await server.agent.createTask(owner, { prompt: "Delegate." });
  await server.agent.createSubtasks(owner, task, [
    { title: "S1", prompt: "p" },
    { title: "S2", prompt: "p" },
    { title: "S3", prompt: "p" },
    { title: "S4", prompt: "p" },
    { title: "S5", prompt: "p" },
    { title: "S6", prompt: "p" },
    { title: "S7", prompt: "p" },
    { title: "S8", prompt: "p" },
  ]);
  const children = await server.agent.subtasksOf(owner, task.id);
  assert.equal(children.length, 6);
});

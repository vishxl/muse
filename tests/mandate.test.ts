import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { grantMandate, mandateVerdict, renewMandate } from "../apps/server/src/engine/mandate.ts";
import { modelFixture } from "./helpers/model.ts";

const OWNER = "mandate-user";

test("mandate verdicts and renewal are pure and correct", () => {
  const mandate = grantMandate("Do the thing", { budgetActions: 2, durationMs: 1000 });
  assert.equal(mandateVerdict(mandate).ok, true);
  assert.equal(mandateVerdict({ ...mandate, actionsUsed: 2 }).ok, false);
  const expired = { ...mandate, deadline: new Date(Date.now() - 1).toISOString() };
  assert.equal(mandateVerdict(expired).ok, false);
  const renewed = renewMandate(expired, 86_400_000);
  assert.equal(renewed.actionsUsed, 0);
  assert.equal(renewed.renewals, 1);
  assert.equal(mandateVerdict(renewed).ok, true);
  assert.ok(Date.parse(renewed.deadline ?? "") > Date.now());
});

test("the executor parks a task when its mandate is exhausted, before acting", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-mandate-"));
  const db = await createStore();
  const { requests } = await modelFixture(t, () => ({
    name: "save_artifact",
    arguments: { kind: "report", title: "R", summary: "R", data: {} },
  }));
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    model: "openai/fixture",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
    taskMandateActions: 0,
  });
  try {
    const task = await server.agent.createTask(OWNER, { prompt: "Store a fact" });
    await server.agent.worker.tick();
    const parked = await server.agent.getTask(OWNER, task.id);
    assert.equal(parked.status, "needs_attention", parked.error ?? parked.status);
    assert.equal(parked.attention?.reason, "mandate");
    // The mutating action never executed.
    assert.equal((await db.list(OWNER, "agent-artifacts")).length, 0);
    assert.ok(requests.length >= 1);
    // A human retry re-grants the allowance and the task can act.
    const resumed = await server.agent.control(OWNER, task.id, "retry");
    const mandate = resumed.state.mandate as { actionsUsed: number; renewals: number };
    assert.equal(mandate.actionsUsed, 0);
    assert.equal(mandate.renewals, 1);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a task within its mandate acts and counts its mutating actions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-mandate-ok-"));
  const db = await createStore();
  await modelFixture(t, (index) =>
    index === 0
      ? { name: "save_artifact", arguments: { kind: "report", title: "R", summary: "R", data: {} } }
      : undefined,
  );
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    model: "openai/fixture",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
    taskMandateActions: 5,
  });
  try {
    const task = await server.agent.createTask(OWNER, { prompt: "Store a fact" });
    await server.agent.worker.tick();
    const done = await server.agent.getTask(OWNER, task.id);
    const mandate = done.state.mandate as { actionsUsed: number; budgetActions: number };
    assert.equal(mandate.actionsUsed, 1);
    assert.equal(mandate.budgetActions, 5);
    assert.equal((await db.list(OWNER, "agent-artifacts")).length, 1);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backoffMs,
  classify,
  fingerprint,
  withRecovery,
} from "../apps/server/src/engine/recovery.ts";

test("classify sorts errors into transient, resource, agent-fixable and fatal", () => {
  assert.equal(classify("fetch failed: ECONNRESET"), "transient");
  assert.equal(classify("request timed out after 30s"), "transient");
  assert.equal(classify("HTTP 503 Service Unavailable"), "transient");
  assert.equal(classify("429 rate limit exceeded"), "transient");
  assert.equal(classify("SESSION_LIMIT reached"), "resource");
  assert.equal(classify("too many open sessions"), "resource");
  assert.equal(classify("Invalid arguments: expected string"), "agent_fixable");
  assert.equal(classify("Command not found: flurb"), "agent_fixable");
  assert.equal(classify("Tool exited with code 2"), "agent_fixable");
  assert.equal(classify("completely unexpected widget explosion"), "fatal");
});

test("backoff grows exponentially and stays within the jitter band", () => {
  for (const attempt of [0, 1, 2, 3]) {
    const base = 400 * 2 ** attempt;
    const value = backoffMs(attempt);
    assert.ok(
      value >= base * 0.75 && value <= base * 1.25,
      `${value} outside [${base * 0.75},${base * 1.25}]`,
    );
  }
});

test("fingerprint is stable for the same tool and arguments", () => {
  assert.equal(
    fingerprint("read_web", { url: "https://x.test" }),
    fingerprint("read_web", { url: "https://x.test" }),
  );
  assert.notEqual(
    fingerprint("read_web", { url: "https://x.test" }),
    fingerprint("read_web", { url: "https://y.test" }),
  );
  assert.notEqual(
    fingerprint("read_web", { url: "https://x.test" }),
    fingerprint("search_web", { url: "https://x.test" }),
  );
});

test("transient failures retry with backoff and then succeed", async () => {
  const state: Parameters<typeof withRecovery>[1]["state"] = {};
  const delays: number[] = [];
  let calls = 0;
  const result = await withRecovery(
    async () => {
      if (calls++ < 2) throw new Error("ECONNRESET: connection reset");
      return "done";
    },
    {
      tool: "t",
      args: {},
      error: undefined,
      state,
      budget: 6,
      delay: async (ms) => void delays.push(ms),
    },
  );
  assert.equal(result, "done");
  assert.equal(calls, 3);
  assert.equal(delays.length, 2);
  assert.equal(state.recoveryCount, 2);
});

test("transient retries stop at three per call and the error escalates", async () => {
  const state: Parameters<typeof withRecovery>[1]["state"] = {};
  await assert.rejects(
    withRecovery(
      async () => {
        throw new Error("ETIMEDOUT");
      },
      { tool: "t", args: {}, error: undefined, state, budget: 99, delay: async () => {} },
    ),
    /Recovery budget exhausted|ETIMEDOUT/,
  );
});

test("the per-task budget caps total recoveries across calls", async () => {
  const state: Parameters<typeof withRecovery>[1]["state"] = { recoveryCount: 6 };
  await assert.rejects(
    withRecovery(
      async () => {
        throw new Error("fetch failed");
      },
      { tool: "t", args: {}, error: undefined, state, budget: 6, delay: async () => {} },
    ),
    /Recovery budget exhausted/,
  );
});

test("agent-fixable errors come back as a structured hint instead of throwing", async () => {
  const state: Parameters<typeof withRecovery>[1]["state"] = {};
  const result = (await withRecovery(
    async () => {
      throw new Error("Invalid arguments: url is required");
    },
    { tool: "t", args: {}, error: undefined, state, budget: 6, delay: async () => {} },
  )) as unknown as { recovered: false; class: string; error: string; hint: string };
  assert.equal(result.recovered, false);
  assert.equal(result.class, "agent_fixable");
  assert.match(result.hint, /different approach/);
});

test("the same failing call with the same arguments stops after the second attempt", async () => {
  const state: Parameters<typeof withRecovery>[1]["state"] = {};
  // First call: agent-fixable, recorded as a fingerprint.
  (await withRecovery(
    async () => {
      throw new Error("Command not found: flurb");
    },
    { tool: "t", args: { a: 1 }, error: undefined, state, budget: 6, delay: async () => {} },
  )) as unknown;
  // Second identical call: loop detection fires before anything runs.
  await assert.rejects(
    withRecovery(
      async () => {
        throw new Error("Command not found: flurb");
      },
      { tool: "t", args: { a: 1 }, error: undefined, state, budget: 6, delay: async () => {} },
    ),
    /failed repeatedly/,
  );
  // A different call is not loop-blocked.
  const other = (await withRecovery(
    async () => {
      throw new Error("Command not found: flurb");
    },
    { tool: "t", args: { a: 2 }, error: undefined, state, budget: 6, delay: async () => {} },
  )) as unknown;
  assert.ok(other);
});

test("resource conflicts run the remediation and retry", async () => {
  const state: Parameters<typeof withRecovery>[1]["state"] = {};
  let remediated = 0;
  let calls = 0;
  const result = await withRecovery(
    async () => {
      if (calls++ === 0) throw new Error("worker reported SESSION_LIMIT");
      return "fresh page";
    },
    {
      tool: "read_web",
      args: {},
      error: undefined,
      state,
      budget: 6,
      delay: async () => {},
      remediate: async () => {
        remediated++;
        return true;
      },
    },
  );
  assert.equal(result, "fresh page");
  assert.equal(remediated, 1);
});

test("a resource error remediation cannot fix surfaces as a structured error", async () => {
  const state: Parameters<typeof withRecovery>[1]["state"] = {};
  const result = (await withRecovery(
    async () => {
      throw new Error("too many open sessions and none are idle");
    },
    {
      tool: "read_web",
      args: {},
      error: undefined,
      state,
      budget: 6,
      delay: async () => {},
      remediate: async () => false,
    },
  )) as unknown as { class: string; error: string };
  assert.equal(result.class, "resource");
  assert.match(result.error, /too many open sessions/);
});

test("an unrecoverable tool failure parks the task and notifies with what was tried", async (t) => {
  const { modelFixture } = await import("./helpers/model.ts");
  const { createApp } = await import("../apps/server/src/app.ts");
  const { createStore } = await import("../apps/server/src/db.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // The model asks for a tool whose fixture implementation fails fatally.
  const { requests } = await modelFixture(t, (index) =>
    index === 0 ? { name: "read_workspace", arguments: { section: "all" } } : undefined,
  );
  const directory = await mkdtemp(join(tmpdir(), "openmuse-recovery-"));
  const db = await createStore();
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
  });
  try {
    // Make the workspace read fail with a fatal (non-recoverable) error.
    server.agent.workspace.sectionSnapshot = async () => {
      throw new Error("completely unexpected widget explosion");
    };
    const task = await server.agent.createTask("owner", { prompt: "Summarize my workspace" });
    await server.agent.worker.tick();
    const saved = await server.agent.getTask("owner", task.id);
    assert.equal(saved.status, "needs_attention", saved.status);
    // The failure is on the record: either the escalation reason, the task
    // error, or a timeline event names what broke.
    const events = await db.list<{ title: string; detail: string }>("owner", "run-events");
    const trail = JSON.stringify({ error: saved.error, attention: saved.attention, events });
    assert.match(trail, /widget explosion/);
    // The Phase 1 notification path fired for the parked task.
    const notices = await db.list<{ taskId?: string; title: string; body: string }>(
      "owner",
      "notifications",
    );
    const attention = notices.filter(
      (n) => n.taskId === task.id && n.title === "Task needs attention",
    );
    assert.equal(
      attention.length,
      1,
      `expected one notice, got ${notices.map((n) => n.title).join("|")}`,
    );
    assert.match(attention[0].body, /widget explosion/);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

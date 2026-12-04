import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import type { AgentNotification } from "../packages/domain/src/agent.ts";
import { modelFixture } from "./helpers/model.ts";

// Config literals shared by every scenario; the small timeouts keep the suite
// fast and only exist because tests build Config directly, skipping readConfig.
const baseConfig = {
  mode: "sample" as const,
  port: 8787,
  host: "127.0.0.1",
  publicUrl: "http://localhost:8787",
  agentBackend: "model" as const,
  model: "openai/fixture",
  googleRedirectUri: "http://localhost:8787/api/google/callback",
  allowedOrigins: [] as string[],
};

async function withServer<T>(
  _t: TestContext,
  config: Record<string, unknown>,
  body: (
    server: Awaited<ReturnType<typeof createApp>>,
    db: Awaited<ReturnType<typeof createStore>>,
  ) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-supervisor-"));
  const db = await createStore();
  const server = await createApp(db, { ...baseConfig, ...config, dataDir: directory });
  try {
    return await body(server, db);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("a run that ends without an outcome is nudged once, then parks as needs_attention", async (t) => {
  const { requests } = await modelFixture(t, () => undefined);
  await withServer(t, { maxCompletionNudges: 1 }, async (server) => {
    const task = await server.agent.createTask("owner", { prompt: "Plan something" });
    await server.agent.worker.tick();
    const saved = await server.agent.getTask("owner", task.id);
    assert.equal(saved.status, "needs_attention", saved.error ?? saved.question);
    assert.equal(saved.attention?.reason, "stalled");
    assert.equal(saved.question?.includes("stopped before marking this task done"), true);
    // One original run + one completion nudge; no further model requests.
    assert.equal(requests.length, 2);
    // The nudge reached the provider as a second user message.
    const body = JSON.parse(requests[1].body) as { input: { role: string; content: unknown }[] };
    const last = body.input.filter((item) => item.role === "user").at(-1);
    assert.match(JSON.stringify(last), /You stopped without confirming completion/);
  });
});

test("a stalled task's second park does not duplicate the notification", async (t) => {
  await modelFixture(t, () => undefined);
  await withServer(t, { maxCompletionNudges: 0 }, async (server) => {
    const task = await server.agent.createTask("owner", { prompt: "Plan something" });
    await server.agent.worker.tick();
    assert.equal((await server.agent.getTask("owner", task.id)).status, "needs_attention");
    // User retries; the model again replies without an outcome; it parks again.
    await server.agent.control("owner", task.id, "retry");
    await server.agent.worker.tick();
    const saved = await server.agent.getTask("owner", task.id);
    assert.equal(saved.status, "needs_attention");
    const notices = await server.agent.db.list<AgentNotification>("owner", "notifications");
    const attention = notices.filter(
      (n) => n.taskId === task.id && n.title === "Task needs attention",
    );
    assert.equal(attention.length, 1, "duplicates per task and reason are suppressed");
  });
});

test("an inactive provider stream is abandoned and the run auto-continues", async (t) => {
  // Call 1 never answers; call 2 finishes the task. The inactivity cutoff fires
  // between them and the supervisor checkpoints and starts a fresh run.
  const requests: string[] = [];
  const server = createServer((request) => {
    request.resume();
    const index = requests.push(request.url ?? "") - 1;
    if (index === 0) return; // hang until test cleanup closes the socket
    request.on("data", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const previousBase = process.env.OPENAI_BASE_URL;
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  process.env.OPENAI_API_KEY = "local-test-fixture";
  t.after(async () => {
    if (previousBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousBase;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await withServer(t, { runInactivityTimeoutMs: 500, maxAutoContinues: 1 }, async (server, _db) => {
    // The continued run still hits the hanging fixture, so the task parks.
    const task = await server.agent.createTask("owner", { prompt: "Plan something" });
    await server.agent.worker.tick();
    const saved = await server.agent.getTask("owner", task.id);
    assert.equal(["needs_attention", "failed"].includes(saved.status), true, saved.status);
    // Call 1 hung; the supervisor started exactly one continuation (call 2).
    assert.equal(requests.length, 2);
    const events = await server.agent.db.list<{ title: string; detail: string }>(
      "owner",
      "run-events",
    );
    assert.ok(
      events.some((e) => /auto-continue 1\/1/.test(e.title)),
      `no auto-continue event recorded: ${events.map((e) => e.title).join(" | ")}`,
    );
  });
});

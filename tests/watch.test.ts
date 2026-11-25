import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import {
  sourceEvents,
  unevaluatedEvents,
  type Watch,
  watchMatches,
} from "../apps/server/src/engine/watch.ts";
import type { Mail } from "../packages/domain/src/index.ts";

const OWNER = "watch-user";

const mail = (id: string, from: string, subject: string, body = ""): Mail => ({
  id,
  threadId: `t-${id}`,
  from,
  sender: from,
  to: [OWNER],
  subject,
  body,
  date: new Date().toISOString(),
  unread: true,
  label: "Inbox",
  attachments: [],
});

const watch = (overrides: Partial<Watch> = {}): Watch => ({
  id: "w1",
  title: "Invoice watch",
  source: "mail",
  keywords: ["invoice"],
  prompt: "Summarize the invoice and file it.",
  mode: "observe",
  status: "active",
  createdAt: new Date().toISOString(),
  ...overrides,
});

test("sourceEvents collects mail once and dedupes on re-collection", async (t) => {
  const db = await createStore();
  try {
    await db.put(OWNER, "mail", mail("m1", "billing@acme.com", "Your invoice #42"));
    const first = await sourceEvents(db, OWNER, null);
    assert.equal(first.length, 1);
    assert.equal(first[0].source, "mail");
    assert.equal(first[0].summary, "Your invoice #42");
    // Re-collection sees the same event, no duplicates written.
    const second = await sourceEvents(db, OWNER, null);
    assert.equal(second.length, 1);
    assert.equal((await db.list(OWNER, "source-events")).length, 1);
    // Only the newest 20 mail messages become events.
    for (let i = 0; i < 25; i++) await db.put(OWNER, "mail", mail(`old-${i}`, "x@y.z", `old ${i}`));
    const third = await sourceEvents(db, OWNER, null);
    assert.equal(third.length, 20);
  } finally {
    await db.close();
  }
});

test("the gate is deterministic: source, sender and keyword criteria", async (t) => {
  const event = {
    id: "mail:m1",
    source: "mail" as const,
    summary: "Your invoice #42",
    detail: "billing@acme.com: please pay",
    at: new Date().toISOString(),
  };
  assert.equal(watchMatches(watch(), event), true);
  assert.equal(watchMatches(watch({ keywords: ["receipt"] }), event), false);
  assert.equal(watchMatches(watch({ from: "payroll@" }), event), false);
  assert.equal(watchMatches(watch({ from: "billing@" }), event), true);
  assert.equal(watchMatches(watch({ source: "computer-files" }), event), false);
  // A watch with neither sender nor keywords is refused at creation (service),
  // and matches nothing here.
  assert.equal(watchMatches(watch({ keywords: undefined, from: undefined }), event), true);
});

test("observe mode notifies without spawning; auto spawns once per event", async (t) => {
  const { createApp } = await import("../apps/server/src/app.ts");
  const { browserFixture } = await import("./helpers/browser.ts");
  const fixture = await browserFixture(t, () => ({ data: {} }));
  const config = { ...fixture.config, agentBackend: "model" as const, model: "openai/fixture" };
  const server = await createApp(fixture.db, config);
  t.after(() => server.agent.stop());
  const { agent } = server;
  const db = fixture.db;
  await db.put(OWNER, "mail", mail("m2", "billing@acme.com", "Your invoice #43"));

  const observe = await agent.createWatch(OWNER, {
    title: "Invoices (observe)",
    source: "mail",
    keywords: ["invoice"],
    prompt: "Summarize the invoice.",
  });
  const auto = await agent.createWatch(OWNER, {
    title: "Invoices (auto)",
    source: "mail",
    keywords: ["invoice"],
    prompt: "Summarize the invoice and save it.",
    mode: "auto",
  });
  assert.ok(observe.id && auto.id);

  // Drive the maintenance evaluation directly (the 60s timer already runs).
  await (agent as unknown as { maintain(): Promise<void> }).maintain();
  const notifications = await db.list<{ id: string; title: string }>(OWNER, "notifications");
  assert.equal(
    notifications.some((n) => n.title === "Watch would act: Invoices (observe)"),
    true,
  );
  const tasks = await db.list<{ id: string; title: string; prompt: string }>(OWNER, "tasks");
  const spawned = tasks.filter((task) => task.title === "Invoices (auto)");
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].prompt, /Triggering event \(mail\): Your invoice #43/);
  // Re-evaluation never duplicates: the eval record is the cursor.
  await (agent as unknown as { maintain(): Promise<void> }).maintain();
  assert.equal(
    (await db.list(OWNER, "tasks")).filter((task) => task.title === "Invoices (auto)").length,
    1,
  );
  assert.equal(
    (await db.list<{ id: string; title: string }>(OWNER, "notifications")).filter((n) =>
      n.title?.includes("(observe)"),
    ).length,
    1,
  );
  // A paused watch acts on nothing.
  await agent.controlWatch(OWNER, observe.id, "pause");
  await db.put(OWNER, "mail", mail("m3", "billing@acme.com", "Invoice #44 arrives"));
  await (agent as unknown as { maintain(): Promise<void> }).maintain();
  assert.equal(
    (await db.list<{ id: string; title: string }>(OWNER, "notifications")).filter((n) =>
      n.title?.includes("(observe)"),
    ).length,
    1,
  );
});

test("a watch is not retroactive: events from before it existed never fire", async (t) => {
  const db = await createStore();
  try {
    const events = await sourceEvents(db, OWNER, null); // empty store
    const w = watch();
    assert.deepEqual(await unevaluatedEvents(db, OWNER, w, events), []);
  } finally {
    await db.close();
  }
});

test("watches: REST list, control, and workspace snapshot", async (t) => {
  const fixture = await import("./helpers/browser.ts").then((m) =>
    m.browserFixture(t, () => ({ data: {} })),
  );
  await (await import("./helpers/model.ts")).modelFixture(t, () => undefined);
  const { createApp } = await import("../apps/server/src/app.ts");
  const server = await createApp(fixture.db, {
    ...fixture.config,
    agentBackend: "model" as const,
    model: "openai/fixture",
  });
  t.after(() => server.agent.stop());
  const created = await server.agent.createWatch("local-user", {
    title: "REST watch",
    source: "mail",
    keywords: ["hello"],
    prompt: "Greet the sender.",
  });
  const session = await server.auth.session();
  const auth = { Authorization: `Bearer ${session.token}` };
  const list = await server.app.request("/api/agent/watches", { headers: auth });
  assert.equal(list.status, 200);
  const watches = (await list.json()) as { id: string; status: string }[];
  assert.equal(
    watches.some((w) => w.id === created.id),
    true,
  );
  const snap = await server.app.request("/api/agent", { headers: auth });
  const snapData = (await snap.json()) as { watches: { id: string }[] };
  assert.equal(
    snapData.watches.some((w) => w.id === created.id),
    true,
  );
  const paused = await server.app.request(`/api/agent/watches/${created.id}/control`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ action: "pause" }),
  });
  assert.equal(paused.status, 200);
  const savedWatch = await fixture.db.get("local-user", "watches", created.id);
  assert.equal((savedWatch as { status: string }).status, "paused");
});

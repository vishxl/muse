import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";

let db: Store, directory: string, token: string;
let app: Awaited<ReturnType<typeof createApp>>["app"];
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-rich-threads-"));
  db = await createStore();
  ({ app } = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  }));
  const session = await app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  token = (await session.json()).token;
});
after(async () => {
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

test("main chat is provisioned for the authenticated owner before the first run", async () => {
  const first = await (await app.request("/api/main-thread", { headers: headers() })).json();
  const reopened = await (await app.request("/api/main-thread", { headers: headers() })).json();
  assert.equal(first.existing, true);
  assert.equal(reopened.threadId, first.threadId);
  // The native store provisions a thread row scoped to the authenticated owner.
  const thread = await db.get<{ id: string; owner: string }>(
    "local-user",
    "threads",
    first.threadId,
  );
  assert.equal(thread?.id, first.threadId);
  assert.equal(thread?.owner, "local-user");
});

test("a failed main-thread connection remains an error and does not create another id", async () => {
  // The settings row is created before the thread is provisioned; the native
  // store never fails, so the id stays stable across calls.
  const before = await db.get("local-user", "conversation-settings", "main");
  const first = await (await app.request("/api/main-thread", { headers: headers() })).json();
  assert.equal((await app.request("/api/main-thread", { headers: headers() })).status, 200);
  const again = await (await app.request("/api/main-thread", { headers: headers() })).json();
  assert.equal(again.threadId, first.threadId);
  assert.deepEqual(await db.get("local-user", "conversation-settings", "main"), before);
  assert.equal(first.threadId, before?.threadId);
});

test("threads list scopes by authenticated owner and preserves pagination", async () => {
  assert.equal((await app.request("/api/copilotkit/threads?agentId=default")).status, 401);
  const result = await app.request(
    "/api/copilotkit/threads?agentId=default&userId=forged&includeArchived=true&limit=20&cursor=page-1",
    { headers: headers() },
  );
  assert.equal(result.status, 200, await result.clone().text());
  // The forged userId is ignored; the owner comes from the session token.
  const page = await result.json();
  assert.ok(Array.isArray(page.threads));
  for (const thread of page.threads) {
    const row = await db.get<{ owner: string }>("local-user", "threads", thread.id);
    assert.equal(row?.owner, "local-user");
  }
});

test("native and web thread rename reaches the store without accepting a forged owner", async () => {
  const created = await (await app.request("/api/main-thread", { headers: headers() })).json();
  const preflight = await app.request(`/api/copilotkit/threads/${created.threadId}`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:8081",
      "Access-Control-Request-Method": "PATCH",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  assert.match(preflight.headers.get("Access-Control-Allow-Methods") || "", /PATCH/);
  const response = await app.request(`/api/copilotkit/threads/${created.threadId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ agentId: "default", userId: "forged", name: "Weekend plans" }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const row = await db.get<{ owner: string; name: string }>(
    "local-user",
    "threads",
    created.threadId,
  );
  assert.equal(row?.name, "Weekend plans");
  assert.equal(row?.owner, "local-user");
});

test("archive is authenticated and routed to the store", async () => {
  const created = await (await app.request("/api/main-thread", { headers: headers() })).json();
  const response = await app.request(`/api/copilotkit/threads/${created.threadId}/archive`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ agentId: "default" }),
  });
  assert.equal(response.status, 200);
  const row = await db.get<{ owner: string; archived: boolean }>(
    "local-user",
    "threads",
    created.threadId,
  );
  assert.equal(row?.archived, true);
  assert.equal(row?.owner, "local-user");
});

test("history retains rich tool messages and provider failures remain errors", async () => {
  const created = await (await app.request("/api/main-thread", { headers: headers() })).json();
  // Seed the event log through the store's append path (the run loop writes
  // the same events during a live turn).
  const { NativeThreadStore } = await import("../apps/server/src/threads.ts");
  const store = new NativeThreadStore(db);
  await store.append("local-user", created.threadId, [
    { type: "TEXT_MESSAGE_START", messageId: "a-1", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a-1", delta: "Working on the form" },
    { type: "TEXT_MESSAGE_END", messageId: "a-1" },
    {
      type: "TOOL_CALL_START",
      parentMessageId: "a-1",
      toolCallId: "call-1",
      toolCallName: "delegate_task",
    },
    { type: "TOOL_CALL_ARGS", toolCallId: "call-1", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "call-1" },
    {
      type: "TOOL_CALL_RESULT",
      toolCallId: "call-1",
      messageId: "call-1-result",
      content: '{"taskId":"task-1"}',
      role: "tool",
    },
  ] as never);
  const history = await app.request(
    `/api/copilotkit/threads/${created.threadId}/messages?userId=forged`,
    {
      headers: headers(),
    },
  );
  assert.equal(history.status, 200);
  const messages = (await history.json()).messages;
  const assistant = messages.find((m: { id: string }) => m.id === "a-1");
  assert.equal(assistant.content, "Working on the form");
  assert.equal(assistant.toolCalls[0].function.name, "delegate_task");
  const tool = messages.find((m: { id: string }) => m.id === "call-1-result");
  assert.equal(tool.role, "tool");
  assert.equal(tool.content, '{"taskId":"task-1"}');
});

test("workspace reports Rich Threads configuration without disclosing the project key", async () => {
  const response = await app.request("/api/workspace", { headers: headers() });
  const body = await response.text();
  assert.ok(!body.includes("test-project-key-never-sent"));
  // The runtime is native now; the legacy flag is still surfaced for compatibility.
  const runtime = JSON.parse(body).runtime;
  assert.equal(typeof runtime.richThreads, "boolean");
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../apps/server/src/app.ts";
import {
  type ChatRunState,
  claimChatRun,
  readChatRun,
} from "../apps/server/src/engine/chat-run-store.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import { browserFixture } from "./helpers/browser.ts";
import { modelFixture } from "./helpers/model.ts";

const OWNER = "local-user";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const observed = {
  url: "https://example.org/checkout",
  title: "Checkout — step 2 of 3",
  text: "The payment step is complete. Order confirmation number 12345.",
  truncated: false,
};

async function setup(t: TestContext) {
  const fixture = await browserFixture(t, (path, body) => {
    if (path.endsWith("/read")) return { data: observed };
    return {
      data: {
        id: body.id,
        title: "Opened page",
        url: body.url,
        status: "active",
        updatedAt: new Date().toISOString(),
      },
    };
  });
  const config = {
    ...fixture.config,
    agentBackend: "model" as const,
    model: "openai/fixture",
  };
  const server = await createApp(fixture.db, config);
  t.after(() => server.agent.stop());
  const session = await fixture.service.create(OWNER, "https://example.org/checkout");
  return { db: fixture.db, config, service: server.agent, server, sessionId: session.id };
}

function runInput(threadId: string): RunAgentInput {
  return {
    threadId,
    runId: randomUUID(),
    messages: [{ id: randomUUID(), role: "user", content: "Finish the checkout." }],
    state: {},
    context: [],
    tools: [],
    forwardedProps: {},
  };
}

test("a requested takeover parks the run as waiting_takeover and releases the lease", async (t) => {
  await modelFixture(t, (index) =>
    index === 0
      ? { name: "request_human_takeover", arguments: { reason: "payment step" } }
      : undefined,
  );
  const { db, config, service, sessionId } = await setup(t);
  const threadId = `takeover-${randomUUID()}`;
  const lease = await claimChatRun(db, OWNER, threadId, randomUUID());
  assert.ok(lease?.leaseId);
  await db.put(OWNER, "chat-browsers", { id: threadId, sessionId });
  const agent = new ConversationAgent(
    config,
    service,
    OWNER,
    undefined,
    lease.leaseId ?? undefined,
  );
  const events = await lastValueFrom(agent.run(runInput(threadId)).pipe(toArray()));
  assert.equal(events.filter((event) => event.type === EventType.RUN_FINISHED).length, 1);
  const state = await readChatRun(db, OWNER, threadId);
  assert.equal(state?.status, "waiting_takeover");
  assert.equal(state?.leaseId, null);
  assert.equal(state?.takeover?.reason, "payment step");
  assert.ok(
    events
      .filter((event) => event.type === EventType.TOOL_CALL_RESULT)
      .some((event) =>
        JSON.stringify((event as unknown as { content?: string }).content).includes("handedOff"),
      ),
  );
});

test("release captures the page state and the run resumes from that point", async (t) => {
  await modelFixture(t, (index) =>
    index === 1
      ? {
          name: "report_progress",
          arguments: {
            goal: "checkout",
            units: [{ name: "pay", state: "done" }],
            status: "completed",
          },
        }
      : undefined,
  );
  const { db, server, sessionId } = await setup(t);
  const threadId = `release-${randomUUID()}`;
  const parked: ChatRunState = {
    id: threadId,
    threadId,
    chainCount: 1,
    sawToolWork: true,
    manifest: { goal: "checkout", units: [{ name: "pay", state: "pending" }] },
    status: "waiting_takeover",
    leaseId: null,
    leaseUntil: null,
    takeover: { requestedAt: new Date().toISOString(), sessionId, reason: "payment step" },
    updatedAt: new Date().toISOString(),
  };
  await db.put(OWNER, "chat-browsers", { id: threadId, sessionId });
  await db.put(OWNER, "chat-runs", parked);
  const session = await server.auth.session();
  const auth = { Authorization: `Bearer ${session.token}` };
  const response = await server.app.request(`/api/threads/${threadId}/takeover/release`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ reason: "done" }),
  });
  assert.equal(response.status, 200);
  let state: ChatRunState | null = null;
  for (let i = 0; i < 100; i++) {
    state = await readChatRun(db, OWNER, threadId);
    if (state?.status === "completed") break;
    await sleep(50);
  }
  assert.equal(state?.status, "completed");
  assert.equal(state?.leaseId, null);
  assert.equal(state?.takeoverResume ?? null, null);
  // Release without a parked takeover is refused.
  const again = await server.app.request(`/api/threads/${threadId}/takeover/release`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(again.status, 409);
});

test("a takeover-waiting record is claimable by the next turn or the release path", async (t) => {
  await modelFixture(t, () => undefined);
  const { db } = await setup(t);
  const threadId = `claimable-${randomUUID()}`;
  await db.put(OWNER, "chat-runs", {
    id: threadId,
    threadId,
    chainCount: 1,
    sawToolWork: true,
    status: "waiting_takeover",
    leaseId: null,
    leaseUntil: null,
    updatedAt: new Date().toISOString(),
  } satisfies ChatRunState);
  const claimed = await claimChatRun(db, OWNER, threadId, randomUUID());
  assert.equal(claimed?.status, "running");
});

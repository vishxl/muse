import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../apps/server/src/app.ts";
import type { Store } from "../apps/server/src/db.ts";
import {
  type ChatRunState,
  claimChatRun,
  readChatRun,
  releaseChatRun,
  renewChatRun,
  saveChatRunFenced,
} from "../apps/server/src/engine/chat-run-store.ts";
import { ChatWorker } from "../apps/server/src/engine/chat-worker.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import { NativeThreadStore } from "../apps/server/src/threads.ts";
import { browserFixture } from "./helpers/browser.ts";
import { modelFixture } from "./helpers/model.ts";

const OWNER = "local-user";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(t: TestContext) {
  const browser = await browserFixture(t, () => ({ data: {} }));
  const config = {
    ...browser.config,
    agentBackend: "model" as const,
    model: "openai/fixture",
  };
  const server = await createApp(browser.db, config);
  return { db: browser.db, config, service: server.agent, server };
}

/** Seed an interrupted chain: a running record with an expired lease and a one-message transcript. */
async function seedInterrupted(db: Store, threadId: string, extra: Partial<ChatRunState> = {}) {
  await new NativeThreadStore(db).append(OWNER, threadId, [
    { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "user" },
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "Do the multi-unit task." },
    { type: EventType.TEXT_MESSAGE_END, messageId: "m1" },
  ] as never);
  const state: ChatRunState = {
    id: threadId,
    threadId,
    chainCount: 1,
    sawToolWork: true,
    manifest: {
      goal: "batch",
      units: [
        { name: "unit A", state: "done" },
        { name: "unit B", state: "pending" },
      ],
    },
    status: "running",
    leaseId: "stale-lease",
    leaseUntil: new Date(Date.now() - 1_000).toISOString(),
    updatedAt: new Date().toISOString(),
    ...extra,
  };
  await db.put(OWNER, "chat-runs", state);
  return state;
}

test("claimChatRun: exclusive claim, live-lease refusal, expiry steal", async (t) => {
  const { db } = await setup(t);
  const threadId = `claim-${randomUUID()}`;
  const first = await claimChatRun(db, OWNER, threadId, "lease-1");
  assert.equal(first?.leaseId, "lease-1");
  assert.equal(first?.status, "running");
  // A live lease refuses a second claimant (no double execution).
  assert.equal(await claimChatRun(db, OWNER, threadId, "lease-2"), null);
  // Renewal keeps the same owner alive.
  assert.equal(await renewChatRun(db, OWNER, threadId, "lease-1"), true);
  assert.equal(await renewChatRun(db, OWNER, threadId, "lease-2"), false);
  // An expired lease is stolen; a wrong-lease fenced save no longer lands.
  await db.compareAndSwap(
    OWNER,
    "chat-runs",
    threadId,
    { leaseId: "lease-1" },
    {
      leaseUntil: new Date(Date.now() - 1_000).toISOString(),
    },
  );
  const stolen = await claimChatRun(db, OWNER, threadId, "lease-2");
  assert.equal(stolen?.leaseId, "lease-2");
  const fenced = await saveChatRunFenced(
    db,
    OWNER,
    { ...(stolen as ChatRunState), chainCount: 9 },
    "lease-1",
  );
  assert.equal(fenced, null);
  const kept = await readChatRun(db, OWNER, threadId);
  assert.equal(kept?.chainCount, 0);
  // A settled record is re-activated for a new turn.
  await releaseChatRun(db, OWNER, threadId, "lease-2", "completed");
  const fresh = await claimChatRun(db, OWNER, threadId, "lease-3");
  assert.equal(fresh?.status, "running");
  assert.equal(fresh?.leaseId, "lease-3");
});

test("ChatWorker resumes an interrupted chain exactly once, then stops", async (t) => {
  await modelFixture(t, (index) => {
    if (index === 0)
      return {
        name: "report_progress",
        arguments: {
          units: [
            { name: "unit A", state: "done" },
            { name: "unit B", state: "done" },
          ],
          status: "completed",
        },
      };
    return undefined;
  });
  const { db, config, service } = await setup(t);
  const threadId = `resume-${randomUUID()}`;
  await seedInterrupted(db, threadId);
  const resumes: string[] = [];
  const worker = new ChatWorker(db, config, async (owner, id, leaseId) => {
    resumes.push(`${owner}:${id}:${leaseId}`);
    await (
      service as unknown as {
        resumeChat(owner: string, threadId: string, leaseId: string): Promise<void>;
      }
    ).resumeChat(owner, id, leaseId);
  });
  await worker.tick();
  assert.equal(resumes.length, 1);
  // The chain settles server-side: manifest completed, lease released.
  let state: ChatRunState | null = null;
  for (let i = 0; i < 100; i++) {
    state = await readChatRun(db, OWNER, threadId);
    if (state?.status !== "running") break;
    await sleep(50);
  }
  assert.equal(state?.status, "completed");
  assert.equal(state?.leaseId, null);
  assert.equal(state?.resumeCount, 1);
  // The resume nudge and the closing assistant turn are in the transcript.
  const log = await new NativeThreadStore(db).log(OWNER, threadId);
  const text = log
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => (event as unknown as { delta: string }).delta)
    .join(" ");
  assert.match(text, /continue/);
  // A settled record is never resumed again.
  await worker.tick();
  assert.equal(resumes.length, 1);
});

test("ChatWorker refuses live leases and honours the resume budget", async (t) => {
  await modelFixture(t, () => undefined);
  const { db, config } = await setup(t);
  const resumes: string[] = [];
  const worker = new ChatWorker(db, config, async (owner, id) => {
    resumes.push(`${owner}:${id}`);
  });
  const live = `live-${randomUUID()}`;
  await claimChatRun(db, OWNER, live, "live-lease");
  const capped = `capped-${randomUUID()}`;
  await seedInterrupted(db, capped, { resumeCount: 2 });
  await worker.tick();
  assert.equal(resumes.length, 0);
  // budget 3 admits the capped thread once more
  const worker3 = new ChatWorker(
    db,
    config,
    async (owner, id) => {
      resumes.push(`${owner}:${id}`);
    },
    { maxResumes: 3 },
  );
  await worker3.tick();
  assert.equal(resumes.length, 1);
  assert.match(resumes[0], new RegExp(capped));
});

test("abortRun parks the chain durably as stalled and releases the lease", async (t) => {
  await modelFixture(t, (index) => {
    if (index === 0)
      return {
        name: "report_progress",
        arguments: {
          goal: "batch",
          units: [{ name: "unit A", state: "pending" }],
          status: "running",
        },
      };
    return undefined;
  });
  const { db, config, service } = await setup(t);
  const threadId = `stop-${randomUUID()}`;
  const lease = await claimChatRun(db, OWNER, threadId, randomUUID());
  assert.ok(lease?.leaseId);
  const agent = new ConversationAgent(config, service, OWNER, undefined, lease.leaseId);
  const input: RunAgentInput = {
    threadId,
    runId: randomUUID(),
    messages: [{ id: randomUUID(), role: "user", content: "Do the multi-unit task." }],
    state: {},
    context: [],
    tools: [],
    forwardedProps: {},
  };
  const done = lastValueFrom(agent.run(input).pipe(toArray()));
  agent.abortRun();
  const events = await done;
  assert.equal(events.filter((event) => event.type === EventType.RUN_FINISHED).length, 1);
  const state = await readChatRun(db, OWNER, threadId);
  assert.equal(state?.status, "stalled");
  assert.equal(state?.leaseId, null);
  // The link's events were persisted by the agent, not lost with the run.
  const log = await new NativeThreadStore(db).log(OWNER, threadId);
  assert.ok(log.some((event) => event.type === EventType.TOOL_CALL_START));
});

test("a message to a background-held thread queues instead of double-running", async (t) => {
  await modelFixture(t, () => undefined);
  const { db, server } = await setup(t);
  const threadId = `queue-${randomUUID()}`;
  await seedInterrupted(db, threadId, {
    leaseUntil: new Date(Date.now() + 600_000).toISOString(),
  });
  const session = await server.auth.session();
  const response = await server.app.request("/api/agent/run", {
    method: "POST",
    headers: { Authorization: `Bearer ${session.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      threadId,
      messages: [{ id: "m2", role: "user", content: "also do this" }],
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /RUN_STARTED/);
  assert.match(body, /RUN_FINISHED/);
  const state = await readChatRun(db, OWNER, threadId);
  assert.deepEqual(state?.pendingUserTexts, ["also do this"]);
});

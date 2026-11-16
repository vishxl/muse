import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AGUIEvent } from "@ag-ui/core";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { NativeThreadStore } from "../apps/server/src/threads.ts";
import { modelFixture } from "./helpers/model.ts";

/**
 * Regression for the follow-up-question 400: "tool messages must include a
 * non-empty string tool_call_id". A history whose tool result references a
 * call id that is not in any assistant message (a lost or duplicated
 * TOOL_CALL_START, an aborted run) used to reach the provider verbatim and
 * made every follow-up turn in that thread fail. The runner must sanitize
 * orphaned tool results out of the replayed history instead.
 */
test("a follow-up turn survives an orphaned tool result in the replayed history", async (t) => {
  const { requests } = await modelFixture(t, () => undefined);
  const directory = await mkdtemp(join(tmpdir(), "openmuse-replay-"));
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
    const session = await server.app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token;
    const auth = { Authorization: `Bearer ${token}` };
    const threads = new NativeThreadStore(db);
    await threads.getOrCreate({ threadId: "t-replay", owner: "local-user" });
    // A saved turn whose TOOL_CALL_RESULT references a call the history lost.
    const events: AGUIEvent[] = [
      { type: "TEXT_MESSAGE_START", messageId: "m1", role: "user" } as AGUIEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "find deals" } as AGUIEvent,
      { type: "TEXT_MESSAGE_END", messageId: "m1" } as AGUIEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" } as AGUIEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Looking." } as AGUIEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a1" } as AGUIEvent,
      // Orphan: no TOOL_CALL_START ever carried this id.
      {
        type: "TOOL_CALL_RESULT",
        messageId: "r1",
        toolCallId: "call-orphan",
        content: "stale result",
      } as AGUIEvent,
    ];
    await threads.append("owner", "t-replay", events);
    const log = await threads.log("owner", "t-replay");
    assert.equal(log.length, 7);
    // The next turn replays history client-side; simulate exactly what the
    // client folds and posts: the folded messages plus the follow-up question.
    const replayed = await threads.messages("owner", "t-replay");
    const followUp = { id: "m2", role: "user", content: "what about kolkata deals?" };
    const response = await server.app.request("/api/agent/run", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ threadId: "t-replay", messages: [...replayed, followUp] }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    // The provider request must not contain the orphaned tool message.
    assert.equal(requests.length, 1, "the run reached the provider");
    const wire = requests[0].body;
    assert.ok(!/stale result/.test(wire), "the orphaned tool result was dropped");
    assert.match(wire, /kolkata/, "the follow-up question was forwarded");
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a well-paired history keeps its tool call and result in the provider request", async (t) => {
  const { requests } = await modelFixture(t, () => undefined);
  const directory = await mkdtemp(join(tmpdir(), "openmuse-replay-"));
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
    const session = await server.app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const token = (await session.json()).token;
    const auth = { Authorization: `Bearer ${token}` };
    const threads = new NativeThreadStore(db);
    await threads.getOrCreate({ threadId: "t-paired", owner: "local-user" });
    const events: AGUIEvent[] = [
      { type: "TEXT_MESSAGE_START", messageId: "m1", role: "user" } as AGUIEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "find deals" } as AGUIEvent,
      { type: "TEXT_MESSAGE_END", messageId: "m1" } as AGUIEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" } as AGUIEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a1" } as AGUIEvent,
      {
        type: "TOOL_CALL_START",
        toolCallId: "call1",
        toolCallName: "search_web",
        parentMessageId: "a1",
      } as AGUIEvent,
      { type: "TOOL_CALL_ARGS", toolCallId: "call1", delta: '{"q":"x"}' } as AGUIEvent,
      { type: "TOOL_CALL_END", toolCallId: "call1" } as AGUIEvent,
      {
        type: "TOOL_CALL_RESULT",
        messageId: "r1",
        toolCallId: "call1",
        content: "results",
      } as AGUIEvent,
    ];
    await threads.append("owner", "t-paired", events);
    const replayed = await threads.messages("owner", "t-paired");
    const followUp = { id: "m2", role: "user", content: "and in kolkata?" };
    const response = await server.app.request("/api/agent/run", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ threadId: "t-paired", messages: [...replayed, followUp] }),
    });
    assert.equal(response.status, 200);
    await response.text();
    const wire = requests[0].body;
    assert.match(wire, /"search_web"/, "the paired tool call stays in the history");
    assert.match(wire, /"results"/, "the paired tool result stays in the history");
    assert.match(wire, /kolkata/);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

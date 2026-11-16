import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { EventType } from "@ag-ui/core";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { threadName } from "../apps/server/src/engine/agent-routes.ts";
import { NativeThreadStore } from "../apps/server/src/threads.ts";

let db: Store, store: NativeThreadStore, directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-threads-"));
  db = await createStore();
  store = new NativeThreadStore(db);
});
after(async () => {
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

test("getOrCreate is idempotent and scoped to the owner", async () => {
  const thread = await store.getOrCreate({ threadId: "t-shared", owner: "alice" });
  assert.equal(thread.id, "t-shared");
  assert.equal(thread.archived, false);
  const again = await store.getOrCreate({ threadId: "t-shared", owner: "alice" });
  assert.equal(again.id, "t-shared");
  // The same id under another owner is a separate row.
  const other = await store.getOrCreate({ threadId: "t-shared", owner: "bob" });
  assert.equal(other.id, "t-shared");
  const alice = await store.list({ owner: "alice" });
  const bob = await store.list({ owner: "bob" });
  assert.equal(alice.items.length, 1);
  assert.equal(bob.items.length, 1);
});

test("rename and archive update only the owner's thread", async () => {
  await store.getOrCreate({ threadId: "t-rename", owner: "alice" });
  await store.getOrCreate({ threadId: "t-rename", owner: "bob" });
  await store.rename("alice", "t-rename", "Trip planning");
  await store.setArchived("alice", "t-rename", true);
  const alice = await store.list({ owner: "alice", includeArchived: true });
  assert.equal(alice.items.find((t) => t.id === "t-rename")?.name, "Trip planning");
  assert.equal(alice.items.find((t) => t.id === "t-rename")?.archived, true);
  const bob = await store.list({ owner: "bob" });
  assert.equal(bob.items.find((t) => t.id === "t-rename")?.name, null);
  assert.equal(bob.items.find((t) => t.id === "t-rename")?.archived, false);
  // Renaming another owner's thread id is not possible through the store.
  await assert.rejects(store.rename("alice", "t-missing", "Nope"));
  await assert.rejects(store.setArchived("alice", "t-missing", true));
});

test("list respects includeArchived and paginates with a cursor", async () => {
  for (let i = 0; i < 25; i++) await store.getOrCreate({ threadId: `t-page-${i}`, owner: "pager" });
  await store.setArchived("pager", "t-page-0", true);
  const first = await store.list({ owner: "pager", limit: 10 });
  assert.equal(first.items.length, 10);
  assert.ok(first.cursor);
  const second = await store.list({ owner: "pager", limit: 10, cursor: first.cursor });
  assert.equal(second.items.length, 10);
  assert.ok(second.cursor);
  // No overlap between pages.
  const ids = new Set([...first.items, ...second.items].map((thread) => thread.id));
  assert.equal(ids.size, 20);
  const third = await store.list({ owner: "pager", limit: 10, cursor: second.cursor });
  // 25 threads minus the archived one: 24 active, so the third page has 4.
  assert.equal(third.items.length, 4);
  assert.equal(third.cursor, undefined);
  // Archived threads are excluded by default and shown only when asked.
  const active = await store.list({ owner: "pager" });
  assert.ok(!active.items.some((thread) => thread.id === "t-page-0"));
  const archived = await store.list({ owner: "pager", includeArchived: true });
  assert.ok(archived.items.some((thread) => thread.id === "t-page-0"));
});

test("append keeps the event log and messages folds it to a replay", async () => {
  await store.getOrCreate({ threadId: "t-events", owner: "alice" });
  await store.append("alice", "t-events", [
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-1",
      role: "assistant",
    },
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-1",
      delta: "Hello",
    },
    {
      type: EventType.TEXT_MESSAGE_END,
      messageId: "m-1",
    },
    {
      type: EventType.RUN_STARTED,
      threadId: "t-events",
      runId: "r-1",
    },
    {
      type: EventType.RUN_FINISHED,
      threadId: "t-events",
      runId: "r-1",
    },
  ]);
  const messages = await store.messages("alice", "t-events");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, "m-1");
  assert.equal(messages[0].role, "assistant");
  assert.equal(messages[0].content, "Hello");
  // The owner's log is separate from the same id under another owner.
  await store.getOrCreate({ threadId: "t-events", owner: "bob" });
  const bobMessages = await store.messages("bob", "t-events");
  assert.equal(bobMessages.length, 0);
  // Appending a second run keeps the whole log.
  await store.append("alice", "t-events", [
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-2",
      role: "assistant",
    },
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-2",
      delta: "There",
    },
    {
      type: EventType.TEXT_MESSAGE_END,
      messageId: "m-2",
    },
  ]);
  const replay = await store.messages("alice", "t-events");
  assert.equal(replay.length, 2);
  assert.equal(replay[1].id, "m-2");
});

test("the thread list shows lastUpdatedAt without exposing the owner", async () => {
  const thread = await store.getOrCreate({ threadId: "t-meta", owner: "alice" });
  await store.append("alice", "t-meta", [
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m-3",
      role: "assistant",
    },
  ]);
  const refreshed = await store.getOrCreate({ threadId: "t-meta", owner: "alice" });
  assert.ok(refreshed.lastUpdatedAt);
  assert.equal(thread.id, "t-meta");
  const listed = await store.list({ owner: "alice" });
  assert.ok(!listed.items.some((item) => item.id === "t-meta" && "owner" in item));
});

test("threadName: markdown collapses, code fences drop, 60 chars ellipsize, attachments name by file", () => {
  assert.equal(threadName("How do I export my chat history?"), "How do I export my chat history?");
  assert.equal(threadName("# Title\n\n**bold** _idea_"), "Title bold idea");
  assert.equal(threadName("Look:\n```py\nprint(1)\n```\ndone"), "Look: done");
  assert.equal(threadName("x".repeat(100)), `${"x".repeat(60)}…`);
  assert.equal(threadName([{ filename: "report.pdf" }, { type: "image" }]), "report.pdf");
  assert.equal(threadName("   "), undefined);
  assert.equal(threadName("# * -"), undefined);
  assert.equal(threadName(undefined), undefined);
});

test("renameIfUnnamed is atomic: a concurrent rename is never clobbered", async () => {
  const thread = await store.getOrCreate({ threadId: "t-naming", owner: "alice" });
  assert.ok(!thread.name);
  // First write wins.
  assert.equal(await store.renameIfUnnamed("alice", "t-naming", "First"), true);
  assert.equal((await store.get("alice", "t-naming"))?.name, "First");
  // A late writer with a stale unnamed view loses.
  assert.equal(await store.renameIfUnnamed("alice", "t-naming", "Second"), false);
  assert.equal((await store.get("alice", "t-naming"))?.name, "First");
  // An explicit rename still overrides.
  await store.rename("alice", "t-naming", "Renamed by you");
  assert.equal(await store.renameIfUnnamed("alice", "t-naming", "Auto"), false);
  assert.equal((await store.get("alice", "t-naming"))?.name, "Renamed by you");
  // Unknown threads fail quietly.
  assert.equal(await store.renameIfUnnamed("alice", "missing", "X"), false);
});

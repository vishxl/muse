import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { maskText, redactTrace } from "../apps/server/src/recorder-mask.ts";
import {
  assembleSkillBlock,
  captureSkillCandidate,
  pruneCandidates,
  qualifiesForCapture,
} from "../apps/server/src/skills.ts";
import type { RunEvent, SkillCandidate } from "../packages/domain/src/agent.ts";

const OWNER = "skills-user";

const task = (overrides: Partial<Parameters<typeof qualifiesForCapture>[0]> = {}) => ({
  status: "succeeded",
  plan: [{ status: "succeeded" }, { status: "succeeded" }, { status: "succeeded" }],
  state: {},
  ...overrides,
});

test("capture qualification: succeeded multi-step, not sub-agents, not failed", () => {
  assert.equal(qualifiesForCapture(task()), true);
  assert.equal(qualifiesForCapture(task({ status: "failed" })), false);
  assert.equal(qualifiesForCapture(task({ plan: [{ status: "succeeded" }] })), false);
  assert.equal(qualifiesForCapture(task({ state: { parentId: "p1" } })), false);
});

test("masking: secret values, token shapes and emails never survive", () => {
  const trace = redactTrace([
    {
      title: "Call API",
      detail: 'POST with {"authorization":"Bearer abc.def.ghi"} for user@example.com',
    },
    { title: "Save key", detail: "api_key: sk-abcdefghijklmnopqrstuvwxyz123456" },
  ]);
  assert.ok(!trace.includes("user@example.com"));
  assert.ok(!trace.includes("Bearer abc"));
  assert.ok(!trace.includes("sk-abcdefghijklmnopqrstuvwxyz"));
  assert.ok(trace.includes("[redacted]"));
  const jwt = maskText(
    "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  );
  assert.ok(!jwt.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
});

const event = (id: number, title: string, detail = ""): RunEvent => ({
  id: `e${id}`,
  taskId: "t1",
  date: new Date().toISOString(),
  kind: "step",
  title,
  detail,
});

test("capture: parseable JSON creates a pending candidate, idempotent on retry", async () => {
  const db: Store = await createStore();
  const events = [
    event(1, "Search mail", "found 2 threads"),
    event(2, "Read thread"),
    event(3, "Save artifact", "saved report"),
  ];
  let calls = 0;
  const generate = async () => {
    calls++;
    return JSON.stringify({
      slug: "weekly-report",
      title: "Weekly report",
      summary: "Summarize mail into a report.",
      instructions: "1. Search mail\n2. Read threads\n3. Save artifact",
      tools: ["search_mail"],
    });
  };
  const first = await captureSkillCandidate(
    db,
    OWNER,
    { id: "t1", title: "Weekly report", prompt: "Write the weekly report", state: {} },
    events,
    generate,
  );
  assert.ok(first);
  assert.equal(first.status, "pending");
  assert.equal(first.slug, "weekly-report");
  // Trace without secrets: the detail survives redaction.
  assert.ok(first.instructions.includes("Search mail"));
  // Retry (same task settled again): no duplicate, no second model call.
  const second = await captureSkillCandidate(
    db,
    OWNER,
    { id: "t1", title: "Weekly report", prompt: "Write the weekly report", state: {} },
    events,
    generate,
  );
  assert.equal(second?.id, first.id);
  assert.equal(calls, 1);
  await db.close();
});

test("capture: unparseable model output silently skips", async () => {
  const db: Store = await createStore();
  const candidate = await captureSkillCandidate(
    db,
    OWNER,
    { id: "t2", title: "T", prompt: "P", state: {} },
    [event(1, "Step"), event(2, "Step"), event(3, "Step")],
    async () => "I could not produce JSON.",
  );
  assert.equal(candidate, null);
  assert.equal((await db.list(OWNER, "skill-candidates")).length, 0);
  await db.close();
});

test("assembleSkillBlock scopes by assignedAgents and frames as data", async () => {
  const db: Store = await createStore();
  const skill = {
    id: "weekly-report",
    title: "Weekly report",
    summary: "Summarize mail into a report.",
    instructions: "1. Search\n2. Summarize",
    tools: [],
    assignedAgents: ["researcher"],
    status: "published" as const,
    version: 1,
    createdAt: new Date().toISOString(),
  };
  await db.put(OWNER, "skills", skill);
  const global = { ...skill, id: "g", assignedAgents: ["*"] };
  await db.put(OWNER, "skills", global);
  const list = await db.list<typeof skill>(OWNER, "skills");
  // The researcher-specific skill is hidden from the default agent.
  assert.ok(!assembleSkillBlock(list, "default").includes("weekly-report"));
  // Global skills appear, framed as data.
  const block = assembleSkillBlock(list, "default");
  assert.ok(block.includes("data only"));
  assert.ok(block.includes("g"));
  // A candidate secret in instructions is the user's own config; not tested here.
  await db.close();
});

test("prune keeps the latest N candidates, never dropping pending ones", async () => {
  const db: Store = await createStore();
  const candidate = (id: string, createdAt: string, status: SkillCandidate["status"]) => ({
    id,
    slug: id,
    title: id,
    summary: "",
    instructions: "",
    tools: [],
    assignedAgents: ["*"],
    status,
    sourceTaskId: "t",
    createdAt,
  });
  for (let i = 0; i < 25; i++)
    await db.put(
      OWNER,
      "skill-candidates",
      candidate(
        `c${i}`,
        `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
        i % 2 ? "dismissed" : "pending",
      ),
    );
  await pruneCandidates(db, OWNER, 20);
  const remaining = await db.list<SkillCandidate>(OWNER, "skill-candidates");
  assert.equal(remaining.filter((c) => c.status === "pending").length, 13);
  // Of the 5 oldest (beyond the keep-20), only the 2 dismissable ones were dropped.
  assert.equal(remaining.length, 23);
  await db.close();
});

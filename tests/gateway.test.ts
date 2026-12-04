import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { READ_ONLY_TOOLS } from "../apps/server/src/engine/continuation.ts";
import { classifyTool, evaluatePolicy, gatewayRun } from "../apps/server/src/engine/gateway.ts";
import { READ_ONLY } from "../apps/server/src/engine/mandate.ts";
import type { PolicyRule } from "../packages/domain/src/agent.ts";

const rule = (partial: Partial<PolicyRule>): PolicyRule => ({
  id: partial.id ?? "r1",
  enabled: true,
  match: partial.match ?? {},
  effect: partial.effect ?? "allow",
  ...(partial.note ? { note: partial.note } : {}),
  createdAt: partial.createdAt ?? "2026-01-01T00:00:00.000Z",
});

test("classification: read-only union, destructive word set, normal fallback", () => {
  // Union of the two existing sets — both sides checked.
  for (const tool of [...READ_ONLY, ...READ_ONLY_TOOLS])
    assert.equal(classifyTool(tool), "read_only", tool);
  assert.equal(classifyTool("delete_routine"), "destructive");
  assert.equal(classifyTool("save_draft"), "destructive");
  assert.equal(classifyTool("mcp__gmail__send_message"), "destructive");
  assert.equal(classifyTool("create_routine"), "destructive");
  assert.equal(classifyTool("search_web"), "read_only");
  assert.equal(classifyTool("remember_fact"), "normal");
});

test("policy evaluation is strictest-wins regardless of order", () => {
  const facts = { tool: "delete_routine", kind: "destructive" as const };
  // Deny beats allow and approve no matter the rule order.
  assert.equal(
    evaluatePolicy(
      [rule({ effect: "allow" }), rule({ effect: "approve" }), rule({ effect: "deny" })],
      facts,
    ),
    "deny",
  );
  // Approve beats allow.
  assert.equal(
    evaluatePolicy([rule({ effect: "allow" }), rule({ effect: "approve" })], facts),
    "approve",
  );
  // Match scoping: agentId mismatch means no rule applies → allow.
  assert.equal(
    evaluatePolicy([rule({ effect: "deny", match: { agentId: "other-agent" } })], facts),
    "allow",
  );
});

test("gatewayRun: allow audits mutating calls, deny blocks, approve parks via proposal", async () => {
  const db: Store = await createStore();
  const proposed: string[] = [];
  const deps = {
    db,
    owner: "gw-user",
    agentId: "default",
    propose: async (tool: string) => {
      proposed.push(tool);
      return { id: `p-${tool}` };
    },
  };
  // Read-only: allowed, not audited.
  const ro = await gatewayRun(deps, "search_web", { query: "x" });
  assert.equal(ro.type, "allow");
  assert.equal((await db.list("gw-user", "audit")).length, 0);
  // Normal mutating tool: allowed with zero policies, audited.
  const normal = await gatewayRun(deps, "remember_fact", { key: "k", value: "v" });
  assert.equal(normal.type, "allow");
  assert.equal((await db.list("gw-user", "audit")).length, 1);
  // Deny rule on the tool.
  await db.put(
    "gw-user",
    "policies",
    rule({ id: "deny-save", effect: "deny", match: { tool: "save_artifact" } }),
  );
  const denied = await gatewayRun(deps, "save_artifact", { title: "t" });
  assert.equal(denied.type, "deny");
  // Approve: parks a proposal keyed on tool+args.
  await db.remove("gw-user", "policies", "deny-save");
  await db.put(
    "gw-user",
    "policies",
    rule({ id: "appr-routine", effect: "approve", match: { tool: "create_routine" } }),
  );
  const approve = await gatewayRun(deps, "create_routine", {
    title: "R",
    prompt: "p",
    intervalMinutes: 10,
  });
  assert.equal(approve.type, "approve");
  if (approve.type !== "approve") throw new Error("unreachable");
  const response = approve.response as { status: string; actionId: string; note: string };
  assert.equal(response.status, "waiting_approval");
  assert.equal(typeof response.actionId, "string");
  assert.equal(proposed.length, 1);
  await db.close();
});

test("always-allow scope: recorded policy lets a repeat call through", async () => {
  const db: Store = await createStore();
  const deps = {
    db,
    owner: "always-user",
    propose: async () => ({ id: "p1" }),
  };
  const tool = "create_routine";
  const args = { title: "R", prompt: "p", intervalMinutes: 10 };
  await db.put(
    "always-user",
    "policies",
    rule({ id: "appr-r", effect: "approve", match: { tool } }),
  );
  const first = await gatewayRun(deps, tool, args);
  assert.equal(first.type, "approve");
  // Approval with scope "always" records a tool-level allow rule (as decide does).
  await db.put(
    "always-user",
    "policies",
    rule({
      id: "always-r",
      effect: "allow",
      match: { tool },
      note: "Allowed from an approval (always allow this tool)",
      createdAt: "2026-01-02T00:00:00.000Z",
    }),
  );
  const again = await gatewayRun(deps, tool, {
    title: "Different",
    prompt: "q",
    intervalMinutes: 15,
  });
  assert.equal(again.type, "allow");
  await db.close();
});

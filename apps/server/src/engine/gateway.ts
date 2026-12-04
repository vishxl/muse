import { createHash } from "node:crypto";
import type { PolicyRule } from "../../../../packages/domain/src/agent.ts";
import type { Store } from "../db.ts";
import { argsKey } from "./agent-identity.ts";
import { READ_ONLY_TOOLS } from "./continuation.ts";
import { READ_ONLY } from "./mandate.ts";

/**
 * Action gateway (integration milestone 2): one permission check every
 * model-invoked tool passes through, plus an audit trail. Permission, not
 * budget — the mandate still owns spending (no double gating).
 *
 * Classification re-implements the OpenBot tool-name heuristics as a word set;
 * read-only is the union of the two existing sets (continuation + mandate) so
 * they can no longer drift apart for gating purposes.
 */
export type ToolKind = "read_only" | "destructive" | "normal";

const DESTRUCTIVE =
  /(delete|remove|send|share|post|publish|pay|password|write|create|cancel|delegate|draft)/;

export function classifyTool(name: string): ToolKind {
  if (READ_ONLY_TOOLS.has(name) || READ_ONLY.has(name)) return "read_only";
  const subject = name.startsWith("mcp__") ? name.slice(5) : name;
  return DESTRUCTIVE.test(subject.toLowerCase()) ? "destructive" : "normal";
}

export interface PolicyFacts {
  tool: string;
  kind: ToolKind;
  agentId?: string;
  pageHost?: string;
}

const matches = (rule: PolicyRule, facts: PolicyFacts): boolean => {
  const m = rule.match;
  if (m.tool !== undefined && m.tool !== facts.tool) return false;
  if (
    m.toolPattern !== undefined &&
    !facts.tool.toLowerCase().includes(m.toolPattern.toLowerCase())
  )
    return false;
  if (m.kinds !== undefined && !m.kinds.includes(facts.kind)) return false;
  if (m.agentId !== undefined && m.agentId !== facts.agentId) return false;
  if (
    m.pageHostPattern !== undefined &&
    !(facts.pageHost ?? "").toLowerCase().includes(m.pageHostPattern.toLowerCase())
  )
    return false;
  return true;
};

/** Strictest wins: deny > approve > allow regardless of rule order; order only
 * breaks ties among the same effect. No matching rule allows — with zero
 * policy rows every tool behaves exactly as before the gateway. */
export function evaluatePolicy(
  rules: PolicyRule[],
  facts: PolicyFacts,
): "allow" | "deny" | "approve" {
  const hits = rules.filter((r) => r.enabled && matches(r, facts)).map((r) => r.effect);
  if (hits.includes("deny")) return "deny";
  if (hits.includes("approve")) return "approve";
  return "allow";
}

/** Explicit allow rules override an approve verdict only when the allow rule
 * was created later than the approve rule — that is what "always allow"
 * means: the user's grant outranks the older review demand. Deny always wins. */
export function evaluatePolicyWithGrant(
  rules: PolicyRule[],
  facts: PolicyFacts,
): "allow" | "deny" | "approve" {
  const hits = rules
    .filter((r) => r.enabled && matches(r, facts))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (hits.some((r) => r.effect === "deny")) return "deny";
  const latest = hits[hits.length - 1];
  if (latest?.effect === "allow") return "allow";
  if (hits.some((r) => r.effect === "approve")) return "approve";
  return "allow";
}

export type GatewayResult =
  | { type: "allow" }
  | { type: "deny"; message: string }
  | { type: "approve"; response: unknown };

export interface GatewayDeps {
  db: Store;
  owner: string;
  agentId?: string;
  taskId?: string;
  /** Propose an approval for this tool call; returns the proposal id. */
  propose: (tool: string, args: unknown, pageHost?: string) => Promise<{ id: string }>;
}

/**
 * Run the gateway for one tool call. An "approve" verdict parks via an
 * ActionService proposal keyed on tool+args, so a later identical re-call
 * after the human approves is allowed by the same idempotency id — no second
 * approval, and changed arguments start a fresh review.
 */
export async function gatewayRun(
  deps: GatewayDeps,
  tool: string,
  args: unknown,
  pageHost?: string,
): Promise<GatewayResult> {
  const kind = classifyTool(tool);
  // Tool grants (M1): an agent with a non-empty grant list may only use the
  // tools it is granted. Enforced here, where all calls route — no per-site checks.
  if (deps.agentId && deps.agentId !== "default") {
    const agent = await deps.db.get<{ toolGrants?: string[] }>(deps.owner, "agents", deps.agentId);
    if (agent?.toolGrants?.length && !agent.toolGrants.includes(tool)) {
      return {
        type: "deny",
        message: `Error: ${tool} is not among this agent's granted tools. Do not retry it in this run.`,
      };
    }
  }
  const rules = await deps.db.list<PolicyRule>(deps.owner, "policies");
  const verdict = evaluatePolicyWithGrant(rules, { tool, kind, agentId: deps.agentId, pageHost });
  const keyId = createHash("sha256")
    .update(`gateway:${deps.owner}:${argsKey(tool, args)}`)
    .digest("hex");
  const audit = (verdict2: string, source: string) =>
    deps.db
      .put(deps.owner, "audit", {
        id: keyId,
        date: new Date().toISOString(),
        ...(deps.taskId ? { taskId: deps.taskId } : {}),
        ...(deps.agentId ? { agentId: deps.agentId } : {}),
        tool,
        kind,
        argsDigest: argsKey(tool, args),
        ...(pageHost ? { pageHost } : {}),
        verdict: verdict2,
        source,
      })
      .catch(() => {});
  if (verdict === "allow") {
    // Read-only calls are routine; only mutating work is audited.
    if (kind !== "read_only") await audit("allow", "policy");
    return { type: "allow" };
  }
  if (verdict === "deny") {
    await audit("deny", "policy");
    return {
      type: "deny",
      message: `Error: policy blocks ${tool}. Do not retry it in this run.`,
    };
  }
  // Approve: reuse the existing proposal if one is already open or approved.
  const existing = await deps.db.get<{ status: string; id: string }>(deps.owner, "actions", keyId);
  if (existing?.status === "succeeded") {
    await audit("allow", "action-service");
    return { type: "allow" };
  }
  if (!existing || existing.status === "expired" || existing.status === "denied") {
    await deps.propose(tool, args, pageHost);
  }
  await audit("approve", "policy");
  return {
    type: "approve",
    response: {
      status: "waiting_approval",
      actionId: keyId,
      note: "This action needs user approval in the app. It will be allowed after approval; do not repeat the call until then.",
    },
  };
}

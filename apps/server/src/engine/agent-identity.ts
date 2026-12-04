import { createHash } from "node:crypto";
import type { Store } from "../db.ts";
import type { AgentIdentity, AgentRecord } from "../../../../packages/domain/src/agent.ts";

/** Stable digest of a tool call (name + args) — used for gateway idempotency. */
export function argsKey(tool: string, args: unknown): string {
  return createHash("sha256").update(`${tool}:${JSON.stringify(args ?? null)}`).digest("hex");
}

export interface ResolvedAgent {
  /** The singleton identity (name/tone) — same value as before for `default`. */
  identity: AgentIdentity;
  /** Custom system prompt, or null when the caller must use its built-in literal. */
  systemPrompt: string | null;
  agent: AgentRecord | null;
}

/**
 * One resolution point for the registry (milestone 1): the agent record wins,
 * then the singleton identity, then the caller's built-in literals. The seeded
 * `default` shell has no systemPrompt, so every pre-registry call site behaves
 * exactly as before.
 */
export async function resolveAgent(
  db: Store,
  owner: string,
  agentId?: string,
): Promise<ResolvedAgent> {
  const identity =
    (await db.get<AgentIdentity>(owner, "agent-settings", "identity")) ??
    { name: "OpenMuse", tone: "warm" as const };
  if (agentId && agentId !== "default") {
    const agent = await db.get<AgentRecord>(owner, "agents", agentId);
    if (agent && agent.status === "active") {
      return {
        identity: { name: agent.name, tone: agent.tone, avatar: agent.avatar },
        systemPrompt: agent.systemPrompt ?? null,
        agent,
      };
    }
    // Unknown or paused agentId: fall back to default silently.
  }
  return { identity, systemPrompt: null, agent: null };
}

/** Lazily seed the `default` shell record (idempotent). */
export async function ensureDefaultAgent(db: Store, owner: string): Promise<void> {
  await db.insertIfAbsent(owner, "agents", {
    id: "default",
    name: "OpenMuse",
    tone: "warm",
    type: "native" as const,
    status: "active" as const,
    configVersion: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

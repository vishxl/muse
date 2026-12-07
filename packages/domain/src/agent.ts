import { z } from "zod";

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_input"
  | "scheduled"
  | "paused"
  | "succeeded"
  | "failed"
  | "needs_attention"
  | "cancelled";
/** Why a task parked for the user, from the agent's own last word. */
export type AttentionReason = "stalled" | "blocked" | "awaiting_input" | "failed" | "mandate";
export interface TaskAttention {
  reason: AttentionReason;
  /** The agent's last summary before it parked, so the user can judge the state. */
  summary?: string;
}
export interface Evidence {
  id: string;
  kind: "mail" | "file" | "web" | "user";
  title: string;
  excerpt: string;
  url?: string;
}
export interface TaskStep {
  id: string;
  title: string;
  status: "pending" | "running" | "succeeded" | "failed" | "waiting";
  detail?: string;
}
export interface AgentTask {
  id: string;
  title: string;
  prompt: string;
  kind: "agent" | "document" | "monitor" | "finance" | "plan";
  status: TaskStatus;
  goalId?: string;
  milestoneId?: string;
  plan: TaskStep[];
  evidence: Evidence[];
  input: Record<string, unknown>;
  state: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  leaseId?: string | null;
  leaseUntil?: string | null;
  attempts: number;
  actionId?: string | null;
  result?: string;
  error?: string | null;
  question?: string;
  /** Set when status is needs_attention: why the agent parked and its last summary. */
  attention?: TaskAttention;
  artifactIds: string[];
}
export interface RunEvent {
  id: string;
  taskId: string;
  date: string;
  kind: "plan" | "step" | "observation" | "approval" | "result" | "error" | "status";
  title: string;
  detail: string;
}
export interface Goal {
  id: string;
  title: string;
  description: string;
  category: string;
  status: "active" | "paused" | "completed";
  milestones: { id: string; title: string; done: boolean }[];
  createdAt: string;
}
export interface Monitor {
  id: string;
  taskId: string;
  title: string;
  url: string;
  condition: "change" | "contains" | "price_below";
  value: string;
  intervalMinutes: number;
  status: "active" | "paused" | "stopped";
  nextCheckAt: string;
  lastCheckedAt?: string;
  lastValue?: string;
  lastHash?: string;
  error?: string;
  checks: number;
}
export interface Idea {
  id: string;
  title: string;
  reason: string;
  evidence: Evidence[];
  prompt: string;
  kind: AgentTask["kind"];
  input: Record<string, unknown>;
  status: "new" | "dismissed" | "accepted";
  taskId?: string;
  createdAt: string;
}
export interface AgentMemory {
  id: string;
  text: string;
  source: string;
  createdAt: string;
}
export interface AgentArtifact {
  id: string;
  taskId: string;
  kind: "plan" | "comparison" | "finance" | "report";
  title: string;
  summary: string;
  data: Record<string, unknown>;
  createdAt: string;
}
export interface Routine {
  id: string;
  taskId: string;
  title: string;
  prompt: string;
  intervalMinutes: number;
  status: "active" | "paused";
  nextRunAt: string;
  createdAt: string;
}
export interface AgentNotification {
  id: string;
  taskId?: string;
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
}
export interface AgentIdentity {
  name: string;
  tone: "warm" | "concise" | "thoughtful";
  avatar?: "sky" | "sand" | "lilac";
  showChatUpdates?: boolean;
}
/** A named agent in the registry (integration milestone 1). `id: "default"` is
 * a lazily-seeded shell with no systemPrompt: prompt assembly falls through to
 * the built-in literals, so behavior is unchanged until a custom agent exists.
 * `remote-agui` is a reserved type field only; harness plumbing is P1. */
export interface AgentRecord {
  id: string;
  name: string;
  title?: string;
  roleDescription?: string;
  /** Absent on `default` — callers use the built-in prompt literals. */
  systemPrompt?: string;
  tone: AgentIdentity["tone"];
  avatar?: AgentIdentity["avatar"];
  type: "native" | "remote-agui";
  status: "active" | "paused";
  /** Tool names this agent may use; empty/absent = unrestricted (M2 consumes). */
  toolGrants?: string[];
  /** Opt-in: this agent's task runs get their own computer container/volume/lease. */
  isolated?: boolean;
  configVersion: number;
  createdAt: string;
  updatedAt: string;
}
/** Tool-grant / policy tooling (integration milestone 2). */
export interface PolicyRule {
  id: string;
  enabled: boolean;
  match: {
    tool?: string;
    toolPattern?: string;
    kinds?: ("read_only" | "destructive" | "normal")[];
    agentId?: string;
    pageHostPattern?: string;
  };
  effect: "allow" | "deny" | "approve";
  note?: string;
  createdAt: string;
}
export interface AuditRow {
  id: string;
  date: string;
  taskId?: string;
  agentId?: string;
  tool: string;
  kind: "read_only" | "destructive" | "normal";
  /** sha256 of the serialized arguments — raw args are never stored. */
  argsDigest: string;
  pageHost?: string;
  verdict: "allow" | "deny" | "approve" | "expired";
  source: "policy" | "action-service" | "connector";
}
/** Skills + automatic learning (integration milestone 3). A skill is a
 * reusable procedure captured from completed work, reviewed by the user, and
 * injected as data at prompt assembly. `assignedAgents: ["*"]` is global. */
export interface Skill {
  id: string;
  title: string;
  summary: string;
  instructions: string;
  tools: string[];
  assignedAgents: string[];
  status: "published";
  version: number;
  createdAt: string;
}
export interface SkillCandidate {
  id: string;
  slug: string;
  title: string;
  summary: string;
  instructions: string;
  tools: string[];
  assignedAgents: string[];
  status: "pending" | "published" | "dismissed";
  sourceTaskId: string;
  createdAt: string;
}
export interface AgentWorkspace {
  tasks: AgentTask[];
  goals: Goal[];
  monitors: Monitor[];
  watches: Watch[];
  ideas: Idea[];
  memories: AgentMemory[];
  artifacts: AgentArtifact[];
  notifications: AgentNotification[];
  identity: AgentIdentity;
  /** Registry agents (milestone 1), including the `default` shell. */
  agents?: AgentRecord[];
  /** Skill candidates awaiting review (milestone 3). */
  skillCandidates?: SkillCandidate[];
  worker: { running: boolean; lastTickAt?: string };
}
/** A proactive watch over a source (see the observe-mode pipeline). Pause/resume
 * via control; observe mode only notifies, auto spawns the task prompt. */
export interface Watch {
  id: string;
  title: string;
  source: "mail" | "computer-files";
  from?: string;
  keywords?: string[];
  prompt: string;
  mode: "observe" | "auto";
  status: "active" | "paused";
  createdAt: string;
}
export const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1).max(12000),
  kind: z.enum(["agent", "document", "monitor", "finance", "plan"]).default("agent"),
  goalId: z.string().optional(),
  milestoneId: z.string().min(1).max(200).optional(),
  input: z.record(z.string(), z.unknown()).default({}),
  agentId: z.string().min(1).max(80).optional(),
});
export type CreateTaskInput = z.infer<typeof createTaskSchema>;
export const monitorInputSchema = z
  .object({
    title: z.string().min(1).max(160),
    url: z.url().max(4096),
    condition: z.enum(["change", "contains", "price_below"]).default("change"),
    value: z.string().max(300).default(""),
    intervalMinutes: z.number().int().min(1).max(10080).default(15),
  })
  .superRefine((v, c) => {
    if (v.condition !== "change" && !v.value.trim())
      c.addIssue({ code: "custom", message: "Enter a condition value" });
    if (
      v.condition === "price_below" &&
      (!Number.isFinite(Number(v.value)) || Number(v.value) <= 0)
    )
      c.addIssue({ code: "custom", message: "Enter a positive price" });
  });
export const goalInputSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().max(4000).default(""),
  category: z.string().max(80).default("Personal"),
  milestones: z.array(z.string().min(1).max(200)).max(20).default([]),
});

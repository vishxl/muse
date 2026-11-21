import type { AgentTask } from "../../../../packages/domain/src/agent.ts";

/**
 * Derived orchestration stage (DSH stage.ts pattern): computed from the task
 * status and the latest structured report — never stored, never inferred from
 * report free text. "First matching row wins."
 */
export type TaskStage =
  | "working"
  | "idle"
  | "person-answer"
  | "person-review"
  | "person-blocked"
  | "person-failed"
  | "ended";

export type ReportState = "progress" | "ready" | "blocked" | "failed" | "dropped";

export type TaskReport = {
  state: ReportState;
  summary: string;
  question?: string;
  at: string;
};

export function latestReport(task: AgentTask): TaskReport | undefined {
  const report = (task.state as { report?: TaskReport }).report;
  return report && typeof report === "object" && typeof report.state === "string"
    ? (report as TaskReport)
    : undefined;
}

export function stageOf(task: AgentTask): TaskStage {
  if (["succeeded", "cancelled", "dropped"].includes(task.status)) return "ended";
  if (task.status === "waiting_approval") return "person-review";
  if (task.status === "waiting_input") return "person-answer";
  if (task.status === "needs_attention") {
    const report = latestReport(task);
    if (report?.state === "blocked") return "person-blocked";
    return "person-failed";
  }
  if (task.status === "queued" || task.status === "scheduled") return "idle";
  if (task.status === "running") {
    const report = latestReport(task);
    if (report?.state === "blocked" && !task.question) return "person-blocked";
    return "working";
  }
  return "working";
}

/** Can this task be retried without a human? Blocked/failed need a human message. */
export function canRetry(task: AgentTask): boolean {
  if (task.status !== "needs_attention") return true;
  const report = latestReport(task);
  return report?.state !== "blocked" && report?.state !== "failed";
}

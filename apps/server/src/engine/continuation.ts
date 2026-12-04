import type { ChatRunState } from "./chat-run-store.ts";

/**
 * Explicit completion-state semantics for a chat run chain (owner requirement:
 * "no manifest + no follow-ups/tasks" is never evidence of completion — a model
 * that forgot to report must not accidentally become a success).
 *
 *  - completed: criteria satisfied (units verified / explicit finish with evidence)
 *  - pending:   known units, tasks or follow-ups remain
 *  - waiting:   external input or human takeover required
 *  - stalled:   completion cannot be established from the available evidence/budget
 */
export type CompletionState = "completed" | "pending" | "waiting" | "stalled";
export type ChainVerdict = {
  action: "continue" | "stop";
  completionState: CompletionState;
  reason: string;
  /** Synthetic user message text for the next chain link (continue/establish state). */
  nextUserText?: string;
};

export type ChainFacts = {
  /** Continuation links already run for this user turn. */
  chainCount: number;
  maxChain: number;
  /** Any tool ran (task-ness evidence, includes read-only question tools). */
  sawToolWork: boolean;
  /** A durable-state-mutating tool ran (writes, delegations, saves, monitors). */
  sawMutatingWork: boolean;
  manifest?: { goal?: string; units: { name: string; state: string }[] } | null;
  /** Latest report_progress status; advisory — units outrank it when they conflict. */
  reported?: string | null;
};

/**
 * Tools that only answer questions. Work done exclusively with these is
 * question-answering, not durable multi-unit work — it settles without a
 * completion report. Everything else (writes, commands, delegations, saves,
 * monitors, routines) mutates durable state and must report before ending.
 */
export const READ_ONLY_TOOLS = new Set([
  "search_mail",
  "read_mail_thread",
  "read_calendar",
  "search_web",
  "browse_web",
  "agent_status",
  "list_routines",
  "list_watches",
  "list_computer_files",
  "read_computer_file",
  "computer_status",
  "present_choices",
]);

const budgetNote = (pending: string[]) =>
  `I reached the continuation limit with work still unfinished (${pending.join(", ")}). ` +
  'Say "continue" to keep going, or start a fresh request.';

export function evaluateChain(facts: ChainFacts): ChainVerdict {
  // sawToolWork rides on ChainFacts (callers persist it) but the verdict logic
  // keys on sawMutatingWork: read-only tool churn alone never justifies a link.
  const { chainCount, maxChain, sawMutatingWork } = facts;
  const budgetExhausted = chainCount >= maxChain;
  const units = facts.manifest?.units ?? [];
  const pendingUnits = units.filter((u) => u.state === "pending").map((u) => u.name);
  const failedUnits = units.filter((u) => u.state === "failed").map((u) => u.name);
  const manifestDeclared = units.length > 0;

  // The model's own report is the weakest signal: units it declared and left
  // pending outrank a "completed" report (verified artifacts are the real test,
  // added by the artifact check in the caller).
  if (facts.reported === "waiting")
    return {
      action: "stop",
      completionState: "waiting",
      reason: "The model reported waiting for external input.",
    };

  if (manifestDeclared) {
    if (pendingUnits.length > 0 || failedUnits.length > 0) {
      if (budgetExhausted)
        return {
          action: "stop",
          completionState: "stalled",
          reason: `Budget reached with units unfinished: ${[...pendingUnits, ...failedUnits].join(", ")}.`,
          nextUserText: budgetNote([...pendingUnits, ...failedUnits]),
        };
      return {
        action: "continue",
        completionState: "pending",
        reason: `Manifest has ${pendingUnits.length} pending unit(s).`,
        nextUserText:
          `Continue. Remaining units: ${[...pendingUnits, ...failedUnits].join(", ")}. ` +
          "Work through them in order; when every unit is done, call report_progress with status completed.",
      };
    }
    if (facts.reported === "completed")
      return {
        action: "stop",
        completionState: "completed",
        reason: "Manifest complete; the model reported completion.",
      };
    // Manifest done but no explicit completed report: all units verified done is
    // strong evidence — accept without another round trip.
    return { action: "stop", completionState: "completed", reason: "All manifest units done." };
  }

  if (!manifestDeclared && sawMutatingWork) {
    // Durable-state work happened but the model never declared units or
    // reported — this is stalled, never success. Use the chain to establish
    // the state.
    if (budgetExhausted)
      return {
        action: "stop",
        completionState: "stalled",
        reason:
          "The model performed durable work without reporting a unit manifest or completion status.",
        nextUserText:
          "I could not confirm completion of that task from the available evidence. " +
          "Tell me if anything is still missing and I will continue, or start a fresh request.",
      };
    return {
      action: "continue",
      completionState: "stalled",
      reason: "Durable tool work without a manifest or completion report.",
      nextUserText:
        "Before ending: call report_progress with the unit manifest for this task and set status " +
        "completed if everything is done, or list the units still pending. Do not end without an " +
        "explicit completion report.",
    };
  }

  // No manifest, no mutating work: read-only question answering or a plain
  // conversational reply. Nothing durable to continue.
  return {
    action: "stop",
    completionState: "completed",
    reason: "Read-only or conversational reply.",
  };
}

/** Chat-run state read helper re-exported for the operator's convenience. */
export type { ChatRunState };
/** Budget note re-used by the caller when parking without a manifest. */
export { budgetNote as stalledBudgetNote };

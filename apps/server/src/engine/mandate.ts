/**
 * Task mandate (Phase 4, the DSH Mandate/revalidate pattern extended with the
 * spend and deadline fields DSH deliberately lacks). A long-lived task carries
 * an immutable-shape authorization object in its jsonb state: what it may
 * touch (scope = the granted prompt), how many mutating actions it may take,
 * when it expires, and its renewal rule. The executor revalidates it before
 * every mutating action and parks the task when it is exhausted or expired —
 * a human retry re-grants one fresh allowance (renewal: "human").
 */
export type TaskMandate = {
  scope: string;
  budgetActions: number;
  deadline: string | null;
  renewal: "human";
  actionsUsed: number;
  renewals: number;
  grantedAt: string;
};

/** Task-path tools that never mutate durable or external state; they do not
 * consume the action budget. Everything else (writes, sends, computer
 * commands, delegations) counts. */
export const READ_ONLY = new Set([
  "search_mail",
  "read_mail_thread",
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

export function grantMandate(
  prompt: string,
  options: { budgetActions: number; durationMs: number },
): TaskMandate {
  return {
    scope: prompt.slice(0, 2000),
    budgetActions: options.budgetActions,
    deadline: new Date(Date.now() + options.durationMs).toISOString(),
    renewal: "human",
    actionsUsed: 0,
    renewals: 0,
    grantedAt: new Date().toISOString(),
  };
}

export function countsAgainstMandate(toolName: string): boolean {
  return !READ_ONLY.has(toolName);
}

export function mandateVerdict(
  mandate: TaskMandate,
  now = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  if (mandate.deadline && Date.parse(mandate.deadline) <= now)
    return { ok: false, reason: `mandate expired at ${mandate.deadline}` };
  if (mandate.actionsUsed >= mandate.budgetActions)
    return {
      ok: false,
      reason: `mandate exhausted: ${mandate.actionsUsed}/${mandate.budgetActions} actions used`,
    };
  return { ok: true };
}

/** One fresh allowance on a human re-grant; the deadline extends by its
 * original remaining-or-elapsed duration relative to now. */
export function renewMandate(mandate: TaskMandate, durationMs: number): TaskMandate {
  return {
    ...mandate,
    actionsUsed: 0,
    renewals: mandate.renewals + 1,
    deadline: mandate.deadline ? new Date(Date.now() + durationMs).toISOString() : null,
  };
}

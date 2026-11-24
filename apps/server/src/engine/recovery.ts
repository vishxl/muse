import { createHash } from "node:crypto";
import { LostLeaseError } from "./worker.ts";

/**
 * Tool-error recovery: classify a failure, retry what is transient, remediate
 * what is a resource conflict, and hand agent-fixable failures back to the
 * model as structured errors. Fatal errors and exhausted budgets escalate.
 */
export type ErrorClass = "transient" | "resource" | "agent_fixable" | "fatal";

export interface RecoveryState {
  /** Total automatic recoveries spent on this task. */
  recoveryCount?: number;
  /** Failing call fingerprints (tool + args hash), most recent last, for loop detection. */
  recentFailures?: string[];
  /** What was tried, for the escalation summary. */
  recoveryLog?: string[];
}

/** Per-call retry policy for transient failures. */
export const TRANSIENT_MAX_RETRIES = 3;

const TRANSIENT_PATTERNS = [
  /network/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /\bsocket hang up\b/i,
  /\bfetch failed\b/i,
  /\btimeout\b|timed out/i,
  /\b5\d{2}\b/,
  /\b429\b/,
  /rate.?limit/i,
  /temporarily unavailable/i,
  /service unavailable/i,
  /bad gateway/i,
  /internal server error/i,
];

const AGENT_FIXABLE_PATTERNS = [
  /invalid|malformed|bad request|\b400\b|\b422\b/i,
  /not found|\b404\b|no such (file|command|directory)/i,
  /command not found/i,
  /non-zero exit|exit code \d|exited with/i,
  /permission denied|\b40[13]\b/i,
  /unsupported|unknown (tool|argument|field)/i,
];

const RESOURCE_PATTERNS = [
  /SESSION_LIMIT/i,
  /session limit/i,
  /too many open/i,
  /already (in use|exists)/i,
];

export function classify(message: string): ErrorClass {
  const text = String(message);
  if (RESOURCE_PATTERNS.some((p) => p.test(text))) return "resource";
  if (TRANSIENT_PATTERNS.some((p) => p.test(text))) return "transient";
  if (AGENT_FIXABLE_PATTERNS.some((p) => p.test(text))) return "agent_fixable";
  return "fatal";
}

/** Exponential backoff with jitter: base * 2^attempt, ±25%. */
export function backoffMs(attempt: number, baseMs = 400): number {
  const exponential = baseMs * 2 ** Math.max(0, attempt);
  return Math.round(exponential * (0.75 + Math.random() * 0.5));
}

export function fingerprint(tool: string, args: unknown): string {
  return createHash("sha256")
    .update(`${tool}:${JSON.stringify(args)}`)
    .digest("hex")
    .slice(0, 32);
}

export interface RecoveryContext {
  tool: string;
  args: unknown;
  error: unknown;
  state: RecoveryState;
  /** Resource remediation (e.g. close stale browser sessions); true = remediated. */
  remediate?: (message: string) => Promise<boolean>;
  /** Cap of total recoveries per task. */
  budget: number;
  delay?: (ms: number) => Promise<void>;
  /** Observation hook so the caller can log "Recovered after N retries". */
  onEvent?: (title: string, detail: string) => Promise<void> | void;
}

const HINTS: Record<ErrorClass, string> = {
  transient: "The failure looked temporary; automatic retries were exhausted.",
  resource: "A shared resource was unavailable; remediation did not free it.",
  agent_fixable:
    "Diagnose the error above and try a different approach — different arguments, a different tool, or ask for what is missing.",
  fatal: "The operation failed in a way that retries cannot fix.",
};

/** Run one operation under the recovery policy. Throws on escalation. */
export async function withRecovery<T>(run: () => Promise<T>, context: RecoveryContext): Promise<T> {
  const message = () =>
    context.error instanceof Error ? context.error.message : String(context.error ?? "Tool failed");
  const state = context.state;
  const sleep = context.delay ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      context.error = error;
      // A lost lease means another owner has the task: no local retry can
      // recover it, and any retry would re-run tools under a stale lease.
      if (error instanceof LostLeaseError) throw error;
      const klass = classify(message());
      const fp = fingerprint(context.tool, context.args);
      // Loop detection: the same failing call with the same arguments twice.
      const repeats = state.recentFailures?.filter((f) => f === fp).length ?? 0;
      if (repeats >= 1) {
        state.recentFailures = (state.recentFailures ?? []).filter((f) => f !== fp);
        throw new Error(`The same call failed repeatedly: ${message()} Stopping to avoid a loop.`);
      }
      if (klass === "fatal") throw error;
      if (klass === "agent_fixable") {
        state.recentFailures = [...(state.recentFailures ?? []), fp];
        return {
          recovered: false,
          class: klass,
          error: message(),
          hint: HINTS.agent_fixable,
        } as unknown as T;
      }
      // resource: one remediation attempt, then treat as transient retry.
      if (klass === "resource" && context.remediate) {
        const remediated = await context.remediate(message()).catch(() => false);
        if (remediated) {
          try {
            return await run();
          } catch (retryError) {
            context.error = retryError;
          }
        }
      }
      if (klass === "resource" && !TRANSIENT_PATTERNS.some((p) => p.test(message()))) {
        // Resource conflicts that remediation did not fix are the caller's to
        // see; surface a structured error instead of blind retries.
        state.recentFailures = [...(state.recentFailures ?? []), fp];
        return {
          recovered: false,
          class: klass,
          error: message(),
          hint: HINTS.resource,
        } as unknown as T;
      }
      // transient (or resource that looks transient): retry with backoff.
      if (attempt >= TRANSIENT_MAX_RETRIES || (state.recoveryCount ?? 0) >= context.budget) {
        throw new Error(
          `Recovery budget exhausted after ${state.recoveryCount ?? 0} recoveries: ${message()}`,
        );
      }
      state.recoveryCount = (state.recoveryCount ?? 0) + 1;
      state.recoveryLog = [...(state.recoveryLog ?? []), `${context.tool}: ${message()}`];
      const delayMs = backoffMs(attempt);
      await context.onEvent?.(
        `Recovered after ${attempt + 1} retr${attempt === 0 ? "y" : "ies"}`,
        `${context.tool} failed (${message()}); retrying in ${delayMs}ms ` +
          `(${state.recoveryCount}/${context.budget} recoveries used)`,
      );
      await sleep(delayMs);
    }
  }
}

import { randomUUID } from "node:crypto";
import { agentConfigured, type Config } from "../config.ts";
import type { Store } from "../db.ts";
import { backgroundFailure } from "../log.ts";
import { CHAT_LEASE_MS, type ChatRunState, claimChatRun } from "./chat-run-store.ts";

export type ChatWorkerOptions = {
  /** Scan cadence for resumable chains. */
  pollMs?: number;
  /** Background resumes one interrupted chain may consume before parking. */
  maxResumes?: number;
};

/**
 * Background continuation jobs for chat chains (the Rakazo `run.continue`
 * pattern over the chat-run record). A chain that outlives its SSE response
 * keeps running in-process; a chain the process lost mid-flight leaves a
 * `running` record whose lease has expired — this worker claims it with a CAS
 * (no double execution), bumps the resume budget, and hands it to the resume
 * callback, which re-enters the TanStack loop server-side with the thread's
 * replayed transcript. The run row is the queue: there is no broker.
 */
export class ChatWorker {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private stopping = false;
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly resume: (owner: string, threadId: string, leaseId: string) => Promise<void>,
    private readonly options: ChatWorkerOptions = {},
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      void this.tick().catch((error) => backgroundFailure("chat worker scan", error));
    }, this.options.pollMs ?? 5_000);
  }

  /** Stop claiming. In-flight resumes keep their leases and remain resumable
   * after a restart; the shutdown hard-exit bounds the process either way. */
  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    if (this.config.agentBackend !== "model" || !agentConfigured(this.config)) return;
    this.ticking = true;
    try {
      for (const { owner, value } of await this.db.scan<ChatRunState>("chat-runs")) {
        if (this.stopping) break;
        if (this.inFlight.has(`${owner}:${value.threadId}`)) continue;
        if (value.status !== "running") continue;
        if (value.leaseUntil && Date.parse(value.leaseUntil) > Date.now()) continue;
        if ((value.resumeCount ?? 0) >= (this.options.maxResumes ?? 2)) continue;
        const leaseId = randomUUID();
        const claimed = await claimChatRun(this.db, owner, value.threadId, leaseId, CHAT_LEASE_MS, {
          resumeCount: (value.resumeCount ?? 0) + 1,
        });
        if (!claimed) continue;
        this.inFlight.add(`${owner}:${value.threadId}`);
        void this.resume(owner, value.threadId, leaseId)
          .catch((error) => backgroundFailure("chat chain resume", error))
          .finally(() => this.inFlight.delete(`${owner}:${value.threadId}`));
      }
    } finally {
      this.ticking = false;
    }
  }
}

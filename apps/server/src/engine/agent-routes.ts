import { randomUUID } from "node:crypto";
import { HttpAgent } from "@ag-ui/client";
import type { AGUIEvent } from "@ag-ui/core";
import { Hono } from "hono";
import type { Observable } from "rxjs";
import { z } from "zod";
import { agentConfigured, type Config } from "../config.ts";
import type { Store } from "../db.ts";
import { AppError } from "../errors.ts";
import { NativeThreadStore } from "../threads.ts";
import { claimChatRun, initChatRun, saveChatRun } from "./chat-run-store.ts";
import { ConversationAgent } from "./conversation.ts";
import type { AgentService } from "./service.ts";

/** Bridges an Observable into an AsyncIterable so the SSE bridge can drain it. */
class ObservableQueue implements AsyncIterable<AGUIEvent> {
  private readonly buffer: AGUIEvent[] = [];
  private notify: (() => void) | undefined;
  private done = false;
  private error: unknown;

  constructor(source: Observable<AGUIEvent>) {
    source.subscribe({
      next: (event) => {
        this.buffer.push(event);
        this.notify?.();
      },
      error: (cause) => {
        this.error = cause;
        this.done = true;
        this.notify?.();
      },
      complete: () => {
        this.done = true;
        this.notify?.();
      },
    });
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AGUIEvent> {
    while (true) {
      if (this.buffer.length) {
        yield this.buffer.shift() as AGUIEvent;
        continue;
      }
      if (this.done) {
        if (this.error !== undefined) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => (this.notify = resolve));
    }
  }
}

const runInputSchema = z.object({
  threadId: z.string().min(1).max(200),
  runId: z.string().min(1).max(200).optional(),
  // The replayed history carries tool calls on assistant messages and
  // toolCallId on tool results; stripping them (zod's default with unknown
  // keys) made every follow-up turn fail with "tool messages must include a
  // non-empty string tool_call_id". Passthrough keeps the pairing intact;
  // convertInput sanitizes orphaned or empty ids before the provider call.
  messages: z
    .array(
      z
        .object({
          id: z.string(),
          role: z.string(),
          content: z.unknown().optional(),
        })
        .passthrough(),
    )
    .max(1000),
});

/** The client's wire protocol: AG-UI events encoded as `data: {json}\n\n` frames. */
function sse(events: AsyncIterable<unknown>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // SSE keepalive: a comment frame every 15 s so proxies and undici's body
      // timeout don't kill the connection during long tool executions
      // (browser actions can run for minutes without emitting an event).
      let lastActivity = Date.now();
      const keepalive = setInterval(() => {
        if (Date.now() - lastActivity > 14_000)
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            /* stream already closed */
          }
      }, 5_000);
      try {
        for await (const event of events) {
          lastActivity = Date.now();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
      } catch (error) {
        // A failed stream still needs its terminal frame so the client stops reading.
        const message = error instanceof Error ? error.message : "Run failed";
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: "RUN_ERROR", message })}\n\n`),
        );
      } finally {
        clearInterval(keepalive);
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

/** A thread name from the first user message: plain text, <= 60 chars. */
export function threadName(content: unknown): string | undefined {
  if (typeof content === "string") {
    const text = content
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[#*_~`>|-]{1,}/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return undefined;
    return text.length > 60 ? `${text.slice(0, 60).trimEnd()}…` : text;
  }
  if (Array.isArray(content)) {
    // Multimodal message: use the first attachment's filename, if any.
    const first = content.find(
      (part) => part && typeof part === "object" && "filename" in (part as object),
    ) as { filename?: string } | undefined;
    return first?.filename ? threadName(first.filename) : undefined;
  }
  return undefined;
}

/**
 * Native agent run API over the local runner and thread store (§G.3). Replaces
 * the AG-UI routes: `POST /run` streams a turn as SSE, `POST
 * /connect` replays a thread's saved event log, `POST /stop/:threadId` aborts
 * an active run. Owner scoping comes from `auth.owner`, not a client-supplied
 * userId. Run events persist to the thread store as they stream, so replay
 * works after a restart.
 */
export function nativeAgentRoutes(o: {
  service: AgentService;
  auth: { owner(authorization: string | undefined): Promise<string> };
  db: Store;
  config: Config;
}): Hono<{ Variables: { owner: string } }> {
  const app = new Hono<{ Variables: { owner: string } }>();
  const threads = new NativeThreadStore(o.db);
  // One active run per thread in this process. A second run on the same thread
  // is queued (delivered at the active chain's next link boundary); the
  // chat-run record's execution lease extends that mutual exclusion across
  // background-resumed chains and restarts.
  const activeRuns = new Map<string, { stop(): void }>();

  app.post("/run", async (c) => {
    if (!agentConfigured(o.config))
      throw new AppError(
        "Configure a model and provider API key, or a valid AG-UI endpoint, to start chat",
        503,
      );
    const owner = c.get("owner");
    const input = runInputSchema.parse(await c.req.json());
    // A message arriving while a run is active is queued, not refused: it is
    // persisted to the thread now and injected into the active chain at its
    // next link boundary (delivered like steering input; DSH wake-on-message).
    const locked = activeRuns.has(input.threadId);
    // Claim the thread's chat-run execution lease for native runs: the durable
    // mutual exclusion that also gates background resumes. A live lease held
    // elsewhere (a background-resumed chain) queues this message instead of
    // double-running the thread.
    const claimNeeded = o.config.agentBackend === "model" && !locked;
    let leaseId: string | null = null;
    if (claimNeeded)
      leaseId =
        (await claimChatRun(o.db, owner, input.threadId, randomUUID()).catch(() => null))
          ?.leaseId ?? null;
    await threads.getOrCreate({ threadId: input.threadId, owner });
    // Persist the new user message as its TEXT_MESSAGE_START/CONTENT bracket pair
    // so replay (fold) reconstructs it like any assistant message.
    const latestUser = input.messages.at(-1);
    // Name unnamed threads from their first user message — "Untitled conversation"
    // is worse than a plain truncation of what the user asked. Markdown, code
    // fences and newlines collapse; attachment-only messages name from the file.
    const thread = await threads.get(owner, input.threadId);
    if (!thread?.name && thread?.name !== "Untitled conversation") {
      const name = threadName(latestUser?.content);
      if (name) await threads.renameIfUnnamed(owner, input.threadId, name).catch(() => {});
    }
    // Steering delivery (benchmark R-autonomy): a chat message on a thread with
    // a running delegated task is delivered to that task as a human steering
    // input. The chat run still proceeds — the chat model acknowledges the user.
    if (latestUser && typeof latestUser.content === "string") {
      const bindings = (
        await o.db.list<{ threadId: string; taskId?: string }>(owner, "task-threads")
      ).filter((binding) => binding.threadId === input.threadId);
      for (const binding of bindings) {
        if (!binding.taskId) continue;
        const bound = await o.db.get<{ id: string; status: string }>(
          owner,
          "tasks",
          binding.taskId,
        );
        if (!bound || !["running", "queued", "needs_attention"].includes(bound.status)) continue;
        await o.db.put(owner, "task-inputs", {
          id: `steer-${randomUUID()}`,
          taskId: bound.id,
          from: "human",
          text: latestUser.content,
          createdAt: new Date().toISOString(),
        });
      }
    }
    if (latestUser && typeof latestUser.content === "string")
      await threads
        .append(owner, input.threadId, [
          { type: "TEXT_MESSAGE_START", messageId: latestUser.id, role: "user" },
          { type: "TEXT_MESSAGE_CONTENT", messageId: latestUser.id, delta: latestUser.content },
          { type: "TEXT_MESSAGE_END", messageId: latestUser.id },
        ] as AGUIEvent[])
        .catch(() => {});
    if (locked || (claimNeeded && !leaseId)) {
      // Queue for the active chain: injected as a user message at the next
      // link boundary, so mid-run messages reach the work instead of erroring.
      // initChatRun (not readChatRun) so the very first mid-run message on a
      // thread — before any link has settled — is queued too.
      if (latestUser && typeof latestUser.content === "string") {
        const state = await initChatRun(o.db, owner, input.threadId);
        state.pendingUserTexts = [...(state.pendingUserTexts ?? []), latestUser.content];
        await saveChatRun(o.db, owner, state);
      }
      const runId = input.runId ?? randomUUID();
      // Immediate no-op run: the client's queue settles; the active chain
      // delivers the content.
      return sse(
        (async function* () {
          yield { type: "RUN_STARTED", threadId: input.threadId, runId };
          yield { type: "RUN_FINISHED", threadId: input.threadId, runId };
        })(),
      );
    }
    const agent =
      o.config.agentBackend === "agui"
        ? new HttpAgent({
            url: o.config.agentUrl ?? "http://127.0.0.1:1/unconfigured",
            headers: o.config.agentToken ? { Authorization: `Bearer ${o.config.agentToken}` } : {},
          })
        : new ConversationAgent(o.config, o.service, owner, undefined, leaseId ?? undefined);
    const runId = input.runId ?? randomUUID();
    const controller = new AbortController();
    activeRuns.set(input.threadId, {
      stop: () =>
        agent instanceof ConversationAgent
          ? agent.abortRun()
          : // The AG-UI HTTP agent has no abort surface yet; unchanged no-op.
            controller.abort(),
    });
    const events = (async function* () {
      const collected: AGUIEvent[] = [];
      try {
        const stream = agent.run({
          threadId: input.threadId,
          runId,
          messages: input.messages as never,
          state: {},
          context: [],
          tools: [],
          forwardedProps: {},
        });
        // The ConversationAgent pipeline is an Observable; wrap it so the SSE
        // bridge can iterate it like any AsyncIterable.
        const queue = new ObservableQueue(stream as Observable<AGUIEvent>);
        for await (const event of queue) {
          collected.push(event);
          yield event;
        }
      } finally {
        activeRuns.delete(input.threadId);
        // Persist the turn's events so replay after a restart shows them. The
        // native agent persists each link itself (persistLink) — its events
        // survive a disconnect, so appending `collected` again would duplicate.
        if (collected.length && o.config.agentBackend !== "model")
          await threads.append(owner, input.threadId, collected).catch(() => {});
      }
    })();
    return sse(events);
  });

  /** Replay a thread's saved events so a reopened conversation shows its history. */
  app.post("/connect", async (c) => {
    const owner = c.get("owner");
    const { threadId } = z
      .object({ threadId: z.string().min(1).max(200) })
      .parse(await c.req.json());
    const threads = new NativeThreadStore(o.db);
    if (!(await threads.get(owner, threadId))) throw new AppError("Thread not found", 404);
    const log = await threads.log(owner, threadId);
    return sse(
      (async function* () {
        for (const event of log) yield event;
      })(),
    );
  });

  app.post("/stop/:threadId", async (c) => {
    activeRuns.get(c.req.param("threadId"))?.stop();
    return c.json({ ok: true });
  });

  return app;
}

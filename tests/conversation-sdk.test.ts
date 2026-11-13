import assert from "node:assert/strict";
import { test } from "node:test";
import { AbstractAgent } from "@ag-ui/client";
import { EventType } from "@ag-ui/core";
import { of, throwError } from "rxjs";
import { ConversationQueue } from "../apps/mobile/src/conversation-queue.ts";
import {
  ConversationTurnError,
  replayedRunError,
  runConversationTurn,
  showsRunError,
  threadLocked,
} from "../apps/mobile/src/conversation-run.ts";

/** Local stand-in for the deleted @copilotkit/core: runs an AG-UI agent and
 * reports observable failures (and RUN_ERROR events) through onError. */
class AgentRunner {
  #listeners: ((event: RunError) => void)[] = [];
  #subscriber = {
    onRunFailed: ({ error }: { error: Error }) => this.#emit({ error }),
    onRunErrorEvent: ({ event }: { event: { message?: string } }) => {
      this.#emit({ error: new Error(String(event.message)), code: replayedRunError });
    },
  };
  runAgent({ agent }: { agent: AbstractAgent }) {
    return agent.runAgent({} as never, this.#subscriber as never).catch(() => undefined);
  }
  connectAgent({ agent }: { agent: AbstractAgent }) {
    return agent.connectAgent({} as never, this.#subscriber as never).catch(() => undefined);
  }
  #emit(event: { error: unknown; code?: string }) {
    for (const listener of this.#listeners) listener({ ...event, context: { agentId: "default" } });
  }
  subscribe({ onError }: { onError: (event: RunError) => void }) {
    this.#listeners.push(onError);
    return {
      unsubscribe: () => {
        this.#listeners = this.#listeners.filter((l) => l !== onError);
      },
    };
  }
}

class AgentThreadLockedError extends Error {
  constructor(threadId: string) {
    super(`Thread ${threadId} is locked`);
    this.name = "AgentThreadLockedError";
  }
}
type RunError = { error: unknown; code?: string; context?: { agentId?: string } };

test("an emitted CopilotKit run error stops the queue even when runAgent resolves", async () => {
  let attempts = 0;
  class FailingAgent extends AbstractAgent {
    run() {
      attempts++;
      return throwError(() => new Error("Connection interrupted"));
    }
  }
  const agent = new FailingAgent({ agentId: "default" });
  const core = new AgentRunner();
  const queue = new ConversationQueue();
  queue.enqueue({ id: "first", text: "First task" });
  queue.enqueue({ id: "second", text: "Second task" });
  await assert.rejects(
    queue.flush(() =>
      runConversationTurn(
        "default",
        () => core.runAgent({ agent }),
        (onError) => core.subscribe({ onError }),
      ),
    ),
    /Connection interrupted/,
  );
  assert.equal(attempts, 1);
  assert.equal(queue.getSnapshot().paused, true);
  assert.deepEqual(
    queue.getSnapshot().pending.map((message) => message.id),
    ["second"],
  );
});

test("a failed turn saved in thread history does not block loading the conversation", async () => {
  class ReplayingAgent extends AbstractAgent {
    run() {
      return throwError(() => new Error("not used"));
    }
    connect() {
      return of(
        { type: EventType.RUN_STARTED, threadId: "thread", runId: "old-run" },
        { type: EventType.RUN_ERROR, message: "Missing Authentication header" },
      );
    }
  }
  const agent = new ReplayingAgent({ agentId: "default", threadId: "thread" });
  const core = new AgentRunner();
  const connect = (ignore?: string[]) =>
    runConversationTurn(
      "default",
      () => core.connectAgent({ agent }),
      (onError) => core.subscribe({ onError }),
      ignore,
    );
  await assert.rejects(connect(), /Missing Authentication header/);
  await connect([replayedRunError]);
});

test("a connection failure still blocks loading the conversation", async () => {
  class UnreachableAgent extends AbstractAgent {
    run() {
      return throwError(() => new Error("not used"));
    }
    connect() {
      return throwError(() => new Error("Thread service unavailable"));
    }
  }
  const agent = new UnreachableAgent({ agentId: "default", threadId: "thread" });
  const core = new AgentRunner();
  await assert.rejects(
    runConversationTurn(
      "default",
      () => core.connectAgent({ agent }),
      (onError) => core.subscribe({ onError }),
      [replayedRunError],
    ),
    /Thread service unavailable/,
  );
});

test("a turn refused because the thread is locked reports the lock code", async () => {
  class LockedAgent extends AbstractAgent {
    run() {
      return throwError(() => new AgentThreadLockedError("thread"));
    }
  }
  const agent = new LockedAgent({ agentId: "default", threadId: "thread" });
  const core = new AgentRunner();
  await assert.rejects(
    runConversationTurn(
      "default",
      () => core.runAgent({ agent }),
      (onError) => core.subscribe({ onError }),
    ),
    (error: unknown) =>
      error instanceof ConversationTurnError &&
      error.code === threadLocked &&
      error.message === "Thread thread is locked",
  );
});

test("with replayed errors ignored, a lock refusal is still the reported failure", async () => {
  const locked = new Error("Thread thread is locked");
  locked.name = "AgentThreadLockedError";
  await assert.rejects(
    runConversationTurn(
      "default",
      async () => {},
      (onError) => {
        onError({ error: new Error("Saved failure"), code: replayedRunError });
        onError({ error: locked, code: threadLocked });
        onError({ error: new Error("Run failed"), code: "agent_run_failed" });
        return { unsubscribe() {} };
      },
      [replayedRunError],
    ),
    (error: unknown) => error instanceof ConversationTurnError && error.code === threadLocked,
  );
});

test("the error banner hides replayed errors and held lock refusals, but not Retry's lock", () => {
  const replayed = { error: new Error("Saved failure"), code: replayedRunError };
  const locked = { error: new Error("Thread thread is locked"), code: threadLocked };
  const idle = { replaying: false, queuedTurn: false };
  assert.equal(showsRunError(replayed, { ...idle, replaying: true }), false);
  assert.equal(showsRunError(replayed, idle), true);
  assert.equal(showsRunError(locked, { ...idle, queuedTurn: true }), false);
  assert.equal(showsRunError(locked, idle), true, "Retry is not a queued turn, so its lock shows");
  assert.equal(
    showsRunError({ error: new Error("Network down") }, { ...idle, queuedTurn: true }),
    true,
  );
});

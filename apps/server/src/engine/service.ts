import { createHash, randomUUID } from "node:crypto";
import { EventType } from "@ag-ui/core";
import { z } from "zod";
import {
  type AgentArtifact,
  type AgentIdentity,
  type AgentMemory,
  type AgentNotification,
  type AgentRecord,
  type AgentTask,
  type AgentWorkspace,
  createTaskSchema,
  type Evidence,
  type Goal,
  goalInputSchema,
  type Idea,
  type Monitor,
  monitorInputSchema,
  type Routine,
  type RunEvent,
  type SkillCandidate,
} from "../../../../packages/domain/src/agent.ts";
import type {
  ActionProposal,
  Artifact,
  BrowserSession,
  Mail,
  ProposalInput,
} from "../../../../packages/domain/src/index.ts";
import type { ActionService } from "../actions.ts";
import type { BrowserService } from "../browser.ts";
import { ComputerService } from "../computer.ts";
import type { Config } from "../config.ts";
import type { Store } from "../db.ts";
import { AppError } from "../errors.ts";
import type { Files } from "../files.ts";
import { backgroundFailure } from "../log.ts";
import { SearchService } from "../search.ts";
import { captureSkillCandidate, qualifiesForCapture } from "../skills.ts";
import { foldEvents, NativeThreadStore } from "../threads.ts";
import type { WorkspaceService } from "../workspace.ts";
import { CHAT_LEASE_MS, claimChatRun, readChatRun, saveChatRunFenced } from "./chat-run-store.ts";
import { ChatWorker } from "./chat-worker.ts";
import { ConversationAgent } from "./conversation.ts";
import { analyzeSpending } from "./finance.ts";
import { renewMandate, type TaskMandate } from "./mandate.ts";
import { executeModelTask, taskAnswers } from "./model.ts";
import {
  countPageDiff,
  describePageDiff,
  diffPage,
  pageLines,
  withoutRelativeTimes,
} from "./page-diff.ts";
import { oneShot } from "./tanstack-agent.ts";
import {
  recordEval,
  type SourceEvent,
  sourceEvents,
  unevaluatedEvents,
  type Watch,
} from "./watch.ts";
import { LostLeaseError, type TaskContext, TaskWorker } from "./worker.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** A change watch's last saved page: its hash, relative-time-free fingerprint and lines. */
type MonitorPage = { id: string; hash?: string; timelessHash?: string; lines: string[] };
const date = () => new Date().toISOString();
const terminal = new Set(["succeeded", "failed", "cancelled"]);
/** Parked tasks: nothing is executing, but the user can still act (retry/continue). */
const parked = new Set(["needs_attention", "waiting_input"]);
export class AgentService {
  readonly worker: TaskWorker;
  readonly chatWorker: ChatWorker;
  readonly search: SearchService;
  private maintenance?: ReturnType<typeof setInterval>;
  private refreshing = false;
  constructor(
    readonly db: Store,
    readonly config: Config,
    readonly workspace: WorkspaceService,
    readonly files: Files,
    readonly actions: ActionService,
    readonly browser: BrowserService,
    readonly computer: ComputerService = new ComputerService(db, config),
  ) {
    this.search = new SearchService(db);
    this.worker = new TaskWorker(db, (owner, task, context) => this.execute(owner, task, context), {
      settled: (owner, task) => this.publishOutcome(owner, task),
      maxParallel: config.agentMaxParallel ?? 3,
    });
    this.chatWorker = new ChatWorker(db, config, (owner, threadId, leaseId) =>
      this.resumeChat(owner, threadId, leaseId),
    );
  }
  start() {
    this.worker.start();
    if (this.config.chatWorkerEnabled !== false) this.chatWorker.start();
    // Maintenance is independent of the HTTP response and reconciles durable records.
    void this.maintain().catch((error) => backgroundFailure("initial maintenance", error));
    this.maintenance = setInterval(() => {
      void this.maintain().catch((error) => backgroundFailure("maintenance", error));
    }, 60000);
  }
  async stop() {
    if (this.maintenance) clearInterval(this.maintenance);
    this.maintenance = undefined;
    this.chatWorker.stop();
    await this.worker.stop();
    while (this.refreshing) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  /**
   * The human finished (or skipped) a requested browser takeover (Phase 2):
   * capture the page state from the takeover session, stamp the one-shot
   * resume note, claim the lease and hand the run back to the chain from that
   * point (the Rakazo finalizeComputerControlRelease pattern).
   */
  async releaseChatTakeover(owner: string, threadId: string, reason: string): Promise<void> {
    const state = await readChatRun(this.db, owner, threadId);
    if (state?.status !== "waiting_takeover" || !state.takeover)
      throw new AppError("No takeover is waiting on this thread", 409);
    let pageText = "";
    try {
      pageText = (await this.browser.read(owner, state.takeover.sessionId)).text.slice(0, 4000);
    } catch (error) {
      pageText = `Page capture failed: ${error instanceof Error ? error.message : "unknown"}`;
    }
    const leaseId = randomUUID();
    // A newer turn may already be running; then the wait is simply over.
    const claimed = await claimChatRun(this.db, owner, threadId, leaseId, CHAT_LEASE_MS);
    if (!claimed) return;
    await saveChatRunFenced(
      this.db,
      owner,
      {
        ...claimed,
        status: "running",
        takeoverResume: { reason, pageText },
        takeover: null,
      },
      leaseId,
    );
    void this.resumeChat(owner, threadId, leaseId).catch((error) =>
      backgroundFailure("chat takeover resume", error),
    );
  }

  /**
   * Resume an interrupted chat chain as a background job (Phase 1): replay the
   * thread transcript, nudge with the same synthetic "continue" the chain's own
   * links use, and re-enter the TanStack loop server-side. The agent persists
   * each link's events itself, so no SSE response is needed.
   */
  private async resumeChat(owner: string, threadId: string, leaseId: string): Promise<void> {
    const threads = new NativeThreadStore(this.db);
    const history = foldEvents(await threads.log(owner, threadId));
    const id = `resume-${randomUUID()}`;
    await threads
      .append(owner, threadId, [
        { type: EventType.TEXT_MESSAGE_START, messageId: id, role: "user" },
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId: id, delta: "continue" },
        { type: EventType.TEXT_MESSAGE_END, messageId: id },
      ] as never)
      .catch(() => {});
    history.push({ id, role: "user", content: "continue" });
    const agent = new ConversationAgent(this.config, this, owner, undefined, leaseId);
    await new Promise<void>((resolve) => {
      agent
        .run({
          threadId,
          runId: randomUUID(),
          messages: history as never,
          state: {},
          context: [],
          tools: [],
          forwardedProps: {},
        })
        .subscribe({ error: () => resolve(), complete: () => resolve() });
    });
  }
  private async maintain() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      // Recover publications if the process exited after committing an outcome.
      for (const { owner, value } of await this.db.scan<AgentTask>("tasks"))
        await this.publishOutcome(owner, value);
      for (const { owner, value } of await this.db.scan<Monitor>("monitors"))
        await this.activateMonitor(owner, value);
      // Observe-mode pipeline (Phase 3): collect the source events that
      // arrived, then evaluate every active watch against them. observe (the
      // default) only notifies; auto spawns the watch's task. Nothing here
      // runs on a bare schedule — a watch acts only on matched events.
      const eventBatches = new Map<string, Promise<SourceEvent[]>>();
      const eventsFor = (owner: string) => {
        if (!eventBatches.has(owner))
          eventBatches.set(owner, sourceEvents(this.db, owner, this.computer));
        return eventBatches.get(owner) as Promise<SourceEvent[]>;
      };
      for (const { owner, value } of await this.db.scan<Watch>("watches")) {
        if (value.status !== "active") continue;
        try {
          const events = await eventsFor(owner);
          const fresh = await unevaluatedEvents(this.db, owner, value, events);
          for (const event of fresh) {
            await recordEval(this.db, owner, value, event);
            if (value.mode === "auto") {
              await this.createTask(
                owner,
                {
                  kind: "agent",
                  title: value.title,
                  prompt:
                    `${value.prompt}\n\nTriggering event (${event.source}): ` +
                    `${event.summary} — ${event.detail.slice(0, 500)}`,
                },
                `watch:${value.id}:${event.id}`,
                true,
              );
            } else {
              await this.notify(
                owner,
                `Watch would act: ${value.title}`,
                `${event.summary} — ${event.detail.slice(0, 300)}`,
                undefined,
                `watch:${value.id}:${event.id}`,
              );
            }
          }
        } catch (error) {
          backgroundFailure("watch evaluation", error);
        }
      }
      for (const { owner, value } of await this.db.scan<Idea>("ideas"))
        if (
          value.status === "accepted" &&
          value.taskId &&
          !(await this.db.get(owner, "tasks", value.taskId))
        )
          await this.decideIdea(owner, value.id, "accept").catch(async (error) => {
            backgroundFailure("recover accepted idea", error);
            await this.notify(
              owner,
              "Accepted idea needs attention",
              "Open the idea again after making room for another task.",
              undefined,
              `idea-recovery:${value.id}`,
            );
          });
      for (const { owner, value } of await this.db.scan<{ id: string; lastIdeasAt?: string }>(
        "agent-settings",
      )) {
        if (value.id !== "identity") continue;
        if (!value.lastIdeasAt || Date.now() - Date.parse(value.lastIdeasAt) > 15 * 60000)
          await this.refreshIdeas(owner).catch(async () => {
            await this.notify(
              owner,
              "Source refresh needs attention",
              "Reconnect the source or refresh Ideas to see the error.",
              undefined,
              `source-error:${Math.floor(Date.now() / 3600000)}`,
            );
          });
      }
    } finally {
      this.refreshing = false;
    }
  }
  async ensure(owner: string) {
    await this.db.insertIfAbsent(owner, "agent-settings", {
      id: "identity",
      name: "OpenMuse",
      tone: "warm",
    });
  }
  async snapshot(owner: string): Promise<AgentWorkspace> {
    await this.ensure(owner);
    const [
      tasks,
      goals,
      monitors,
      watches,
      ideas,
      memories,
      artifacts,
      notifications,
      identity,
      agents,
      skillCandidates,
    ] = await Promise.all([
      this.db.list<AgentTask>(owner, "tasks"),
      this.db.list<Goal>(owner, "goals"),
      this.db.list<Monitor>(owner, "monitors"),
      this.db.list<Watch>(owner, "watches"),
      this.db.list<Idea>(owner, "ideas"),
      this.db.list<AgentMemory>(owner, "memories"),
      this.db.list<AgentArtifact>(owner, "agent-artifacts"),
      this.db.list<AgentNotification>(owner, "notifications"),
      this.db.get<AgentIdentity>(owner, "agent-settings", "identity"),
      this.db.list<AgentRecord>(owner, "agents"),
      this.db.list<SkillCandidate>(owner, "skill-candidates"),
    ]);
    const heartbeat = await this.db.get<{ lastTickAt: string }>("system", "worker-status", "tasks");
    return {
      tasks,
      goals,
      monitors,
      watches,
      ideas,
      memories,
      artifacts,
      notifications,
      identity: identity ?? { name: "OpenMuse", tone: "warm" },
      agents,
      skillCandidates: skillCandidates.filter((c) => c.status === "pending").slice(0, 20),
      worker: {
        running:
          this.worker.running ||
          Boolean(heartbeat && Date.now() - Date.parse(heartbeat.lastTickAt) < 15000),
        lastTickAt: heartbeat?.lastTickAt ?? this.worker.lastTickAt,
      },
    };
  }
  async getTask(owner: string, id: string) {
    const task = await this.db.get<AgentTask>(owner, "tasks", id);
    if (!task) throw new AppError("Task not found", 404);
    return task;
  }
  async detail(owner: string, id: string) {
    const task = await this.getTask(owner, id);
    // Scoped by the ids the task already names, so a long-lived workspace does not read
    // every file, browser, event and artifact it has ever stored to show one task.
    const browserIds = [task.state.browserId, task.state.sessionId].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const [files, browsers, events, artifacts] = await Promise.all([
      this.db.listByIds<Artifact>(owner, "files", task.artifactIds ?? []),
      this.db.listByIds<BrowserSession>(owner, "browsers", browserIds),
      this.db.listByTaskId<RunEvent>(owner, "run-events", id),
      this.db.listByTaskId<AgentArtifact>(owner, "agent-artifacts", id),
    ]);
    return {
      task,
      files: files.map((file) => this.files.signed(owner, file)),
      browsers: browsers.map((browser) => this.browser.decorate(owner, browser)),
      events: events.sort((a, b) => a.date.localeCompare(b.date)),
      artifacts,
    };
  }
  async createTask(owner: string, raw: unknown, idempotencyKey?: string, held = false) {
    const input = createTaskSchema.parse(raw);
    const id = idempotencyKey ? hash(`task:${idempotencyKey}`) : randomUUID();
    const existing = await this.db.get<AgentTask>(owner, "tasks", id);
    if (existing) return existing;
    if (input.milestoneId && !input.goalId) throw new AppError("A milestone requires a goal", 422);
    const goal = input.goalId ? await this.db.get<Goal>(owner, "goals", input.goalId) : null;
    if (input.goalId && !goal) throw new AppError("Goal not found", 404);
    if (input.milestoneId && !goal?.milestones.some((m) => m.id === input.milestoneId))
      throw new AppError("Milestone not found in this goal", 404);
    if (
      (await this.db.list<AgentTask>(owner, "tasks")).filter((t) => !terminal.has(t.status))
        .length >= 100
    )
      throw new AppError("Finish or cancel some tasks before adding more", 409);
    const titles =
      input.kind === "document"
        ? [
            "Find the source document",
            "Fill a new copy",
            "Prepare a reply",
            "Wait for your decision",
            "Record the outcome",
          ]
        : input.kind === "monitor"
          ? ["Check the source", "Compare with the last observation", "Report a meaningful change"]
          : input.kind === "finance"
            ? ["Validate transactions", "Calculate the summary", "Save your tracker"]
            : ["Understand the outcome", "Plan the work", "Use connected tools", "Return a result"];
    const task: AgentTask = {
      id,
      title: input.title ?? input.prompt.slice(0, 90),
      prompt: input.prompt,
      kind: input.kind,
      goalId: input.goalId,
      milestoneId: input.milestoneId,
      status: held || goal?.status === "paused" ? "paused" : "queued",
      plan: titles.map((title, i) => ({ id: String(i), title, status: "pending" })),
      evidence: [],
      input: input.input,
      state: {
        connectionId: (await this.workspace.sourceConnectionId(owner)) ?? null,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(held && input.kind === "monitor" ? { initializingMonitor: true } : {}),
      },
      createdAt: date(),
      updatedAt: date(),
      attempts: 0,
      leaseId: null,
      leaseUntil: null,
      artifactIds: [],
    };
    await this.ensure(owner);
    await this.db.insertIfAbsent(owner, "tasks", task);
    return (await this.db.get<AgentTask>(owner, "tasks", id)) ?? task;
  }
  async control(
    owner: string,
    id: string,
    action: "pause" | "resume" | "cancel" | "retry" | "complete",
  ) {
    const task = await this.getTask(owner, id);
    if (action === "cancel" && task.status === "succeeded")
      throw new AppError("This task is already complete", 409);
    if (action === "complete" && !parked.has(task.status) && task.status !== "failed")
      throw new AppError("Only a parked or failed task can be marked done", 409);
    if (action === "retry" && !terminal.has(task.status) && !parked.has(task.status))
      throw new AppError("Only failed or parked tasks can be retried", 409);
    if (action === "resume" && task.status !== "paused")
      throw new AppError("Only paused tasks can be resumed", 409);
    if (action === "pause" && (terminal.has(task.status) || task.status === "paused")) return task;
    if (task.kind === "monitor" && action === "resume") {
      // Both UI entry points must activate the monitor before a worker can claim its task.
      await this.controlMonitor(owner, String(task.input.monitorId), "resume");
      const resumed = await this.getTask(owner, id);
      await this.db.put(owner, "run-events", {
        id: randomUUID(),
        taskId: id,
        kind: "status",
        date: date(),
        title: `Task ${resumed.status}`,
        detail: "Changed by you",
      });
      return resumed;
    }
    const status =
      action === "cancel"
        ? "cancelled"
        : action === "complete"
          ? "succeeded"
          : action === "pause"
            ? "paused"
            : task.actionId
              ? "waiting_approval"
              : "queued";
    if (action === "retry" && task.actionId) {
      const a = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (a && a.status !== "succeeded")
        throw new AppError(
          "Check the reviewed action before retrying; its outcome may be uncertain. Start a new task when reconciled.",
          409,
        );
    }
    const updated = await this.db.compareAndSwap<AgentTask>(
      owner,
      "tasks",
      id,
      { status: task.status, leaseId: task.leaseId ?? null },
      {
        status,
        leaseId: null,
        leaseUntil: null,
        error: null,
        updatedAt: date(),
        result:
          action === "cancel"
            ? "Stopped by you."
            : action === "complete"
              ? "Marked done by you." +
                (task.attention?.summary ? ` Agent's last update: ${task.attention.summary}` : "")
              : action === "pause"
                ? "Paused. Resume when you're ready."
                : "",
        // Marking done clears the parked reason so the UI shows a clean success.
        ...(action === "complete" ? { attention: null } : {}),
        // Mandate renewal (Phase 4): a human retry of a mandate-parked task
        // re-grants one fresh allowance and extends the deadline — the only
        // renewal rule a mandate carries.
        ...(action === "retry" && task.attention?.reason === "mandate" && task.state.mandate
          ? {
              state: {
                ...task.state,
                mandate: renewMandate(
                  task.state.mandate as TaskMandate,
                  (this.config.taskMandateDays ?? 7) * 86_400_000,
                ),
              },
            }
          : {}),
      },
    );
    if (!updated) throw new AppError("Task changed; refresh and try again", 409);
    this.worker.abort(id);
    // Pause/cancel of a parent cascades to its delegated sub-agents.
    if (action === "cancel" || action === "pause")
      for (const child of await this.subtasksOf(owner, id))
        await this.control(owner, child.id, action).catch(() => {});
    if (task.kind === "monitor")
      await this.db.compareAndSwap(
        owner,
        "monitors",
        String(task.input.monitorId),
        {},
        {
          status: action === "cancel" ? "stopped" : action === "pause" ? "paused" : "active",
          nextCheckAt: date(),
          // Clearing the error fences out a failure reconcile that read the task before this.
          ...(action === "resume" || action === "retry" ? { error: null } : {}),
        },
      );
    if (action === "cancel" && task.actionId) {
      const proposal = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (proposal?.status === "awaiting_review")
        await this.actions.decide(owner, proposal.id, proposal.hash, "deny");
    }
    await this.db.put(owner, "run-events", {
      id: randomUUID(),
      taskId: id,
      kind: "status",
      date: date(),
      title: `Task ${status}`,
      detail: "Changed by you",
    });
    return updated;
  }
  async answer(
    owner: string,
    id: string,
    answer: string,
    fields?: Record<string, string | boolean>,
  ) {
    const task = await this.getTask(owner, id);
    if (task.status !== "waiting_input")
      throw new AppError("This task is not waiting for input", 409);
    // Each run starts fresh, so keep every reply with its question, not just the latest.
    const { answer: _latest, ...state } = task.state;
    const answers = [
      ...taskAnswers(task.state),
      { ...(task.question ? { question: task.question } : {}), answer },
    ];
    const next = await this.db.compareAndSwap<AgentTask>(
      owner,
      "tasks",
      id,
      { status: "waiting_input" },
      {
        status: "queued",
        question: null,
        input: { ...task.input, ...(fields ? { fields } : {}) },
        state: { ...state, answers },
        updatedAt: date(),
      },
    );
    if (!next) throw new AppError("Task changed; refresh and try again", 409);
    return next;
  }
  async createGoal(owner: string, raw: unknown, id?: string) {
    const input = goalInputSchema.parse(raw);
    const goal: Goal = {
      id: id ?? randomUUID(),
      title: input.title,
      description: input.description,
      category: input.category,
      status: "active",
      milestones: input.milestones.map((title) => ({ id: randomUUID(), title, done: false })),
      createdAt: date(),
    };
    await this.db.insertIfAbsent(owner, "goals", goal);
    return (await this.db.get<Goal>(owner, "goals", goal.id)) ?? goal;
  }
  async updateGoal(
    owner: string,
    id: string,
    patch: { status?: Goal["status"]; milestones?: Goal["milestones"] },
  ) {
    const saved = await this.db.compareAndSwap<Goal>(owner, "goals", id, {}, patch);
    if (!saved) throw new AppError("Goal not found", 404);
    if (patch.status === "paused")
      for (const task of await this.db.listByGoalId<AgentTask>(owner, "tasks", id))
        if (!terminal.has(task.status) && task.status !== "paused")
          await this.control(owner, task.id, "pause");
    return saved;
  }
  async setMilestoneDone(owner: string, goalId: string, milestoneId: string, done: boolean) {
    const saved = await this.db.setMilestoneDone<Goal>(owner, goalId, milestoneId, done);
    if (!saved) throw new AppError("Goal or milestone not found", 404);
    return saved;
  }
  /** A watch fires only when a source event matches its criteria (Phase 3):
   * observe (default) notifies what it would do; auto spawns the task. */
  async createWatch(owner: string, raw: unknown) {
    const input = z
      .object({
        title: z.string().trim().min(1).max(160),
        source: z.enum(["mail", "computer-files"]),
        from: z.string().trim().max(200).optional(),
        keywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
        prompt: z.string().trim().min(1).max(12000),
        mode: z.enum(["observe", "auto"]).default("observe"),
      })
      .parse(raw);
    if (!input.from && !input.keywords?.length)
      throw new AppError("Give the watch at least one sender or keyword", 422);
    const watch: Watch = {
      id: randomUUID(),
      title: input.title,
      source: input.source,
      ...(input.from ? { from: input.from } : {}),
      ...(input.keywords?.length ? { keywords: input.keywords } : {}),
      prompt: input.prompt,
      mode: input.mode,
      status: "active",
      createdAt: date(),
    };
    await this.db.insertIfAbsent(owner, "watches", watch);
    return watch;
  }
  async listWatches(owner: string) {
    return this.db.list<Watch>(owner, "watches");
  }
  async controlWatch(owner: string, id: string, action: "pause" | "resume") {
    const watch = await this.db.get<Watch>(owner, "watches", id);
    if (!watch) throw new AppError("Watch not found", 404);
    const saved = await this.db.compareAndSwap<Watch>(
      owner,
      "watches",
      id,
      { status: watch.status },
      { status: action === "pause" ? "paused" : "active" },
    );
    if (!saved) throw new AppError("The watch was changed concurrently; retry", 409);
    return saved;
  }
  /** A routine runs one delegated task on a schedule, forever, until paused. */
  async createRoutine(
    owner: string,
    raw: { title: string; prompt: string; intervalMinutes: number },
    idempotencyKey?: string,
  ) {
    const input = z
      .object({
        title: z.string().trim().min(1).max(160),
        prompt: z.string().trim().min(1).max(12000),
        intervalMinutes: z
          .number()
          .int()
          .min(5)
          .max(60 * 24 * 30),
      })
      .parse(raw);
    const id = idempotencyKey ? hash(`routine:${idempotencyKey}`) : randomUUID();
    const existing = await this.db.get<Routine>(owner, "routines", id);
    if (existing) return existing;
    const task = await this.createTask(
      owner,
      {
        kind: "agent",
        title: input.title,
        prompt: input.prompt,
        input: { routineId: id },
      },
      `routine-task:${id}`,
      true,
    );
    const routine: Routine = {
      id,
      taskId: task.id,
      title: input.title,
      prompt: input.prompt,
      intervalMinutes: input.intervalMinutes,
      status: "active",
      nextRunAt: date(),
      createdAt: date(),
    };
    await this.db.insertIfAbsent(owner, "routines", routine);
    // Un-hold the task now that the routine record exists.
    await this.control(owner, task.id, "resume").catch(() => {});
    return routine;
  }
  /** Edit prompt/interval, or pause/resume. A paused routine stops rescheduling. */
  async updateRoutine(
    owner: string,
    id: string,
    patch: { prompt?: string; intervalMinutes?: number; status?: "active" | "paused" },
  ) {
    const routine = await this.db.get<Routine>(owner, "routines", id);
    if (!routine) throw new AppError("Routine not found", 404);
    const next: Routine = {
      ...routine,
      ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      ...(patch.intervalMinutes !== undefined
        ? { intervalMinutes: Math.max(5, patch.intervalMinutes) }
        : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      nextRunAt: patch.status === "active" ? date() : routine.nextRunAt,
    };
    await this.db.put(owner, "routines", next);
    const task = await this.getTask(owner, routine.taskId);
    if (patch.status === "paused" && !terminal.has(task.status) && task.status !== "paused")
      await this.control(owner, routine.taskId, "pause").catch(() => {});
    if (patch.status === "active" && task.status === "paused")
      await this.control(owner, routine.taskId, "resume").catch(() => {});
    // Prompt edits reach the next run through the routine record, not the task.
    if (patch.prompt !== undefined)
      await this.db.compareAndSwap(owner, "tasks", routine.taskId, {}, { prompt: patch.prompt });
    return next;
  }
  /** Stop a routine and cancel its task; past runs stay inspectable. */
  async deleteRoutine(owner: string, id: string) {
    const routine = await this.db.get<Routine>(owner, "routines", id);
    if (!routine) throw new AppError("Routine not found", 404);
    await this.db.remove(owner, "routines", id);
    await this.control(owner, routine.taskId, "cancel").catch(() => {});
    return { stopped: true };
  }
  async listRoutines(owner: string) {
    return this.db.list<Routine>(owner, "routines");
  }
  async createMonitor(owner: string, raw: unknown, idempotencyKey?: string) {
    const input = monitorInputSchema.parse(raw);
    const url = new URL(input.url);
    if (url.protocol === "sample:" && this.config.mode !== "sample")
      throw new AppError("Sample sources are unavailable in live workspaces", 422);
    if (!["https:", "http:", "sample:"].includes(url.protocol) || url.username || url.password)
      throw new AppError("Use a public HTTP(S) page", 422);
    if (url.protocol === "sample:" && input.url !== "sample://availability")
      throw new AppError("Unknown sample source", 422);
    const id = idempotencyKey ? hash(`monitor:${idempotencyKey}`) : randomUUID();
    const existing = await this.db.get<Monitor>(owner, "monitors", id);
    if (existing) {
      await this.activateMonitor(owner, existing);
      return existing;
    }
    const task = await this.createTask(
      owner,
      {
        kind: "monitor",
        title: input.title,
        prompt: `Watch ${input.url} for ${input.condition}${input.value ? `: ${input.value}` : ""}`,
        input: { monitorId: id },
      },
      `monitor:${id}`,
      true,
    );
    const monitor: Monitor = {
      id,
      taskId: task.id,
      ...input,
      status: "active",
      nextCheckAt: date(),
      checks: 0,
    };
    await this.db.insertIfAbsent(owner, "monitors", monitor);
    await this.activateMonitor(owner, monitor);
    return monitor;
  }
  private async activateMonitor(owner: string, monitor: Monitor) {
    if (monitor.status !== "active") return null;
    const task = await this.getTask(owner, monitor.taskId);
    if (task.status !== "paused") return null;
    if (task.state.resumingMonitor)
      return this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        { status: "paused", state: { resumingMonitor: true } },
        {
          status: "queued",
          nextRunAt: date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
          state: { ...task.state, resumingMonitor: false, failures: 0, notice: null },
        },
      );
    if (!task.state.initializingMonitor) return null;
    return this.db.compareAndSwap(
      owner,
      "tasks",
      task.id,
      { status: "paused", attempts: 0, state: { initializingMonitor: true } },
      {
        status: "queued",
        state: { ...task.state, initializingMonitor: false },
      },
    );
  }
  async controlMonitor(owner: string, id: string, action: "pause" | "resume" | "stop" | "check") {
    const monitor = await this.db.get<Monitor>(owner, "monitors", id);
    if (!monitor) throw new AppError("Monitor not found", 404);
    if (monitor.status === "stopped" && action !== "stop")
      throw new AppError("Create a new watch to restart this stopped monitor", 409);
    if (action === "pause" || action === "stop") {
      const status = action === "pause" ? "paused" : "stopped";
      const saved = await this.db.compareAndSwap<Monitor>(
        owner,
        "monitors",
        id,
        {},
        { status, nextCheckAt: date() },
      );
      const task = await this.getTask(owner, monitor.taskId);
      await this.control(owner, task.id, action === "pause" ? "pause" : "cancel");
      return saved ?? monitor;
    }
    let monitorStatus = monitor.status;
    for (let attempt = 0; attempt < 2; attempt++) {
      const task = await this.getTask(owner, monitor.taskId);
      if (task.status === "cancelled") break;
      if (task.status === "paused") {
        // Mark the paused task before activating the monitor so no worker can claim it in between.
        const marked = await this.db.compareAndSwap(
          owner,
          "tasks",
          task.id,
          { status: "paused", leaseId: task.leaseId ?? null },
          { state: { ...task.state, resumingMonitor: true } },
        );
        if (!marked) break;
        const activated = await this.db.compareAndSwap<Monitor>(
          owner,
          "monitors",
          id,
          { status: monitor.status },
          { status: "active", nextCheckAt: date(), error: null },
        );
        const saved = activated ?? (await this.db.get<Monitor>(owner, "monitors", id));
        if (saved?.status === "active" && (await this.activateMonitor(owner, saved))) return saved;
        const unmarked = await this.db.compareAndSwap(
          owner,
          "tasks",
          task.id,
          { status: "paused", state: { resumingMonitor: true } },
          { state: { ...task.state, resumingMonitor: false } },
        );
        // Another request or maintenance may have finished this resume first.
        if (!unmarked && saved?.status === "active") {
          const latest = await this.getTask(owner, task.id);
          if (["queued", "running", "scheduled"].includes(latest.status)) return saved;
        }
        if (activated)
          await this.db.compareAndSwap(
            owner,
            "monitors",
            id,
            { status: "active" },
            { status: monitor.status, error: monitor.error ?? null },
          );
        break;
      }
      // Only activate the monitor we read, so a concurrent stop is never undone.
      const saved = await this.db.compareAndSwap<Monitor>(
        owner,
        "monitors",
        id,
        { status: monitorStatus },
        { status: "active", nextCheckAt: date() },
      );
      if (!saved) break;
      monitorStatus = "active";
      this.worker.abort(task.id);
      const queued = await this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        // updatedAt fences out a whole run finishing in between, which would move the baseline.
        { status: task.status, leaseId: task.leaseId ?? null, updatedAt: task.updatedAt },
        {
          status: "queued",
          nextRunAt: date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
          state: { ...task.state, failures: 0, notice: null },
        },
      );
      if (queued) return saved;
    }
    throw new AppError("The watch changed while updating. Try again.", 409);
  }
  async refreshIdeas(owner: string) {
    const w = await this.workspace.snapshot(owner);
    const sentIds = new Set(
      w.mail.filter((mail) => /^Sent\b/i.test(mail.label)).map((mail) => mail.id),
    );
    const completedSources = new Set(
      (await this.db.listByStatus<AgentTask>(owner, "tasks", "succeeded"))
        .filter((task) => typeof task.input.messageId === "string")
        .map((task) => `${task.kind}:${task.input.messageId}`),
    );
    const obsolete = (kind: AgentTask["kind"], messageId: unknown) =>
      typeof messageId === "string" &&
      (sentIds.has(messageId) || completedSources.has(`${kind}:${messageId}`));
    // Retire earlier suggestions as well as preventing new duplicates. A concurrent
    // acceptance wins its own compare-and-swap and is never overwritten here.
    for (const idea of await this.db.listByStatus<Idea>(owner, "ideas", "new"))
      if (obsolete(idea.kind, idea.input.messageId))
        await this.db.compareAndSwap(
          owner,
          "ideas",
          idea.id,
          { status: "new" },
          { status: "dismissed" },
        );
    for (const mail of w.mail
      .filter(
        (m) =>
          !obsolete("document", m.id) &&
          m.attachments.length &&
          /form|permission|complete|fill|sign/i.test(`${m.subject} ${m.body}`),
      )
      .slice(0, 5)) {
      const id = hash(`document:${mail.id}:${mail.body}`);
      const idea: Idea = {
        id,
        title: `I can help with ${mail.subject}`,
        reason: `${mail.sender} sent a document that may need your attention. I can prepare it and a reply for your review.`,
        evidence: [this.mailEvidence(mail)],
        prompt: `Help complete the PDF from “${mail.subject}” and prepare a reply for review.`,
        kind: "document",
        input: { messageId: mail.id },
        status: "new",
        createdAt: date(),
      };
      await this.db.insertIfAbsent(owner, "ideas", idea);
    }
    for (const mail of w.mail
      .filter(
        (m) =>
          !obsolete("agent", m.id) &&
          /coffee|meet|available|schedule/i.test(`${m.subject} ${m.body}`),
      )
      .slice(0, 5)) {
      await this.db.insertIfAbsent(owner, "ideas", {
        id: hash(`coordination:${mail.id}`),
        title: `I can help coordinate ${mail.subject}`,
        reason: `${mail.sender} mentioned getting together. I can check your calendar and prepare a response for review.`,
        evidence: [this.mailEvidence(mail)],
        prompt: `Review the email “${mail.subject}”, check my calendar, and propose a next step. Ask me about missing preferences before preparing a reply.`,
        kind: "agent",
        input: { messageId: mail.id },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }
    for (const goal of await this.db.listByStatus<Goal>(owner, "goals", "active"))
      if (!goal.milestones.length) {
        const id = hash(`goal:${goal.id}:${goal.description}`);
        await this.db.insertIfAbsent(owner, "ideas", {
          id,
          title: `Let's make a plan for ${goal.title}`,
          reason: "This goal has no milestones yet. A concrete plan will give it a next step.",
          evidence: [{ id: goal.id, kind: "user", title: goal.title, excerpt: goal.description }],
          prompt: `Create an actionable plan for ${goal.title}. ${goal.description}`,
          kind: "plan",
          input: { goalId: goal.id },
          status: "new",
          createdAt: date(),
        } satisfies Idea);
      }
    await this.ensure(owner);
    await this.db.compareAndSwap(owner, "agent-settings", "identity", {}, { lastIdeasAt: date() });
    return this.db.list<Idea>(owner, "ideas");
  }
  async decideIdea(owner: string, id: string, action: "accept" | "dismiss", prompt?: string) {
    let idea = await this.db.get<Idea>(owner, "ideas", id);
    if (!idea) throw new AppError("Idea not found", 404);
    if (idea.status === "dismissed" || (idea.status === "accepted" && action === "dismiss"))
      return idea;
    if (action === "dismiss")
      return this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        id,
        { status: "new" },
        { status: "dismissed" },
      );
    if (idea.status === "new") {
      // A task already working on (or done with) the same email is opened instead of copied.
      const { kind, input } = idea;
      const handling =
        typeof input.messageId === "string"
          ? (await this.db.list<AgentTask>(owner, "tasks")).find(
              (task) =>
                task.kind === kind &&
                task.input.messageId === input.messageId &&
                task.status !== "failed" &&
                task.status !== "cancelled",
            )
          : undefined;
      if (handling)
        return (
          (await this.db.compareAndSwap<Idea>(
            owner,
            "ideas",
            id,
            { status: "new" },
            { status: "accepted", taskId: handling.id },
          )) ?? this.db.get<Idea>(owner, "ideas", id)
        );
      const claimed = await this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        id,
        { status: "new" },
        {
          status: "accepted",
          taskId: hash(`task:idea:${id}`),
          prompt: prompt ?? idea.prompt,
        },
      );
      idea = claimed ?? (await this.db.get<Idea>(owner, "ideas", id));
      if (idea?.status !== "accepted") return idea;
    }
    if (idea.taskId && (await this.db.get(owner, "tasks", idea.taskId))) return idea;
    const goalId =
      typeof idea.input.goalId === "string"
        ? idea.input.goalId
        : (
            await this.createGoal(
              owner,
              { title: idea.title, description: idea.reason },
              hash(`idea-goal:${id}`),
            )
          ).id;
    const task = await this.createTask(
      owner,
      {
        title: idea.title,
        prompt: idea.prompt,
        kind: idea.kind,
        input: idea.input,
        goalId,
      },
      `idea:${id}`,
    );
    await this.db.compareAndSwap(
      owner,
      "ideas",
      id,
      { status: "new" },
      { status: "accepted", taskId: task.id },
    );
    return this.db.get<Idea>(owner, "ideas", id);
  }
  async subtasksOf(owner: string, parentId: string) {
    return this.db.listByParentId<AgentTask>(owner, "tasks", parentId);
  }
  /** Real child tasks run by the same worker pool: isolated contexts, own leases and events. */
  async createSubtasks(
    owner: string,
    parent: AgentTask,
    specs: { title: string; prompt: string; agentId?: string }[],
  ) {
    if ((this.config.agentMaxParallel ?? 3) < 2)
      throw new AppError("Sub-agents need AGENT_MAX_PARALLEL of at least 2", 409);
    const existing = await this.subtasksOf(owner, parent.id);
    const created: AgentTask[] = [];
    for (const spec of specs.slice(0, Math.max(0, 6 - existing.length))) {
      const task = await this.createTask(owner, { title: spec.title, prompt: spec.prompt });
      const saved = await this.db.compareAndSwap<AgentTask>(
        owner,
        "tasks",
        task.id,
        {},
        {
          plan: [{ id: "0", title: spec.title, status: "pending" as const }],
          state: {
            ...task.state,
            parentId: parent.id,
            // Delegation targeting (milestone 1): a child can run as a named
            // registry agent; absent → default behavior unchanged.
            ...(spec.agentId ? { agentId: spec.agentId } : {}),
          },
        },
      );
      created.push(saved ?? task);
    }
    if (created.length) {
      await this.db.compareAndSwap(
        owner,
        "tasks",
        parent.id,
        {},
        {
          state: {
            ...parent.state,
            subtaskIds: [...existing.map((t) => t.id), ...created.map((t) => t.id)],
          },
        },
      );
    }
    return [...existing, ...created];
  }
  async notify(owner: string, title: string, body: string, taskId?: string, key?: string) {
    const value: AgentNotification = {
      id: key ? hash(key) : randomUUID(),
      taskId,
      title,
      body,
      createdAt: date(),
      read: false,
    };
    await this.db.insertIfAbsent(owner, "notifications", value);
  }
  mailEvidence(mail: Mail): Evidence {
    return { id: mail.id, kind: "mail", title: mail.subject, excerpt: mail.body.slice(0, 400) };
  }
  async artifact(
    owner: string,
    task: AgentTask,
    kind: AgentArtifact["kind"],
    title: string,
    summary: string,
    data: Record<string, unknown>,
    key: string = kind,
  ) {
    const value: AgentArtifact = {
      id: hash(`${task.id}:${key}`),
      taskId: task.id,
      kind,
      title,
      summary,
      data,
      createdAt: date(),
    };
    await this.db.put(owner, "agent-artifacts", value);
    return value;
  }
  async prepare(
    owner: string,
    task: AgentTask,
    input: ProposalInput,
    key: string,
    context: TaskContext,
  ) {
    await context.guard();
    // Connection identity: native Google or the managed (Composio) path. A
    // task prepared under the managed path stores "composio"; a pre-existing
    // task with no recorded connection is tolerated against it.
    const connection = await this.workspace.sourceConnectionId(owner);
    if (
      connection !== task.state.connectionId &&
      !(task.state.connectionId === null && connection === "composio")
    )
      throw new AppError(
        "Google connection changed during this task. Start a new task using the current account.",
        409,
      );
    const proposal = await this.actions.propose(owner, input, `${task.id}:${key}`, task.id);
    if (proposal.status === "succeeded") return proposal;
    if (proposal.status !== "awaiting_review" && proposal.status !== "executing")
      throw new AppError(
        `Reviewed action ${proposal.status}: ${proposal.error ?? "No further action was taken"}`,
        409,
      );
    try {
      await context.checkpoint({ actionId: proposal.id });
    } catch (error) {
      const current = await this.db.get<AgentTask>(owner, "tasks", task.id);
      if (
        proposal.status === "awaiting_review" &&
        (current?.status === "paused" || current?.status === "cancelled")
      )
        await this.actions.decide(owner, proposal.id, proposal.hash, "deny");
      throw error;
    }
    if (proposal.status === "awaiting_review")
      await context.event(
        "approval",
        proposal.title,
        `Review prepared for ${proposal.account ?? "the connected account"}`,
      );
    return proposal;
  }
  private async execute(
    owner: string,
    task: AgentTask,
    context: TaskContext,
  ): Promise<Partial<AgentTask>> {
    await context.event(
      "status",
      task.attempts === 1 ? "Started working" : "Resumed work",
      task.prompt,
    );
    if (task.actionId) {
      const action = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (!action) throw new Error("The linked review could not be found");
      if (action.status === "succeeded") {
        await context.event("result", "Approved action completed", action.result);
        if (task.kind === "document")
          return this.finish(task, context, action.result ?? "Reply completed");
        task = await context.checkpoint({
          state: { ...task.state, approvalResult: action.result },
          actionId: null,
        });
      } else if (action.status !== "awaiting_review" && action.status !== "executing")
        throw new Error(
          `Reviewed action ${action.status}: ${action.error ?? "No further action was taken"}`,
        );
      else return { status: "waiting_approval" };
    }
    if (task.kind === "document") return this.document(owner, task, context);
    if (task.kind === "monitor") {
      try {
        return await this.observe(owner, task, context);
      } catch (error) {
        if (error instanceof LostLeaseError || context.signal.aborted) throw error;
        await context.guard();
        const failures = Number(task.state.failures ?? 0) + 1;
        // Each streak of failures (after a success or a resume) gets its own alerts.
        const failureStreak = Number(task.state.failureStreak ?? 0) + (failures === 1 ? 1 : 0);
        const detail = error instanceof Error ? error.message : "Page check failed";
        const nextCheckAt = new Date(
          Date.now() + Math.min(60, 2 ** failures) * 60000,
        ).toISOString();
        await this.db.compareAndSwap(
          owner,
          "monitors",
          String(task.input.monitorId),
          { status: "active" },
          { error: detail, nextCheckAt },
        );
        await context.event(
          "error",
          failures >= 5 ? "Watch paused after repeated failures" : "Check failed; retry scheduled",
          detail,
        );
        return {
          status: failures >= 5 ? "paused" : "scheduled",
          error: detail,
          nextRunAt: nextCheckAt,
          state: {
            ...task.state,
            failures,
            resumingMonitor: false,
            failureStreak,
            notice: {
              title: "Watch needs attention",
              body: detail,
              key: `watch-error:${task.id}:${failureStreak}:${failures >= 5 ? "paused" : "retry"}`,
            },
          },
        };
      }
    }
    if (task.kind === "finance") {
      await context.event("step", "Analyzing the imported transactions");
      const csv = z.string().parse(task.input.csv);
      const data = analyzeSpending(csv);
      const artifact = await this.artifact(
        owner,
        task,
        "finance",
        "Spending tracker",
        `${data.count} transactions · ${data.spending.toFixed(2)} spent`,
        data,
      );
      task = await context.checkpoint({
        artifactIds: [artifact.id],
        evidence: [
          {
            id: task.id,
            kind: "user",
            title: "Your transaction CSV",
            excerpt: `${data.count} rows; ${data.period.from} through ${data.period.to}`,
          },
        ],
      });
      return this.finish(task, context, artifact.summary);
    }
    return executeModelTask(this, owner, task, context);
  }
  async finish(task: AgentTask, context: TaskContext, result: string) {
    await context.guard();
    await context.event("result", "Work completed", result);
    return {
      status: "succeeded" as const,
      result,
      plan: task.plan.map((s) => ({ ...s, status: "succeeded" as const })),
    };
  }
  private async publishOutcome(owner: string, saved: AgentTask) {
    const task = await this.getTask(owner, saved.id);
    // Leak guard: a task that ended failed, cancelled or parked must not hold a
    // browser session; paused and waiting runs keep theirs for a cheap resume.
    if (["failed", "cancelled", "needs_attention"].includes(task.status)) {
      const browserId = task.state.browserId;
      if (typeof browserId === "string") await this.browser.close(owner, browserId).catch(() => {});
    }
    // A routine's run requeues itself for the next interval; waiting and parked
    // states keep the task inspectable until the user or a resume moves it.
    if (typeof task.input.routineId === "string" && task.input.routineId) {
      const routine = await this.db.get<Routine>(owner, "routines", task.input.routineId);
      if (routine?.status === "active" && !parked.has(task.status)) {
        await this.db.compareAndSwap(
          owner,
          "tasks",
          task.id,
          { status: task.status, leaseId: task.leaseId ?? null },
          {
            status: "scheduled",
            nextRunAt: new Date(Date.now() + routine.intervalMinutes * 60000).toISOString(),
            leaseId: null,
            leaseUntil: null,
            error: null,
            updatedAt: date(),
          },
        );
      }
      return; // routine notifications stay quiet; the run log is the record
    }
    if (task.status === "succeeded") {
      await this.notify(
        owner,
        task.title,
        task.result ?? "Work completed",
        task.id,
        `task-done:${task.id}`,
      );
      if (task.goalId && !task.milestoneId) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const goal = await this.db.get<Goal>(owner, "goals", task.goalId);
          if (!goal || goal.milestones.some((m) => m.id === task.id)) break;
          if (
            await this.db.compareAndSwap(
              owner,
              "goals",
              goal.id,
              { milestones: goal.milestones },
              {
                milestones: [...goal.milestones, { id: task.id, title: task.title, done: true }],
              },
            )
          )
            break;
        }
      }
      this.maybeProposeSkill(owner, task);
    } else if (task.status === "failed") {
      await this.notify(
        owner,
        "Task needs attention",
        task.error ?? task.title,
        task.id,
        `task-error:${task.id}:${task.attempts}`,
      );
    } else if (task.status === "needs_attention") {
      // Keyed per task and reason, so retries that park again do not re-notify.
      const reason = task.attention?.reason ?? "failed";
      await this.notify(
        owner,
        "Task needs attention",
        task.attention?.summary || task.error || task.title,
        task.id,
        `task-attention:${task.id}:${reason}`,
      );
    } else if (task.status === "waiting_input") {
      await this.notify(
        owner,
        "Your details are needed",
        task.question ?? task.title,
        task.id,
        `input:${task.id}:${hash(task.question ?? "")}`,
      );
    } else if (task.status === "waiting_approval") {
      await this.notify(
        owner,
        "Ready for your review",
        task.title,
        task.id,
        `review:${task.actionId}`,
      );
    }
    // Post the outcome into the originating chat thread (task-threads binding,
    // the chat-browsers pattern): the conversation transcript shows what the
    // delegated task did even when it ran entirely on the worker.
    const binding = await this.db.get<{ threadId: string }>(owner, "task-threads", task.id);
    if (binding?.threadId) {
      // Delivery fence: publishOutcome is called once per settle by the worker
      // AND re-run by maintenance for every task each minute, so its effect
      // must be exactly-once per settle regardless of the caller. attempts
      // identifies the run that settled; a retry that parks again gets a new
      // attempts and publishes again. (Without this, maintenance re-appended
      // every parked task's outcome to its chat thread each minute — thousands
      // of duplicate "[Delegated task update]" messages. The notify calls
      // above are already fenced via insertIfAbsent keys; this sink was the
      // one unfenced effect.)
      const posted = await this.db.insertIfAbsent(owner, "outcome-posts", {
        id: hash(`outcome:${task.id}:${task.attempts}:${task.status}`),
        taskId: task.id,
        status: task.status,
        createdAt: date(),
      });
      if (posted) {
        const outcomeText =
          task.status === "succeeded"
            ? `Task "${task.title}" finished. Result: ${task.result ?? "completed"}`
            : task.status === "needs_attention"
              ? `Task "${task.title}" needs attention: ${task.attention?.summary || task.error || task.title}`
              : `Task "${task.title}" is ${task.status}.`;
        const messageId = randomUUID();
        const events = [
          { type: EventType.TEXT_MESSAGE_START, messageId, role: "user" },
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: `[Delegated task update · ${task.status}] ${outcomeText}`,
          },
          { type: EventType.TEXT_MESSAGE_END, messageId },
        ];
        // append (not a raw put): the thread-events record id IS the thread id
        // and append extends its existing event array — a raw put would
        // overwrite the whole transcript.
        const { NativeThreadStore } = await import("../threads.ts");
        await new NativeThreadStore(this.db)
          .append(owner, binding.threadId, events as never)
          .catch((error) => backgroundFailure("task outcome → thread", error));
      }
    }
    const notice = z
      .object({ title: z.string(), body: z.string(), key: z.string() })
      .safeParse(task.state.notice);
    if ((task.status === "scheduled" || (task.status === "paused" && task.error)) && notice.success)
      await this.notify(owner, notice.data.title, notice.data.body, task.id, notice.data.key);
    // A watch pauses after repeated failures only once that task outcome has committed.
    if (task.kind === "monitor" && task.status === "paused" && task.error)
      await this.db.compareAndSwap(
        owner,
        "monitors",
        String(task.input.monitorId),
        { status: "active", error: task.error },
        { status: "paused" },
      );
  }
  /**
   * Skill capture (milestone 3), fired from publishOutcome on success. Runs
   * detached: a slow or failed extraction must never delay the settle path.
   * Note publishOutcome re-runs from maintenance — capture is idempotent via
   * the trace-digest candidate id.
   */
  private maybeProposeSkill(owner: string, task: AgentTask): void {
    if (!qualifiesForCapture(task)) return;
    void (async () => {
      try {
        const events = await this.db.listByTaskId<RunEvent>(owner, "run-events", task.id);
        await captureSkillCandidate(
          this.db,
          owner,
          { id: task.id, title: task.title, prompt: task.prompt, state: task.state },
          events,
          async (prompt) => await oneShot(this.config.model ?? "", prompt),
        );
      } catch (error) {
        backgroundFailure("skill capture", error);
      }
    })();
  }
  private async document(
    owner: string,
    task: AgentTask,
    ctx: TaskContext,
  ): Promise<Partial<AgentTask>> {
    let source = task.state.source as { mail: Mail; fileId: string } | undefined;
    if (!source) {
      const w = await this.workspace.snapshot(owner);
      const mail = w.mail.find((m) => m.id === task.input.messageId);
      if (!mail) throw new Error("Choose a current email with a PDF attachment to start this task");
      const ref = mail.attachments[0];
      if (!ref) throw new Error("This email has no PDF attachment");
      await ctx.guard();
      let file: Artifact;
      try {
        file = await this.files.get(owner, ref);
      } catch (error) {
        if (!(error instanceof AppError && error.status === 404)) throw error;
        file = await this.workspace.importAttachment(owner, ref);
      }
      source = { mail, fileId: file.id };
      task = await ctx.checkpoint({
        state: { ...task.state, source },
        evidence: [this.mailEvidence(mail)],
        plan: task.plan.map((s, i) => ({ ...s, status: i === 0 ? "succeeded" : "pending" })),
      });
      await ctx.event("step", "Found the document", file.name);
    }
    const fields = z
      .record(z.string(), z.union([z.string(), z.boolean()]))
      .optional()
      .parse(task.input.fields);
    if (!fields || !Object.keys(fields).length) {
      const file = await this.files.get(owner, source.fileId);
      const names = file.fields
        ?.filter((f) => f.type !== "unsupported")
        .map((f) => f.name)
        .join(", ");
      if (!names)
        throw new Error(
          "This PDF has no supported fillable fields. Open it in Files to review it.",
        );
      return {
        status: "waiting_input",
        question: `Enter the form values you want to use. Supported fields: ${names}. The original PDF will stay intact.`,
        state: {
          ...task.state,
          source,
          missingFields: file.fields?.filter((f) => f.type !== "unsupported"),
        },
      };
    }
    let filledId = typeof task.state.filledId === "string" ? task.state.filledId : undefined;
    if (!filledId) {
      await ctx.guard();
      const filled = await this.files.fill(owner, source.fileId, fields, `document:${task.id}`);
      filledId = filled.id;
      task = await ctx.checkpoint({
        state: { ...task.state, source, filledId },
        artifactIds: [filledId],
        plan: task.plan.map((s, i) => ({ ...s, status: i <= 1 ? "succeeded" : "pending" })),
      });
      await ctx.event("step", "Saved a filled copy", filled.name);
    }
    const input: ProposalInput = {
      kind: "email.send",
      data: {
        to: [source.mail.from],
        cc: [],
        bcc: [],
        subject: /^re:/i.test(source.mail.subject)
          ? source.mail.subject
          : `Re: ${source.mail.subject}`,
        body:
          typeof task.input.reply === "string"
            ? task.input.reply
            : "Hello,\n\nPlease find the completed form attached.\n\nThank you.",
        attachmentIds: [filledId],
        threadId: source.mail.threadId,
        replyToMessageId: source.mail.id,
      },
    };
    const proposal = await this.prepare(owner, task, input, "document-reply", ctx);
    return {
      status: "waiting_approval",
      actionId: proposal.id,
      plan: task.plan.map((s, i) => ({
        ...s,
        status: i < 3 ? "succeeded" : i === 3 ? "waiting" : "pending",
      })),
    };
  }
  private async observe(
    owner: string,
    task: AgentTask,
    ctx: TaskContext,
  ): Promise<Partial<AgentTask>> {
    const monitor = await this.db.get<Monitor>(owner, "monitors", String(task.input.monitorId));
    if (!monitor) throw new Error("Monitor not found");
    if (monitor.status !== "active")
      return { status: monitor.status === "paused" ? "paused" : "cancelled" };
    let observation: { url: string; title: string; text: string; sessionId?: string };
    if (monitor.url === "sample://availability") {
      if (this.config.mode !== "sample") throw new Error("Sample source unavailable");
      const page = await this.db.get<{ text: string }>(owner, "sample-pages", "availability");
      observation = {
        url: monitor.url,
        title: "Sample dinner availability",
        text: page?.text ?? "No tables available. Check again later.",
      };
    } else {
      await ctx.guard();
      observation = await this.browser.observe(
        owner,
        monitor.url,
        typeof task.state.sessionId === "string" ? task.state.sessionId : undefined,
        ctx.signal,
      );
    }
    const text = observation.text.replace(/\s+/g, " ").trim();
    const currentHash = hash(text);
    const previousHash =
      typeof task.state.lastHash === "string" ? task.state.lastHash : monitor.lastHash;
    // Collapse whitespace in the watched text the same way as in the page text, so a
    // trailing space from a phone keyboard or a line break in the value still matches.
    const wanted = monitor.value.replace(/\s+/g, " ").trim().toLowerCase();
    const matched =
      monitor.condition === "change"
        ? Boolean(previousHash && previousHash !== currentHash)
        : monitor.condition === "contains"
          ? text.toLowerCase().includes(wanted)
          : this.matchesPrice(text, Number(monitor.value));
    const previouslyMatched = Boolean(task.state.matched);
    // For change watches, keep the page lines and a relative-time-free fingerprint of the whole text.
    const change = monitor.condition === "change";
    const lines = change ? pageLines(observation.text) : [];
    const timelessHash = change ? hash(withoutRelativeTimes(text)) : undefined;
    const savedPage =
      matched && change
        ? await this.db.get<MonitorPage>(owner, "monitor-pages", monitor.id)
        : undefined;
    // Saved lines can run ahead of a lost task outcome; use them only for the committed baseline.
    const baseline = savedPage?.hash === previousHash ? savedPage : undefined;
    // Only relative times changed anywhere on the page ("3 minutes ago"): keep watching quietly.
    const quiet = Boolean(baseline?.timelessHash && baseline.timelessHash === timelessHash);
    const shouldNotify =
      matched && !quiet && (monitor.condition === "change" || !previouslyMatched);
    const diff = baseline && shouldNotify ? diffPage(baseline.lines, lines) : undefined;
    // Empty when the change is past the saved lines; the alert then quotes the page instead.
    const changes = diff ? describePageDiff(diff) : "";
    // A notification-worthy observation is a new event, even when the page text is
    // identical to an earlier one (a change back to a seen state, or a condition that
    // cleared and reappeared). Commit its sequence with the outcome so publication
    // retries still deduplicate on the same saved notice key.
    const alertSequence = Number(task.state.alertSequence ?? 0) + (shouldNotify ? 1 : 0);
    const nextCheckAt = new Date(Date.now() + monitor.intervalMinutes * 60000).toISOString();
    await ctx.guard();
    // Worker lease is checked before each publication; monitor control also invalidates that lease.
    const savedMonitor = await this.db.compareAndSwap(
      owner,
      "monitors",
      monitor.id,
      { status: "active", checks: monitor.checks },
      {
        checks: monitor.checks + 1,
        lastCheckedAt: date(),
        lastHash: currentHash,
        lastValue: text.slice(0, 1000),
        nextCheckAt,
        error: null,
      },
    );
    if (!savedMonitor) throw new LostLeaseError();
    if (change)
      await this.db.put(owner, "monitor-pages", {
        id: monitor.id,
        hash: currentHash,
        timelessHash,
        lines,
      });
    await ctx.event(
      "observation",
      previousHash ? "Checked for changes" : "Saved the first observation",
      text.slice(0, 1000),
    );
    if (shouldNotify) {
      await ctx.guard();
      await ctx.event("result", "A meaningful change was found", changes || text.slice(0, 500));
    }
    const count = diff ? countPageDiff(diff) : "";
    return {
      status: "scheduled",
      nextRunAt: nextCheckAt,
      result: shouldNotify
        ? count
          ? `Change found: ${count}. A notification is ready.`
          : "Change found. A notification is ready."
        : "Watching. I'll check again on schedule.",
      state: {
        ...task.state,
        sessionId: observation.sessionId,
        lastHash: currentHash,
        resumingMonitor: false,
        matched,
        alertSequence,
        failures: 0,
        notice: shouldNotify
          ? {
              title: monitor.title,
              body: changes
                ? `Changed at ${observation.url}\n${changes}`
                : `Condition met at ${observation.url}: ${text.slice(0, 240)}`,
              key: `monitor:${monitor.id}:${alertSequence}:${currentHash}`,
            }
          : null,
      },
      error: null,
      evidence: [
        {
          id: monitor.id,
          kind: "web",
          title: observation.title,
          url: observation.url,
          excerpt: text.slice(0, 600),
        },
      ],
      plan: task.plan.map((s) => ({ ...s, status: "succeeded" })),
    };
  }
  private matchesPrice(text: string, threshold: number) {
    const matches = [...text.matchAll(/(?:\$|USD)\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/g)];
    return matches.some((m) => Number(m[1].replace(/,/g, "")) < threshold);
  }
}

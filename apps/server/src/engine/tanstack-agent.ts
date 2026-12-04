import { createHash, randomUUID } from "node:crypto";
import { type Message as AgUiMessage, type BaseEvent, EventType } from "@ag-ui/core";
import {
  chat,
  isContentPartArray,
  maxIterations,
  type SchemaInput,
  toolDefinition,
} from "@tanstack/ai";
import { type AnthropicChatModel, anthropicText } from "@tanstack/ai-anthropic";
import { type GeminiTextModel, geminiText } from "@tanstack/ai-gemini";
import { type OpenAIChatModel, openaiChatCompletions, openaiText } from "@tanstack/ai-openai";
import { mergeMap, Observable } from "rxjs";
import { MODEL_MAX_RETRIES } from "../config.ts";
import type { RunInput, ToolDef } from "../seams.ts";

// Same "provider/model" strings, env vars and base URL formats as the AI SDK resolver in
// the former runtime. Each provider SDK retries transient failures up to MODEL_MAX_RETRIES times.
export function adapter(spec: string) {
  const [, provider = "", model = ""] = spec.trim().match(/^([^/:]*)[/:](.*)$/) ?? [];
  if (!provider || !model.trim())
    throw new Error(
      `Invalid model string "${spec}". Use "openai/gpt-5", "anthropic/claude-sonnet-4-5" or "gemini/gemini-2.5-pro".`,
    );
  switch (provider.toLowerCase()) {
    case "openai":
      // OpenAI-compatible endpoints that do not implement the Responses API
      // tool loop (e.g. DeepSeek) can opt into the Chat Completions wire format.
      if (process.env.OPENAI_CHAT_COMPLETIONS === "true")
        return openaiChatCompletions(model as OpenAIChatModel, {
          baseURL: process.env.OPENAI_BASE_URL,
          maxRetries: MODEL_MAX_RETRIES,
        });
      return openaiText(model as OpenAIChatModel, {
        baseURL: process.env.OPENAI_BASE_URL,
        maxRetries: MODEL_MAX_RETRIES,
      });
    case "anthropic":
      // The AI SDK base URL ends in /v1; the Anthropic SDK adds /v1 itself.
      return anthropicText(model as AnthropicChatModel, {
        baseURL: process.env.ANTHROPIC_BASE_URL?.replace(/\/v1\/?$/, ""),
        maxRetries: MODEL_MAX_RETRIES,
      });
    case "gemini":
    case "google":
      // The AI SDK base URL ends in /v1beta; @google/genai adds the version itself.
      return geminiText(model as GeminiTextModel, {
        httpOptions: {
          baseUrl: process.env.GOOGLE_GENERATIVE_AI_BASE_URL?.replace(/\/v1beta\/?$/, ""),
        },
      });
    default:
      throw unknownProvider(provider, spec);
  }
}

/** With OPENAI_BASE_URL set, a gateway model ID most likely needs the openai/ prefix. */
export function unknownProvider(
  provider: string,
  spec: string,
  baseUrl = process.env.OPENAI_BASE_URL,
) {
  const hint = baseUrl?.trim()
    ? ` For a model on your OPENAI_BASE_URL gateway, use "openai/${spec.trim()}".`
    : "";
  return new Error(
    `Unknown provider "${provider}" in "${spec}". Supported: openai, anthropic, google/gemini.${hint}`,
  );
}

/** Chat history budget. Resumed/background chains replay the whole stored
 * thread; with months of 30-128KB tool/page dumps that request reached 1.33M
 * tokens, the provider 400'd it forever and the thread was bricked (chat
 * retries re-sending the same oversized request). Cap each stored message and
 * the total replayed text so every request fits the provider window. */
const MAX_MESSAGE_CHARS = 24_000;
const MAX_HISTORY_CHARS = 400_000;

/** Mirrors convertInputToTanStackAI in the former runtime (minus state tools). */
function convertInput(input: RunInput): { messages: AgUiMessage[]; systemPrompts: string[] } {
  const chatRoles = new Set(["user", "assistant", "tool"]);
  const raw = (input.messages as AgUiMessage[]).filter((m) => chatRoles.has(m.role));
  // Call ids the replayed history can actually pair a tool result with. A tool
  // message whose call id is missing or unknown makes the provider reject the
  // whole turn ("tool messages must include a non-empty string tool_call_id",
  // 400) — so orphaned results are dropped and empty ids are never forwarded.
  const knownCalls = new Set<string>();
  for (const m of raw)
    if (m.role === "assistant" && Array.isArray(m.toolCalls))
      for (const call of m.toolCalls)
        if (call && typeof call === "object" && typeof call.id === "string" && call.id)
          knownCalls.add(call.id);
  const messages = raw
    .filter(
      (m) =>
        m.role !== "tool" ||
        (typeof m.toolCallId === "string" && m.toolCallId && knownCalls.has(m.toolCallId)),
    )
    // glm/openrouter stall or return empty completions when the history
    // carries empty-content assistant turns (observed all through the v3
    // eval: stored assistant messages with null content — reasoning-only
    // turns — and every later request replaying them; the stream then stops
    // emitting and the run wedges). Drop empty text-only assistant turns and
    // give tool results an explicit placeholder instead of nothing.
    .filter((m) => !(m.role === "assistant" && !m.toolCalls && !String(m.content ?? "").trim()))
    .map((m) =>
      m.role === "tool" && !String(m.content ?? "").trim()
        ? { ...m, content: "(empty tool result)" }
        : m,
    )
    .map((m): AgUiMessage => {
      const msg = {
        id: m.id,
        role: m.role,
        content: typeof m.content === "string" ? m.content : "",
      } as AgUiMessage;
      if (m.role === "assistant" && "toolCalls" in m && m.toolCalls) {
        (msg as { toolCalls: unknown }).toolCalls = m.toolCalls;
      }
      if (m.role === "tool" && typeof m.toolCallId === "string" && m.toolCallId) {
        (msg as { toolCallId: string }).toolCallId = m.toolCallId;
      }
      return msg;
    });
  const systemPrompts = (input.messages as AgUiMessage[])
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => (typeof m.content === "string" ? m.content : ""));
  // Budget the replayed history: truncate oversized single messages (page/tool
  // dumps), then drop the oldest messages until the total fits. Dropping a
  // message whose neighbor holds its tool result would orphan either side —
  // orphaned tool results are already filtered above; dangling assistant
  // tool_calls (result dropped) are stripped here so the provider never sees
  // an unanswered tool_call.
  for (const m of messages) {
    const c = m.content;
    if (typeof c === "string" && c.length > MAX_MESSAGE_CHARS)
      m.content = `${c.slice(0, MAX_MESSAGE_CHARS)}\n[truncated, ${c.length - MAX_MESSAGE_CHARS} chars omitted]`;
  }
  let total = messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
  let dropped = 0;
  while (total > MAX_HISTORY_CHARS && messages.length > 1) {
    const oldest = messages[0];
    if (!oldest) break;
    total -= oldest.content?.length ?? 0;
    messages.shift();
    dropped++;
  }
  if (dropped) {
    const present = new Set<string>();
    for (const m of messages)
      if (m.role === "tool" && typeof m.toolCallId === "string") present.add(m.toolCallId);
    for (const m of messages) {
      const msg = m as { toolCalls?: { id?: string }[] };
      if (m.role === "assistant" && Array.isArray(msg.toolCalls))
        msg.toolCalls = msg.toolCalls.filter((c) => c && present.has(c.id ?? ""));
    }
    messages.unshift({
      id: "history-trimmed",
      role: "user",
      content: `[${dropped} earlier message(s) omitted to fit the context budget]`,
    } as AgUiMessage);
  }
  return { messages, systemPrompts };
}

/** The chat() run mapped to the event stream BuiltInAgent produced (chunk → event). */
async function* runEvents(
  input: RunInput,
  signal: AbortSignal,
  options: {
    model: string;
    maxSteps: number;
    tools: ToolDef[];
    prompt: string;
    shouldContinue?: () => boolean;
    stepLimitNote?: string;
    gateway?: (
      tool: string,
      args: unknown,
    ) => Promise<
      | { type: "allow" }
      | { type: "deny"; message: string }
      | { type: "approve"; response: unknown }
    >;
  },
): AsyncGenerator<BaseEvent> {
  const { messages, systemPrompts } = convertInput(input);
  // The system prompt is assembled like the classic mode: the agent prompt plus
  // context entries. System messages are not forwarded from the input.
  let system = options.prompt;
  for (const entry of systemPrompts) if (entry) system += `\n${entry}`;
  yield { type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId };
  // One AbortController per chat() attempt (a stalled attempt is aborted and
  // replaced); the outer signal aborts whichever attempt is current.
  let currentAttempt: AbortController | undefined;
  const onAbort = () => currentAttempt?.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  // One message ID per assistant step: text after a tool result starts a new
  // message, like the classic mode (splitTextAtToolCalls). Tool calls attach
  // to the current text message via parentMessageId.
  let messageId: string | undefined;
  let afterToolCall = false;
  let steps = 0;
  let phase: "text" | "calling" | "results" = "text";
  // Silent-finish guard: a model that ends its turn with tool work but no text
  // (observed on glm: RUN_FINISHED, zero deltas) leaves the user with silence
  // even though the work happened. The fallback below surfaces the last tool
  // result when no text was ever produced.
  let sawText = false;
  let lastToolText = "";
  // Repeat guard: a model stuck in a degenerate loop (MEM-03 hit 476 identical
  // report_progress calls) burns minutes of wall-clock per fingerprint. Same
  // loop-detection pattern as engine/recovery.ts: sha256(tool+args). The first
  // three executions go through; further identical calls get an error result
  // without executing; at six the run ends with RUN_ERROR instead of spinning.
  const callCounts = new Map<string, number>();
  const REPEAT_EXEC_LIMIT = 3;
  const REPEAT_RUN_LIMIT = 6;
  // Tripped when a fingerprint crosses the run limit: the loop strategy reads
  // it and stops after the in-flight turn. Throwing from the tool handler is
  // NOT enough — the SDK converts the throw into an error tool result and the
  // model keeps calling (observed: 1280 identical list_routines calls).
  let stuckLoop = false;
  // Computer tools ask the model to regenerate `operationId` on every call;
  // including it in the fingerprint lets a degenerate retry loop (same command,
  // fresh operationId) run unbounded — observed as 4-6 identical commands fired
  // in one burst. Volatile per-call ids are stripped before hashing.
  const VOLATILE_ARG_KEYS = new Set(["operationId", "opId", "requestId"]);
  const normalizeArgs = (args: unknown) => {
    if (!args || typeof args !== "object" || Array.isArray(args)) return args;
    const copy: Record<string, unknown> = { ...(args as Record<string, unknown>) };
    for (const key of VOLATILE_ARG_KEYS) delete copy[key];
    return copy;
  };
  const repeatKey = (toolName: string, args: unknown) =>
    createHash("sha256")
      .update(`${toolName}:${JSON.stringify(normalizeArgs(args) ?? null)}`)
      .digest("hex");
  try {
    // The live transcript: converted input plus every assistant/tool turn this
    // run produces. A stalled model stream (SDK/provider wedge — the run stops
    // emitting with no error and no socket; v3 eval finding 13) is recovered by
    // aborting the wedged chat() attempt and restarting it from this
    // transcript, so work continues instead of hanging the run forever.
    const history: AgUiMessage[] = messages.map((m) => ({ ...m }));
    let pendingAssistant:
      | (AgUiMessage & {
          toolCalls?: { id: string; function: { name: string; arguments: string } }[];
        })
      | null = null;
    const flushAssistant = () => {
      if (!pendingAssistant) return;
      const content = typeof pendingAssistant.content === "string" ? pendingAssistant.content : "";
      const calls = pendingAssistant.toolCalls ?? [];
      if (content.trim() || calls.length) history.push(pendingAssistant);
      pendingAssistant = null;
    };
    const buildTools = () =>
      options.tools.map((tool) =>
        toolDefinition({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters as SchemaInput,
        }).server((args) => {
          const fingerprint = repeatKey(tool.name, args);
          const count = (callCounts.get(fingerprint) ?? 0) + 1;
          callCounts.set(fingerprint, count);
          if (count > REPEAT_RUN_LIMIT) {
            stuckLoop = true;
            return (
              `Error: tool ${tool.name} has now been called ${count} times with identical ` +
              "arguments. The run is stuck in a loop and has been stopped. Do not call this tool again."
            );
          }
          if (count > REPEAT_EXEC_LIMIT)
            return `Error: identical call to ${tool.name} repeated ${count} times. Do different work, or finish the task.`;
          if (options.gateway)
            return options
              .gateway(tool.name, args)
              .then((verdict) =>
                verdict.type === "allow"
                  ? tool.execute(args)
                  : verdict.type === "deny"
                    ? verdict.message
                    : verdict.response,
              )
              .catch((error) =>
                Promise.reject(
                  error instanceof Error ? error : new Error(String(error ?? "gateway failed")),
                ),
              );
          return tool.execute(args);
        }),
      );
    const INACTIVITY_MS = 120_000;
    const MAX_STALL_RECOVERIES = 3;
    let recoveries = 0;
    let _attempts = 0;
    while (true) {
      if (signal.aborted) return;
      _attempts++;
      const attemptController = new AbortController();
      currentAttempt = attemptController;
      const stream = chat({
        adapter: adapter(options.model),
        messages: history as never,
        systemPrompts: system ? [system] : [],
        tools: buildTools(),
        agentLoopStrategy: (state) =>
          maxIterations(options.maxSteps)(state) &&
          (options.shouldContinue?.() ?? true) &&
          !stuckLoop,
        abortController: attemptController,
        threadId: input.threadId,
        runId: input.runId,
      });
      const iterator = stream[Symbol.asyncIterator]();
      let stalled = false;
      while (true) {
        if (signal.aborted) return;
        const next = (await Promise.race([
          iterator.next(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), INACTIVITY_MS)),
        ])) as { done?: boolean; value?: unknown } | null;
        if (next === null) {
          // Stall: park this attempt and rebuild from the transcript.
          stalled = true;
          attemptController.abort();
          void iterator.return?.().catch(() => {});
          flushAssistant();
          recoveries++;
          break;
        }
        if (next.done) break;
        const chunk = next.value as {
          type: EventType;
          messageId?: string;
          delta?: string;
          toolCallId?: string;
          toolCallName?: string;
          content?: string;
          message?: string;
        };
        switch (chunk.type) {
          case EventType.TEXT_MESSAGE_START:
          case EventType.TEXT_MESSAGE_END:
            // The engine brackets its own messages; the CHUNK stream below is the
            // source of truth, and the client transforms CHUNKs into brackets.
            break;
          case EventType.TEXT_MESSAGE_CONTENT:
            if (!messageId || afterToolCall) messageId = chunk.messageId;
            afterToolCall = false;
            phase = "text";
            if (chunk.delta?.trim()) sawText = true;
            if (!pendingAssistant)
              pendingAssistant = { id: messageId ?? randomUUID(), role: "assistant", content: "" };
            pendingAssistant.content = (pendingAssistant.content ?? "") + (chunk.delta ?? "");
            yield {
              type: EventType.TEXT_MESSAGE_CHUNK,
              messageId,
              role: "assistant",
              delta: chunk.delta,
            };
            break;
          case EventType.TOOL_CALL_START:
            // Parallel calls of one model step arrive together; results end the step.
            if (phase !== "calling") steps++;
            phase = "calling";
            flushAssistant();
            if (!pendingAssistant)
              pendingAssistant = {
                id: randomUUID(),
                role: "assistant",
                content: "",
                toolCalls: [],
              };
            if (chunk.toolCallId)
              pendingAssistant.toolCalls?.push({
                id: chunk.toolCallId,
                function: { name: chunk.toolCallName ?? "", arguments: "" },
              });
            yield {
              type: EventType.TOOL_CALL_START,
              toolCallId: chunk.toolCallId,
              toolCallName: chunk.toolCallName,
              ...(messageId ? { parentMessageId: messageId } : {}),
            };
            break;
          case EventType.TOOL_CALL_ARGS:
            if (chunk.toolCallId && pendingAssistant?.toolCalls) {
              const call = pendingAssistant.toolCalls.find((c) => c.id === chunk.toolCallId);
              if (call) call.function.arguments += chunk.delta ?? "";
            }
            yield {
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: chunk.toolCallId,
              delta: chunk.delta,
            };
            break;
          case EventType.TOOL_CALL_END:
            yield { type: EventType.TOOL_CALL_END, toolCallId: chunk.toolCallId };
            break;
          case EventType.TOOL_CALL_RESULT:
            phase = "results";
            afterToolCall = true;
            if (typeof chunk.content === "string") lastToolText = chunk.content;
            flushAssistant();
            if (chunk.toolCallId) {
              const resultEvent = textOnlyToolResult({
                type: EventType.TOOL_CALL_RESULT,
                messageId: chunk.messageId,
                toolCallId: chunk.toolCallId,
                role: "tool",
                content: chunk.content,
              } as BaseEvent);
              history.push({
                id: chunk.toolCallId,
                role: "tool",
                content: typeof resultEvent.content === "string" ? resultEvent.content : "",
                toolCallId: chunk.toolCallId,
              } as AgUiMessage);
              yield resultEvent;
            }
            break;
          case EventType.RUN_ERROR:
            yield { type: EventType.RUN_ERROR, message: chunk.message };
            return;
          case EventType.RUN_FINISHED:
            // The loop owns the lifecycle terminal event. When the step limit, not
            // the model, ends a run, the note comes before the final event.
            if (options.stepLimitNote && phase === "results" && steps >= options.maxSteps)
              yield {
                type: EventType.TEXT_MESSAGE_CHUNK,
                messageId: randomUUID(),
                role: "assistant",
                delta: options.stepLimitNote,
              };
            break;
          default:
            // STEP_*, STATE_*, REASONING_*, MESSAGES_SNAPSHOT, CUSTOM, RAW: not
            // consumed by this app (no state sync, no reasoning UI).
            break;
        }
      }
      if (!stalled) break;
      // A stalled attempt's open tool promises may still be running; give the
      // model a fresh loop from the transcript instead of failing the run.
      if (recoveries > MAX_STALL_RECOVERIES) {
        yield {
          type: EventType.RUN_ERROR,
          message:
            "The model stream stopped responding repeatedly (no events for 2 minutes, " +
            `${recoveries} times); the run was aborted to avoid hanging. Say “continue” to resume.`,
        } as BaseEvent;
        return;
      }
    }
  } finally {
    currentAttempt = undefined;
    signal.removeEventListener("abort", onAbort);
  }
  if (!signal.aborted) {
    if (!sawText && lastToolText.trim())
      yield {
        type: EventType.TEXT_MESSAGE_CHUNK,
        messageId: randomUUID(),
        role: "assistant",
        delta:
          "(The model ended without a reply. Last tool result: " +
          lastToolText.trim().slice(0, 400) +
          ")",
      } as BaseEvent;
    yield { type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId };
  }
}

/**
 * maxIterations ends the loop after the last allowed tool step without a final
 * model reply. When a run ends that way, add a short assistant note so it does
 * not stop silently. The runner applies this inside the event stream; the
 * exported transform stays for the Observable pipeline tests.
 */
export function reportStepLimit(events: Observable<BaseEvent>, maxSteps: number, note: string) {
  let steps = 0;
  let phase: "text" | "calling" | "results" = "text";
  return events.pipe(
    mergeMap((event): BaseEvent[] => {
      if (event.type === EventType.TOOL_CALL_START) {
        // Parallel calls of one model step arrive together; results end the step.
        if (phase !== "calling") steps++;
        phase = "calling";
      } else if (event.type === EventType.TOOL_CALL_RESULT) phase = "results";
      else if (event.type === EventType.TEXT_MESSAGE_CHUNK) phase = "text";
      else if (event.type === EventType.RUN_FINISHED && phase === "results" && steps >= maxSteps)
        return [
          {
            type: EventType.TEXT_MESSAGE_CHUNK,
            messageId: randomUUID(),
            role: "assistant",
            delta: note,
          } as BaseEvent,
          event,
        ];
      return [event];
    }),
  );
}

/**
 * A tool can return TanStack content parts, e.g. text plus a screenshot. Inside the run
 * the adapters send them to the model as multimodal tool results. The AG-UI result event
 * would carry the same parts JSON-encoded, image data included, into the stored thread,
 * and later turns replay that history as plain text. Keep only the text parts there.
 */
export function textOnlyToolResult(event: BaseEvent): BaseEvent {
  if (event.type !== EventType.TOOL_CALL_RESULT) return event;
  const content = (event as { content?: unknown }).content;
  if (typeof content !== "string" || !content.startsWith("[")) return event;
  let parts: unknown;
  try {
    parts = JSON.parse(content);
  } catch {
    return event;
  }
  if (!isContentPartArray(parts)) return event;
  const text = parts.flatMap((part) => (part.type === "text" ? [part.content] : []));
  return { ...event, content: text.join("\n") } as BaseEvent;
}

/** The agent loop, formerly BuiltInAgent's tanstack factory. Same event semantics. */
export function tanstackAgent(options: {
  model: string;
  maxSteps: number;
  tools: ToolDef[];
  prompt: string;
  /** Checked between model turns, after the current turn's tools have settled. */
  shouldContinue?: () => boolean;
  /** Said when the step limit, not the model, ends a run; otherwise the reply just stops. */
  stepLimitNote?: string;
  /** Action gateway (milestone 2): when set, every mutating tool call is
   * classified, policy-checked and audited before execution. */
  gateway?: (
    tool: string,
    args: unknown,
  ) => Promise<
    | { type: "allow" }
    | { type: "deny"; message: string }
    | { type: "approve"; response: unknown }
  >;
}) {
  let active: AbortController | undefined;
  return {
    abortRun() {
      active?.abort();
    },
    run(input: RunInput): Observable<BaseEvent> {
      const controller = new AbortController();
      active = controller;
      return new Observable<BaseEvent>((subscriber) => {
        void (async () => {
          try {
            for await (const event of runEvents(input, controller.signal, options)) {
              if (subscriber.closed) {
                controller.abort();
                return;
              }
              subscriber.next(event);
            }
            subscriber.complete();
          } catch (error) {
            // BuiltInAgent's observable errors on model failure: the run
            // surfaces the error through the error channel, not RUN_ERROR.
            subscriber.error(error);
          }
        })();
        return () => controller.abort();
      });
    },
  };
}

/** One-shot completion (milestone 3): no tools, no loop — a single model call
 * returning the full text. Used by the skill extractor; throws on failure so
 * the caller can skip silently. */
export async function oneShot(model: string, prompt: string): Promise<string> {
  if (!model) throw new Error("No model configured");
  const stream = chat({
    adapter: adapter(model),
    messages: [{ id: "one-shot", role: "user", content: prompt } as never],
    systemPrompts: [],
    tools: [],
    agentLoopStrategy: () => false,
    threadId: "one-shot",
    runId: "one-shot",
  });
  let text = "";
  for await (const chunk of stream) {
    const event = chunk as { type: EventType; delta?: string };
    if (event.type === EventType.TEXT_MESSAGE_CONTENT && typeof event.delta === "string")
      text += event.delta;
  }
  if (!text.trim()) throw new Error("Empty completion");
  return text;
}

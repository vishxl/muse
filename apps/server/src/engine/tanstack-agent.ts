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
function adapter(spec: string) {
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
  },
): AsyncGenerator<BaseEvent> {
  const { messages, systemPrompts } = convertInput(input);
  // The system prompt is assembled like the classic mode: the agent prompt plus
  // context entries. System messages are not forwarded from the input.
  let system = options.prompt;
  for (const entry of systemPrompts) if (entry) system += `\n${entry}`;
  yield { type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId };
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  // One message ID per assistant step: text after a tool result starts a new
  // message, like the classic mode (splitTextAtToolCalls). Tool calls attach
  // to the current text message via parentMessageId.
  let messageId: string | undefined;
  let afterToolCall = false;
  let steps = 0;
  let phase: "text" | "calling" | "results" = "text";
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
  const repeatKey = (toolName: string, args: unknown) =>
    createHash("sha256")
      .update(`${toolName}:${JSON.stringify(args ?? null)}`)
      .digest("hex");
  try {
    const stream = chat({
      adapter: adapter(options.model),
      messages: messages as never,
      systemPrompts: system ? [system] : [],
      tools: options.tools.map((tool) =>
        toolDefinition({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters as SchemaInput,
        }).server((args) => {
          const key = repeatKey(tool.name, args);
          const count = (callCounts.get(key) ?? 0) + 1;
          callCounts.set(key, count);
          if (count > REPEAT_RUN_LIMIT) {
            stuckLoop = true;
            return `Error: tool ${tool.name} has now been called ${count} times with identical ` +
              "arguments. The run is stuck in a loop and has been stopped. Do not call this tool again.";
          }
          if (count > REPEAT_EXEC_LIMIT)
            return `Error: identical call to ${tool.name} repeated ${count} times. Do different work, or finish the task.`;
          return tool.execute(args);
        }),
      ),
      agentLoopStrategy: (state) =>
        maxIterations(options.maxSteps)(state) &&
        (options.shouldContinue?.() ?? true) &&
        !stuckLoop,
      abortController: controller,
      threadId: input.threadId,
      runId: input.runId,
    });
    for await (const chunk of stream) {
      if (signal.aborted) return;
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
          yield {
            type: EventType.TOOL_CALL_START,
            toolCallId: chunk.toolCallId,
            toolCallName: chunk.toolCallName,
            ...(messageId ? { parentMessageId: messageId } : {}),
          };
          break;
        case EventType.TOOL_CALL_ARGS:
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
          yield textOnlyToolResult({
            type: EventType.TOOL_CALL_RESULT,
            messageId: chunk.messageId,
            toolCallId: chunk.toolCallId,
            role: "tool",
            content: chunk.content,
          } as BaseEvent);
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
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (!signal.aborted)
    yield { type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId };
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

// Local OpenAI-compatible mock server for the recorded demo (replaces
// Local OpenAI-compatible mock server for the recorded demo (the handoff's step 6). Serves POST /v1/chat/completions as SSE,
// streaming one fixture response per registered model.
// ponytail: one fixture per model, no content-parts, no chaos, no recording.
// If a demo needs streaming fixtures, add a second `on()` argument.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  name?: string;
  tool_calls?: ToolCallMessage[];
  tool_call_id?: string;
}
export interface ContentPart {
  type: "text";
  text: string;
}
export interface ToolCallMessage {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: { type: "function"; function: { name: string; parameters: unknown } }[];
  stream?: boolean;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}
export interface FixtureResponse {
  content?: string;
  toolCalls?: ToolCall[];
}
type ResponseFactory = (
  request: ChatCompletionRequest,
) => FixtureResponse | Promise<FixtureResponse>;

/** Text of a message content, which may be a string or content parts. */
export function getTextContent(content: ChatMessage["content"]): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => part.text).join("");
  return null;
}

interface DemoMockOptions {
  host?: string;
  port?: number;
  latency?: number;
  chunkSize?: number;
}

interface DemoMock {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly url: string;
  getRequests(): ChatCompletionRequest[];
  on(
    match: { model: string },
    response: ResponseFactory,
    opts?: { streamingProfile?: { ttft?: number } },
  ): this;
}

export function createDemoMock(options: DemoMockOptions = {}): DemoMock {
  const latency = options.latency ?? 80;
  const chunkSize = options.chunkSize ?? 14;
  const fixtures = new Map<string, { response: ResponseFactory; ttft: number }>();
  const requests: ChatCompletionRequest[] = [];
  let server: Server | undefined;
  let host = "127.0.0.1";
  let port = 0;
  const mock: DemoMock = {
    async start() {
      server = createServer(handle);
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(port, host, () => {
          const address = server?.address();
          if (typeof address === "object" && address) {
            port = address.port;
            host = address.address;
          }
          resolve();
        });
      });
    },
    async stop() {
      await new Promise<void>((resolve, reject) => {
        server?.close((error) => (error ? reject(error) : resolve()));
      });
      server = undefined;
    },
    get url() {
      return `http://${host}:${port}`;
    },
    getRequests() {
      return requests;
    },
    on(match, response, opts) {
      fixtures.set(match.model, { response, ttft: opts?.streamingProfile?.ttft ?? 0 });
      return mock;
    },
  };
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const sse = (res: ServerResponse, chunk: unknown) =>
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  const frame = (id: string, model: string, delta: unknown, finishReason: string | null) => ({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  async function handle(request: IncomingMessage, res: ServerResponse) {
    if (!request.url || !request.url.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = (await new Promise<string>((resolve, reject) => {
      let data = "";
      request.on("data", (part) => (data += part));
      request.on("error", reject);
      request.on("end", () => resolve(data));
    })) as string;
    const parsed = JSON.parse(body) as ChatCompletionRequest;
    requests.push(parsed);
    const fixture = fixtures.get(parsed.model);
    if (!fixture) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unknown model ${parsed.model}` } }));
      return;
    }
    const response = await fixture.response(parsed);
    const id = `chatcmpl-${Math.random().toString(36).slice(2)}`;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.on("close", () => (closed = true));
    let closed = false;
    const abort = () => closed;
    if (fixture.ttft) await delay(fixture.ttft);
    if (abort()) return;
    if (response.content) {
      for (let index = 0; index < response.content.length; index += chunkSize) {
        if (abort()) return;
        sse(
          res,
          frame(
            id,
            parsed.model,
            { role: "assistant", content: response.content.slice(index, index + chunkSize) },
            null,
          ),
        );
        if (index + chunkSize < response.content.length) await delay(latency);
      }
    }
    if (response.toolCalls?.length) {
      for (let index = 0; index < response.toolCalls.length; index += 1) {
        const call = response.toolCalls[index];
        sse(
          res,
          frame(
            id,
            parsed.model,
            {
              tool_calls: [
                {
                  index,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: "" },
                },
              ],
            },
            null,
          ),
        );
        for (let cursor = 0; cursor < call.arguments.length; cursor += chunkSize) {
          if (abort()) return;
          await delay(latency);
          sse(
            res,
            frame(
              id,
              parsed.model,
              {
                tool_calls: [
                  {
                    index,
                    function: { arguments: call.arguments.slice(cursor, cursor + chunkSize) },
                  },
                ],
              },
              null,
            ),
          );
        }
      }
      sse(res, frame(id, parsed.model, {}, "tool_calls"));
    } else {
      sse(res, frame(id, parsed.model, {}, "stop"));
    }
    res.write("data: [DONE]\n\n"); // bare OpenAI sentinel — JSON-encoding it would arrive as a string chunk
    res.end();
  }
  return mock;
}

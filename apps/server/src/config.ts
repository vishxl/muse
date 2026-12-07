import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

/** .env keys whose file value loses to a different value already set in the environment. */
export function shadowedEnvKeys(
  file: Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return Object.keys(file).filter((key) => env[key] !== undefined && env[key] !== file[key]);
}

if (existsSync(".env")) {
  // loadEnvFile never overrides existing variables. A stale shell or system-wide value
  // (for example OPENAI_API_KEY) would otherwise silently replace the .env setting.
  const shadowed = shadowedEnvKeys(parseEnv(readFileSync(".env", "utf8")));
  process.loadEnvFile(".env");
  if (shadowed.length)
    console.warn(
      `[OpenMuse] Using ${shadowed.join(", ")} from the environment instead of .env. ` +
        (shadowed.length === 1
          ? "Unset it to use the .env value."
          : "Unset them to use the .env values."),
    );
}

export interface Config {
  mode: "sample" | "live";
  port: number;
  host: string;
  publicUrl: string;
  dataDir: string;
  databaseUrl?: string;
  accessKey?: string;
  encryptionKey?: string;
  model?: string;
  jevMode?: "off" | "sample" | "live";
  typesafeApiKey?: string;
  jevModel?: string;
  agentBackend: "sample" | "model" | "agui";
  agentUrl?: string;
  agentToken?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  googleRedirectUri: string;
  workerUrl?: string;
  workerToken?: string;
  taskWorkerEnabled?: boolean;
  /** Resume chat chains that outlived their SSE response or the process as
   * background jobs (Phase 1); disable to keep the legacy in-request behavior. */
  chatWorkerEnabled?: boolean;
  /** Concurrent tasks one worker executes; also bounds parallel sub-agents. */
  agentMaxParallel?: number;
  /** Park a model run after this long with no model token, tool call or result. */
  runInactivityTimeoutMs?: number;
  /** Hard wall-clock cap on one model run, however active it is. */
  runMaxDurationMs?: number;
  /** Times a timed-out run checkpoints state and starts a fresh run automatically. */
  maxAutoContinues?: number;
  /** Times a run that ended without completion gets one automatic follow-up. */
  maxCompletionNudges?: number;
  /** Continuation links one chat run chain may spend before parking. */
  maxChatContinues?: number;
  /** Per-task budget of automatic tool-error recoveries before escalation. */
  maxTaskRecoveries?: number;
  /** Mutating actions a task's mandate allows before the executor parks it. */
  taskMandateActions?: number;
  /** Days before a task's mandate expires (renewed by a human retry). */
  taskMandateDays?: number;
  /** Concurrent browser sessions the worker opens for one deployment. */
  maxBrowserSessions?: number;
  /** Close browser sessions idle this long, and evict LRU idle ones at the limit. */
  browserIdleTtlMs?: number;
  /** Composio API key: managed Gmail/Calendar connections without a Google Cloud project. */
  composioApiKey?: string;
  /** Composio API base for the project's environment (default: production backend). */
  composioBaseUrl?: string;
  webSearchEnabled?: boolean;
  computerEnabled?: boolean;
  computerImage?: string;
  computerDeploymentId?: string;
  computerProvider?: ComputerProvider;
  computerE2bTemplate?: string;
  e2bApiKey?: string;
  /** Opt-in alternate container runtime (e.g. "runsc" for gVisor). Unset = default runtime. */
  computerRuntime?: string;
  allowedOrigins: string[];
  trustProxy?: boolean;
}

export type ComputerProvider = "docker" | "e2b-desktop";

/** Pinned so live rankings do not shift when TypeSafe moves the `jev-latest` alias. */
export const defaultJevModel = "jev-1.13.0";

// Threads live in the server's own database; no external key is required.
export function required(name: string, message: string, value = process.env[name]): string {
  if (!value?.trim()) throw new Error(message);
  return value.trim();
}

/** Accept a full worker URL, or host:port from a platform that omits the scheme. */
export function browserWorkerUrl(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.includes("://") ? trimmed : `http://${trimmed}`;
}

// Provider SDKs retry transient failures before the response starts, with
// exponential backoff: OpenAI and Anthropic retry HTTP 408, 409, 429, 5xx and
// connection errors and honor retry-after; Gemini retries 408, 429, 500, 502,
// 503 and 504. Other 4xx responses such as 400, 401 and 403 fail on the first
// attempt, and a stream that fails after it starts is not retried. External
// writes never re-fire here: they are dispatched outside the model loop through
// reviewed, idempotency-keyed actions.
export const MODEL_MAX_RETRIES = 2;
/** True when the configured backend can actually run a turn. */
export function agentConfigured(config: Config) {
  return (
    config.agentBackend === "sample" ||
    (config.agentBackend === "agui"
      ? Boolean(config.agentUrl)
      : Boolean(
          config.model &&
            (process.env.OPENAI_API_KEY ||
              process.env.ANTHROPIC_API_KEY ||
              process.env.GOOGLE_API_KEY),
        ))
  );
}

export function readConfig(): Config {
  const mode = process.env.WORKSPACE_MODE ?? "sample";
  if (mode !== "sample" && mode !== "live")
    throw new Error("WORKSPACE_MODE must be sample or live");
  const backend = process.env.AGENT_BACKEND ?? (mode === "sample" ? "sample" : "model");
  if (backend !== "sample" && backend !== "model" && backend !== "agui")
    throw new Error("AGENT_BACKEND must be sample, model or agui");
  if (mode === "live" && backend === "sample")
    throw new Error("Live workspaces cannot use the sample agent");
  const jevMode = process.env.JEV_MODE ?? "off";
  if (jevMode !== "off" && jevMode !== "sample" && jevMode !== "live")
    throw new Error("JEV_MODE must be off, sample or live");
  const typesafeApiKey = process.env.TYPESAFE_API_KEY?.trim();
  if (jevMode === "live" && !typesafeApiKey)
    throw new Error("JEV_MODE=live requires a nonblank TYPESAFE_API_KEY");
  const computerProvider = process.env.COMPUTER_PROVIDER?.trim() || "docker";
  if (computerProvider !== "docker" && computerProvider !== "e2b-desktop")
    throw new Error("COMPUTER_PROVIDER must be docker or e2b-desktop");
  const e2bApiKey = process.env.E2B_API_KEY?.trim();
  if (process.env.COMPUTER_ENABLED === "true" && computerProvider === "e2b-desktop") {
    if (!e2bApiKey)
      throw new Error("COMPUTER_PROVIDER=e2b-desktop requires a nonblank E2B_API_KEY");
    // Sandboxes are matched by metadata across the whole E2B team, and every default
    // install would otherwise derive the same deployment label from localhost:8787.
    if (!process.env.COMPUTER_DEPLOYMENT_ID?.trim())
      throw new Error(
        "COMPUTER_PROVIDER=e2b-desktop requires a unique COMPUTER_DEPLOYMENT_ID, e.g. from `openssl rand -hex 12`",
      );
  }
  const port = Number(process.env.PORT ?? 8787);
  const publicUrl = process.env.PUBLIC_API_URL ?? `http://localhost:${port}`;
  const config: Config = {
    mode,
    port,
    host: process.env.HOST ?? "127.0.0.1",
    publicUrl,
    dataDir: resolve(process.env.DATA_DIR ?? ".openmuse"),
    databaseUrl: process.env.DATABASE_URL,
    accessKey: process.env.OPENMUSE_ACCESS_KEY,
    encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
    model: process.env.MODEL,
    jevMode,
    typesafeApiKey,
    jevModel: process.env.JEV_MODEL?.trim() || defaultJevModel,
    agentBackend: backend,
    agentUrl: process.env.AGENT_URL,
    agentToken: process.env.AGENT_TOKEN,
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    googleRedirectUri: `${publicUrl}/api/google/callback`,
    workerUrl: browserWorkerUrl(process.env.BROWSER_WORKER_URL),
    workerToken: process.env.WORKER_TOKEN,
    taskWorkerEnabled: process.env.TASK_WORKER_ENABLED !== "false",
    chatWorkerEnabled: process.env.CHAT_WORKER_ENABLED !== "false",
    // Number.isFinite, not `|| default`: a zero action budget is a valid
    // (immediately parking) mandate, not "unset".
    taskMandateActions: Number.isFinite(Number(process.env.TASK_MANDATE_ACTIONS))
      ? Number(process.env.TASK_MANDATE_ACTIONS)
      : 200,
    taskMandateDays: Number.isFinite(Number(process.env.TASK_MANDATE_DAYS))
      ? Number(process.env.TASK_MANDATE_DAYS)
      : 7,
    // ponytail: one number bounds both the worker pool and parallel sub-agents;
    // split them only if sub-agents ever need a separate budget.
    agentMaxParallel: Math.max(1, Math.min(10, Number(process.env.AGENT_MAX_PARALLEL ?? 3) || 3)),
    runInactivityTimeoutMs: Math.max(
      1000,
      Number(process.env.RUN_INACTIVITY_TIMEOUT_MS ?? 600_000) || 600_000,
    ),
    runMaxDurationMs: Math.max(
      5000,
      Number(process.env.RUN_MAX_DURATION_MS ?? 1_800_000) || 1_800_000,
    ),
    maxAutoContinues: Math.max(0, Number(process.env.MAX_AUTO_CONTINUES ?? 3) || 0),
    maxCompletionNudges: Math.max(0, Number(process.env.MAX_COMPLETION_NUDGES ?? 2) || 0),
    maxChatContinues: Math.max(0, Number(process.env.MAX_CHAT_CONTINUES ?? 3) || 0),
    maxTaskRecoveries: Math.max(0, Number(process.env.MAX_TASK_RECOVERIES ?? 6) || 0),
    maxBrowserSessions: Math.max(1, Number(process.env.MAX_BROWSER_SESSIONS ?? 3) || 3),
    browserIdleTtlMs: Math.max(1000, Number(process.env.BROWSER_IDLE_TTL_MS ?? 180_000) || 180_000),
    webSearchEnabled: process.env.WEB_SEARCH_ENABLED !== "false",
    computerEnabled: process.env.COMPUTER_ENABLED === "true",
    computerImage: process.env.COMPUTER_IMAGE ?? "openmuse-computer:local",
    // A blank line from .env is unset; otherwise every such install would share one name.
    computerDeploymentId: process.env.COMPUTER_DEPLOYMENT_ID?.trim() || undefined,
    computerProvider,
    computerE2bTemplate: process.env.COMPUTER_E2B_TEMPLATE?.trim() || "desktop",
    e2bApiKey,
    computerRuntime: /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(
      process.env.COMPUTER_RUNTIME?.trim() ?? "",
    )
      ? process.env.COMPUTER_RUNTIME!.trim()
      : undefined,
    composioApiKey: process.env.COMPOSIO_API_KEY?.trim() || undefined,
    composioBaseUrl: process.env.COMPOSIO_BASE_URL?.trim() || undefined,
    allowedOrigins: (
      process.env.ALLOWED_ORIGINS ?? "http://localhost:8081,http://127.0.0.1:8081"
    ).split(","),
    // Only trust X-Forwarded-For/X-Real-IP when the deployment is known to sit
    // behind a proxy that sets them; otherwise a direct caller can spoof them.
    trustProxy: process.env.TRUST_PROXY === "true",
  };
  if (
    mode === "live" &&
    (!config.accessKey || config.accessKey.length < 24 || !config.encryptionKey)
  )
    throw new Error(
      "Live mode requires OPENMUSE_ACCESS_KEY (24+ characters) and TOKEN_ENCRYPTION_KEY (32-byte base64)",
    );
  if (mode === "sample" && !["127.0.0.1", "localhost", "::1"].includes(config.host))
    throw new Error("Sample workspace is local-only. HOST must be a loopback address.");
  return config;
}

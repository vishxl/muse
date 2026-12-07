import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { EgressPolicy } from "../../../packages/domain/src/egress.ts";
import type { BrowserSession } from "../../../packages/domain/src/index.ts";
import type { Auth } from "./auth.ts";
import { browserConsole } from "./browser-console.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Files } from "./files.ts";

const sessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  status: z.enum(["idle", "active", "closed", "error"]),
  updatedAt: z.string(),
});
const readSchema = z.object({
  url: z.string(),
  title: z.string().max(300),
  text: z.string().max(100_000),
  truncated: z.boolean(),
});
const failureSchema = z.object({
  id: z.string(),
  name: z.string(),
  code: z.string(),
  message: z.string(),
  createdAt: z.string(),
});
type ChatBrowser = { id: string; sessionId: string };

const BROWSER_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertSessionId(id: string): void {
  if (!BROWSER_SESSION_ID.test(id)) throw new AppError("Browser session not found", 404);
}

/**
 * Accept bare hosts ("nextbillion.ai") like the address bar does, and
 * normalize to an absolute HTTP(S) URL. Chat tools use this so the model is
 * never punished for the URL form a person would type.
 */
export function webAddress(value: string): string {
  const input = value.trim();
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      /\s/.test(input)
    )
      throw new Error("Invalid address");
    return url.href;
  } catch {
    throw new AppError(
      "Invalid web address: only public HTTP(S) URLs like https://nextbillion.ai can be read",
      422,
    );
  }
}

export class BrowserService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private health?: { checkedAt: number; reachable: Promise<boolean> };
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly auth: Auth,
    private readonly files: Files,
    private readonly now: () => number = Date.now,
  ) {}
  /** Whether the configured worker answers its health check, cached briefly for snapshots. */
  reachable(): Promise<boolean> {
    if (!this.config.workerUrl || !this.config.workerToken) return Promise.resolve(false);
    const now = this.now();
    if (this.health && now - this.health.checkedAt < 15_000) return this.health.reachable;
    const reachable = fetch(`${this.config.workerUrl}/health`, {
      signal: AbortSignal.timeout(2000),
    }).then(
      (response) => response.ok,
      () => false,
    );
    this.health = { checkedAt: now, reachable };
    return reachable;
  }
  private async serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.queues.set(id, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(id) === next) this.queues.delete(id);
    }
  }
  private async request(path: string, body?: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.config.workerUrl || !this.config.workerToken)
      throw new AppError("Browser worker is not configured. Start it using the setup guide.", 503);
    let response: Response;
    try {
      response = await fetch(`${this.config.workerUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${this.config.workerToken}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(45000)])
          : AbortSignal.timeout(45000),
      });
    } catch {
      signal?.throwIfAborted();
      throw new AppError(
        "Browser worker is unavailable. Check that its container is running.",
        503,
      );
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new AppError(
        typeof payload?.error?.message === "string"
          ? payload.error.message
          : "Browser request failed",
        502,
        typeof payload?.error?.code === "string" ? payload.error.code : undefined,
      );
    }
    return response;
  }
  async get(owner: string, id: string) {
    assertSessionId(id);
    const value = await this.db.get<BrowserSession>(owner, "browsers", id);
    if (!value) throw new AppError("Browser session not found", 404);
    return value;
  }
  decorate(owner: string, session: BrowserSession) {
    return {
      ...session,
      consoleUrl: this.auth.sign(owner, `/api/browsers/${session.id}/console`),
      previewUrl: this.auth.sign(owner, `/api/browsers/${session.id}/preview`),
    };
  }
  private async save(owner: string, payload: unknown, expectedId: string) {
    const session = sessionSchema.parse(payload);
    if (session.id !== expectedId)
      throw new AppError("Browser worker returned a different session", 502);
    await this.db.put(owner, "browsers", session);
    return this.decorate(owner, session);
  }
  async create(owner: string, url: string, signal?: AbortSignal) {
    const id = randomUUID();
    // Record ownership before calling the worker, including when its response is lost.
    await this.db.put(owner, "browsers", {
      id,
      url,
      title: "New browser session",
      status: "idle",
      updatedAt: new Date().toISOString(),
    });
    return this.reopen(owner, id, url, signal);
  }
  private async openOwned(owner: string, id: string, url?: string, signal?: AbortSignal) {
    const value = await this.get(owner, id);
    const target = url ?? value.url;
    // Egress policy (M4): sent with the session-create body only when the owner
    // configured one; the worker keeps its default posture otherwise.
    const policy = await this.db.get<EgressPolicy>(owner, "egress-policies", "default");
    const body = {
      id,
      url: target,
      ...(policy && policy.mode !== "default" ? { policy } : {}),
    };
    try {
      const response = await this.request("/sessions", body, signal);
      return await this.save(owner, await response.json(), id);
    } catch (error) {
      signal?.throwIfAborted();
      // The worker caps concurrent Chromium sessions. Sessions from finished or
      // crashed runs linger idle, so free the owner's idle ones (TTL first, then
      // least-recently-used) and retry before reporting the limit. The limit
      // error only stands when every session is active; it then lists them so
      // the agent can close one itself.
      if (error instanceof AppError && error.code === "SESSION_LIMIT") {
        const ttl = this.config.browserIdleTtlMs ?? 180_000;
        const freed =
          (await this.closeIdle(owner, id, ttl)) > 0 || Boolean(await this.evictLruIdle(owner, id));
        if (freed) {
          try {
            const response = await this.request("/sessions", body, signal);
            return await this.save(owner, await response.json(), id);
          } catch (retryError) {
            // Still capped after freeing: report the detailed listing below
            // instead of the worker's one-line message.
            if (!(retryError instanceof AppError && retryError.code === "SESSION_LIMIT"))
              throw retryError;
          }
        }
        const sessions = await this.db.list<BrowserSession>(owner, "browsers");
        const open = sessions
          .filter((s) => s.id !== id && s.status !== "closed")
          .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
        await this.save(
          owner,
          { ...value, url: target, status: "error", updatedAt: new Date().toISOString() },
          id,
        );
        throw new AppError(
          `All ${open.length} browser session${open.length === 1 ? "" : "s"} are active. ` +
            `Close one before opening another: ${open
              .map((s) => `${s.id.slice(0, 8)} (last used ${s.updatedAt})`)
              .join(", ")}.`,
          409,
          "SESSION_LIMIT",
        );
      }
      await this.save(
        owner,
        { ...value, url: target, status: "error", updatedAt: new Date().toISOString() },
        id,
      );
      throw error;
    }
  }

  /** Close sessions idle past `ttlMs`; returns how many were closed. */
  private async closeIdle(owner: string, keepId: string, ttlMs: number) {
    const cutoff = Date.now() - ttlMs;
    const sessions = await this.db.list<BrowserSession>(owner, "browsers");
    let closed = 0;
    for (const session of sessions) {
      if (session.id === keepId || session.status === "closed") continue;
      if (new Date(session.updatedAt).getTime() > cutoff) continue;
      await this.close(owner, session.id).catch(() => {});
      closed++;
    }
    return closed;
  }
  /** Evict the least-recently-used open session, whatever its age. */
  private async evictLruIdle(owner: string, keepId: string): Promise<BrowserSession | undefined> {
    const sessions = await this.db.list<BrowserSession>(owner, "browsers");
    const idle = sessions
      .filter((s) => s.id !== keepId && s.status === "idle")
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const victim = idle[0];
    if (!victim) return undefined;
    await this.close(owner, victim.id).catch(() => {});
    return victim;
  }
  /** Remediation hook for the recovery layer: close every TTL-idle session. */
  async closeIdleSessions(owner: string) {
    const closed = await this.closeIdle(owner, "", this.config.browserIdleTtlMs ?? 180_000);
    return closed > 0 || true;
  }
  reopen(owner: string, id: string, url?: string, signal?: AbortSignal) {
    return this.serial(id, () => this.openOwned(owner, id, url, signal));
  }
  navigate(owner: string, id: string, url: string) {
    return this.reopen(owner, id, url);
  }
  private async readOwned(owner: string, id: string, signal?: AbortSignal) {
    const session = await this.get(owner, id);
    const result = readSchema.parse(
      await (
        await this.request(`/sessions/${encodeURIComponent(id)}/read`, undefined, signal)
      ).json(),
    );
    await this.save(
      owner,
      {
        ...session,
        url: result.url,
        title: result.title,
        status: "active",
        updatedAt: new Date().toISOString(),
      },
      id,
    );
    return result;
  }
  read(owner: string, id: string) {
    return this.serial(id, () => this.readOwned(owner, id));
  }
  async observe(owner: string, url: string, existingId?: string, signal?: AbortSignal) {
    const id = existingId ?? (await this.create(owner, url, signal)).id;
    return this.serial(id, async () => {
      signal?.throwIfAborted();
      if (existingId) await this.openOwned(owner, id, url, signal);
      signal?.throwIfAborted();
      return { sessionId: id, ...(await this.readOwned(owner, id, signal)) };
    });
  }
  async observeForThread(owner: string, threadId: string, url: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // Persist the association before contacting the worker so failed/lost responses
    // and later chat turns keep using the same profile instead of exhausting its limit.
    const association =
      (await this.db.get<ChatBrowser>(owner, "chat-browsers", threadId)) ??
      (await this.db.insertIfAbsent(owner, "chat-browsers", {
        id: threadId,
        sessionId: randomUUID(),
      })) ??
      (await this.db.get<ChatBrowser>(owner, "chat-browsers", threadId));
    if (!association) throw new AppError("Could not reserve the chat browser session", 500);
    const id = association.sessionId;
    await this.db.insertIfAbsent(owner, "browsers", {
      id,
      url,
      title: "New browser session",
      status: "idle",
      updatedAt: new Date().toISOString(),
    });
    return this.serial(id, async () => {
      signal?.throwIfAborted();
      await this.openOwned(owner, id, url, signal);
      signal?.throwIfAborted();
      const page = await this.readOwned(owner, id, signal);
      signal?.throwIfAborted();
      return {
        sessionId: id,
        ...page,
        text: page.text.slice(0, 30_000),
        truncated: page.truncated || page.text.length > 30_000,
      };
    });
  }

  /**
   * Interactive action on the thread's own browser session (benchmark R6):
   * resolves the session from the chat-browsers binding, applies the action,
   * and returns the refreshed page. Throws when no session exists yet — the
   * model must call browse_web first to establish one.
   */
  async interactForThread(
    owner: string,
    threadId: string,
    action: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const association = await this.db.get<ChatBrowser>(owner, "chat-browsers", threadId);
    if (!association) throw new AppError("No browser session for this thread yet", 409);
    const id = association.sessionId;
    await this.serial(id, async () => {
      signal?.throwIfAborted();
      await this.get(owner, id);
      // Input the action inline — NOT via this.input(): it wraps the same
      // per-session serial queue, and nesting a serial op inside another serial
      // op deadlocks the queue (the inner waits behind the outer, the outer
      // waits for the inner) — every chat browser_type/click/press hung forever.
      await this.save(
        owner,
        await (await this.request(`/sessions/${encodeURIComponent(id)}/input`, action)).json(),
        id,
      );
    });
    const page = await this.readOwned(owner, id, signal);
    return {
      sessionId: id,
      ...page,
      text: page.text.slice(0, 30_000),
      truncated: page.truncated || page.text.length > 30_000,
    };
  }

  /** The takeover/live-view surface for the thread's browser session. */
  async takeoverForThread(owner: string, threadId: string) {
    const association = await this.db.get<ChatBrowser>(owner, "chat-browsers", threadId);
    if (!association) throw new AppError("No browser session for this thread yet", 409);
    const takeover = await this.takeover(owner, association.sessionId);
    return { sessionId: takeover.sessionId, session: takeover.session, preview: takeover.preview };
  }

  /** The takeover/live-view surface for one open session (delegated-task path):
   * the signed preview URL the app can open — it cannot fail to build, so the
   * handoff always carries a usable live view. */
  async takeover(owner: string, sessionId: string) {
    const session = await this.get(owner, sessionId);
    return {
      sessionId,
      session,
      preview: this.auth.sign(owner, `/api/browsers/${sessionId}/preview`),
    };
  }

  async close(owner: string, id: string) {
    return this.serial(id, async () => {
      await this.get(owner, id);
      return this.save(
        owner,
        await (await this.request(`/sessions/${encodeURIComponent(id)}/close`, {})).json(),
        id,
      );
    });
  }
  async preview(owner: string, id: string) {
    await this.get(owner, id);
    return this.request(`/sessions/${encodeURIComponent(id)}/screenshot`);
  }
  async input(owner: string, id: string, value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new AppError("A JSON object is required for browser input", 422);
    return this.serial(id, async () => {
      await this.get(owner, id);
      return this.save(
        owner,
        await (await this.request(`/sessions/${encodeURIComponent(id)}/input`, value)).json(),
        id,
      );
    });
  }
  async imports(owner: string, id: string) {
    return this.serial(id, () => this.importsOwned(owner, id));
  }
  private async importsOwned(owner: string, id: string) {
    await this.get(owner, id);
    const { downloads, failures } = z
      .object({
        downloads: z.array(
          z.object({ id: z.string(), name: z.string(), size: z.number(), mimeType: z.string() }),
        ),
        failures: z.array(failureSchema),
      })
      .parse(await (await this.request(`/sessions/${encodeURIComponent(id)}/downloads`)).json());
    const saved = [];
    for (const download of downloads) {
      const existing = await this.db.get<{ fileId: string }>(
        owner,
        "browser-downloads",
        download.id,
      );
      if (existing) {
        saved.push(this.files.signed(owner, await this.files.get(owner, existing.fileId)));
        continue;
      }
      const response = await this.request(
        `/sessions/${encodeURIComponent(id)}/downloads/${encodeURIComponent(download.id)}`,
      );
      const file = await this.files.import(
        owner,
        download.name,
        new Uint8Array(await response.arrayBuffer()),
        `Browser · ${id}`,
      );
      await this.db.put(owner, "browser-downloads", { id: download.id, fileId: file.id });
      saved.push(file);
    }
    return { files: saved, failures };
  }
  console(owner: string, id: string) {
    return browserConsole(this.auth.sign(owner, `/api/browsers/${id}/preview`));
  }
}

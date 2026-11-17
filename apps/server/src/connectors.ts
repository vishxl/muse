import { z } from "zod";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

/**
 * Managed connectors via Composio's MCP gateway (connect.composio.dev/mcp).
 * A local install connects Gmail and Google Calendar without creating a
 * Google Cloud project: the OAuth app, consent screen, token storage and
 * refresh all live at Composio, and OpenMuse reaches Gmail/Calendar through
 * the gateway's PROXY_EXECUTE meta-tool, so provider tokens never reach this
 * server. The gateway speaks MCP streamable HTTP and authenticates with the
 * dashboard's Sessions API key in the x-consumer-api-key header. Design
 * adapted from Rakazo's managed-catalog architecture (Apache-2.0) — NOTICE.
 */

const DEFAULT_MCP_URL = "https://connect.composio.dev/mcp";
export const TOOLKITS = ["gmail", "googlecalendar"] as const;
export type Toolkit = (typeof TOOLKITS)[number];

export interface ConnectorAccount {
  id: Toolkit;
  /** Composio connected-account id (e.g. googlecalendar_glazer-ovated); null until known. */
  connectedAccountId: string | null;
  status: "pending" | "active" | "failed";
  account?: string;
}

const managedResult = z.object({
  successful: z.boolean().optional(),
  data: z
    .object({
      results: z
        .record(
          z.string(),
          z.object({
            toolkit: z.string().optional(),
            status: z.string().optional(),
            redirect_url: z.string().optional(),
            accounts: z
              .array(
                z.object({
                  id: z.string(),
                  status: z.string(),
                  is_default: z.boolean().optional(),
                  user_info: z.unknown().optional(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

export class Connectors {
  constructor(
    private readonly db: Store,
    private readonly config: Config,
  ) {}

  configured(): boolean {
    return Boolean(this.config.composioApiKey);
  }

  private url(): string {
    return this.config.composioBaseUrl?.replace(/\/$/, "") || DEFAULT_MCP_URL;
  }

  /**
   * One MCP tools/call against the gateway. The gateway is stateless with key
   * auth: no initialize handshake or session id is required. Responses arrive
   * as SSE `data:` frames whose result carries the payload as JSON text.
   */
  private async call(tool: string, args: unknown): Promise<unknown> {
    if (!this.configured())
      throw new AppError(
        "Set COMPOSIO_API_KEY on the server to connect Gmail and Calendar without a Google Cloud project",
        503,
      );
    let response: Response;
    try {
      response = await fetch(this.url(), {
        method: "POST",
        headers: {
          "x-consumer-api-key": this.config.composioApiKey ?? "",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("Composio is unreachable; check the network", 502);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new AppError(
        `Composio rejected the request (${response.status}): ${detail.slice(0, 200)}`,
        response.status === 401 ? 503 : 502,
      );
    }
    const text = await response.text();
    const frames = [...text.matchAll(/^data: (.+)$/gm)].map((m) => m[1]);
    let payload: unknown;
    for (const frame of frames) {
      const parsed = z
        .object({
          result: z
            .object({
              content: z.array(z.object({ type: z.string(), text: z.string() })).optional(),
            })
            .optional(),
          error: z.object({ message: z.string() }).optional(),
        })
        .safeParse(JSON.parse(frame));
      if (!parsed.success) continue;
      if (parsed.data.error)
        throw new AppError(`Composio error: ${parsed.data.error.message.slice(0, 200)}`, 502);
      const content = parsed.data.result?.content?.[0]?.text;
      if (content !== undefined) payload = JSON.parse(content);
    }
    if (payload === undefined) throw new AppError("Composio returned no usable result", 502);
    const managed = managedResult.safeParse(payload);
    if (managed.success && managed.data.data?.results) return managed.data.data;
    // Non-managed tools (PROXY_EXECUTE) return their payload directly.
    return payload;
  }

  private account(owner: string, toolkit: Toolkit) {
    return this.db.get<ConnectorAccount>(owner, "connector-accounts", toolkit);
  }

  async status(owner: string): Promise<ConnectorAccount[]> {
    const records = await this.db.list<ConnectorAccount>(owner, "connector-accounts");
    return TOOLKITS.map(
      (toolkit) =>
        records.find((r) => r.id === toolkit) ?? {
          id: toolkit,
          connectedAccountId: null,
          status: "pending" as const,
        },
    );
  }

  /**
   * Start (or restart) a connection: the gateway mints a hosted auth link.
   * The user opens the link; Composio finishes the OAuth flow with its own
   * managed Google app.
   */
  async connect(owner: string, toolkit: Toolkit, publicUrl: string): Promise<{ authUrl: string }> {
    if (!TOOLKITS.includes(toolkit)) throw new AppError("Unknown toolkit", 404);
    const data = (await this.call("COMPOSIO_MANAGE_CONNECTIONS", {
      toolkits: [{ name: toolkit, action: "add" }],
    })) as { results?: Record<string, { redirect_url?: string }> };
    const link = data.results?.[toolkit]?.redirect_url;
    if (!link) throw new AppError(`Composio did not return an auth link for ${toolkit}`, 502);
    await this.db.put(owner, "connector-accounts", {
      id: toolkit,
      connectedAccountId: null,
      status: "pending",
    } satisfies ConnectorAccount);
    void publicUrl;
    return { authUrl: link };
  }

  /** Re-check the connection with Composio and update the local record. */
  async refresh(owner: string, toolkit: Toolkit): Promise<ConnectorAccount> {
    const data = (await this.call("COMPOSIO_MANAGE_CONNECTIONS", {
      toolkits: [{ name: toolkit, action: "list" }],
    })) as {
      results?: Record<
        string,
        { accounts?: { id: string; status: string; user_info?: { summary?: string } }[] }
      >;
    };
    const accounts = data.results?.[toolkit]?.accounts ?? [];
    const active = accounts.find((a) => a.status === "active");
    const next: ConnectorAccount = {
      id: toolkit,
      connectedAccountId: (active ?? accounts[0])?.id ?? null,
      status: active
        ? "active"
        : accounts.some((a) => a.status === "failed")
          ? "failed"
          : "pending",
      account:
        typeof active?.user_info === "object" && active?.user_info && "summary" in active.user_info
          ? String(active.user_info.summary)
          : undefined,
    };
    await this.db.put(owner, "connector-accounts", next);
    return next;
  }

  async disconnect(owner: string, toolkit: Toolkit) {
    const record = await this.account(owner, toolkit);
    if (record?.connectedAccountId) {
      await this.call("COMPOSIO_MANAGE_CONNECTIONS", {
        toolkits: [{ name: toolkit, action: "remove", account_id: record.connectedAccountId }],
      }).catch(() => {});
    }
    await this.db.remove(owner, "connector-accounts", toolkit);
  }

  /**
   * Call a provider API through PROXY_EXECUTE: Composio injects the connected
   * account's credentials server-side, so no token is ever stored or returned
   * here.
   */
  async proxy(
    owner: string,
    toolkit: Toolkit,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    endpoint: string,
    body?: unknown,
  ): Promise<unknown> {
    const record = await this.account(owner, toolkit);
    if (!record?.connectedAccountId || record.status !== "active")
      throw new AppError(
        `Connect ${toolkit} in Connections first (requires COMPOSIO_API_KEY on the server)`,
        409,
      );
    // The gateway wraps the provider response: {successful, data:{status,
    // headers, data}, error} — the provider's own JSON sits at data.data.
    const payload = (await this.call("COMPOSIO_PROXY_EXECUTE", {
      toolkit_slug: toolkit,
      endpoint,
      method,
      body,
    })) as {
      successful?: boolean;
      data?: { status?: number; data?: unknown };
      error?: string;
    };
    if (payload.successful === false)
      throw new AppError(
        `Composio proxy call failed: ${String(payload.error ?? "unknown").slice(0, 200)}`,
        502,
      );
    const status = typeof payload.data?.status === "number" ? payload.data.status : 200;
    if (status >= 400) throw new AppError(`Provider API error (${status})`, 502);
    return payload.data?.data;
  }

  /** True when this owner's Gmail read/write runs through Composio. */
  async active(owner: string, toolkit: Toolkit): Promise<boolean> {
    const record = await this.account(owner, toolkit);
    return record?.status === "active";
  }
}

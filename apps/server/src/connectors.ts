import { z } from "zod";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

/**
 * Managed connector catalogs, Composio first. A local install connects Gmail
 * and Google Calendar without creating a Google Cloud project: the OAuth app,
 * consent screen, token storage and refresh all live at the provider, and
 * OpenMuse reaches Gmail/Calendar through the provider's proxy execution, so
 * provider tokens never reach this server. Design adapted from Rakazo's
 * managed-catalog integration architecture (github.com/elie222/rakazo,
 * Apache-2.0) — see NOTICE.
 */

const DEFAULT_BASE = "https://backend.composio.dev";
export const TOOLKITS = ["gmail", "googlecalendar"] as const;
export type Toolkit = (typeof TOOLKITS)[number];

export interface ConnectorAccount {
  id: Toolkit;
  /** Composio connected-account nanoid; null until the hosted flow completes. */
  connectedAccountId: string | null;
  status: "pending" | "active" | "failed";
  account?: string;
}

const accountResponse = z.object({
  nanoid: z.string(),
  status: z.string(),
  data: z.unknown().optional(),
});

export class Connectors {
  constructor(
    private readonly db: Store,
    private readonly config: Config,
  ) {}

  configured(): boolean {
    return Boolean(this.config.composioApiKey);
  }

  private base(): string {
    return this.config.composioBaseUrl?.replace(/\/$/, "") || DEFAULT_BASE;
  }

  private headers(): HeadersInit {
    return {
      "x-api-key": this.config.composioApiKey ?? "",
      "Content-Type": "application/json",
    };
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
   * Start (or restart) a connection: ask Composio for a connected account and
   * hosted auth link. The user opens the link; Composio finishes the OAuth
   * flow with its managed Google app.
   */
  async connect(owner: string, toolkit: Toolkit, publicUrl: string): Promise<{ authUrl: string }> {
    if (!this.configured())
      throw new AppError(
        "Set COMPOSIO_API_KEY on the server to connect Gmail and Calendar without a Google Cloud project",
        503,
      );
    if (!TOOLKITS.includes(toolkit)) throw new AppError("Unknown toolkit", 404);
    const response = await fetch(`${this.base()}/api/v3.1/connected_accounts`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        auth_config: { toolkit, auth_scheme: "OAUTH2" },
        user_id: owner,
      }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new AppError(
        `Composio could not start the ${toolkit} connection (${response.status}): ${detail.slice(0, 200)}`,
        502,
      );
    }
    const created = accountResponse.parse(await response.json());
    // Composio returns a redirect URL for managed auth; prefer an explicit
    // auth-link session when the create response does not carry one.
    const linkResponse = await fetch(
      `${this.base()}/api/v3.1/connected_accounts/${created.nanoid}/link`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({}),
      },
    );
    const link = linkResponse.ok
      ? z.object({ redirect_url: z.string().url() }).parse(await linkResponse.json()).redirect_url
      : null;
    await this.db.put(owner, "connector-accounts", {
      id: toolkit,
      connectedAccountId: created.nanoid,
      status: "pending",
    } satisfies ConnectorAccount);
    if (!link) throw new AppError("Composio did not return an auth link; check the dashboard", 502);
    void publicUrl;
    return { authUrl: link };
  }

  /** Re-check a pending connection with Composio and update the local record. */
  async refresh(owner: string, toolkit: Toolkit): Promise<ConnectorAccount> {
    const record = await this.account(owner, toolkit);
    if (!record?.connectedAccountId)
      throw new AppError("No connection started for this toolkit", 404);
    const response = await fetch(
      `${this.base()}/api/v3.1/connected_accounts/${record.connectedAccountId}`,
      { headers: this.headers() },
    );
    if (!response.ok)
      throw new AppError(`Composio did not answer for this connection (${response.status})`, 502);
    const details = accountResponse.parse(await response.json());
    const next: ConnectorAccount = {
      ...record,
      status:
        details.status === "ACTIVE" ? "active" : details.status === "FAILED" ? "failed" : "pending",
    };
    await this.db.put(owner, "connector-accounts", next);
    return next;
  }

  async disconnect(owner: string, toolkit: Toolkit) {
    const record = await this.account(owner, toolkit);
    if (record?.connectedAccountId) {
      await fetch(`${this.base()}/api/v3.1/connected_accounts/${record.connectedAccountId}`, {
        method: "DELETE",
        headers: this.headers(),
      }).catch(() => {});
    }
    await this.db.remove(owner, "connector-accounts", toolkit);
  }

  /**
   * Call a provider API through Composio's proxy execute: Composio injects the
   * connected account's credentials server-side, so no token is ever stored or
   * returned here.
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
    const response = await fetch(`${this.base()}/api/v3.1/tools/execute/proxy`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        endpoint,
        method,
        connected_account_id: record.connectedAccountId,
        body,
      }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new AppError(
        `Composio proxy call failed (${response.status}): ${detail.slice(0, 200)}`,
        502,
      );
    }
    const payload = z
      .object({ status: z.number(), data: z.unknown() })
      .parse(await response.json());
    if (payload.status >= 400) throw new AppError(`Provider API error (${payload.status})`, 502);
    return payload.data;
  }

  /** True when this owner's Gmail read/write runs through Composio. */
  async active(owner: string, toolkit: Toolkit): Promise<boolean> {
    const record = await this.account(owner, toolkit);
    return record?.status === "active";
  }
}

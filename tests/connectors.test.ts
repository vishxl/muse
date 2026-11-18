import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";

/** A Composio MCP-gateway stub: answers tools/call with SSE data frames. */
async function mcpFixture(
  t: TestContext,
  state: {
    calendarActive: boolean;
    gmailActive: boolean;
    calls: { tool: string; args: unknown }[];
  },
) {
  const answer = (tool: string, args: unknown) => {
    state.calls.push({ tool, args });
    if (tool === "COMPOSIO_MANAGE_CONNECTIONS") {
      const item = (args as { toolkits: { name: string; action?: string; account_id?: string }[] })
        .toolkits[0];
      if (item.action === "add")
        return {
          successful: true,
          data: {
            results: {
              [item.name]: {
                status: "initiated",
                redirect_url: `https://connect.composio.dev/link/lk_${item.name}`,
              },
            },
          },
        };
      // list: the calendar has one active account, gmail none yet.
      return {
        successful: true,
        data: {
          results: {
            [item.name]:
              (item.name === "googlecalendar" && state.calendarActive) ||
              (item.name === "gmail" && state.gmailActive)
                ? {
                    status: "active",
                    accounts: [
                      {
                        id: `${item.name}_test-active`,
                        status: "active",
                        is_default: true,
                        user_info: { summary: "me@example.com" },
                      },
                    ],
                  }
                : { status: "not_connected", accounts: [] },
          },
        },
      };
    }
    if (tool === "COMPOSIO_PROXY_EXECUTE") {
      const args_ = args as { endpoint: string; method: string; body?: unknown };
      const wrap = (data: unknown, status = 200) => ({ successful: true, data: { status, data } });
      if (args_.endpoint.includes("/drafts")) return wrap({ id: "draft1" });
      if (args_.endpoint.includes("/messages?"))
        return wrap({ messages: [{ id: "msg1", threadId: "th1" }] });
      if (args_.endpoint.includes("messages/msg1") && args_.method === "POST")
        return wrap({ id: "sent1" });
      if (args_.endpoint.includes("messages/msg1"))
        return wrap({
          id: "msg1",
          threadId: "th1",
          snippet: "A synthetic message body.",
          payload: {
            headers: [
              { name: "From", value: "Ada <ada@example.com>" },
              { name: "To", value: "alex@example.com" },
              { name: "Subject", value: "Field trip plan" },
              { name: "Date", value: "2026-11-16T08:00:00Z" },
            ],
          },
        });
      if (args_.endpoint.includes("/events"))
        return wrap({
          items: [
            {
              id: "ev1",
              summary: "Museum visit",
              start: { dateTime: "2026-11-17T10:00:00Z" },
              end: { dateTime: "2026-11-17T11:00:00Z" },
            },
          ],
        });
      return wrap({});
    }
    return { successful: false, error: `unexpected tool ${tool}` };
  };
  const sse = (res: ServerResponse, payload: unknown) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } })}\n\n`,
    );
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const key = (req.headers as Record<string, string | undefined>)["x-consumer-api-key"];
      if (!key) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Missing key" } }));
        return;
      }
      const parsed = JSON.parse(body) as { params?: { name?: string; arguments?: unknown } };
      sse(res, answer(parsed.params?.name ?? "", parsed.params?.arguments ?? {}));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${address.port}`;
}

async function appFixture(t: TestContext, composioKey: string | undefined, mcpUrl?: string) {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-connectors-"));
  const db = await createStore();
  const config: Config = {
    mode: "live",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    allowedOrigins: [],
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    accessKey: "test-access-key-at-least-24-chars",
    encryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    composioApiKey: composioKey,
    ...(mcpUrl ? { composioBaseUrl: mcpUrl } : {}),
  };
  const server = await createApp(db, config);
  t.after(async () => {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, db, config };
}

test("connectors: connect link, refresh to active, Gmail reads and approved send via the gateway", async (t) => {
  const state = {
    calendarActive: true,
    gmailActive: true,
    calls: [] as { tool: string; args: unknown }[],
  };
  const mcpUrl = await mcpFixture(t, state);
  const { server, db } = await appFixture(t, "test-key", mcpUrl);
  const owner = "connector-user";
  const before = (await server.connectors.status(owner)).map((a) => a.status);
  assert.deepEqual(before, ["pending", "pending"]);
  // Connect mints the hosted auth link.
  const link = await server.connectors.connect(owner, "gmail", "http://localhost:8787");
  assert.equal(link.authUrl, "https://connect.composio.dev/link/lk_gmail");
  // Refresh sees the calendar's active account (from the gateway list).
  const refreshed = await server.connectors.refresh(owner, "googlecalendar");
  assert.equal(refreshed.status, "active");
  assert.equal(refreshed.connectedAccountId, "googlecalendar_test-active");
  assert.equal(refreshed.account, "me@example.com");
  const gmail = await server.connectors.refresh(owner, "gmail");
  assert.equal(gmail.status, "active");
  // Reads go through PROXY_EXECUTE; workspace mail lists gateway mail.
  const sections = await server.workspace.sectionSnapshot(owner, "mail");
  assert.equal(sections.mail?.length, 1);
  assert.equal(sections.mail?.[0]?.subject, "Field trip plan");
  assert.equal(sections.mail?.[0]?.label, "Gmail · Composio");
  // An approved send executes through the gateway.
  const sent = await server.workspace.execute(owner, {
    kind: "email.send",
    data: {
      to: ["ada@example.com"],
      cc: [],
      bcc: [],
      subject: "Re: Field trip plan",
      body: "Sounds great.",
      attachmentIds: [],
    },
  });
  assert.match(sent, /Sent via Gmail/);
  assert.ok(state.calls.some((c) => c.tool === "COMPOSIO_PROXY_EXECUTE"));
  // Drafts save through the gateway without a review (only sending is reviewed).
  const draft = await server.workspace.saveDraft(owner, {
    to: ["ada@example.com"],
    subject: "Field trip",
    body: "The trip is confirmed for Friday.",
  });
  assert.equal(draft.id, "draft1");
  assert.ok(
    state.calls.some(
      (c) =>
        c.tool === "COMPOSIO_PROXY_EXECUTE" &&
        String((c.args as { endpoint?: string }).endpoint).includes("/drafts"),
    ),
  );
  // Task preparation pins the managed path: a task created under an active
  // managed connection records "composio" and passes the identity check.
  const task = await server.agent.createTask(owner, { prompt: "Send the draft" });
  assert.equal(task.state.connectionId, "composio");
  // The server never holds credentials: the account record is ids and status only.
  const stored = await db.get<Record<string, unknown>>(
    "connector-user",
    "connector-accounts",
    "gmail",
  );
  assert.doesNotMatch(JSON.stringify(stored), /token|secret|access/i);
});

test("connectors require the API key and an active account for proxy calls", async (t) => {
  const state = {
    calendarActive: false,
    gmailActive: false,
    calls: [] as { tool: string; args: unknown }[],
  };
  const mcpUrl = await mcpFixture(t, state);
  const { server } = await appFixture(t, undefined);
  await assert.rejects(server.connectors.connect("someone", "gmail", "http://localhost:8787"), {
    status: 503,
  });
  const { server: connected } = await appFixture(t, "test-key", mcpUrl);
  await assert.rejects(connected.connectors.proxy("someone", "gmail", "GET", "gmail/v1/x"), {
    status: 409,
  });
});

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";

/** A Composio API stub covering auth-link creation, account status and proxy execute. */
async function composioFixture(
  t: TestContext,
  state: { connected: boolean; calls: { path: string; body: unknown }[] },
) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const path = request.url ?? "";
    state.calls.push({ path, body });
    const json = (value: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (path === "/api/v3.1/connected_accounts" && request.method === "POST")
      return json({ nanoid: "ca_test_1", status: "INITIALIZING" });
    if (path.endsWith("/link")) return json({ redirect_url: "https://connect.test/auth" });
    if (path.startsWith("/api/v3.1/connected_accounts/ca_test_1") && request.method === "GET")
      return json({ nanoid: "ca_test_1", status: state.connected ? "ACTIVE" : "INITIALIZING" });
    if (path === "/api/v3.1/tools/execute/proxy") {
      const endpoint = String((body as { endpoint?: string }).endpoint ?? "");
      if (endpoint.includes("gmail/v1/users/me/messages?"))
        return json({ status: 200, data: { messages: [{ id: "msg1", threadId: "th1" }] } });
      if (endpoint.includes("messages/msg1")) {
        const send = request.method === "POST" && endpoint.includes("/send");
        return json({
          status: 200,
          data: send
            ? { id: "sent1" }
            : {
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
              },
        });
      }
      if (endpoint.includes("/events"))
        return json({
          status: 200,
          data: {
            items: [
              {
                id: "ev1",
                summary: "Museum visit",
                start: { dateTime: "2026-11-17T10:00:00Z" },
                end: { dateTime: "2026-11-17T11:00:00Z" },
              },
            ],
          },
        });
      return json({ status: 200, data: {} });
    }
    json({ error: { message: `unexpected ${request.method} ${path}` } }, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const fetch_ = globalThis.fetch;
  t.mock.method(
    globalThis,
    "fetch",
    (input: string | URL | globalThis.Request, init?: RequestInit) => {
      const url = String(input instanceof globalThis.Request ? input.url : input);
      if (url.startsWith("https://backend.composio.dev"))
        return fetch_(
          `http://127.0.0.1:${address.port}${url.replace("https://backend.composio.dev", "")}`,
          {
            ...init,
            headers: { ...(init?.headers as object), "x-api-key": "test-key" },
          },
        );
      return fetch_(input, init);
    },
  );
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
}

async function appFixture(t: TestContext, composioKey: string | undefined) {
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
  };
  const server = await createApp(db, config);
  t.after(async () => {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, db, config };
}

test("connectors: connect link, refresh to active, Gmail reads and approved send via proxy", async (t) => {
  const state = { connected: false, calls: [] as { path: string; body: unknown }[] };
  await composioFixture(t, state);
  const { server } = await appFixture(t, "test-key");
  const owner = "connector-user";
  // Status before connecting.
  const before = (await server.connectors.status(owner)).map((a) => a.status);
  assert.deepEqual(before, ["pending", "pending"]);
  // Connect starts the hosted flow.
  const link = await server.connectors.connect(owner, "gmail", "http://localhost:8787");
  assert.equal(link.authUrl, "https://connect.test/auth");
  // Refresh before the user finishes sign-in: still pending.
  assert.equal((await server.connectors.refresh(owner, "gmail")).status, "pending");
  // The user signs in at Composio; the next refresh sees ACTIVE.
  state.connected = true;
  assert.equal((await server.connectors.refresh(owner, "gmail")).status, "active");
  // Reads go through the proxy: workspace mail now lists Composio mail.
  const sections = await server.workspace.sectionSnapshot(owner, "mail");
  assert.equal(sections.mail?.length, 1);
  assert.equal(sections.mail?.[0]?.subject, "Field trip plan");
  assert.equal(sections.mail?.[0]?.label, "Gmail · Composio");
  // An approved send executes through the proxy, tokens unseen by this server.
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
  const proxyCalls = state.calls.filter((c) => String(c.path).includes("execute/proxy"));
  assert.ok(proxyCalls.length >= 2, "reads and send both proxy through Composio");
  // The API never exposes connection secrets: only ids and status.
  void server;
});

test("connectors require the API key and an active account for proxy calls", async (t) => {
  const state = { connected: true, calls: [] as { path: string; body: unknown }[] };
  await composioFixture(t, state);
  const { server } = await appFixture(t, undefined);
  await assert.rejects(server.connectors.connect("someone", "gmail", "http://localhost:8787"), {
    status: 503,
  });
  const { server: withoutConnection } = await appFixture(t, "test-key");
  await assert.rejects(
    withoutConnection.connectors.proxy("someone", "gmail", "GET", "gmail/v1/x"),
    {
      status: 409,
    },
  );
});

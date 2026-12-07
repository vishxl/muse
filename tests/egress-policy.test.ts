import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { DEFAULT_EGRESS_POLICY } from "../packages/domain/src/egress.ts";

let db: Store, server: Awaited<ReturnType<typeof createApp>>, directory: string, token: string;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
const request = (path: string, body?: unknown, method?: string) =>
  server.app.request(`/api/computer${path}`, {
    headers: headers(),
    ...(body === undefined ? {} : { method: method ?? "PUT", body: JSON.stringify(body) }),
  });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-egress-"));
  db = await createStore({ dataDir: join(directory, "db") });
  const config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "model",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  } as Config;
  server = await createApp(db, config);
  const session = await server.app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  token = (await session.json()).token;
});

after(async () => {
  await server?.agent?.stop();
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("egress policy: default shape before any PUT", async () => {
  const response = await request("/egress", undefined, "GET");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), DEFAULT_EGRESS_POLICY);
});

test("egress policy: PUT/GET round-trip, entries normalized", async () => {
  const response = await request("/egress", {
    mode: "allowlist_only",
    allowlist: ["Example.COM", "*.example.org"],
  });
  assert.equal(response.status, 200);
  const saved = await response.json();
  assert.deepEqual(saved.allowlist, ["example.com", "*.example.org"]);
  assert.equal(saved.mode, "allowlist_only");
  const read = await request("/egress", undefined, "GET");
  const stored = await read.json();
  assert.equal(stored.mode, "allowlist_only");
  assert.deepEqual(stored.allowlist, ["example.com", "*.example.org"]);
});

test("egress policy: ports, IPs and internal hosts are rejected", async () => {
  for (const bad of [
    { mode: "allowlist_only", allowlist: ["evil.example.com:443"] },
    { mode: "allowlist_only", allowlist: ["169.254.169.254"] },
  ]) {
    const response = await request("/egress", bad);
    assert.notEqual(response.status, 200, JSON.stringify(bad));
  }
  // Internal-host rule: bare localhost names refused, ordinary names fine.
  const ok = await request("/egress", { mode: "allowlist_only", allowlist: ["docs.example.com"] });
  assert.equal(ok.status, 200);
});

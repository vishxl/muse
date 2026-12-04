import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import type { AgentRecord } from "../packages/domain/src/agent.ts";

let db: Store, server: Awaited<ReturnType<typeof createApp>>, directory: string, token: string;
let config: Config;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
const request = (path: string, body?: unknown, method?: string) =>
  server.app.request(`/api/agent${path}`, {
    headers: headers(),
    ...(body === undefined
      ? { ...(method ? { method } : {}) }
      : { method: method ?? "POST", body: JSON.stringify(body) }),
  });
async function read<T>(path: string, body?: unknown, status = 200, method?: string): Promise<T> {
  const response = await request(path, body, method);
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-agents-"));
  db = await createStore({ dataDir: join(directory, "db") });
  config = {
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

test("agents CRUD: create, list, patch, pause; default protected", async () => {
  const created = await read<AgentRecord>("/agents", {
    id: "researcher",
    name: "Researcher",
    tone: "concise",
    systemPrompt: "Focus on sources and cite them.",
  }, 201);
  assert.equal(created.id, "researcher");
  assert.equal(created.status, "active");

  const list = await read<AgentRecord[]>("/agents");
  assert.ok(list.some((a) => a.id === "researcher"));
  assert.ok(list.some((a) => a.id === "default"));

  // Duplicate id → 409
  await read("/agents", { id: "researcher", name: "X" }, 409);
  // Default cannot be deleted → 422
  await read("/agents/default", undefined, 422, "DELETE");

  const patched = await read<AgentRecord>("/agents/researcher", { name: "New name" }, 200, "PATCH");
  assert.equal(patched.name, "New name");
  assert.equal(patched.configVersion, 1);

  // Delete = soft pause
  await read("/agents/researcher", undefined, 200, "DELETE");
  const list2 = await read<AgentRecord[]>("/agents");
  const researcher = list2.find((a) => a.id === "researcher");
  assert.ok(researcher, "researcher should still exist after soft delete");
  assert.equal(researcher.status, "paused");
});

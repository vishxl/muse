/**
 * End-to-end exercise of the native thread store (post step 2, pre step 3).
 * Boots the real server, then drives the native thread routes over real HTTP
 * the same way the client's useThreads hook does. Saves output to
 * artifacts/e2e-threads-demo.json.
 */

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const dataDir = await mkdtemp(join(tmpdir(), "openmuse-e2e-"));
const port = 8787;

const child = spawn("pnpm", ["exec", "tsx", "apps/server/src/index.ts"], {
  cwd: "/Users/vishal/personal_agent/openmuse",
  env: {
    ...process.env,
    PATH: `${process.env.HOME}/.nvm/versions/node/v24.21.0/bin:${process.env.PATH}`,
    DATA_DIR: dataDir,
    PORT: String(port),
    MODE: "sample",
    AGENT_BACKEND: "sample",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const serverOutput: string[] = [];
child.stdout.on("data", (chunk) => serverOutput.push(chunk.toString()));
child.stderr.on("data", (chunk) => serverOutput.push(chunk.toString()));

// Wait for the server to be ready.
let ready = false;
for (let i = 0; i < 60; i++) {
  try {
    const response = await fetch(`http://localhost:${port}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (response.status === 200) {
      ready = true;
      break;
    }
  } catch {
    await sleep(500);
  }
}
if (!ready) {
  console.error("server never became ready:", serverOutput.join(""));
  child.kill();
  await rm(dataDir, { recursive: true, force: true });
  process.exit(1);
}

const steps: { step: string; status?: number; body?: unknown }[] = [];
const call = async (step: string, path: string, init?: RequestInit) => {
  const response = await fetch(`http://localhost:${port}${path}`, init);
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  steps.push({ step, status: response.status, body });
  return { status: response.status, body };
};

const session = await call("create-session", "/api/session", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: "{}",
});
const token = (session.body as { token: string }).token;
const h = (body?: unknown) =>
  body === undefined
    ? { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
    : {
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      };

await call("main-thread (provision)", "/api/main-thread", { ...h() });
await call("main-thread (re-open)", "/api/main-thread", { ...h() });

await call("threads list (empty)", "/api/copilotkit/threads?agentId=default", { ...h() });
await call(
  "threads list (forged userId)",
  "/api/copilotkit/threads?agentId=default&userId=forged",
  {
    ...h(),
  },
);

const main = await call("main-thread id", "/api/main-thread", { ...h() });
const mainId = (main.body as { threadId: string }).threadId;

await call("rename", `/api/copilotkit/threads/${mainId}`, {
  method: "PATCH",
  ...h({ name: "Trip planning" }),
});
await call("list (after rename)", "/api/copilotkit/threads?agentId=default", { ...h() });
await call("archive", `/api/copilotkit/threads/${mainId}/archive`, {
  method: "POST",
  ...h({ agentId: "default" }),
});
await call("list (after archive)", "/api/copilotkit/threads?agentId=default", { ...h() });
await call(
  "list (includeArchived)",
  "/api/copilotkit/threads?agentId=default&includeArchived=true",
  {
    ...h(),
  },
);
await call("unarchive (PATCH archived:false)", `/api/copilotkit/threads/${mainId}`, {
  method: "PATCH",
  ...h({ archived: false }),
});
await call("messages (empty)", `/api/copilotkit/threads/${mainId}/messages`, { ...h() });

await call("unauthenticated list", "/api/copilotkit/threads?agentId=default", {
  headers: { "Content-Type": "application/json" },
});

await call("main-thread (delete)", `/api/copilotkit/threads/${mainId}`, {
  method: "DELETE",
  ...h({ agentId: "default" }),
});
await call("list (after delete)", "/api/copilotkit/threads?agentId=default", { ...h() });

// Native run API (step 3): run streams SSE events, connect replays, stop aborts.
const turn = await fetch(`http://localhost:${port}/api/agent/run`, {
  method: "POST",
  ...h({
    threadId: "e2e-run-thread",
    messages: [{ id: "m1", role: "user", content: "Show my calendar" }],
  }),
});
const text = await turn.text();
const events = text
  .split("\n")
  .filter((line) => line.startsWith("data: "))
  .map((line) => JSON.parse(line.slice(6)));
steps.push({
  step: "agent run (SSE)",
  status: turn.status,
  body: events.map((e: { type: string }) => e.type),
});
await call("connect (replay)", "/api/agent/connect", {
  method: "POST",
  ...h({ threadId: "e2e-run-thread" }),
});
await call("stop (idle thread)", "/api/agent/stop/e2e-run-thread", { method: "POST", ...h({}) });
await call("messages (after run)", `/api/copilotkit/threads/e2e-run-thread/messages`, { ...h() });

await mkdir("artifacts", { recursive: true });
await writeFile(
  "artifacts/e2e-threads-demo.json",
  JSON.stringify({ steps, serverOutput: serverOutput.join("") }, null, 2),
);

const failed = steps.filter((s) => s.status !== 200);
console.log(`${steps.length} steps, ${failed.length} failed`);
for (const s of steps) {
  console.log(`${s.status === 200 ? "ok" : "!!"} ${s.status} ${s.step}`);
  console.log(`   ${JSON.stringify(s.body).slice(0, 120)}`);
}
child.kill();
await rm(dataDir, { recursive: true, force: true });

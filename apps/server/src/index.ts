import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { createStore } from "./db.ts";

const config = readConfig();
const db = await createStore({
  dataDir: `${config.dataDir}/postgres`,
  databaseUrl: config.databaseUrl,
});
// Fail fast on corrupted rows (torn TOAST after a hard kill) instead of
// spinning inside the WASM engine on the first full scan.
try {
  await db.integrityProbe();
} catch (error) {
  console.error(
    "[OpenMuse] Database integrity probe failed. A row cannot be read (likely TOAST " +
      "corruption after a hard kill). Refusing to start with a spinning store. " +
      "Salvage: dump readable rows into a fresh data dir (see context/OpenMuse-Benchmark-Findings-and-Gaps.md).",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
}
await db.recoverInterruptedActions();
const { app, agent } = await createApp(db, config);
if (config.taskWorkerEnabled) agent.start();
// Periodic checkpoint keeps the WAL small so a hard kill has less to tear.
// Process-lifetime by design; never cleared.
setInterval(() => {
  void db.checkpoint().catch(() => {});
}, 60_000);
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () =>
  console.log(`OpenMuse ${config.mode} API ready at ${config.publicUrl}`),
);
const shutdown = () => {
  // Graceful close first; a hung in-flight run must not outwait the operator.
  const forceExit = setTimeout(() => {
    console.warn("[OpenMuse] Shutdown did not settle in 5s; exiting.");
    process.exit(0);
  }, 5_000);
  forceExit.unref();
  server.close(() => {
    void agent
      .stop()
      .then(() => db.close())
      .then(() => process.exit(0));
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

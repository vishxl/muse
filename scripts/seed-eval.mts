// Seed the fresh eval instance: two account sessions + the Cedar mail.
// The concrete seeding body lives in the eval harness; this entry point just
// opens the /tmp/openmuse-eval store so a re-seed can be driven from a REPL
// or a future harness revision (see context/OpenMuse-Post-Eval-Engine-Fixes.md).
import { createStore } from "../apps/server/src/db.ts";

export const db = await createStore({ dataDir: "/tmp/openmuse-eval/postgres" });

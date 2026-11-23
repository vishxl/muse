import { createHash } from "node:crypto";
import type { Mail } from "../../../../packages/domain/src/index.ts";
import type { ComputerService } from "../computer.ts";
import type { Store } from "../db.ts";

/**
 * Observe-mode proactive pipeline (Phase 3, the DSH trigger/gate/eval pattern).
 * Sources emit immutable events; a deterministic gate matches events against a
 * user-defined watch's criteria; only a match may notify (observe, the default)
 * or spawn a task (auto). Nothing here runs on a bare schedule: the trigger
 * layer only evaluates events that actually arrived.
 */
export type WatchSource = "mail" | "computer-files";
export type Watch = {
  id: string;
  title: string;
  source: WatchSource;
  /** Substring match on the sender (mail) or path (computer files). */
  from?: string;
  /** Any-keyword match on the event summary + detail. */
  keywords?: string[];
  /** Task prompt when auto mode accepts a matched event. */
  prompt: string;
  /** observe (default) records a would-act notification and spawns nothing. */
  mode: "observe" | "auto";
  status: "active" | "paused";
  createdAt: string;
};
export type SourceEvent = {
  id: string;
  source: WatchSource;
  summary: string;
  detail: string;
  at: string;
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Collect the current source events from the cached mail records and the
 * computer workspace listing, persisting unseen ones (deduped by content id).
 * Returns the batch so watches evaluate what actually arrived — older events
 * a watch never saw do not fire (a watch is not retroactive). */
export async function sourceEvents(
  db: Store,
  owner: string,
  computer: Pick<ComputerService, "list"> | null,
): Promise<SourceEvent[]> {
  const events: SourceEvent[] = [];
  const mail = (await db.list<Mail>(owner, "mail"))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 20);
  for (const message of mail) {
    const event: SourceEvent = {
      id: `mail:${message.id}`,
      source: "mail",
      summary: message.subject,
      detail: `${message.from} ${message.sender}: ${message.body.slice(0, 500)}`,
      at: message.date,
    };
    if (!(await db.get(owner, "source-events", event.id))) {
      await db.put(owner, "source-events", event);
    }
    events.push(event);
  }
  if (computer) {
    try {
      const listing = await computer.list(owner, "/workspace");
      for (const entry of (listing?.entries ?? []).slice(0, 50)) {
        if (entry.type !== "file" || entry.name.startsWith(".")) continue;
        const event: SourceEvent = {
          id: `computer:${hash(entry.path)}`,
          source: "computer-files",
          summary: entry.name,
          detail: entry.path,
          at: new Date().toISOString(),
        };
        if (!(await db.get(owner, "source-events", event.id))) {
          await db.put(owner, "source-events", event);
        }
        events.push(event);
      }
    } catch {
      // The computer may be stopped; file events resume when it runs again.
    }
  }
  return events;
}

/** The deterministic gate: pure code, no model, no schedule. */
export function watchMatches(watch: Watch, event: SourceEvent): boolean {
  if (event.source !== watch.source) return false;
  if (watch.from) {
    const needle = watch.from.toLowerCase();
    if (!event.detail.toLowerCase().includes(needle)) return false;
  }
  if (watch.keywords?.length) {
    const haystack = `${event.summary} ${event.detail}`.toLowerCase();
    if (!watch.keywords.some((keyword) => haystack.includes(keyword.toLowerCase()))) return false;
  }
  return true;
}

/** Events not yet evaluated for this watch (the eval record is the cursor). */
export async function unevaluatedEvents(
  db: Store,
  owner: string,
  watch: Watch,
  events: SourceEvent[],
): Promise<SourceEvent[]> {
  const matched: SourceEvent[] = [];
  for (const event of events) {
    if (!watchMatches(watch, event)) continue;
    if (await db.get(owner, "watch-evals", `eval:${watch.id}:${event.id}`)) continue;
    matched.push(event);
  }
  return matched;
}

/** Record the eval outcome (one row per watch+event, so re-runs never re-act). */
export async function recordEval(db: Store, owner: string, watch: Watch, event: SourceEvent) {
  await db.put(owner, "watch-evals", {
    id: `eval:${watch.id}:${event.id}`,
    watchId: watch.id,
    eventId: event.id,
    at: new Date().toISOString(),
  });
}

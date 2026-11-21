import type { Store } from "../db.ts";

/**
 * Durable steering inputs for delegated tasks (DSH Input semantics, benchmark
 * R-autonomy): messages delivered into a running task with delivered/read
 * tracking, and a wake policy — a human input lifts blocked/failed tasks and
 * requeues them, automated inputs are held while a human is required.
 */
export type TaskInput = {
  id: string;
  taskId: string;
  from: "human" | "automated";
  text: string;
  createdAt: string;
  deliveredAt?: string;
  readAt?: string;
};

/** Durable inputs for one task, oldest first. */
export async function pendingInputs(
  store: Store,
  owner: string,
  taskId: string,
): Promise<TaskInput[]> {
  const all = await store.list<TaskInput>(owner, "task-inputs");
  return all
    .filter((input) => input.taskId === taskId && !input.deliveredAt)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function addInput(
  store: Store,
  owner: string,
  input: Omit<TaskInput, "id" | "createdAt">,
): Promise<TaskInput> {
  const record: TaskInput = {
    ...input,
    id: randomId(),
    createdAt: new Date().toISOString(),
  };
  await store.put(owner, "task-inputs", record);
  return record;
}

/** Mark an input delivered to the running model loop. */
export async function markDelivered(store: Store, owner: string, input: TaskInput) {
  await store.put(owner, "task-inputs", { ...input, deliveredAt: new Date().toISOString() });
}

/** Mark an input read (taken into a model turn). */
export async function markRead(store: Store, owner: string, input: TaskInput) {
  await store.put(owner, "task-inputs", { ...input, readAt: new Date().toISOString() });
}

/**
 * Wake policy (DSH): a human input lifts blocked/failed tasks and requeues
 * them; automated inputs are held while a human is required.
 */
export function wakeAction(
  taskStatus: string,
  from: TaskInput["from"],
): "requeue" | "deliver" | "hold" {
  if (from === "human") {
    if (taskStatus === "needs_attention" || taskStatus === "waiting_input") return "requeue";
    if (taskStatus === "running" || taskStatus === "queued") return "deliver";
    return "requeue";
  }
  // Automated input
  if (taskStatus === "needs_attention") return "hold";
  if (taskStatus === "running") return "deliver";
  if (taskStatus === "queued" || taskStatus === "scheduled") return "deliver";
  return "hold";
}

function randomId() {
  return `ti-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

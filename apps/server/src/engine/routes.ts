import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import type {
  AgentIdentity,
  AgentMemory,
  AgentNotification,
  AgentRecord,
  AuditRow,
  PolicyRule,
  Skill,
  SkillCandidate,
} from "../../../../packages/domain/src/agent.ts";
import { createTaskSchema } from "../../../../packages/domain/src/agent.ts";
import { AppError } from "../errors.ts";
import { publishSkill } from "../skills.ts";
import { ensureDefaultAgent } from "./agent-identity.ts";
import type { AgentService } from "./service.ts";

const text = z.string().trim().min(1).max(4000);
const memorySchema = z.object({ text, source: z.string().trim().min(1).max(200).optional() });
const agentInputSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "Use 2-40 lowercase letters, digits or dashes")
    .refine((id) => id !== "default", { message: "That id is reserved" }),
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().max(120).optional(),
  roleDescription: z.string().trim().max(2000).optional(),
  systemPrompt: z.string().trim().max(12000).optional(),
  tone: z.enum(["warm", "concise", "thoughtful"]).default("warm"),
  avatar: z.enum(["sky", "sand", "lilac"]).optional(),
  type: z.enum(["native", "remote-agui"]).default("native"),
  isolated: z.boolean().optional(),
});
const agentPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    title: z.string().trim().max(120).nullable().optional(),
    roleDescription: z.string().trim().max(2000).nullable().optional(),
    systemPrompt: z.string().trim().max(12000).nullable().optional(),
    tone: z.enum(["warm", "concise", "thoughtful"]).optional(),
    avatar: z.enum(["sky", "sand", "lilac"]).nullable().optional(),
    status: z.enum(["active", "paused"]).optional(),
    isolated: z.boolean().optional(),
  });
const policyInputSchema = z.object({
  match: z.object({
    tool: z.string().min(1).max(200).optional(),
    toolPattern: z.string().min(1).max(200).optional(),
    kinds: z.array(z.enum(["read_only", "destructive", "normal"])).max(3).optional(),
    agentId: z.string().min(1).max(80).optional(),
    pageHostPattern: z.string().min(1).max(500).optional(),
  }),
  effect: z.enum(["allow", "deny", "approve"]),
  note: z.string().max(500).optional(),
});
const goalPatchSchema = z.object({
  status: z.enum(["active", "paused", "completed"]).optional(),
  milestones: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        title: z.string().trim().min(1).max(200),
        done: z.boolean(),
      }),
    )
    .max(100)
    .optional(),
});

export function agentRoutes(service: AgentService): Hono<{ Variables: { owner: string } }> {
  const app = new Hono<{ Variables: { owner: string } }>();
  app.get("/", async (c) => c.json(await service.snapshot(c.get("owner"))));
  app.post("/tasks", async (c) => {
    const { requestId, ...input } = createTaskSchema
      .extend({ requestId: z.string().min(1).max(200).optional() })
      .parse(await c.req.json());
    return c.json(await service.createTask(c.get("owner"), input, requestId), 201);
  });
  app.get("/tasks/:id", async (c) =>
    c.json(await service.detail(c.get("owner"), c.req.param("id"))),
  );
  app.post("/tasks/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "cancel", "retry", "complete"]) })
      .parse(await c.req.json());
    return c.json(await service.control(c.get("owner"), c.req.param("id"), action));
  });
  app.post("/tasks/:id/input", async (c) => {
    const body = z
      .object({
        answer: z.string().trim().min(1).max(12000),
        fields: z
          .record(z.string().min(1).max(300), z.union([z.string().max(12000), z.boolean()]))
          .optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await service.answer(c.get("owner"), c.req.param("id"), body.answer, body.fields),
    );
  });
  app.post("/goals", async (c) =>
    c.json(await service.createGoal(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/goals/:id", async (c) => {
    const body = goalPatchSchema.parse(await c.req.json());
    return c.json(await service.updateGoal(c.get("owner"), c.req.param("id"), body));
  });
  app.post("/goals/:id/milestones/:milestoneId", async (c) => {
    const { done } = z.object({ done: z.boolean() }).parse(await c.req.json());
    return c.json(
      await service.setMilestoneDone(
        c.get("owner"),
        c.req.param("id"),
        c.req.param("milestoneId"),
        done,
      ),
    );
  });
  app.post("/monitors", async (c) =>
    c.json(await service.createMonitor(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/monitors/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "stop", "check"]) })
      .parse(await c.req.json());
    return c.json(await service.controlMonitor(c.get("owner"), c.req.param("id"), action));
  });
  app.get("/watches", async (c) => c.json(await service.listWatches(c.get("owner"))));
  app.post("/watches/:id/control", async (c) => {
    const { action } = z.object({ action: z.enum(["pause", "resume"]) }).parse(await c.req.json());
    return c.json(await service.controlWatch(c.get("owner"), c.req.param("id"), action));
  });
  app.post("/ideas/refresh", async (c) => c.json(await service.refreshIdeas(c.get("owner"))));
  app.post("/ideas/:id", async (c) => {
    const body = z
      .object({
        action: z.enum(["accept", "dismiss"]),
        prompt: z.string().trim().min(1).max(12000).optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await service.decideIdea(c.get("owner"), c.req.param("id"), body.action, body.prompt),
    );
  });
  app.post("/memories", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    const memory: AgentMemory = {
      id: randomUUID(),
      text: body.text,
      source: body.source ?? "You",
      createdAt: new Date().toISOString(),
    };
    return c.json(await service.db.put(c.get("owner"), "memories", memory), 201);
  });
  app.post("/memories/:id", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    const memory = await service.db.compareAndSwap<AgentMemory>(
      c.get("owner"),
      "memories",
      c.req.param("id"),
      {},
      body,
    );
    if (!memory) throw new AppError("Memory not found", 404);
    return c.json(memory);
  });
  app.post("/memories/:id/forget", async (c) => {
    if (!(await service.db.take(c.get("owner"), "memories", c.req.param("id"))))
      throw new AppError("Memory not found", 404);
    return c.json({ ok: true });
  });
  app.post("/identity", async (c) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        tone: z.enum(["warm", "concise", "thoughtful"]),
        avatar: z.enum(["sky", "sand", "lilac"]).optional(),
        showChatUpdates: z.boolean().optional(),
      })
      .parse(await c.req.json());
    const owner = c.get("owner");
    await service.ensure(owner);
    const identity = await service.db.compareAndSwap<AgentIdentity>(
      owner,
      "agent-settings",
      "identity",
      {},
      body,
    );
    if (!identity) throw new AppError("Agent identity changed; refresh and try again", 409);
    return c.json(identity);
  });
  // ---- Agent registry (integration milestone 1) ----
  app.get("/agents", async (c) => {
    const owner = c.get("owner");
    await ensureDefaultAgent(service.db, owner);
    const agents = await service.db.list<AgentRecord>(owner, "agents");
    return c.json(agents);
  });
  app.post("/agents", async (c) => {
    const body = agentInputSchema.parse(await c.req.json());
    const owner = c.get("owner");
    await ensureDefaultAgent(service.db, owner);
    const record: AgentRecord = {
      id: body.id,
      name: body.name,
      ...(body.title ? { title: body.title } : {}),
      ...(body.roleDescription ? { roleDescription: body.roleDescription } : {}),
      ...(body.systemPrompt ? { systemPrompt: body.systemPrompt } : {}),
      tone: body.tone,
      ...(body.avatar ? { avatar: body.avatar } : {}),
      type: body.type,
      status: "active",
      ...(body.isolated ? { isolated: true } : {}),
      configVersion: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const saved = await service.db.insertIfAbsent(owner, "agents", record);
    if (!saved) throw new AppError("An agent with this id already exists", 409);
    return c.json(saved, 201);
  });
  app.patch("/agents/:id", async (c) => {
    const body = agentPatchSchema.parse(await c.req.json());
    const owner = c.get("owner");
    await ensureDefaultAgent(service.db, owner);
    const existing = await service.db.get<AgentRecord>(owner, "agents", c.req.param("id"));
    if (!existing) throw new AppError("Agent not found", 404);
    // CAS on configVersion: a stale editor cannot clobber a newer change.
    const expected = { ...existing, updatedAt: existing.updatedAt };
    const updated = await service.db.compareAndSwap<AgentRecord>(
      owner,
      "agents",
      existing.id,
      expected,
      {
        ...expected,
        ...("name" in body ? { name: body.name } : {}),
        ...("title" in body ? { title: body.title } : {}),
        ...("roleDescription" in body ? { roleDescription: body.roleDescription } : {}),
        ...("systemPrompt" in body ? { systemPrompt: body.systemPrompt } : {}),
        ...("tone" in body ? { tone: body.tone } : {}),
        ...("avatar" in body ? { avatar: body.avatar } : {}),
        ...("status" in body ? { status: body.status } : {}),
        ...("isolated" in body ? { isolated: body.isolated } : {}),
        configVersion: existing.configVersion + 1,
        updatedAt: new Date().toISOString(),
      },
    );
    if (!updated) throw new AppError("Agent changed elsewhere; refresh and try again", 409);
    return c.json(updated);
  });
  app.delete("/agents/:id", async (c) => {
    const owner = c.get("owner");
    if (c.req.param("id") === "default")
      throw new AppError("The default agent cannot be removed", 422);
    await ensureDefaultAgent(service.db, owner);
    const existing = await service.db.get<AgentRecord>(owner, "agents", c.req.param("id"));
    if (!existing) throw new AppError("Agent not found", 404);
    const paused = await service.db.compareAndSwap<AgentRecord>(
      owner,
      "agents",
      existing.id,
      { ...existing, updatedAt: existing.updatedAt },
      { ...existing, status: "paused", updatedAt: new Date().toISOString() },
    );
    if (!paused) throw new AppError("Agent changed elsewhere; refresh and try again", 409);
    return c.json({ ok: true });
  });
  // ---- Policy rules (integration milestone 2) ----
  app.get("/policies", async (c) =>
    c.json(await service.db.list<PolicyRule>(c.get("owner"), "policies")),
  );
  app.post("/policies", async (c) => {
    const body = policyInputSchema.parse(await c.req.json());
    const rule: PolicyRule = {
      id: randomUUID(),
      enabled: true,
      match: body.match,
      effect: body.effect,
      ...(body.note ? { note: body.note } : {}),
      createdAt: new Date().toISOString(),
    };
    return c.json(await service.db.put(c.get("owner"), "policies", rule), 201);
  });
  app.delete("/policies/:id", async (c) => {
    if (!(await service.db.take(c.get("owner"), "policies", c.req.param("id"))))
      throw new AppError("Policy not found", 404);
    return c.json({ ok: true });
  });
  app.get("/audit", async (c) =>
    c.json(await service.db.list<AuditRow>(c.get("owner"), "audit")),
  );
  // ---- Skills (integration milestone 3) ----
  app.get("/skills", async (c) => {
    const skills = await service.db.list<Skill>(c.get("owner"), "skills");
    return c.json(skills.sort((a, b) => a.title.localeCompare(b.title)));
  });
  app.post("/skill-candidates/:id", async (c) => {
    const body = z
      .object({
        action: z.enum(["publish", "dismiss"]),
        instructions: z.string().max(12000).optional(),
        assignedAgents: z.array(z.string().min(1).max(80)).max(20).optional(),
      })
      .parse(await c.req.json());
    const owner = c.get("owner");
    const candidate = await service.db.get<SkillCandidate>(
      owner,
      "skill-candidates",
      c.req.param("id"),
    );
    if (!candidate) throw new AppError("Skill candidate not found", 404);
    if (candidate.status !== "pending")
      throw new AppError(`This candidate was already ${candidate.status}`, 409);
    if (body.action === "dismiss") {
      const dismissed = await service.db.compareAndSwap<SkillCandidate>(
        owner,
        "skill-candidates",
        candidate.id,
        { status: "pending" },
        { status: "dismissed" },
      );
      if (!dismissed) throw new AppError("Skill candidate changed; refresh and try again", 409);
      return c.json(dismissed);
    }
    // Publish: CAS-once, then materialize the skill record.
    const published = await service.db.compareAndSwap<SkillCandidate>(
      owner,
      "skill-candidates",
      candidate.id,
      { status: "pending" },
      { status: "published" },
    );
    if (!published) throw new AppError("Skill candidate changed; refresh and try again", 409);
    return c.json(
      await publishSkill(service.db, owner, candidate, body.instructions, body.assignedAgents),
    );
  });
  // Skill management: assign to agents, or remove a published skill.
  app.patch("/skills/:id", async (c) => {
    const body = z
      .object({ assignedAgents: z.array(z.string().min(1).max(80)).max(20).optional() })
      .parse(await c.req.json());
    const owner = c.get("owner");
    const skill = await service.db.get<Skill>(owner, "skills", c.req.param("id"));
    if (!skill) throw new AppError("Skill not found", 404);
    const updated = await service.db.compareAndSwap<Skill>(
      owner,
      "skills",
      skill.id,
      { assignedAgents: skill.assignedAgents },
      {
        ...skill,
        ...(body.assignedAgents ? { assignedAgents: body.assignedAgents } : {}),
        version: skill.version + 1,
      },
    );
    if (!updated) throw new AppError("Skill changed elsewhere; refresh and try again", 409);
    return c.json(updated);
  });
  app.delete("/skills/:id", async (c) => {
    if (!(await service.db.take(c.get("owner"), "skills", c.req.param("id"))))
      throw new AppError("Skill not found", 404);
    return c.json({ ok: true });
  });
  app.get("/notifications", async (c) =>
    c.json(await service.db.list<AgentNotification>(c.get("owner"), "notifications")),
  );
  app.post("/notifications/:id/read", async (c) => {
    const notification = await service.db.compareAndSwap<AgentNotification>(
      c.get("owner"),
      "notifications",
      c.req.param("id"),
      {},
      { read: true },
    );
    if (!notification) throw new AppError("Notification not found", 404);
    return c.json(notification);
  });
  app.post("/sample-page", async (c) => {
    if (service.config.mode !== "sample") throw new AppError("Not found", 404);
    const body = z.object({ text: z.string().max(100000) }).parse(await c.req.json());
    await service.db.put(c.get("owner"), "sample-pages", { id: "availability", text: body.text });
    return c.json({ ok: true });
  });
  return app;
}

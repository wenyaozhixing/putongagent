import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";
import type { Scheduler } from "../engine/schedule/scheduler.js";
import type { ScheduleDefinition, ScheduleStateStore, ScheduleStatus, ScheduleStore, ScheduleTask } from "../engine/schedule/types.js";


/**
 * 本机 API 只接受 JSON 写请求（`text/plain` 属于简单请求，浏览器不预检，任意网页因此能跨站驱动它）。
 * 测试作为客户端也要带上这个头——跟真实 UI 的 `request()` 一致。
 */
const apiFetch: typeof fetch = (input, init) => fetch(input, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); });

function deps() {
  const agent = { name: "demo", description: "Demo", root: "/agents/demo", revision: "rev-1", manifest: { name: "demo", description: "Demo" } };
  const agents = { list: vi.fn().mockResolvedValue([agent]), load: vi.fn().mockResolvedValue(agent), currentRevision: vi.fn().mockResolvedValue("rev-1"), create: vi.fn().mockResolvedValue(agent), fork: vi.fn().mockResolvedValue({ ...agent, name: "child" }), remove: vi.fn().mockResolvedValue(undefined) } as unknown as AgentRepository;
  const runtime = { name: "pi", capabilities: () => ({ shell: true, filesystem: true, sessionResume: true, cancel: true }), healthCheck: vi.fn().mockResolvedValue(true) };
  const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
  const sessions = {
    create: vi.fn().mockResolvedValue({ id: "s1", runtimeSessionId: "rs1", agent: "demo", runtime: "pi", agentRevision: "rev-1", status: "active", executionStatus: "idle", messages: [], createdAt: "2026-01-01", updatedAt: "2026-01-01", agentRoot: "/agents/demo" }),
    list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue({ id: "s1", status: "active", executionStatus: "idle" }),
    startSend: vi.fn().mockResolvedValue({ id: "s1", status: "active", executionStatus: "running", messages: [] }),
    send: vi.fn(), complete: vi.fn().mockResolvedValue({ id: "s1", status: "completed" }), abort: vi.fn().mockResolvedValue({ id: "s1", status: "aborted" }),
    setPermissions: vi.fn().mockResolvedValue({ id: "s1", permissions: { preset: "read-only", approval: "never" } }),
  } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 3600 };
  const modelConnections = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn(), listForRuntime: vi.fn().mockResolvedValue([]) } as unknown as import("../engine/model-connections/store.js").ModelConnectionStore;

  // 定义与状态各存一份，与真实实现同构（API 返回的是二者的合并视图）。
  const tasks: ScheduleDefinition[] = [];
  const scheduleStore = {
    list: vi.fn().mockImplementation(async () => tasks),
    get: vi.fn().mockImplementation(async (id: string) => tasks.find((t) => t.id === id) ?? null),
    create: vi.fn().mockImplementation(async (task: ScheduleDefinition) => { tasks.push(task); }),
    update: vi.fn().mockImplementation(async (task: ScheduleDefinition) => { const idx = tasks.findIndex((t) => t.id === task.id); if (idx >= 0) tasks[idx] = task; }),
    remove: vi.fn().mockImplementation(async (id: string) => { const idx = tasks.findIndex((t) => t.id === id); if (idx >= 0) tasks.splice(idx, 1); }),
  } as unknown as ScheduleStore;

  const statuses: Record<string, ScheduleStatus> = {};
  const scheduleState = {
    all: vi.fn().mockImplementation(async () => statuses),
    get: vi.fn().mockImplementation(async (id: string) => statuses[id] ?? {}),
    set: vi.fn().mockImplementation(async (id: string, status: ScheduleStatus) => { statuses[id] = status; }),
    prune: vi.fn().mockResolvedValue(undefined),
  } as unknown as ScheduleStateStore;

  const scheduler = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    reconcile: vi.fn().mockResolvedValue(undefined),
    isRegistered: vi.fn().mockReturnValue(false),
    runNow: vi.fn().mockImplementation(async (id: string) => {
      const task = tasks.find((t) => t.id === id);
      if (!task) throw new Error(`Schedule not found: ${id}`);
      return { ...task, lastRunAt: new Date().toISOString(), lastRunStatus: "success", running: false };
    }),
    resetCount: vi.fn().mockImplementation(async (id: string) => {
      const task = tasks.find((t) => t.id === id);
      if (!task) throw new Error(`Schedule not found: ${id}`);
      statuses[id] = { ...(statuses[id] ?? {}), runCount: 0 };
      return { ...task, ...(statuses[id] ?? {}) };
    }),
  } as unknown as Scheduler;

  return { agents, runtimes, runtimeProfile, sessions, modelConnections, scheduler, scheduleStore, scheduleState };
}

async function startApi() {
  const d = deps(); const server = createApiServer(d); servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("server did not bind");
  return { d, base: `http://127.0.0.1:${address.port}` };
}

async function json(url: string, init?: RequestInit) { const response = await apiFetch(url, init); const body = await response.json(); return { response, body }; }

describe("Schedule API", () => {
  it("lists schedules (empty)", async () => {
    const { base } = await startApi();
    const { response, body } = await json(`${base}/api/schedules`);
    expect(response.status).toBe(200);
    expect(body.data).toEqual([]);
  });

  it("creates a schedule and reconciles", async () => {
    const { d, base } = await startApi();
    const { response, body } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello" }),
    });
    expect(response.status).toBe(201);
    expect(body.data.agent).toBe("demo");
    expect(body.data.schedule).toBe("0 9 * * *");
    expect(body.data.prompt).toBe("hello");
    expect(body.data.enabled).toBe(true);
    // 默认每次新建会话（一次触发是一件独立的事，不继承上一轮上下文）。
    expect(body.data.sessionMode).toBe("new");
    expect(d.scheduleStore.create).toHaveBeenCalledOnce();
    // 写定义后对账，而不是直接 register —— 文件是唯一事实来源（§四）。
    expect(d.scheduler.reconcile).toHaveBeenCalledOnce();
  });

  it("merges the runtime status into the list and the create response", async () => {
    const { d, base } = await startApi();
    const { body: created } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello" }),
    });
    await (d.scheduleState.set as ReturnType<typeof vi.fn>)(created.data.id, { nextRunAt: "2026-09-25T00:00:00.000Z" });
    const { body: listed } = await json(`${base}/api/schedules`);
    expect(listed.data[0].nextRunAt).toBe("2026-09-25T00:00:00.000Z");
    // 定义本身不带状态字段（状态只存在 state store）。
    expect(listed.data[0]).not.toHaveProperty("running");
  });

  it("rejects missing agent", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ schedule: "0 9 * * *", prompt: "hello" }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects missing schedule", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", prompt: "hello" }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects missing prompt", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *" }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects invalid cron expression", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "not-a-cron", prompt: "hello" }),
    });
    expect(response.status).toBe(400);
  });

  it("updates a schedule", async () => {
    const { d, base } = await startApi();
    // First create
    await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello" }),
    });
    const createdTask = (d.scheduleStore.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as ScheduleTask;

    // Update
    const { response, body } = await json(`${base}/api/schedules/${createdTask.id}`, {
      method: "PATCH",
      body: JSON.stringify({ prompt: "updated prompt" }),
    });
    expect(response.status).toBe(200);
    expect(body.data.prompt).toBe("updated prompt");
    expect(body.data.agent).toBe("demo"); // 未提供的字段不动
    expect(d.scheduleStore.update).toHaveBeenCalled();
    expect(d.scheduler.reconcile).toHaveBeenCalled();
  });

  it("persists a runtime/model override and lets PATCH clear it", async () => {
    const { base } = await startApi();
    const { body: created } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello", runtime: "dsh", model: "m1" }),
    });
    expect(created.data.runtime).toBe("dsh");
    expect(created.data.model).toBe("m1");

    // 空字符串 = 清除覆盖（回落到 Agent 默认）—— validate 丢弃空值。
    const { body: patched } = await json(`${base}/api/schedules/${created.data.id}`, { method: "PATCH", body: JSON.stringify({ runtime: "", model: "" }) });
    expect(patched.data).not.toHaveProperty("runtime");
    expect(patched.data).not.toHaveProperty("model");
  });

  it("persists sessionMode and lets PATCH change it", async () => {
    const { base } = await startApi();
    const { body: created } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello", sessionMode: "reuse" }),
    });
    expect(created.data.sessionMode).toBe("reuse");

    const { body: patched } = await json(`${base}/api/schedules/${created.data.id}`, { method: "PATCH", body: JSON.stringify({ sessionMode: "new" }) });
    expect(patched.data.sessionMode).toBe("new");
  });

  it("rejects an invalid sessionMode", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello", sessionMode: "sometimes" }),
    });
    expect(response.status).toBe(400);
  });

  it("persists maxRuns and lets PATCH clear it with 0", async () => {
    const { base } = await startApi();
    const { body: created } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello", maxRuns: 5 }),
    });
    expect(created.data.maxRuns).toBe(5);

    const { body: cleared } = await json(`${base}/api/schedules/${created.data.id}`, { method: "PATCH", body: JSON.stringify({ maxRuns: 0 }) });
    expect(cleared.data).not.toHaveProperty("maxRuns");
  });

  it("rejects an invalid maxRuns", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello", maxRuns: -2 }),
    });
    expect(response.status).toBe(400);
  });

  it("reset-count 把已执行次数清零并返回合并视图", async () => {
    const { d, base } = await startApi();
    const { body: created } = await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello", maxRuns: 1 }),
    });

    const { response, body } = await json(`${base}/api/schedules/${created.data.id}/reset-count`, { method: "POST" });

    expect(response.status).toBe(200);
    expect(body.data.runCount).toBe(0);
    expect(d.scheduler.resetCount).toHaveBeenCalledWith(created.data.id);
  });

  it("reset-count 对不存在的任务返回 404", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules/nope/reset-count`, { method: "POST" });
    expect(response.status).toBe(404);
  });

  it("deletes a schedule", async () => {
    const { d, base } = await startApi();
    // Create first
    await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello" }),
    });
    const createdTask = (d.scheduleStore.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as ScheduleTask;

    const { response } = await json(`${base}/api/schedules/${createdTask.id}`, { method: "DELETE" });
    expect(response.status).toBe(200);
    expect(d.scheduleStore.remove).toHaveBeenCalledWith(createdTask.id);
    // 对账会把消失的任务的 cron 任务摘掉 —— 路由不再直接 unregister。
    expect(d.scheduler.reconcile).toHaveBeenCalled();
  });

  it("runs a schedule immediately", async () => {
    const { d, base } = await startApi();
    // Create
    await json(`${base}/api/schedules`, {
      method: "POST",
      body: JSON.stringify({ agent: "demo", schedule: "0 9 * * *", prompt: "hello" }),
    });
    const createdTask = (d.scheduleStore.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as ScheduleTask;

    const { response } = await json(`${base}/api/schedules/${createdTask.id}/run`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(d.scheduler.runNow).toHaveBeenCalledWith(createdTask.id);
  });

  it("returns 404 for non-existent schedule operations", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/schedules/nonexistent`, { method: "PATCH", body: JSON.stringify({ prompt: "x" }) });
    expect(response.status).toBe(404);
  });

  it("落盘的是身份名，不是用户当下叫的显示名（否则改名一级就静默换人）", async () => {
    const { d, base } = await startApi();
    // 与真实仓库的别名解析同形：显示名「小助手」解到身份名 demo。
    (d.agents.load as ReturnType<typeof vi.fn>).mockImplementation(async (name: string) => {
      if (name === "小助手") return { name: "demo", description: "Demo", root: "/agents/demo", revision: "rev-1", manifest: { name: "demo" } };
      if (name === "demo") return { name: "demo", description: "Demo", root: "/agents/demo", revision: "rev-1", manifest: { name: "demo" } };
      throw new Error(`Agent not found: ${name}`);
    });

    const created = await json(`${base}/api/schedules`, { method: "POST", body: JSON.stringify({ agent: "小助手", schedule: "0 9 * * *", prompt: "hello" }) });
    expect(created.response.status).toBe(201);
    expect(created.body.data.agent).toBe("demo");
    // PATCH 换 Agent 也钉成身份名。
    const patched = await json(`${base}/api/schedules/${created.body.data.id}`, { method: "PATCH", body: JSON.stringify({ agent: "小助手", prompt: "next" }) });
    expect(patched.response.status).toBe(200);
    expect(patched.body.data.agent).toBe("demo");

    // 解不出来就 400：建一条永远跑不到 / 跑错人的任务比报错更坑。
    const ghost = await json(`${base}/api/schedules`, { method: "POST", body: JSON.stringify({ agent: "不存在的", schedule: "0 9 * * *", prompt: "x" }) });
    expect(ghost.response.status).toBe(400);
    expect(d.scheduleStore.create).toHaveBeenCalledTimes(1);
  });
});

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cron } from "croner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileScheduleStore } from "../engine/schedule/store.js";
import { FileScheduleStateStore } from "../engine/schedule/state.js";
import { validateDefinition } from "../engine/schedule/validate.js";
import { Scheduler } from "../engine/schedule/scheduler.js";
import type { ScheduleTask } from "../engine/schedule/types.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

let dirCounter = 0;
function tmpDir(): string {
  const d = path.join(os.tmpdir(), `schedule-test-${process.pid}-${++dirCounter}`);
  dirs.push(d);
  // 提前建好目录：用例有时直接往里面写文件（宽容载入用例），不建就会 ENOENT，
  // 那是测试脚手架的错，不是被测行为的错。
  mkdirSync(d, { recursive: true });
  return d;
}

function makeTask(overrides: Partial<ScheduleTask> = {}): ScheduleTask {
  return {
    id: "task-1",
    agent: "demo",
    schedule: "0 9 * * *",
    prompt: "do something",
    enabled: true,
    sessionMode: "new",
    ...overrides,
  };
}

// ─── FileScheduleStore ───────────────────────────────────────────────

describe("FileScheduleStore", () => {
  it("returns empty list for non-existent file", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    const tasks = await store.list();
    expect(tasks).toEqual([]);
  });

  it("creates and retrieves a task", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    const task = makeTask();
    await store.create(task);
    const found = await store.get("task-1");
    expect(found).toEqual(task);
  });

  it("lists all tasks", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    await store.create(makeTask({ id: "a" }));
    await store.create(makeTask({ id: "b" }));
    const all = await store.list();
    expect(all).toHaveLength(2);
    expect(all.map((t) => t.id)).toContain("a");
    expect(all.map((t) => t.id)).toContain("b");
  });

  it("rejects duplicate id", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    await store.create(makeTask());
    await expect(store.create(makeTask())).rejects.toThrow("Schedule already exists");
  });

  it("updates a task", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    await store.create(makeTask());
    const updated = makeTask({ prompt: "new prompt" });
    await store.update(updated);
    const found = await store.get("task-1");
    expect(found?.prompt).toBe("new prompt");
  });

  it("throws on update of non-existent task", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    await expect(store.update(makeTask())).rejects.toThrow("Schedule not found");
  });

  it("removes a task", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    await store.create(makeTask());
    await store.remove("task-1");
    const found = await store.get("task-1");
    expect(found).toBeNull();
  });

  it("throws on remove of non-existent task", async () => {
    const dir = tmpDir();
    const store = new FileScheduleStore(dir);
    await expect(store.remove("nope")).rejects.toThrow("Schedule not found");
  });

  it("persists across new store instances", async () => {
    const dir = tmpDir();
    const store1 = new FileScheduleStore(dir);
    await store1.create(makeTask());
    const store2 = new FileScheduleStore(dir);
    const found = await store2.get("task-1");
    expect(found).toBeDefined();
  });

  it("tolerates a malformed file: warns and treats it as empty (never throws)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tmpDir();
    writeFileSync(path.join(dir, "schedules.json"), "{ not json", "utf8");
    const store = new FileScheduleStore(dir);
    await expect(store.list()).resolves.toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it("skips invalid entries but keeps valid ones", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tmpDir();
    writeFileSync(path.join(dir, "schedules.json"), JSON.stringify({ tasks: [
      { id: "good", agent: "a", schedule: "0 9 * * *", prompt: "p", enabled: true },
      { id: "bad", agent: "a", schedule: "nope", prompt: "p" },
    ] }), "utf8");
    const store = new FileScheduleStore(dir);
    const all = await store.list();
    expect(all.map((t) => t.id)).toEqual(["good"]);
    expect(warn).toHaveBeenCalled();
  });

  it("drops status fields when reading a legacy mixed file", async () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "schedules.json"), JSON.stringify({ tasks: [
      { id: "a", agent: "a", schedule: "0 9 * * *", prompt: "p", enabled: true, lastRunStatus: "success", running: false },
    ] }), "utf8");
    const store = new FileScheduleStore(dir);
    const task = await store.get("a");
    expect(task).toEqual({ id: "a", agent: "a", schedule: "0 9 * * *", prompt: "p", enabled: true, sessionMode: "new" });
  });
});

// ─── FileScheduleStateStore ──────────────────────────────────────────

describe("FileScheduleStateStore", () => {
  it("returns empty for a missing file", async () => {
    const s = new FileScheduleStateStore(tmpDir());
    expect(await s.all()).toEqual({});
    expect(await s.get("nope")).toEqual({});
  });
  it("sets and reads a status, and survives a new instance", async () => {
    const dir = tmpDir();
    await new FileScheduleStateStore(dir).set("a", { lastRunStatus: "success", running: false });
    const got = await new FileScheduleStateStore(dir).get("a");
    expect(got.lastRunStatus).toBe("success");
  });
  it("prunes orphan state", async () => {
    const dir = tmpDir();
    const s = new FileScheduleStateStore(dir);
    await s.set("a", { running: true });
    await s.set("b", { running: true });
    await s.prune(["a"]);
    expect(Object.keys(await s.all())).toEqual(["a"]);
  });
  it("tolerates a malformed file", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tmpDir();
    writeFileSync(path.join(dir, "schedule-state.json"), "}{", "utf8");
    expect(await new FileScheduleStateStore(dir).all()).toEqual({});
    expect(warn).toHaveBeenCalled();
  });
});

// ─── Scheduler ───────────────────────────────────────────────────────

function mockDeps() {
  const agent = { name: "demo", root: "/agents/demo", revision: "rev-1" };
  const agents = {
    list: vi.fn().mockResolvedValue([agent]),
    load: vi.fn().mockResolvedValue(agent),
    currentRevision: vi.fn().mockResolvedValue("rev-1"),
    create: vi.fn().mockResolvedValue(agent),
    fork: vi.fn().mockResolvedValue({ ...agent, name: "child" }),
    remove: vi.fn().mockResolvedValue(undefined),
  } as unknown as AgentRepository;
  const runtime = { name: "pi", capabilities: () => ({ shell: true, sessionResume: true, cancel: true }) };
  const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
  const sessions = {
    create: vi.fn().mockResolvedValue({ id: "new-session", agent: "demo", agentRoot: "/agents/demo", agentRevision: "rev-1", runtime: "pi", status: "active", executionStatus: "idle", messages: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" }),
    get: vi.fn().mockRejectedValue(new Error("Session not found")),
    startSend: vi.fn().mockResolvedValue({ id: "new-session", status: "active", executionStatus: "running" }),
    startSendAndWait: vi.fn().mockResolvedValue({ kind: "completed", content: "ok" }),
  } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 3600 };
  return { agents, runtimes, sessions, runtimeProfile };
}

function sched(dir: string) {
  const store = new FileScheduleStore(dir);
  const state = new FileScheduleStateStore(dir);
  const deps = mockDeps();
  return { store, state, deps, scheduler: new Scheduler({ store, state, ...deps }) };
}

describe("Scheduler", () => {
  it("registers a cron job and records nextRunAt in the state store", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    const task = makeTask();
    await store.create(task);
    await scheduler.register(task);
    expect((await state.get("task-1")).nextRunAt).toBeDefined();
    expect(await store.get("task-1")).not.toHaveProperty("nextRunAt");
  });

  it("没写 timezone 时按系统时区解释，不是 UTC", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    await store.create(makeTask());
    await scheduler.register(makeTask());
    // 与"显式传系统时区"的结果一致 —— 这样断言与机器时区无关（在 UTC 机器上也成立）。
    const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const expected = new Cron("0 9 * * *", { timezone: systemTz }).nextRun()?.toISOString();
    expect((await state.get("task-1")).nextRunAt).toBe(expected);
  });

  it("does not register a disabled task", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    const task = makeTask({ enabled: false });
    await store.create(task);
    await scheduler.register(task);
    expect((await state.get("task-1")).nextRunAt).toBeUndefined();
    expect(scheduler.isRegistered("task-1")).toBe(false);
  });

  it("unregisters a task and clears its nextRunAt", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    const task = makeTask();
    await store.create(task);
    await scheduler.register(task);
    expect((await state.get("task-1")).nextRunAt).toBeDefined();

    await scheduler.unregister("task-1");

    expect(scheduler.isRegistered("task-1")).toBe(false);
    expect((await state.get("task-1")).nextRunAt).toBeUndefined();
  });

  it("clears nextRunAt when a task is disabled", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    await store.create(makeTask());
    await scheduler.register(makeTask());
    expect((await state.get("task-1")).nextRunAt).toBeDefined();

    await scheduler.register(makeTask({ enabled: false }));

    expect((await state.get("task-1")).nextRunAt).toBeUndefined();
    expect(scheduler.isRegistered("task-1")).toBe(false);
  });

  it("runNow creates a session and sends the prompt", async () => {
    const { store, state, deps, scheduler } = sched(tmpDir());
    const task = makeTask();
    await store.create(task);
    await scheduler.register(task);

    const result = await scheduler.runNow("task-1");

    expect(deps.sessions.create).toHaveBeenCalledOnce();
    expect(deps.sessions.startSendAndWait).toHaveBeenCalledOnce();
    expect(result.lastRunStatus).toBe("success");
    expect(result.running).toBe(false);
    expect((await state.get("task-1")).lastSessionId).toBe("new-session");
  });

  it("sessionMode=reuse appends the second trigger to the same session", async () => {
    const { store, state, deps, scheduler } = sched(tmpDir());
    const task = makeTask({ sessionMode: "reuse" });
    await store.create(task);
    await scheduler.register(task);

    // 第一次触发：没有 lastSessionId → 新建。
    await scheduler.runNow("task-1");
    expect(deps.sessions.create).toHaveBeenCalledTimes(1);
    expect((await state.get("task-1")).lastSessionId).toBe("new-session");

    // 第二次触发：lastSessionId 指向一个空闲、同 Agent 的会话 → 复用，不新建。
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "new-session", agent: "demo", executionStatus: "idle", status: "active", messages: [] });
    await scheduler.runNow("task-1");

    expect(deps.sessions.create).toHaveBeenCalledTimes(1);
    expect(deps.sessions.startSendAndWait).toHaveBeenLastCalledWith("new-session", "do something");
  });

  it("default sessionMode=new always creates a fresh session", async () => {
    const { store, deps, scheduler } = sched(tmpDir());
    await store.create(makeTask());
    await scheduler.register(makeTask());

    await scheduler.runNow("task-1");
    await scheduler.runNow("task-1");

    expect(deps.sessions.create).toHaveBeenCalledTimes(2);
  });

  it("maxRuns 用尽后不再触发，作业被摘掉且 nextRunAt 清空", async () => {
    const { store, state, deps, scheduler } = sched(tmpDir());
    const task = makeTask({ maxRuns: 2 });
    await store.create(task);
    await scheduler.register(task);

    await scheduler.runNow("task-1");
    expect((await state.get("task-1")).runCount).toBe(1);
    expect(scheduler.isRegistered("task-1")).toBe(true);

    await scheduler.runNow("task-1");
    expect((await state.get("task-1")).runCount).toBe(2);
    expect(scheduler.isRegistered("task-1")).toBe(false);
    expect((await state.get("task-1")).nextRunAt).toBeUndefined();

    await expect(scheduler.runNow("task-1")).rejects.toThrow(/run limit/i);
    expect(deps.sessions.startSendAndWait).toHaveBeenCalledTimes(2);
  });

  it("register 时次数已用尽的任务不留作业（reconcile 每轮重调也稳定）", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    const task = makeTask({ maxRuns: 1 });
    await store.create(task);
    await state.set("task-1", { runCount: 1 });

    await scheduler.register(task);

    expect(scheduler.isRegistered("task-1")).toBe(false);
    expect((await state.get("task-1")).nextRunAt).toBeUndefined();
  });

  it("resetCount 把已执行次数清零并让作业重新注册", async () => {
    const { store, state, deps, scheduler } = sched(tmpDir());
    const task = makeTask({ maxRuns: 1 });
    await store.create(task);
    await scheduler.register(task);
    await scheduler.runNow("task-1");
    expect(scheduler.isRegistered("task-1")).toBe(false);

    const after = await scheduler.resetCount("task-1");

    expect(after.runCount).toBe(0);
    expect(after.nextRunAt).toBeDefined();
    expect(scheduler.isRegistered("task-1")).toBe(true);
    await scheduler.runNow("task-1");
    expect(deps.sessions.startSendAndWait).toHaveBeenCalledTimes(2);
  });

  it("没有 maxRuns 的任务不受次数限制，可以一直跑", async () => {
    const { store, deps, scheduler } = sched(tmpDir());
    const task = makeTask();
    await store.create(task);
    await scheduler.register(task);

    await scheduler.runNow("task-1");
    await scheduler.runNow("task-1");
    await scheduler.runNow("task-1");

    expect(deps.sessions.startSendAndWait).toHaveBeenCalledTimes(3);
    expect(scheduler.isRegistered("task-1")).toBe(true);
  });

  it("reuse falls back to a new session when the previous one is gone", async () => {
    const { store, state, deps, scheduler } = sched(tmpDir());
    await store.create(makeTask({ sessionMode: "reuse" }));
    await scheduler.register(makeTask({ sessionMode: "reuse" }));
    await state.set("task-1", { lastSessionId: "deleted-session" });
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Session not found: deleted-session"));

    const result = await scheduler.runNow("task-1");

    expect(result.lastRunStatus).toBe("success");
    expect(deps.sessions.create).toHaveBeenCalledOnce();
  });

  it("reuse skips a session that is mid-turn or belongs to another agent", async () => {
    const { store, state, deps, scheduler } = sched(tmpDir());
    await store.create(makeTask({ sessionMode: "reuse" }));
    await scheduler.register(makeTask({ sessionMode: "reuse" }));
    await state.set("task-1", { lastSessionId: "busy-session" });

    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "busy-session", agent: "demo", executionStatus: "running", status: "active", messages: [] });
    await scheduler.runNow("task-1");
    expect(deps.sessions.create).toHaveBeenCalledTimes(1);

    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "busy-session", agent: "other", executionStatus: "idle", status: "active", messages: [] });
    await scheduler.runNow("task-1");
    expect(deps.sessions.create).toHaveBeenCalledTimes(2);
  });

  it("skips run if task is already running", async () => {
    const { store, state, deps, scheduler } = sched(tmpDir());
    await store.create(makeTask());
    await scheduler.register(makeTask());
    await state.set("task-1", { running: true });

    await scheduler.runNow("task-1");

    expect(deps.sessions.create).not.toHaveBeenCalled();
  });

  it("records failure on error", async () => {
    const { store, deps, scheduler } = sched(tmpDir());
    (deps.sessions.create as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Agent not found"));
    await store.create(makeTask());
    await scheduler.register(makeTask());

    const result = await scheduler.runNow("task-1");

    expect(result.lastRunStatus).toBe("failed");
    expect(result.lastError).toBe("Agent not found");
  });

  it("start registers all enabled tasks from store", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    await store.create(makeTask({ id: "a", enabled: true }));
    await store.create(makeTask({ id: "b", enabled: false }));

    await scheduler.start();

    expect((await state.get("a")).nextRunAt).toBeDefined();
    expect((await state.get("b")).nextRunAt).toBeUndefined();
  });

  it("start never throws on a broken definitions file", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = tmpDir();
    writeFileSync(path.join(dir, "schedules.json"), "not json", "utf8");
    const scheduler = new Scheduler({ store: new FileScheduleStore(dir), state: new FileScheduleStateStore(dir), ...mockDeps() });
    await expect(scheduler.start()).resolves.toBeUndefined();
  });

  it("reconcile picks up an externally added definition", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    await scheduler.start();
    await store.create(makeTask({ id: "late" }));
    await scheduler.reconcile();
    expect((await state.get("late")).nextRunAt).toBeDefined();
  });

  it("reconcile unregisters a removed definition and prunes its state", async () => {
    const { store, state, scheduler } = sched(tmpDir());
    await store.create(makeTask({ id: "gone" }));
    await scheduler.start();
    await store.remove("gone");
    await scheduler.reconcile();
    expect(scheduler.isRegistered("gone")).toBe(false);
    expect(await state.get("gone")).toEqual({});
  });

  it("stop clears all jobs", async () => {
    const { store, scheduler } = sched(tmpDir());
    await store.create(makeTask());
    await scheduler.start();
    await scheduler.stop();
    expect(scheduler.isRegistered("task-1")).toBe(false);
  });

  it("throws runNow for non-existent task", async () => {
    const { scheduler } = sched(tmpDir());
    await expect(scheduler.runNow("nope")).rejects.toThrow("Schedule not found");
  });

  it("rejects runNow for a disabled task instead of silently doing nothing", async () => {
    const { store, deps, scheduler } = sched(tmpDir());
    await store.create(makeTask({ enabled: false }));
    await expect(scheduler.runNow("task-1")).rejects.toThrow("disabled");
    expect(deps.sessions.create).not.toHaveBeenCalled();
  });

  it("a task-level runtime/model override reaches the created session", async () => {
    const { store, deps, scheduler } = sched(tmpDir());
    await store.create(makeTask({ runtime: "dsh", model: "connection:m:gpt-x" }));

    await scheduler.runNow("task-1");

    expect(deps.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ runtime: "dsh", model: "connection:m:gpt-x" }));
  });

  it("without an override the run follows the Agent's runtime.yaml", async () => {
    const { store, deps, scheduler } = sched(tmpDir());
    (deps.agents.load as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "demo", root: "/agents/demo", revision: "rev-1", runtime: { provider: "dsh", model: "connection:a:b" } });
    await store.create(makeTask());

    await scheduler.runNow("task-1");

    expect(deps.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ runtime: "dsh", model: "connection:a:b" }));
  });

  it("an unregistered task runtime falls back to the Agent's, but an explicit task model is still honored", async () => {
    const { store, deps, scheduler } = sched(tmpDir());
    (deps.runtimes.has as ReturnType<typeof vi.fn>).mockImplementation((name: string) => name === "pi");
    (deps.agents.load as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "demo", root: "/agents/demo", revision: "rev-1", runtime: { provider: "pi", model: "agent-model" } });
    await store.create(makeTask({ runtime: "ghost", model: "ghost-model" }));

    await scheduler.runNow("task-1");

    expect(deps.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ runtime: "pi", model: "ghost-model" }));
  });
});

// ─── validateDefinition ──────────────────────────────────────────────

describe("validateDefinition", () => {
  it("accepts a well-formed definition", () => {
    const r = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", enabled: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.task.agent).toBe("demo");
  });
  it("defaults enabled to true and rejects empty agent/prompt", () => {
    const r = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.task.enabled).toBe(true);
    expect(validateDefinition({ id: "a", agent: "", schedule: "0 9 * * *", prompt: "hi" }).ok).toBe(false);
    expect(validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: " " }).ok).toBe(false);
  });
  it("rejects an unparseable cron", () => {
    const r = validateDefinition({ id: "a", agent: "demo", schedule: "not a cron", prompt: "hi" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/cron/i);
  });
  it("keeps an optional runtime/model override and drops blank ones", () => {
    const set = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", runtime: "dsh", model: "m1" });
    expect(set.ok).toBe(true);
    if (set.ok) { expect(set.task.runtime).toBe("dsh"); expect(set.task.model).toBe("m1"); }

    const blank = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", runtime: "  ", model: "" });
    expect(blank.ok).toBe(true);
    if (blank.ok) { expect(blank.task).not.toHaveProperty("runtime"); expect(blank.task).not.toHaveProperty("model"); }
  });
  it("defaults sessionMode to new (每次触发新建一条会话), accepts reuse, and rejects unknown values", () => {
    const dflt = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi" });
    expect(dflt.ok).toBe(true);
    if (dflt.ok) expect(dflt.task.sessionMode).toBe("new");

    const fresh = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", sessionMode: "new" });
    expect(fresh.ok).toBe(true);
    if (fresh.ok) expect(fresh.task.sessionMode).toBe("new");

    const reuse = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", sessionMode: "reuse" });
    expect(reuse.ok).toBe(true);
    if (reuse.ok) expect(reuse.task.sessionMode).toBe("reuse");

    const bad = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", sessionMode: "sometimes" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/sessionMode/);
  });

  it("enabled：只认布尔，非布尔不再静默读成「启用」", () => {
    // 以前是 `t.enabled !== false`：字符串 "false"、数字 0、null 全被读成 true，
    // 也就是手改/CLI 写下的「停用」会反着生效。现在一律报错，坏条目被跳过后不会偷偷跑。
    for (const bad of ["false", "true", 0, 1, null]) {
      const r = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", enabled: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/enabled/);
    }

    const off = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", enabled: false });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.task.enabled).toBe(false);
  });

  it("maxRuns：缺省 / 0 / 空串都归成「不限制」，正整数保留，非法值报错", () => {
    for (const raw of [undefined, null, "", 0, "0"]) {
      const r = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", maxRuns: raw });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.task).not.toHaveProperty("maxRuns");
    }

    const str = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", maxRuns: "3" });
    expect(str.ok).toBe(true);
    if (str.ok) expect(str.task.maxRuns).toBe(3);

    for (const bad of [-1, 1.5, "abc", true]) {
      const r = validateDefinition({ id: "a", agent: "demo", schedule: "0 9 * * *", prompt: "hi", maxRuns: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/maxRuns/);
    }
  });
});

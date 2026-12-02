import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileJobStateStore } from "../engine/job/state.js";
import { FileJobStore } from "../engine/job/store.js";
import { JobWaiter, defaultInstruction, signaledStatus } from "../engine/job/waiter.js";
import { jobContract } from "../engine/session/injection.js";
import { validateJob } from "../engine/job/validate.js";
import type { JobDefinition, JobStateStore, JobStateTransition, JobStatus, JobStore } from "../engine/job/types.js";
import { runJobCli } from "../server/cli/job.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

let dirCounter = 0;
function tmpDir(): string {
  const dir = path.join(os.tmpdir(), `job-test-${process.pid}-${++dirCounter}`);
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

class MemJobStore implements JobStore {
  jobs: JobDefinition[] = [];
  async list(agent?: string) { return agent ? this.jobs.filter((job) => job.agent === agent) : [...this.jobs]; }
  async get(id: string) { return this.jobs.find((job) => job.id === id) ?? null; }
  async create(job: JobDefinition) { this.jobs.push(job); }
  async update(job: JobDefinition) { this.jobs = this.jobs.map((entry) => (entry.id === job.id ? job : entry)); }
  async remove(id: string) { this.jobs = this.jobs.filter((job) => job.id !== id); }
}

class MemJobState implements JobStateStore {
  state: Record<string, JobStatus> = {};
  async all() { return { ...this.state }; }
  async get(id: string) { return this.state[id] ?? { phase: "pending" as const }; }
  async update(id: string, patch: Partial<JobStatus> | ((previous: JobStatus) => Partial<JobStatus>)) {
    const previous = this.state[id] ?? { phase: "pending" as const };
    const change = typeof patch === "function" ? patch(previous) : patch;
    // 与 FileJobStateStore 保持一致：终态不许被 update 改回去（唯一放行是 lateDelivered 补说）。
    const revivingLate =
      previous.phase === "fired" && change.phase === "pending" && change.signaled === true && previous.resultDelivered !== true;
    const guarded =
      (previous.phase === "fired" || previous.phase === "failed" || previous.phase === "cancelled") &&
      change.phase !== undefined && change.phase !== previous.phase && !revivingLate
        ? (Object.fromEntries(Object.entries(change).filter(([key]) => key !== "phase")) as Partial<JobStatus>)
        : change;
    const next: JobStatus = { ...previous, ...guarded };
    for (const [key, value] of Object.entries(guarded)) {
      if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
    }
    this.state[id] = next;
    return next;
  }
  async ensure(id: string, status: JobStatus) {
    if (!this.state[id]) this.state[id] = status;
    return this.state[id];
  }
  async transition(id: string, change: JobStateTransition) {
    const previous = this.state[id] ?? { phase: "pending" as const };
    if (change.from && !change.from.includes(previous.phase)) return previous;
    if (change.unless && !change.unless(previous)) return previous;
    if ((previous.phase === "fired" || previous.phase === "failed" || previous.phase === "cancelled") && change.to && change.to !== previous.phase && change.reviveFromTerminal !== true) return previous;
    const rawPatch = typeof change.patch === "function" ? change.patch(previous) : change.patch ?? {};
    const patch = Object.fromEntries(Object.entries(rawPatch).filter(([key]) => key !== "phase")) as Partial<JobStatus>;
    const merged = { ...patch, ...(change.to ? { phase: change.to } : {}) };
    const next: JobStatus = { ...previous, ...merged };
    for (const key of Object.keys(merged)) {
      if ((merged as Record<string, unknown>)[key] === undefined) delete (next as unknown as Record<string, unknown>)[key];
    }
    this.state[id] = next;
    return next;
  }
  async prune(keepIds: readonly string[], protect?: (status: JobStatus) => boolean) {
    for (const id of Object.keys(this.state)) {
      if (keepIds.includes(id)) continue;
      if (protect?.(this.state[id]) === true) continue;
      delete this.state[id];
    }
  }
}

const SESSION = "11111111-2222-3333-4444-555555555555";

function makeJob(overrides: Partial<JobDefinition> = {}): JobDefinition {
  const job: JobDefinition = {
    id: "job-1",
    agent: "测试agent",
    sessionId: SESSION,
    title: "打 Windows 包",
    wait: {},
    expiresAt: new Date(Date.parse("2026-10-23T10:30:00Z")).toISOString(),
    enabled: true,
    createdAt: "2026-10-23T10:00:00Z",
    origin: "agent",
    ...overrides,
  };
  return job;
}

function setup(job = makeJob(), sessions = { startSystemTurn: vi.fn(async () => ({ id: SESSION })), postNotice: vi.fn(async () => ({ id: SESSION })) }) {
  const store = new MemJobStore();
  const state = new MemJobState();
  let clock = new Date("2026-10-23T10:00:00Z");
  const waiter = new JobWaiter({
    store,
    state,
    sessions: sessions as never,
    now: () => clock,
    retryDelaysMs: [5_000, 30_000],
    jobsDir: tmpDir(),
  });
  store.jobs.push(job);
  return { store, state, waiter, sessions, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); }, at: (iso: string) => { clock = new Date(iso); } };
}

describe("validateJob", () => {
  it("accepts a managed command as a string or an object", () => {
    const asString = validateJob({ id: "a", agent: "x", sessionId: SESSION, command: "npm run build" });
    expect(asString.ok && asString.job.command).toEqual({ run: "npm run build" });
    const asObject = validateJob({
      id: "b",
      agent: "x",
      sessionId: SESSION,
      command: { run: "make", cwd: "/repo", env: { A: "1", B: 2 } },
    });
    expect(asObject.ok && asObject.job.command).toEqual({ run: "make", cwd: "/repo", env: { A: "1" } });
    const bad = validateJob({ id: "c", agent: "x", sessionId: SESSION, command: { cwd: "/repo" } });
    expect(bad.ok).toBe(false);
  });

  it("fills a 30 minute deadline when none is given", () => {
    const result = validateJob({ id: "a", agent: "x", sessionId: SESSION }, new Date("2026-10-23T10:00:00Z"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.expiresAt).toBe("2026-10-23T10:30:00.000Z");
    expect(result.job.wait).toEqual({});
  });

  it("converts expiresIn to an absolute deadline", () => {
    const result = validateJob({ id: "a", agent: "x", sessionId: SESSION, expiresIn: "45m" }, new Date("2026-10-23T10:00:00Z"));
    expect(result.ok && result.job.expiresAt).toBe("2026-10-23T10:45:00.000Z");
  });

  it("rejects a bad duration and a bad pid", () => {
    expect(validateJob({ id: "a", agent: "x", sessionId: SESSION, wait: { after: "1h30m" } })).toEqual({ ok: false, reason: expect.stringContaining("invalid wait.after") });
    expect(validateJob({ id: "a", agent: "x", sessionId: SESSION, wait: { pid: 0 } })).toEqual({ ok: false, reason: expect.stringContaining("invalid wait.pid") });
  });

  it("requires a session: the callback target IS the session", () => {
    const result = validateJob({ id: "a", agent: "x" });
    expect(result.ok).toBe(false);
  });

  it("derives a title from the wait condition", () => {
    const result = validateJob({ id: "a", agent: "x", sessionId: SESSION, wait: { pid: 42 } }, new Date("2026-10-23T10:00:00Z"));
    expect(result.ok && result.job.title).toBe("等待进程 42 结束");
  });

  // 子代理标记只是显示层语义，但**必须活过校验**：丢了它，界面就只能显示成一条普通后台任务
  // （2026-11-16 用户按这个现象反馈：派了两个子代理，界面上看不出是子代理）。
  it("keeps the subagent flag so the UI can tell a subagent from a shell command", () => {
    const marked = validateJob({ id: "s", agent: "x", sessionId: SESSION, attached: true, subagent: true });
    expect(marked.ok && marked.job.subagent).toBe(true);
    const plain = validateJob({ id: "p", agent: "x", sessionId: SESSION, attached: true });
    expect(plain.ok && plain.job.subagent).toBeUndefined();
  });

  // 一条坏 createdAt 曾经在这里抛 RangeError（new Date(NaN).toISOString()），把整份 jobs.json 连坐。
  // 契约是「Never throws — a bad entry is a skipped entry」，所以它必须是一条被拒绝的条目。
  it("rejects an unparsable createdAt instead of throwing", () => {
    expect(() => validateJob({ id: "bad-created", agent: "a", sessionId: SESSION, wait: { kind: "session" }, createdAt: " garbage " })).not.toThrow();
    expect(validateJob({ id: "bad-created", agent: "a", sessionId: SESSION, wait: { kind: "session" }, createdAt: " garbage " })).toEqual({
      ok: false,
      reason: expect.stringContaining("invalid createdAt"),
    });
  });
});

describe("file-backed stores", () => {
  it("treats a broken jobs.json as empty instead of throwing", async () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "jobs.json"), "{not json");
    const store = new FileJobStore(dir);
    await expect(store.list()).resolves.toEqual([]);
  });

  it("skips a job whose createdAt cannot be parsed and keeps the rest", async () => {
    const dir = tmpDir();
    const good = makeJob({ id: "good" });
    // 坏条目没有 expiresAt，会落到 `new Date(Date.parse(createdAt) + 30m)` 那一支——正是抛 RangeError 的现场。
    const { expiresAt: _omitted, ...bad } = makeJob({ id: "bad", createdAt: "not-a-date" });
    writeFileSync(path.join(dir, "jobs.json"), JSON.stringify({ jobs: [good, bad] }));
    const store = new FileJobStore(dir);
    await expect(store.list()).resolves.toMatchObject([{ id: "good" }]);
  });

  it("round-trips a job and prunes orphan state", async () => {
    const dir = tmpDir();
    const store = new FileJobStore(dir);
    const state = new FileJobStateStore(dir);
    await store.create(makeJob());
    await state.update("job-1", { phase: "fired" });
    expect((await store.list()).length).toBe(1);
    expect((await state.get("job-1")).phase).toBe("fired");
    await state.prune([]);
    expect(await state.all()).toEqual({});
  });
});

/** 托管任务靠真进程的 exit 事件收敛，测试里只能短轮询（上限 5s，不是空转等待）。 */
async function until(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
}

/** 用当前 node 执行一小段脚本，比依赖 sh/cmd 的写法更跨平台。 */
function nodeCommand(code: string): string {
  return `"${process.execPath}" -e "${code}"`;
}

describe("JobWaiter", () => {
  it("fires when the watched file appears", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "done.log");
    const { waiter, state, sessions } = setup(makeJob({ wait: { file: marker } }));

    await waiter.reconcile();
    expect(sessions.startSystemTurn).not.toHaveBeenCalled();
    expect((await state.get("job-1")).phase).toBe("pending");

    writeFileSync(marker, "ok");
    expect(await waiter.reconcile()).toBe(1);
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
    const [sessionId, instruction] = (sessions.startSystemTurn as unknown as { mock: { calls: [string, string][] } }).mock.calls[0]!;
    expect(sessionId).toBe(SESSION);
    expect(instruction).toContain("打 Windows 包");
    expect(instruction).toContain("别重跑");
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", reason: "file" });
  });

  it("carries a delivery key so a retried or post-restart wake cannot report twice", async () => {
    const marker = path.join(tmpDir(), "done.key.log");
    writeFileSync(marker, "ok");
    const { waiter, sessions } = setup(makeJob({ wait: { file: marker } }));

    await waiter.reconcile();
    const call = (sessions.startSystemTurn as unknown as { mock: { calls: [string, string, { deliveryKey?: string }][] } }).mock.calls[0]!;
    // 键里必须带任务 id 与理由：退避重试、重启后 `firing` 归位成 `pending` 再叫一次，都用这个键认出「同一件事」。
    expect(call[2]?.deliveryKey).toBe("job:job-1:file");
  });

  it("fires when the watched pid is gone", async () => {
    const { waiter, state } = setup(makeJob({ wait: { pid: 424242 } }));
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    await waiter.reconcile();
    expect(kill).toHaveBeenCalled();
    expect((await state.get("job-1")).phase).toBe("fired");
  });

  it("announces each state change so the UI needn't poll", async () => {
    // 界面上的「后台 N 条」靠这条通知即时更新（以前只能 5s/20s 轮询，登记完要等好几秒才出现）。
    const dir = tmpDir();
    const marker = path.join(dir, "done.log");
    const store = new MemJobStore();
    const state = new MemJobState();
    const onChange = vi.fn();
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn: vi.fn(async () => ({ id: SESSION })), postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      retryDelaysMs: [5_000],
      jobsDir: tmpDir(),
      onChange,
    });
    store.jobs.push(makeJob({ wait: { file: marker } }));

    // 没有变化就不该喊：否则每 5s 一次对账都会把界面刷一遍，等于把轮询搬到服务端。
    await waiter.reconcile();
    expect(onChange).not.toHaveBeenCalled();

    writeFileSync(marker, "ok");
    await waiter.reconcile();
    // firing → fired 至少各一次，界面拿到最后一次就够了。
    expect(onChange).toHaveBeenCalled();
    expect((await state.get("job-1")).phase).toBe("fired");
  });

  it("stays pending while the pid is alive", async () => {
    const { waiter, state } = setup(makeJob({ wait: { pid: process.pid } }));
    await waiter.reconcile();
    expect((await state.get("job-1")).phase).toBe("pending");
  });

  it("fires when `after` elapses", async () => {
    const { waiter, state, advance } = setup(makeJob({ wait: { after: "30s" } }));
    await waiter.reconcile();
    expect((await state.get("job-1")).phase).toBe("pending");
    advance(31_000);
    await waiter.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", reason: "after" });
  });

  it("wakes the session at the deadline even if the condition never happened", async () => {
    const { waiter, state, at, sessions } = setup(makeJob({ wait: { file: "/nonexistent/path/xyz" } }));
    at("2026-10-23T10:31:00Z");
    await waiter.reconcile();
    const status = await state.get("job-1");
    expect(status).toMatchObject({ phase: "fired", reason: "expires" });
    const instruction = (sessions.startSystemTurn as unknown as { mock: { calls: [string, string][] } }).mock.calls[0]![1];
    expect(instruction).toContain("到点");
  });

  it("never fires the same job twice", async () => {
    const { waiter, sessions } = setup(makeJob({ wait: {} }));
    await waiter.reconcile(); // 条件空 + 未到期 → 不动
    expect(sessions.startSystemTurn).not.toHaveBeenCalled();
    await waiter.reconcile();
    expect(sessions.startSystemTurn).not.toHaveBeenCalled();
  });

  it("waits when the session is busy, then succeeds on retry", async () => {
    const startSystemTurn = vi
      .fn()
      .mockRejectedValueOnce(new Error(`Session is busy: ${SESSION}`))
      .mockResolvedValueOnce({ id: SESSION });
    const { waiter, state, advance, sessions } = setup(makeJob({ wait: { after: "1s" } }), { startSystemTurn, postNotice: vi.fn() } as never);
    advance(2_000);
    await waiter.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "pending", attempts: 1 });
    expect((await state.get("job-1")).nextAttemptAt).toBeTruthy();

    // 退避未到：这一周期不该重试
    await waiter.reconcile();
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);

    advance(6_000);
    await waiter.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", attempts: 2 });
  });

  it("fails permanently (and leaves a visible notice) when the session is gone", async () => {
    const postNotice = vi.fn(async () => ({ id: SESSION }));
    const { waiter, state, at } = setup(makeJob({ wait: {} }), {
      startSystemTurn: vi.fn(async () => { throw new Error("Session not found: " + SESSION); }),
      postNotice,
    } as never);
    at("2026-10-23T10:31:00Z");
    await waiter.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "failed" });
    expect(postNotice).toHaveBeenCalledTimes(1);
  });

  it("never fires a hook job by polling: only the task's own report counts", async () => {
    const { waiter, state, at, sessions } = setup(makeJob({ wait: { hook: true } }));
    at("2026-10-23T10:10:00Z");
    await waiter.reconcile();
    expect(sessions.startSystemTurn).not.toHaveBeenCalled();
    expect((await state.get("job-1")).phase).toBe("pending");
  });

  it("fires immediately when the task reports completion, with its exit code", async () => {
    const { waiter, state, sessions } = setup(makeJob({ wait: { hook: true } }));
    const status = await waiter.complete("job-1", { exitCode: 2 });
    expect(status).toMatchObject({ phase: "fired", reason: "hook", exitCode: 2 });
    expect(status?.detail).toContain("退出码 2");
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
    const instruction = (sessions.startSystemTurn as unknown as { mock: { calls: [string, string][] } }).mock.calls[0]![1];
    expect(instruction).toContain("：结束（");
  });

  it("a restart marker cannot revive a cancelled job", async () => {
    // 退出钩子的标记是唯一「异步到达」的写入方：一条迟到的标记不能把用户叫停的任务
    // 拉回 pending 再叫醒一次。
    const dir = tmpDir();
    const jobsDir = path.join(dir, "jobs");
    mkdirSync(path.join(jobsDir, "signals"), { recursive: true });
    const store = new FileJobStore(dir);
    const state = new FileJobStateStore(dir);
    // 用「刚叫停」的时间戳：这条用例测的是终态守卫，不该被保留期清理（7 天）先一步删掉。
    await store.create(
      makeJob({ createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    await state.update("job-1", { phase: "cancelled", reason: "cancel", firedAt: new Date().toISOString() });
    writeFileSync(path.join(jobsDir, "signals", "job-1.json"), JSON.stringify({ jobId: "job-1", note: "平台重启过" }));

    const waiter = new JobWaiter({
      store,
      state,
      jobsDir,
      sessions: { startSystemTurn: vi.fn(async () => ({ id: SESSION })) as never, postNotice: vi.fn(async () => ({ id: SESSION })) as never },
    });
    await waiter.reconcile();

    expect((await state.get("job-1")).phase).toBe("cancelled");
    // 哪怕调用方误传 `reviveFromTerminal`，终态也不该被合并拉回。
    await state.transition("job-1", { from: ["pending", "running", "firing"], to: "pending", patch: { signaled: true }, reviveFromTerminal: true });
    expect((await state.get("job-1")).phase).toBe("cancelled");
    // 标记照样被吃掉，不会永远躺着。
    expect(existsSync(path.join(jobsDir, "signals", "job-1.json"))).toBe(false);
  });

  it("marks a delivered result so a late second report does not wake twice", async () => {
    // 托管命令正常结束走 `fire()`：它要自己落 `resultDelivered`，之后 `complete` 才不会把它
    // 当成「迟到补说」再叫醒一次。
    const { waiter, state, sessions } = setup(makeJob({ wait: { hook: true } }));
    await waiter.complete("job-1", { exitCode: 0 });
    expect((await state.get("job-1")).resultDelivered).toBe(true);

    await waiter.complete("job-1", { exitCode: 0 });
    // 补说会先把状态拉回 pending 再叫醒一次；已经送达的结果必须保持 fired。
    expect((await state.get("job-1")).phase).toBe("fired");
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
  });

  it("ignores a second report for the same job", async () => {
    const { waiter, sessions } = setup(makeJob({ wait: { hook: true } }));
    await waiter.complete("job-1", { exitCode: 0 });
    const second = await waiter.complete("job-1", { exitCode: 0 });
    expect(second).toMatchObject({ phase: "fired" });
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
  });

  it("returns null for an unknown job (route maps that to 404)", async () => {
    const { waiter } = setup();
    expect(await waiter.complete("nope", {})).toBeNull();
  });

  it("still wakes the session at the deadline when nobody reported", async () => {
    const { waiter, state, at } = setup(makeJob({ wait: { hook: true } }));
    at("2026-10-31T00:00:00Z");
    await waiter.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", reason: "expires" });
  });

  it("runs a managed command and wakes the session when it exits", async () => {
    const { waiter, state, sessions } = setup(makeJob({ command: { run: nodeCommand("process.exit(0)") }, wait: {} }));
    await waiter.reconcile();
    await until(async () => (await state.get("job-1")).phase === "fired");
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
    const status = await state.get("job-1");
    expect(status).toMatchObject({ reason: "exit", exitCode: 0 });
    expect(status.logPath).toContain("job-1.log");
  });

  it("never spawns a command that is already running in the session (attached)", async () => {
    // 超时转后台的命令已经在会话里跑着，平台只等它敲钟。若这里再 spawn 一遍，构建/部署就跑两次。
    const marker = path.join(tmpDir(), "runs.txt");
    const { waiter, state } = setup(
      makeJob({
        attached: true,
        command: { run: nodeCommand(`require('fs').appendFileSync('${marker}', 'x')`) },
        wait: { hook: true },
      }),
    );

    await waiter.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(() => readFileSync(marker, "utf8")).toThrow();
    expect((await state.get("job-1")).phase).toBe("pending");
  });

  it("expiry on an attached job only warns; the late result still gets delivered", async () => {
    // 转后台的命令没有 pid 可探测：到期只能提醒。若把到期当终态，命令之后真跑完了结果也永远送不到
    // （评审 agent3 阻塞 1 / agent2 P0-1）。
    const { waiter, state, sessions } = setup(
      makeJob({ attached: true, wait: { hook: true }, expiresAt: "2026-10-23T10:00:00Z" }),
    );

    expect(await waiter.reconcile()).toBe(1);
    expect(await state.get("job-1")).toMatchObject({ phase: "pending", reason: "expires", expiresWarned: true });
    const calls = (sessions.startSystemTurn as unknown as { mock: { calls: [string, string, { deliveryKey?: string }][] } }).mock.calls;
    expect(calls[0]?.[2]?.deliveryKey).toBe("job:job-1:expires");

    // 提醒过就不再重复叫：下一个对账周期什么都不做。
    expect(await waiter.reconcile()).toBe(0);

    // 命令真结束了：结果照样送达，这次是 hook。
    await state.update("job-1", { ...(await state.get("job-1")), signaled: true, detail: "命令已结束（退出码 0）", exitCode: 0 });
    expect(await waiter.reconcile()).toBe(1);
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", reason: "hook", exitCode: 0 });
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(2);
  });

  it("wakes an attached job left behind by a restart instead of waiting for expiry", async () => {
    // 进程内 promise 收尾只对登记它的那个平台进程有效：kill -9 / OOM 之后没人能替它敲钟。
    const { waiter, state, at } = setup(makeJob({ attached: true, wait: { hook: true }, createdAt: "2026-10-23T09:00:00Z" }));
    at("2026-10-23T12:00:00Z"); // 平台重启了
    await waiter.start();
    expect((await state.get("job-1")).signaled).toBe(true);
    expect((await state.get("job-1")).detail).toContain("可能已被中断");
    expect(await waiter.reconcile()).toBe(1);
    expect((await state.get("job-1")).phase).toBe("fired");
  });

  it("keeps a result that arrives while the expiry notice is being delivered", async () => {
    // 提醒发出去的那几毫秒里命令真结束了：写回若用开头那份快照，`signaled` 会被抹掉，
    // 而 `expiresWarned` 已经落盘——之后每个周期都跳过它，结果永远送不到（复评 P1 实测 G9）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const clock = new Date("2026-10-23T10:00:00Z");
    const sessions = {
      startSystemTurn: vi.fn(async () => {
        await state.update("job-1", { ...(await state.get("job-1")), signaled: true, detail: "命令已结束（退出码 0）", exitCode: 0 });
        return { id: SESSION };
      }),
      postNotice: vi.fn(async () => ({ id: SESSION })),
    };
    const waiter = new JobWaiter({ store, state, sessions: sessions as never, now: () => clock, retryDelaysMs: [5_000], jobsDir: tmpDir() });
    store.jobs.push(makeJob({ attached: true, wait: { hook: true }, expiresAt: clock.toISOString() }));

    expect(await waiter.reconcile()).toBe(1);
    expect((await state.get("job-1")).signaled).toBe(true);
    // 下个周期按 signaled 叫醒：这次才是真的结果。
    expect(await waiter.reconcile()).toBe(1);
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", exitCode: 0 });
  });

  it("keeps a result that arrives while the wake-up is being retried", async () => {
    // 投递抛 busy 的那一次里命令刚好结束：退避写回若用旧快照，`signaled` 会被抹掉，
    // 而 `done:true` 又让 `reconcile` 每个周期按 `expires` 重叫一次（复评 P1-1）。
    const store = new MemJobStore();
    const state = new MemJobState();
    let clock = new Date("2026-10-23T10:00:00Z");
    const startSystemTurn = vi.fn()
      .mockImplementationOnce(async () => {
        await state.update("job-1", { signaled: true, detail: "命令已结束（退出码 9）", exitCode: 9 });
        throw new Error("Session is busy");
      })
      .mockResolvedValue({ id: SESSION });
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn, postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => clock,
      retryDelaysMs: [5_000],
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ attached: true, wait: { hook: true }, expiresAt: clock.toISOString() }));

    expect(await waiter.reconcile()).toBe(0);
    expect((await state.get("job-1")).signaled).toBe(true);
    expect((await state.get("job-1")).exitCode).toBe(9);

    clock = new Date(clock.getTime() + 5_001);
    expect(await waiter.reconcile()).toBe(1);
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", exitCode: 9 });
    // 收口之后不再重叫。
    expect(await waiter.reconcile()).toBe(0);
    expect(startSystemTurn).toHaveBeenCalledTimes(2);
  });

  it("does not call the user back after they cancelled during the wake-up", async () => {
    // `firing` 首写原本是整份覆盖：用户点叫停落在这一步之前，就会被 `phase:"firing"` 盖回去，
    // 结果「点了叫停照样被叫醒」（复评 P2 阻塞 1）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const startSystemTurn = vi.fn(async () => ({ id: SESSION }));
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn, postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ wait: {}, expiresAt: "2026-10-23T09:59:00Z" }));
    const update = state.update.bind(state);
    let armed = true;
    state.update = async (id, patch) => {
      if (armed) {
        armed = false;
        await update(id, { phase: "cancelled", reason: "cancel" });
      }
      return update(id, patch);
    };

    expect(await waiter.reconcile()).toBe(0);
    expect(startSystemTurn).not.toHaveBeenCalled();
    expect((await state.get("job-1")).phase).toBe("cancelled");
  });

  it("keeps the real exit code when the result lands before the wake-up is recorded", async () => {
    // 结果落在 `firing` 首写之前：首写若用调用方的「到点提醒一次」，用户会看到
    // 「到点仍未回报」，而退出码本该是 9（复评 P2 阻塞 2）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const startSystemTurn = vi.fn(async () => ({ id: SESSION }));
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn, postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ attached: true, wait: {}, expiresAt: "2026-10-23T09:59:00Z" }));
    const update = state.update.bind(state);
    let armed = true;
    state.update = async (id, patch) => {
      if (armed) {
        armed = false;
        await update(id, { signaled: true, detail: "命令已结束（退出码 9）", exitCode: 9 });
      }
      return update(id, patch);
    };

    await waiter.reconcile();
    expect((await state.get("job-1")).detail).toBe("命令已结束（退出码 9）");
    expect(startSystemTurn).toHaveBeenCalledTimes(1);
    const [, instruction] = startSystemTurn.mock.calls[0] as unknown as [string, string];
    expect(instruction).toContain("退出码 9");
  });

  it("does not let `job.js cancel` erase a result that is already on disk", async () => {
    // CLI 是另一份实现（没有 SessionService），第六轮只补了 `JobWaiter.cancel` 的守卫：
    // `job.js cancel` 照样把 `pending+signaled` 改成 cancelled，reconcile 从此跳过 → 结果零次送达
    // （第七轮 P1 阻塞 1）。
    const dir = tmpDir();
    const agentsRoot = path.join(dir, "agents");
    mkdirSync(path.join(agentsRoot, "测试agent"), { recursive: true });
    const store = new FileJobStore(path.join(dir, "jobs.json"));
    const state = new FileJobStateStore(path.join(dir, "job-state.json"));
    await store.create(makeJob({ id: "cli-cancel", attached: false }));
    await state.update("cli-cancel", { phase: "pending", signaled: true, exitCode: 9, detail: "命令已结束（退出码 9）" });

    await runJobCli(["cancel", "cli-cancel"], { store, state, agentsRoot });

    const after = await state.get("cli-cancel");
    expect(after.phase).toBe("pending");
    expect(after.exitCode).toBe(9);
  });

  it("accepts a late result after a file/pid notice, not only after expiry", async () => {
    // `signaledStatus` 只放行 `reason === "expires"`：file/pid 判定之后打钩的退出码静默消失
    // （第七轮 P1 阻塞 2）。判据该看「说出口了没有」，不是看理由。
    const status = signaledStatus(
      { phase: "fired", reason: "file", firedAt: "2026-10-23T10:00:00Z" },
      { exitCode: 1 },
    );
    expect(status).toMatchObject({ phase: "pending", signaled: true, exitCode: 1, resultDelivered: true });
    // 补说只补一次：同一条结果再打钩不再叫醒。
    expect(signaledStatus(status!, { exitCode: 1 })).toMatchObject({ phase: "pending" });
    expect(signaledStatus({ ...status!, phase: "fired" }, { exitCode: 1 })).toBeNull();
  });

  it("refuses to pull a cancelled job back into any other phase", async () => {
    // 守卫散在各写入方时，5 个格子会把 `cancelled` 拉回 `pending` 又叫醒一次（第七轮矩阵实测）。
    // 终态不变式放在 `transition` 里，任何写入方都绕不过去。
    const state = new MemJobState();
    state.state["job-x"] = { phase: "cancelled", reason: "cancel" };

    await state.transition("job-x", { from: ["pending"], to: "pending" });
    await state.transition("job-x", { to: "fired" });
    expect((await state.get("job-x")).phase).toBe("cancelled");

    // 唯一例外：已经提醒过之后结果才到，显式声明才允许回退一次。
    const revived = await state.transition("job-x", { to: "pending", reviveFromTerminal: true });
    expect(revived.phase).toBe("pending");
  });

  it("blocks a writer that forgot to check: `update({phase})` cannot revive a terminal state", async () => {
    // 第八轮验收：把守卫只放在 `transition` 里时，一个「忘记判断」的假写入方照样能拉回终态，
    // 下一个对账周期就会真的把人叫醒一次（P1 实测 11/12 格复活）。不变式下沉到 update 层才行。
    const state = new MemJobState();
    for (const phase of ["cancelled", "fired", "failed"] as const) {
      state.state["forgot"] = { phase };
      await state.update("forgot", { phase: "pending", reason: "lost" });
      expect((await state.get("forgot")).phase).toBe(phase);
    }
    // 非相位字段照样合并：挡住的是「把状态拉回去」，不是「这个写入方什么都不许写」。
    state.state["forgot"] = { phase: "cancelled", reason: "cancel" };
    await state.update("forgot", { phase: "pending", logPath: "/tmp/x.log" });
    expect(await state.get("forgot")).toMatchObject({ phase: "cancelled", logPath: "/tmp/x.log" });
  });

  it("ignores a phase smuggled inside `transition`'s patch", async () => {
    // 第二条暗道：patch 里塞 phase 就能绕过 from/to 判定。
    const state = new MemJobState();
    state.state["smuggle"] = { phase: "cancelled" };
    await state.transition("smuggle", { patch: { phase: "pending" } });
    expect((await state.get("smuggle")).phase).toBe("cancelled");
  });

  it("does not wipe an existing status when the same id is registered again", async () => {
    // `set(id,{phase:"pending"})` 整写：同 id 有残留终态时被清空，重启后命令会被重跑一遍
    // （第七轮 P3 高）。
    const state = new MemJobState();
    state.state["job-y"] = { phase: "fired", signaled: true, exitCode: 3 };

    await state.update("job-y", { phase: "pending" });
    expect(await state.get("job-y")).toMatchObject({ phase: "fired", exitCode: 3 });
  });

  it("accepts a callback result after the expiry notice already fired", async () => {
    // 到期提醒不是终态：提醒之后走 HTTP 打钩送来的结果必须还能收（第六轮 P2 阻塞）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const startSystemTurn = vi.fn(async () => ({ id: SESSION }));
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn, postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ wait: {}, expiresAt: "2026-10-23T09:59:00Z" }));

    await waiter.reconcile();
    expect((await state.get("job-1")).phase).toBe("fired");
    await waiter.complete("job-1", { exitCode: 9 });

    expect(await state.get("job-1")).toMatchObject({ signaled: true, exitCode: 9 });
    expect(startSystemTurn).toHaveBeenCalledTimes(2);
  });

  it("still reports a result that lands while a file-watcher notice is being delivered", async () => {
    // 投递窗口的保底原来只绑 `expires` 理由；`file/pid/after/lost` 走同一段代码，结果一样会丢
    // （第六轮 P1 阻塞）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const file = path.join(tmpDir(), "done.txt");
    writeFileSync(file, "ok");
    const startSystemTurn = vi.fn()
      .mockImplementationOnce(async () => {
        await state.update("job-1", { signaled: true, detail: "命令已结束（退出码 9）", exitCode: 9 });
        return { id: SESSION };
      })
      .mockResolvedValue({ id: SESSION });
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn, postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ wait: { file } }));

    expect(await waiter.reconcile()).toBe(1);
    expect((await state.get("job-1")).phase).toBe("pending");
    expect(await waiter.reconcile()).toBe(1);
    const [, instruction] = startSystemTurn.mock.calls[1] as unknown as [string, string];
    expect(instruction).toContain("退出码 9");
  });

  it("protects results inside prune itself, not just in the keep list", async () => {
    // 名单算出来到真正读盘之间还有约 1ms：锁内按状态保护，才不会把刚敲钟的结果删掉（第六轮 P1 阻塞）。
    const state = new MemJobState();
    state.state["job-a"] = { phase: "pending", signaled: true, exitCode: 9 };
    state.state["job-b"] = { phase: "pending" };

    await state.prune([], (status) => status.signaled === true);
    expect(state.state["job-a"]).toBeDefined();
    expect(state.state["job-b"]).toBeUndefined();
  });

  it("does not prune a job that was registered while the cycle was running", async () => {
    // `prune` 的名单取自周期开头的 `store.list()`：周期里另一个进程刚登记并敲钟的任务，
    // 会被当成孤儿连 `signaled/exitCode` 一起抹掉（复评 P1/P2 阻塞 1）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn: vi.fn(async () => ({ id: SESSION })), postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ wait: {}, expiresAt: "2026-10-23T10:30:00Z" }));
    const get = state.get.bind(state);
    let armed = true;
    state.get = async (id: string) => {
      if (armed && id === "job-1") {
        armed = false;
        store.jobs.push(makeJob({ id: "job-late", wait: {}, expiresAt: "2026-10-23T10:30:00Z" }));
        await state.update("job-late", { signaled: true, detail: "命令已结束（退出码 0）", exitCode: 0 });
      }
      return get(id);
    };

    await waiter.reconcile();
    expect(await state.get("job-late")).toMatchObject({ signaled: true, exitCode: 0 });
  });

  it("records the result even when complete() lands while a wake-up is in flight", async () => {
    // `complete()` 原来全靠 `fire()` 落盘，而 `fire()` 在 `firing` 期间直接返回 false——
    // 退出码与 note 就永久消失了（复评 P1/P2 阻塞 2）。
    const store = new MemJobStore();
    const state = new MemJobState();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const startSystemTurn = vi.fn(async () => {
      await gate;
      return { id: SESSION };
    });
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn, postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ wait: {}, expiresAt: "2026-10-23T09:59:00Z" }));

    const cycle = waiter.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await waiter.complete("job-1", { exitCode: 9, note: "构建成功" });
    release();
    await cycle;

    expect(await state.get("job-1")).toMatchObject({ signaled: true, exitCode: 9 });
  });

  it("still reports a result that lands while the expiry notice is being delivered", async () => {
    // 非 attached 也会在「到期提醒投递中」拿到结果：这时落 fired 就再也没人说了（复评 P1 高 / P2 阻塞 3）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const startSystemTurn = vi.fn()
      .mockImplementationOnce(async () => {
        await state.update("job-1", { signaled: true, detail: "命令已结束（退出码 9）", exitCode: 9 });
        return { id: SESSION };
      })
      .mockResolvedValue({ id: SESSION });
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn, postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ wait: {}, expiresAt: "2026-10-23T09:59:00Z" }));

    expect(await waiter.reconcile()).toBe(1);
    expect((await state.get("job-1")).phase).toBe("pending");
    expect(await waiter.reconcile()).toBe(1);
    const [, instruction] = startSystemTurn.mock.calls[1] as unknown as [string, string];
    expect(instruction).toContain("退出码 9");
    expect(startSystemTurn).toHaveBeenCalledTimes(2);
  });

  it("clears the retry backoff when a result is recorded", async () => {
    // `signaledStatus` 用 `delete` 清退避，patch 合并下必须显式写 `undefined` 才生效，
    // 否则结果要再等最长 30 分钟（复评 P1/P2：这条零覆盖）。
    const store = new MemJobStore();
    const state = new MemJobState();
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn: vi.fn(async () => ({ id: SESSION })), postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob({ wait: {}, expiresAt: "2026-10-23T10:30:00Z" }));
    state.state["job-1"] = { phase: "pending", nextAttemptAt: "2026-10-23T11:00:00Z", done: true };

    await waiter.signal("job-1", { exitCode: 0 });
    expect((await state.get("job-1")).nextAttemptAt).toBeUndefined();
  });

  it("merges concurrent updates from separate store instances", async () => {
    // 两个实例各有自己的读缓存，又都写同一份 job-state.json：读-改-写只要没在锁内读到
    // 对方刚落的字段，后写的整份就会把前一份抹掉（复评 P3 高：跨进程 200 次自增只剩 214）。
    const root = tmpDir();
    const first = new FileJobStateStore(root);
    const second = new FileJobStateStore(root);
    await first.update("job-1", { phase: "pending" });
    await Promise.all(
      Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second).update("job-1", (previous) => ({ attempts: (previous.attempts ?? 0) + 1 }))),
    );
    const merged = await first.get("job-1");
    expect(merged.attempts).toBe(40);
    expect((await second.get("job-1")).attempts).toBe(40);
  });

  it("does not turn a finished job into a cancelled one", async () => {
    const store = new MemJobStore();
    const state = new MemJobState();
    const waiter = new JobWaiter({
      store,
      state,
      sessions: { startSystemTurn: vi.fn(async () => ({ id: SESSION })), postNotice: vi.fn(async () => ({ id: SESSION })) } as never,
      now: () => new Date("2026-10-23T10:00:00Z"),
      jobsDir: tmpDir(),
    });
    store.jobs.push(makeJob());
    state.state["job-1"] = { phase: "fired", firedAt: "2026-10-23T10:05:00Z", reason: "hook", detail: "命令已结束（退出码 0）", exitCode: 0 };
    const after = await waiter.cancel("job-1");
    expect(after).toMatchObject({ phase: "fired", exitCode: 0 });
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", detail: "命令已结束（退出码 0）" });
  });

  it("does not make a restart wait out a retry backoff", async () => {
    // 退避窗口是给「本进程重试」用的：进程都重启了还卡在窗口里，重启后要再干等最长 30 分钟。
    const { waiter, state, at } = setup(makeJob({ attached: true, wait: { hook: true } }));
    await state.update("job-1", { phase: "pending", signaled: true, done: true, nextAttemptAt: "2026-10-23T12:30:00Z" });
    at("2026-10-23T12:00:00Z");
    await waiter.start();
    expect((await state.get("job-1")).nextAttemptAt).toBeUndefined();
    expect(await waiter.reconcile()).toBe(1);
  });

  it("tells the user the process is gone, not that it finished", async () => {
    // 重启清扫的事实是「不确定还在不在跑」。若按 `hook`（已结束）唤醒，同一句里就会出现
    // 「已结束」与「可能已被中断」并存（复评 agent3 B2）。
    const { waiter, state, at, sessions } = setup(makeJob({ attached: true, wait: { hook: true }, createdAt: "2026-10-23T09:00:00Z" }));
    at("2026-10-23T12:00:00Z");
    await waiter.start();
    expect((await state.get("job-1")).reason).toBe("lost");
    await waiter.reconcile();
    const calls = (sessions.startSystemTurn as unknown as { mock: { calls: [string, string, { notice?: string }][] } }).mock.calls;
    expect(calls[0]?.[2]?.notice).toContain("进程已不在");
    expect(calls[0]?.[2]?.notice).not.toContain("已结束（");
  });

  it("refuses to complete or cancel an attached job from outside", async () => {
    // 这条 id 在工具回执里明文给了模型：谁能拿它把「还在跑」说成「已结束」，回调就不可信了。
    const { waiter, state, sessions } = setup(makeJob({ attached: true, wait: { hook: true } }));
    await waiter.complete("job-1", { exitCode: 0 });
    expect((await state.get("job-1")).phase).toBe("pending");
    expect(sessions.startSystemTurn).not.toHaveBeenCalled();
    expect((await waiter.cancel("job-1")).phase).toBe("pending");
  });

  it("reports a non-zero exit code instead of pretending it succeeded", async () => {
    const { waiter, state } = setup(makeJob({ command: { run: nodeCommand("process.exit(7)") }, wait: {} }));
    await waiter.reconcile();
    await until(async () => (await state.get("job-1")).phase === "fired");
    expect(await state.get("job-1")).toMatchObject({ reason: "exit", exitCode: 7 });
  });

  it("carries the failing command's last log line into the wake-up", async () => {
    // 托管命令（推荐路径）以前只给退出码与日志路径：模型必须再花一次工具调用去 tail 日志，
    // 而「失败末行」这条设计要省的就是那一趟（2026-11-07 review P2）。
    const { waiter, state, sessions } = setup(
      makeJob({ command: { run: nodeCommand("console.log('boom: 真实原因'); process.exit(3)") }, wait: {} }),
    );

    await waiter.reconcile();
    await until(async () => (await state.get("job-1")).phase === "fired");

    expect(await state.get("job-1")).toMatchObject({ exitCode: 3, lastOutput: "boom: 真实原因" });
    const [, instruction] = (sessions.startSystemTurn as unknown as { mock: { calls: [string, string][] } }).mock.calls[0]!;
    expect(instruction).toContain("失败末行：boom: 真实原因");
  });

  it("does not store a last line for a command that succeeded", async () => {
    const { waiter, state } = setup(makeJob({ command: { run: nodeCommand("console.log('fine'); process.exit(0)") }, wait: {} }));
    await waiter.reconcile();
    await until(async () => (await state.get("job-1")).phase === "fired");
    expect((await state.get("job-1")).lastOutput).toBeUndefined();
  });

  it("never re-runs a finished command while the wake-up is retried (session busy)", async () => {
    // 真起进程：命令每跑一次就往 marker 里追加一个 x。
    const marker = path.join(tmpDir(), "runs.txt");
    writeFileSync(marker, "");
    const startSystemTurn = vi
      .fn()
      .mockRejectedValueOnce(new Error(`Session is busy: ${SESSION}`))
      .mockResolvedValueOnce({ id: SESSION });
    const { waiter, state, advance, sessions } = setup(
      makeJob({ command: { run: nodeCommand(`require('fs').appendFileSync('${marker}', 'x')`) }, wait: {} }),
      { startSystemTurn, postNotice: vi.fn() } as never,
    );

    await waiter.reconcile();
    await until(async () => (await state.get("job-1")).done === true);
    expect(await state.get("job-1")).toMatchObject({ phase: "pending", done: true, attempts: 1 });
    // 退避期间 logPath 不能丢：醒来那一轮要靠它读日志。
    expect((await state.get("job-1")).logPath).toContain("job-1.log");

    await waiter.reconcile(); // 退避未到
    advance(6_000);
    await waiter.reconcile(); // 重试叫醒：只叫醒，不重跑
    advance(60_000);
    await waiter.reconcile();

    expect(await state.get("job-1")).toMatchObject({ phase: "fired", attempts: 2 });
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(2);
    expect(readFileSync(marker, "utf8")).toBe("x");
  });

  it("does not spawn a second managed process while the wake-up is in firing", async () => {
    // 现场：命令退出 → 状态写 firing → 等 startSystemTurn；fs.watch 100ms / 5s 定时器这时对账。
    // advanceManaged 若不认 firing，会再 spawn 一遍——构建/部署就跑了两次。
    const marker = path.join(tmpDir(), "runs.txt");
    writeFileSync(marker, "");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const startSystemTurn = vi.fn(async () => { await gate; return { id: SESSION }; });
    const { waiter, state } = setup(
      makeJob({ command: { run: nodeCommand(`require('fs').appendFileSync('${marker}', 'x')`) }, wait: {} }),
      { startSystemTurn, postNotice: vi.fn() } as never,
    );

    await waiter.reconcile();
    await until(async () => (await state.get("job-1")).phase === "firing");
    await waiter.reconcile(); // firing 期间的对账
    await new Promise((resolve) => setTimeout(resolve, 150)); // 给「错误地再 spawn 一次」留出跑完的时间
    release();
    await until(async () => (await state.get("job-1")).phase === "fired");

    expect(readFileSync(marker, "utf8")).toBe("x");
    expect(startSystemTurn).toHaveBeenCalledTimes(1);
  });

  it("does not re-run a finished command after a crash between firing and waking", async () => {
    const marker = path.join(tmpDir(), "runs.txt");
    const { store, state, sessions } = setup(makeJob({ command: { run: nodeCommand("0") }, wait: {} }));
    // 模拟「判定已结束、firing 落盘后进程崩了」：重启后 start() 把它归位成待重试。
    await state.update("job-1", {
      phase: "firing",
      reason: "exit",
      detail: "退出码 0",
      exitCode: 0,
      pid: 999_999_999,
      logPath: marker,
    });
    const fresh = new JobWaiter({ store, state, sessions: sessions as never, jobsDir: tmpDir() });
    await fresh.start();
    expect(await state.get("job-1")).toMatchObject({ phase: "pending", done: true });
    await fresh.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", reason: "exit", exitCode: 0 });
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
  });

  it("does not restart a command that is already running in this process", async () => {
    const { waiter, state } = setup(makeJob({ command: { run: nodeCommand("setTimeout(() => {}, 1500)") }, wait: {} }));
    await waiter.reconcile();
    await waiter.reconcile();
    await waiter.reconcile();
    const running = await state.get("job-1");
    expect(running.phase).toBe("running");
    expect(running.pid).toBeGreaterThan(0);
    await until(async () => (await state.get("job-1")).phase === "fired");
  });

  it("adopts a still-running process after a restart instead of starting a second copy", async () => {
    const { waiter, state, sessions, store } = setup(
      makeJob({ command: { run: nodeCommand("setTimeout(() => {}, 3000)") }, wait: {} }),
    );
    await waiter.reconcile();
    const running = await state.get("job-1");

    // 新进程（平台重启）：handles 是空的，只能靠 pid 认领。
    const fresh = new JobWaiter({
      store,
      state,
      sessions: sessions as never,
      jobsDir: tmpDir(),
      // 钉住时钟：否则「真实现在」早过了 expiresAt，会被判到期而不是认领。
      now: () => new Date("2026-10-23T10:00:00Z"),
    });
    await fresh.reconcile();
    const after = await state.get("job-1");
    expect(after.phase).toBe("running");
    expect(after.pid).toBe(running.pid);
    expect(after.startedAt).toBe(running.startedAt);
    expect(sessions.startSystemTurn).not.toHaveBeenCalled();
    try { process.kill(-running.pid!, "SIGTERM"); } catch { try { process.kill(running.pid!, "SIGTERM"); } catch { /* gone */ } }
  });

  it("wakes the session as `lost` when the adopted process is already gone", async () => {
    const { waiter, state, sessions } = setup(makeJob({ command: { run: nodeCommand("0") }, wait: {} }));
    await state.update("job-1", { phase: "running", pid: 999_999_999, logPath: "/tmp/whatever.log" });
    await waiter.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", reason: "lost" });
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
  });

  it("kills a stuck managed process at the deadline", async () => {
    const { waiter, state, at, sessions } = setup(
      makeJob({ command: { run: nodeCommand("setTimeout(() => {}, 60000)") }, wait: {} }),
    );
    await waiter.reconcile();
    const { pid } = await state.get("job-1");
    expect(pid).toBeGreaterThan(0);
    at("2026-10-23T10:31:00Z");
    await waiter.reconcile();
    expect(await state.get("job-1")).toMatchObject({ phase: "fired", reason: "expires" });
    await until(() => {
      try {
        process.kill(pid!, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(sessions.startSystemTurn).toHaveBeenCalledTimes(1);
  });

  it("resets a leftover `firing` on start so a crash between write and wake is retried", async () => {
    const { waiter, state } = setup(makeJob({ wait: {} }));
    await state.update("job-1", { phase: "firing", attempts: 1 });
    await waiter.start();
    expect((await state.get("job-1")).phase).toBe("pending");
  });

  it("skips disabled jobs", async () => {
    const { waiter, state } = setup(makeJob({ enabled: false, wait: {} }));
    await waiter.reconcile();
    expect((await state.get("job-1")).phase).toBe("pending");
  });
});

describe("FileJobStateStore 读取缓存", () => {
  it("外部进程改了状态文件，下一次 get 立刻看到", async () => {
    const dir = tmpDir();
    const mine = new FileJobStateStore(dir);
    await mine.update("job-1", { phase: "pending" });
    expect((await mine.get("job-1")).phase).toBe("pending");
    // `job.js complete` 是另一个进程写同一份文件：缓存必须按文件身份（inode/mtime）失效，
    // 否则等待器会永远读不到「任务已结束」，那条回调就再也发不出去。
    const other = new FileJobStateStore(dir);
    await other.update("job-1", { phase: "fired", reason: "hook" });
    expect((await mine.get("job-1")).phase).toBe("fired");
  });

  it("文件被删后不留脏缓存", async () => {
    const dir = tmpDir();
    const store = new FileJobStateStore(dir);
    expect(await store.all()).toEqual({});
    await store.ensure("j", { phase: "pending" });
    expect((await store.all()).j!.phase).toBe("pending");
    rmSync(path.join(dir, "job-state.json"), { force: true });
    expect(await store.all()).toEqual({});
  });
});

describe("reportLine", () => {
  it("一行事实：谁、结果、别重跑", () => {
    expect(defaultInstruction(makeJob(), "file", "文件已出现：/tmp/x.log"))
      .toBe(`【后台任务】${makeJob().title}：结束（文件已出现：/tmp/x.log）；别重跑`);
  });

  it("不许再写长：一条回调最多两行、几十个字", () => {
    // 2026-11-07 用户三次要求简化：此前一条回调 5 段约 600 字，还教模型怎么说话——那正是插话变收尾的根源。
    const plain = defaultInstruction(makeJob(), "exit", "退出码 0");
    expect(plain.length).toBeLessThanOrEqual(60);
    const failed = defaultInstruction(makeJob(), "exit", "退出码 1", { exitCode: 1, lastOutput: "TypeError: boom" });
    expect(failed.split("\n")).toHaveLength(2);
    expect(failed).toContain("失败末行：TypeError: boom");
  });

  it("到点没回来、进程没了，也说成一句普通话", () => {
    expect(defaultInstruction(makeJob(), "expires", "已经 30 分钟")).toContain("到点还没回来");
    expect(defaultInstruction(makeJob(), "lost", "pid 不在")).toContain("进程没了");
  });
});

describe("job CLI", () => {
  it("registers a job and returns its id", async () => {    const dir = tmpDir();
    const agentsRoot = path.join(dir, "agents");
    mkdirSync(path.join(agentsRoot, "测试agent", "sessions"), { recursive: true });
    writeFileSync(path.join(agentsRoot, "测试agent", "sessions", `${SESSION}.json`), "{}");
    const store = new FileJobStore(dir);
    const state = new FileJobStateStore(dir);
    const text = await runJobCli(
      ["add", "--agent", "测试agent", "--session", SESSION, "--title", "打包", "--file", "/tmp/x.log", "--expires-in", "45m"],
      { store, state, agentsRoot },
    );
    expect(text).toContain("job=");
    const jobs = await store.list();
    expect(jobs.length).toBe(1);
    expect(jobs[0]!.wait.file).toBe("/tmp/x.log");
    expect((await state.get(jobs[0]!.id)).phase).toBe("pending");
  });

  it("rejects a session that does not belong to the agent (early, not at fire time)", async () => {
    const dir = tmpDir();
    const agentsRoot = path.join(dir, "agents");
    mkdirSync(path.join(agentsRoot, "测试agent", "sessions"), { recursive: true });
    const store = new FileJobStore(dir);
    const state = new FileJobStateStore(dir);
    const text = await runJobCli(["add", "--agent", "测试agent", "--session", SESSION], { store, state, agentsRoot });
    expect(text).toMatch(/^error: session not found/);
    expect(await store.list()).toEqual([]);
  });

  // 用户 2026-11-06：等某一步派活结果的观察任务带上 --batch 后，界面不再在协作面板之外
  // 重复报一条「后台 1 条任务在跑」。标记只是显示用，运行与叫醒行为不变。
  it("tags an observer with --batch so the collaboration panel stays the only place it is counted", async () => {
    const store = new MemJobStore();
    const state = new MemJobState();
    const text = await runJobCli(
      ["add", "--agent", "测试agent", "--session", SESSION, "--command", "sleep 5", "--batch", "batch-1", "--id", "obs"],
      { store, state },
    );
    expect(text).toContain("job=obs");
    const job = (await store.get("obs"))!;
    expect(job.batchId).toBe("batch-1");
    expect(job.command?.run).toBe("sleep 5");
  });

  it("registers with --hook so the task itself reports completion", async () => {
    const store = new MemJobStore();
    const state = new MemJobState();
    const text = await runJobCli(["add", "--agent", "测试agent", "--session", SESSION, "--hook", "--id", "hooked"], { store, state });
    expect(text).toContain("job=hooked");
    expect((await store.get("hooked"))!.wait).toEqual({ hook: true });
  });

  it("lists and removes, taking the log with it", async () => {
    const store = new MemJobStore();
    const state = new MemJobState();
    const jobsDir = tmpDir();
    writeFileSync(path.join(jobsDir, "job-1.log"), "output");
    writeFileSync(path.join(jobsDir, "job-1.log.1"), "rotated");
    await store.create(makeJob());
    expect(await runJobCli(["list"], { store, state })).toContain("job-1");
    expect(await runJobCli(["remove", "job"], { store, state, jobsDir })).toBe("removed job-1");
    expect(await runJobCli(["list"], { store, state })).toBe("no jobs");
    // 删任务 = 定义/状态/日志一起消失：日志留在 runtime/jobs/ 里就再也没有入口能找到它。
    expect(existsSync(path.join(jobsDir, "job-1.log"))).toBe(false);
    expect(existsSync(path.join(jobsDir, "job-1.log.1"))).toBe(false);
  });

  // 未知子命令原来只打用法就退 0，脚本把笔误（ad / lst）当成成功；问用法仍然要退 0。
  it("unknown command is an error; asking for usage is not", async () => {
    const store = new MemJobStore();
    const state = new MemJobState();
    const out = await runJobCli(["frobnicate"], { store, state });
    expect(out).toMatch(/^error: unknown command: frobnicate/);
    expect(out).toContain("Usage:");
    for (const argv of [[], ["--help"], ["-h"]]) {
      expect(await runJobCli(argv, { store, state })).toMatch(/^Usage:/);
    }
  });
});

/**
 * 提示语的语气也是契约的一部分：job id 是给平台看的东西，用户只看「后台有几条在跑」。
 * 这两条断言就是那次改动的验收判据——先说用户听得懂的话，永远别让 id 流到对话里；
 * 语气要自然、允许换说法，别退化成一句固定话术（2026-10-27 用户反馈「太生硬」）。
 */
describe("job wording: id never reaches the user", () => {
  it("tells the agent to say 「后台跑着」 in its own words and to keep the id to itself", () => {
    const previous = process.env.PROTO_AGENT_API_BASE;
    process.env.PROTO_AGENT_API_BASE = "http://127.0.0.1:1";
    try {
      const text = jobContract(SESSION, "测试agent");
      expect(text).toBeTruthy();
      expect(text).toContain("后台跑着");
      expect(text).not.toContain("把 id 写出来");
      expect(text).toMatch(/不要写进回复|不要念给用户/);
      expect(text).toMatch(/别每回都套同一句话|别套/);
    } finally {
      if (previous === undefined) delete process.env.PROTO_AGENT_API_BASE;
      else process.env.PROTO_AGENT_API_BASE = previous;
    }
  });

  it("keeps cross-agent routing out of the code: channel choice belongs to the prompt assets", () => {
    const previous = process.env.PROTO_AGENT_API_BASE;
    process.env.PROTO_AGENT_API_BASE = "http://127.0.0.1:1";
    try {
      const text = jobContract(SESSION, "测试agent") ?? "";
      // 用户要求（2026-11-06）：派活走哪条通道由提示词（skills）定义，注入文案不点名任何一条——
      // 代码里写死「另一个 Agent → dispatch-agent」会压过技能清单，单点派活就不进协作批次。
      expect(text).not.toContain("dispatch-agent");
      expect(text).not.toContain("peer-collab");
    } finally {
      if (previous === undefined) delete process.env.PROTO_AGENT_API_BASE;
      else process.env.PROTO_AGENT_API_BASE = previous;
    }
  });

  it("the CLI still prints job=<id> for the agent, but no longer asks it to be quoted", async () => {
    const store = new MemJobStore();
    const state = new MemJobState();
    const text = await runJobCli(["add", "--agent", "测试agent", "--session", SESSION, "--hook"], { store, state });
    expect(text).toContain("job=");
    expect(text).not.toContain("say this id in your reply");
    expect(text).toContain("do not quote it to the user");
  });
});

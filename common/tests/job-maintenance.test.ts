/**
 * 后台任务的「维护」侧：保留期清理、孤儿日志、运行中日志上限。
 *
 * 这三条以前零覆盖（`job-store-concurrency.test.ts` 只覆盖 `job-state.json` 的跨进程锁）：
 * - 终态任务没有保留期也没有清理路径，定义/状态/日志只增不减（本机实测 485 条定义 / 487 个日志）；
 * - `JOB_LOG_MAX_BYTES` 只在 spawn 前看一眼，而一个 job 一生只 spawn 一次 → 对一次性任务从不生效；
 * - 删任务只删定义 + 状态，日志留在 `runtime/jobs/` 里再无入口可寻（2026-11-07 review P2，三条）。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobWaiter } from "../engine/job/waiter.js";
import { createJobRoutes } from "../server/routes/jobs.js";
import { FileJobStateStore } from "../engine/job/state.js";
import { FileJobStore } from "../engine/job/store.js";
import { capLogSize, readLogLastLine, removeJobLogs } from "../engine/job/process.js";
import type { JobDefinition } from "../engine/job/types.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
const NOW = "2026-11-07T00:00:00Z";
const DAY = 24 * 60 * 60 * 1000;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

let dirCounter = 0;
function tmpDir(): string {
  const dir = path.join(os.tmpdir(), `job-maintenance-${process.pid}-${++dirCounter}`);
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 用当前 node 执行一小段脚本，比依赖 sh/cmd 的写法更跨平台。 */
function nodeCommand(code: string): string {
  return `"${process.execPath}" -e "${code}"`;
}

function makeJob(overrides: Partial<JobDefinition> = {}): JobDefinition {
  return {
    id: "job-1",
    agent: "测试agent",
    sessionId: SESSION,
    title: "打 Windows 包",
    wait: {},
    expiresAt: "2026-12-01T00:00:00Z",
    enabled: true,
    createdAt: "2026-10-24T00:00:00Z",
    origin: "agent",
    ...overrides,
  };
}

async function until(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
}

function harness(options: { retentionMs?: number; pruneIntervalMs?: number; logMaxBytes?: number } = {}) {
  const root = tmpDir();
  const jobsDir = path.join(root, "jobs");
  mkdirSync(jobsDir, { recursive: true });
  const store = new FileJobStore(root);
  const state = new FileJobStateStore(root);
  const sessions = { startSystemTurn: vi.fn(async () => ({ id: SESSION })), postNotice: vi.fn(async () => ({ id: SESSION })) };
  const clock = { now: new Date(NOW) };
  const waiter = new JobWaiter({
    store,
    state,
    sessions: sessions as never,
    jobsDir,
    now: () => clock.now,
    pruneIntervalMs: options.pruneIntervalMs ?? 0,
    ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs }),
    ...(options.logMaxBytes === undefined ? {} : { logMaxBytes: options.logMaxBytes }),
  });
  return { root, jobsDir, store, state, sessions, waiter, clock };
}

describe("log primitives", () => {
  it("caps a huge log in place and keeps the tail readable", () => {
    const dir = tmpDir();
    const file = path.join(dir, "job.log");
    writeFileSync(file, `${"x".repeat(3 * 1024 * 1024)}END-OF-LOG\n`);

    expect(capLogSize(file, 512 * 1024)).toBe(true);

    expect(statSync(file).size).toBeLessThanOrEqual(512 * 1024);
    expect(readFileSync(file, "utf8")).toContain("END-OF-LOG");
    // 小文件不该被动：这是「只在超限时才写」而不是「每次都重写」。
    expect(capLogSize(file, 512 * 1024)).toBe(false);
  });

  it("reads the last non-empty line and clips it to 200 chars", () => {
    const dir = tmpDir();
    const file = path.join(dir, "job.log");
    writeFileSync(file, "first\n\nboom: 真实原因\n\n");
    expect(readLogLastLine(file)).toBe("boom: 真实原因");

    writeFileSync(file, `x${"y".repeat(500)}\n`);
    const line = readLogLastLine(file)!;
    expect(line.endsWith("…")).toBe(true);
    expect(line.length).toBe(201);

    expect(readLogLastLine(path.join(dir, "missing.log"))).toBeUndefined();
  });

  it("removes both the log and its rotated sibling", () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "job-1.log"), "a");
    writeFileSync(path.join(dir, "job-1.log.1"), "b");
    writeFileSync(path.join(dir, "job-2.log"), "c");

    removeJobLogs(dir, "job-1");

    expect(existsSync(path.join(dir, "job-1.log"))).toBe(false);
    expect(existsSync(path.join(dir, "job-1.log.1"))).toBe(false);
    expect(existsSync(path.join(dir, "job-2.log"))).toBe(true);
  });
});

describe("retention and cleanup", () => {
  it("drops a terminal job's definition, state and log once it is past the retention window", async () => {
    const { jobsDir, store, state, waiter } = harness({ retentionMs: 7 * DAY });
    await store.create(makeJob({ id: "stale" }));
    await state.update("stale", { phase: "fired", firedAt: new Date(Date.parse(NOW) - 8 * DAY).toISOString(), exitCode: 0 });
    writeFileSync(path.join(jobsDir, "stale.log"), "old output");

    await waiter.reconcile();

    expect(await store.get("stale")).toBeNull();
    expect(await state.get("stale")).toMatchObject({ phase: "pending" }); // 状态被清 = 回到默认
    expect(existsSync(path.join(jobsDir, "stale.log"))).toBe(false);
  });

  it("keeps fresh terminal jobs, running jobs and results that were never delivered", async () => {
    const { store, state, waiter } = harness({ retentionMs: 7 * DAY });
    await store.create(makeJob({ id: "fresh" }));
    await state.update("fresh", { phase: "fired", firedAt: new Date(Date.parse(NOW) - 1 * DAY).toISOString() });
    await store.create(makeJob({ id: "running" }));
    await state.update("running", { phase: "running", pid: process.pid });
    await store.create(makeJob({ id: "late" }));
    await state.update("late", {
      phase: "fired",
      firedAt: new Date(Date.parse(NOW) - 30 * DAY).toISOString(),
      resultDelivered: false,
    });

    await waiter.reconcile();

    expect(await store.get("fresh")).not.toBeNull();
    expect((await state.get("fresh")).phase).toBe("fired");
    expect(await store.get("running")).not.toBeNull();
    expect(await store.get("late")).not.toBeNull();
  });

  it("sweeps orphan logs (definition gone) but only when they are old enough", async () => {
    const { jobsDir, waiter } = harness({ retentionMs: 7 * DAY });
    const old = path.join(jobsDir, "5594df54-orphan.log");
    const fresh = path.join(jobsDir, "8a230628-orphan.log");
    writeFileSync(old, "orphan");
    writeFileSync(fresh, "orphan");
    const twoHoursAgo = new Date(Date.parse(NOW) - 2 * 60 * 60 * 1000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);

    // 一条要清的东西都没有时也要扫孤儿：删任务时 fd 没关掉的日志靠它兜底。
    await waiter.reconcile();

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("can be switched off with retentionMs = 0", async () => {
    const { store, state, waiter } = harness({ retentionMs: 0 });
    await store.create(makeJob({ id: "stale" }));
    await state.update("stale", { phase: "fired", firedAt: new Date(Date.parse(NOW) - 90 * DAY).toISOString() });

    await waiter.reconcile();

    expect(await store.get("stale")).not.toBeNull();
  });

  it("DELETE /api/jobs/:id takes the log with it", async () => {
    // 删任务只删定义 + 状态、日志留在 runtime/jobs/ 里，就是本机那 2 个孤儿日志的来源。
    const { jobsDir, store, state, waiter } = harness();
    await store.create(makeJob({ id: "job-1" }));
    await state.update("job-1", { phase: "pending" });
    writeFileSync(path.join(jobsDir, "job-1.log"), "output");
    const route = createJobRoutes({ jobWaiter: waiter, jobStore: store, jobState: state, sessions: {} as never }).find(
      (entry) => entry.method === "DELETE",
    )!;

    await route.handler({ params: { id: "job-1" }, url: new URL("http://localhost/api/jobs/job-1"), request: {} as never });

    expect(await store.get("job-1")).toBeNull();
    expect(existsSync(path.join(jobsDir, "job-1.log"))).toBe(false);
  });
});

describe("log cap while the command is running", () => {
  it("caps a one-shot job's log instead of only checking before spawn", async () => {
    // 命令慢速刷屏：每 20ms 写 64KB，共约 2.4MB。上限压到 64KB，对账循环里必须真的截断——
    // 只在 spawn 前检查（旧行为）时这里会留下整份 2.4MB 日志。
    const chatter = nodeCommand(
      "for (let i = 0; i < 36; i += 1) { process.stdout.write('x'.repeat(64 * 1024)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }",
    );
    const { jobsDir, store, state, waiter } = harness({ logMaxBytes: 64 * 1024 });
    await store.create(makeJob({ id: "job-1", command: { run: chatter } }));

    await waiter.reconcile();
    await until(async () => {
      await waiter.reconcile();
      return (await state.get("job-1"))?.done === true || (await state.get("job-1"))?.phase === "fired";
    });

    const log = path.join(jobsDir, "job-1.log");
    expect(existsSync(log)).toBe(true);
    expect(statSync(log).size).toBeLessThan(200 * 1024);
    expect(readFileSync(log, "utf8")).toContain("日志超过");
  }, 30_000);
});

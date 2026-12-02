import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyToolBackground,
  BACKGROUND_MARK,
  DEFAULT_TOOL_BACKGROUND_SECONDS,
  finalizeInterruptedJobs,
  mustStayInline,
  requestedTimeoutSeconds,
  resolveInlinePatience,
  resolveToolBackgroundSeconds,
  TOOL_BACKGROUND_ENV,
} from "../engine/runtime/tool-background.js";
import type { PoolableTool } from "../engine/runtime/tool-pool.js";
import { JobWaiter } from "../engine/job/waiter.js";
import { FileJobStateStore } from "../engine/job/state.js";
import { FileJobStore } from "../engine/job/store.js";
import { BACKGROUND_OUTPUT_MARK } from "../ui/src/toolPreview.js";

/** 造一个工具：`run()` 决定它什么时候完成。 */
function fakeTool(name: string, run: () => Promise<unknown>): PoolableTool {
  return { name, execute: run as PoolableTool["execute"] };
}

const text = (value: string) => ({ content: [{ type: "text", text: value }], details: {} });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runtimeRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "tool-background-"));
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const call = (tool: PoolableTool, command?: string) =>
  tool.execute("call-1", { command } as never, undefined, undefined) as Promise<{ content: { text: string }[]; details?: Record<string, unknown> }>;

describe("BACKGROUND_MARK 与界面认的记号必须一致", () => {
  it("两端是同一个字符串（任一侧改词都会让徽标静默消失）", () => {
    expect(BACKGROUND_MARK).toBe(BACKGROUND_OUTPUT_MARK);
  });
});

describe("resolveToolBackgroundSeconds", () => {
  it("缺省 120 秒（2026-11-07 从 10 调高：typecheck/测试/push 不该各花一个回合）", () => {
    expect(DEFAULT_TOOL_BACKGROUND_SECONDS).toBe(120);
  });

  it("配置文件优先于环境变量：文件给 30、env 给 45 时用 30；文件给了 0 就是关", () => {
    expect(resolveToolBackgroundSeconds({ [TOOL_BACKGROUND_ENV]: "45" }, 30)).toBe(30);
    expect(resolveToolBackgroundSeconds({}, 0)).toBe(0);
    // 文件里没写（undefined）/ 写了非数字 → 轮到环境变量
    expect(resolveToolBackgroundSeconds({ [TOOL_BACKGROUND_ENV]: "45" }, undefined)).toBe(45);
    expect(resolveToolBackgroundSeconds({}, Number.NaN)).toBe(DEFAULT_TOOL_BACKGROUND_SECONDS);
  });

  it("0/off/负数关掉；写错的值告警并回落缺省", () => {
    expect(resolveToolBackgroundSeconds({})).toBe(DEFAULT_TOOL_BACKGROUND_SECONDS);
    expect(resolveToolBackgroundSeconds({ [TOOL_BACKGROUND_ENV]: "0" })).toBe(0);
    expect(resolveToolBackgroundSeconds({ [TOOL_BACKGROUND_ENV]: " off " })).toBe(0);
    expect(resolveToolBackgroundSeconds({ [TOOL_BACKGROUND_ENV]: "45" })).toBe(45);
    // `1m` 这种带单位的写法：不静默变成 10 秒（要能看见它其实没生效）。
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (message: string) => { warned.push(String(message)); };
    try {
      expect(resolveToolBackgroundSeconds({ [TOOL_BACKGROUND_ENV]: "1m" })).toBe(DEFAULT_TOOL_BACKGROUND_SECONDS);
    } finally {
      console.warn = original;
    }
    expect(warned.join(" ")).toContain("不是数字");
    expect(resolveToolBackgroundSeconds({ [TOOL_BACKGROUND_ENV]: "-2" })).toBe(0);
  });
});

describe("applyToolBackground", () => {
  it("闸门内跑完的命令原样返回，不登记任何后台任务", async () => {
    const root = await runtimeRoot();
    const [tool] = applyToolBackground([fakeTool("bash", async () => text("ok"))], { maxSeconds: 1, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = await call(tool);
    expect(result.content[0]?.text).toBe("ok");
    expect(await readJson(path.join(root, "jobs.json"))).toBeUndefined();
  });

  it("超过闸门：当场返回「已转后台」，登记的是一条 wait.hook 的后台任务", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(400);
      return text("build done");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = await call(wrapped, "npm run build");

    expect(result.details?.backgrounded).toBe(true);
    const jobId = String(result.details?.jobId);
    expect(result.content[0]?.text).toContain("转到后台");
    expect(result.content[0]?.text).toContain(jobId);
    expect(result.content[0]?.text).toContain("不要重复执行同一条命令");

    const store = await readJson<{ jobs: { id: string; agent: string; sessionId: string; attached?: boolean; wait: { hook?: boolean } }[] }>(path.join(root, "jobs.json"));
    expect(store?.jobs).toHaveLength(1);
    // `attached`: 告诉等待器「别再 spawn 一份」、告诉界面「这条在跑」（角标要显示）。
    expect(store?.jobs[0]).toMatchObject({ id: jobId, agent: "a1", sessionId: "s1", wait: { hook: true }, attached: true });

    // 命令真正结束之后：日志补全 + 落 signaled（等价于 `job.js complete`），会话才会被叫醒。
    await sleep(700);
    const log = await readFile(path.join(root, "jobs", `${jobId}.log`), "utf8");
    expect(log).toContain("npm run build");
    expect(log).toContain("build done");
    const state = await readJson<{ state: Record<string, { signaled?: boolean; detail?: string }> }>(path.join(root, "job-state.json"));
    expect(state?.state[jobId]?.signaled).toBe(true);
    expect(state?.state[jobId]?.detail).toContain("已结束");
  });

  it("转后台后日志边跑边写：命令没结束也能 tail 到当前输出", async () => {
    const root = await runtimeRoot();
    const tool: PoolableTool = {
      name: "bash",
      execute: async (_id, _params, _signal, onUpdate) => {
        onUpdate?.(text("step 1"));
        await sleep(150);
        onUpdate?.(text("step 1\nstep 2"));
        await sleep(600);
        return text("step 1\nstep 2\ndone");
      },
    };
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = await call(wrapped, "make");
    const jobId = String(result.details?.jobId);

    // 命令总共要跑 750ms；这时还没结束，日志里已经能看到第二次增量。
    await sleep(450);
    const running = await readFile(path.join(root, "jobs", `${jobId}.log`), "utf8");
    expect(running).toContain("step 2");
    expect(running).not.toContain("done");

    // 结束后是「表头 + 最终输出」整份重写：同一段内容不能出现两次。
    await sleep(500);
    const finished = await readFile(path.join(root, "jobs", `${jobId}.log`), "utf8");
    expect(finished).toContain("done");
    expect(finished.split("step 2").length - 1).toBe(1);
  });

  it("命令失败/被取消也会敲钟，并在日志里留下原因（不会静默无人叫醒）", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(300);
      throw new Error("boom");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = await call(wrapped, "make");
    const jobId = String(result.details?.jobId);

    await sleep(600);
    const log = await readFile(path.join(root, "jobs", `${jobId}.log`), "utf8");
    expect(log).toContain("boom");
    const state = await readJson<{ state: Record<string, { signaled?: boolean }> }>(path.join(root, "job-state.json"));
    expect(state?.state[jobId]?.signaled).toBe(true);
  });

  it("闸门关掉 / 没有会话可叫醒时保持原样（等到底，返回真实结果）", async () => {
    const root = await runtimeRoot();
    const slow = () => fakeTool("bash", async () => {
      await sleep(300);
      return text("finished");
    });

    const [off] = applyToolBackground([slow()], { maxSeconds: 0, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    expect((await call(off)).content[0]?.text).toBe("finished");

    const [noSession] = applyToolBackground([slow()], { maxSeconds: 0.05, runtimeRoot: root, agent: "a1" });
    expect((await call(noSession)).content[0]?.text).toBe("finished");
    expect(await readJson(path.join(root, "jobs.json"))).toBeUndefined();
  });

  it("只包 shell 工具；平台自己的部署脚本不转后台（重启会带走子进程，留下半装状态）", async () => {
    const root = await runtimeRoot();
    let ran = 0;
    const slowRead = fakeTool("read", async () => {
      await sleep(300);
      return text("file");
    });
    const slowDeploy = fakeTool("bash", async () => {
      ran += 1;
      await sleep(300);
      return text("deployed");
    });
    const [readTool, deployTool] = applyToolBackground([slowRead, slowDeploy], { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });

    expect(readTool).toBe(slowRead);
    const result = await call(deployTool, "sh common/scripts/deploy-fast.sh /tmp/payload s1 reason");
    expect(result.content[0]?.text).toBe("deployed");
    expect(ran).toBe(1);
    expect(await readJson(path.join(root, "jobs.json"))).toBeUndefined();
  });

  it("登记失败时绝不重跑命令（继续等原 promise，原样返回真实结果）", async () => {
    // runtimeRoot 指向一个普通文件：`jobs.json` 写不进去 → 登记失败。
    const root = await runtimeRoot();
    const broken = path.join(root, "not-a-dir");
    await writeFile(broken, "x", "utf8");
    let runs = 0;
    const tool = fakeTool("bash", async () => {
      runs += 1;
      await sleep(200);
      return text("done");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.05, runtimeRoot: broken, sessionId: "s1", agent: "a1" });
    const result = await call(wrapped, "npm install");

    expect(result.content[0]?.text).toBe("done");
    // 这是整条闸门最贵的一条不变量：`npm install` 跑两遍的副作用比多等 10 秒糟得多。
    expect(runs).toBe(1);
  });

  it("退出码与完整输出路径会落盘：醒来能分辨「跑成功」与「跑失败」", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(300);
      return {
        content: [{ type: "text", text: "2 tests failed" }],
        details: { structuredContent: { exit_code: 2 }, fullOutputPath: "/tmp/full-output.txt" },
        isError: true,
      };
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = await call(wrapped, "npm test");
    const jobId = String(result.details?.jobId);

    await sleep(700);
    const state = await readJson<{ state: Record<string, { exitCode?: number; signaled?: boolean; detail?: string }> }>(path.join(root, "job-state.json"));
    expect(state?.state[jobId]?.signaled).toBe(true);
    // pi 的非零退出是 `isError: true` 的正常返回，不是异常——不取它就会把失败叫成成功。
    expect(state?.state[jobId]?.exitCode).toBe(2);
    expect(state?.state[jobId]?.detail).toContain("退出码 2");
    const log = await readFile(path.join(root, "jobs", `${jobId}.log`), "utf8");
    expect(log).toContain("/tmp/full-output.txt");
  });

  it("平台退出时，还在跑的后台任务立刻收尾成「可能已被中断」，不必干等到期", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(500);
      return text("never reported");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = await call(wrapped, "npm run build");
    const jobId = String(result.details?.jobId);

    // 模拟平台重启/退出：exit 钩子里跑的就是这个函数。
    expect(finalizeInterruptedJobs("平台正在重启或退出，这条命令可能已被中断")).toBe(1);
    // 钩子只新建一个标记文件，不读-改-写共享状态（整份重写会把刚落定的终态拉回 pending，
    // 读失败时还会抹掉别人的终态——第十轮三路阻塞）。
    const signal = JSON.parse(await readFile(path.join(root, "jobs", "signals", `${jobId}.json`), "utf8")) as { note?: string };
    expect(signal.note).toContain("可能已被中断");
    // 重启后的第一个对账周期把标记合并进状态：判定与写盘都在锁内，仍要立刻能叫醒。
    const state = new FileJobStateStore(root);
    const waiter = new JobWaiter({
      store: new FileJobStore(root),
      state,
      sessions: { startSystemTurn: async () => ({}) as never, postNotice: (async () => undefined) as never },
      jobsDir: path.join(root, "jobs"),
    });
    await waiter.reconcile();
    const merged = await state.get(jobId);
    expect(merged.signaled).toBe(true);
    expect(merged.done).toBe(true);
    expect(merged.detail).toContain("可能已被中断");
  });

  it("平台自己的启停/安装脚本与「已挂重启意图」期间一律留在本回合", async () => {
    const root = await runtimeRoot();
    expect(mustStayInline("sh common/scripts/deploy-fast.sh /tmp/payload s1 reason", { runtimeRoot: root })).toBe(true);
    expect(mustStayInline("sh common/scripts/server.sh restart", { runtimeRoot: root })).toBe(true);
    expect(mustStayInline("node common/scripts/server.mjs restart", { runtimeRoot: root })).toBe(true);
    expect(mustStayInline("node common/scripts/install-and-restart.sh", { runtimeRoot: root })).toBe(true);
    expect(mustStayInline("npm run build", { runtimeRoot: root })).toBe(false);

    // 只读命令里出现脚本名不算豁免（扫整串等于把闸门关掉）：判据是每段命令的第一个词。
    expect(mustStayInline('grep -rn "deploy.sh" common', { runtimeRoot: root })).toBe(false);
    expect(mustStayInline("npm run build 2>&1 | grep server.sh", { runtimeRoot: root })).toBe(false);
    // 真正的重启入口都得命中：`start.sh`、平台 CLI、重启接口（旧实现扫整串，这三条全漏）。
    expect(mustStayInline("sh common/scripts/start.sh restart", { runtimeRoot: root })).toBe(true);
    expect(mustStayInline("proto-agent restart", { runtimeRoot: root })).toBe(true);
    expect(mustStayInline("curl -s -X POST http://127.0.0.1:8091/api/sessions/abc/restart", { runtimeRoot: root })).toBe(true);

    // 已经挂了重启意图：这一轮之后平台一定退出，什么都别挪后台。
    await writeFile(path.join(root, "restart-intent.json"), JSON.stringify({ phase: "armed", sessionId: "s1" }), "utf8");
    expect(mustStayInline("npm run build", { runtimeRoot: root })).toBe(true);
    await writeFile(path.join(root, "restart-intent.json"), JSON.stringify({ phase: "consumed", sessionId: "s1" }), "utf8");
    expect(mustStayInline("npm run build", { runtimeRoot: root })).toBe(false);
  });
});

describe("模型给的 timeout 决定前台等多久（用户 2026-11-06 的规则）", () => {
  const backgroundOf = (result: { details?: Record<string, unknown> }) => ({
    backgrounded: result.details?.backgrounded === true,
  });
  /** 模型看到的正文里不许出现「为什么转后台」（用户 2026-11-06 的要求）。 */
  const bodyOf = (result: { content?: { text?: string }[]; details?: Record<string, unknown> }) => result.content?.[0]?.text ?? "";

  it("timeout 的解析：非正数/非数字一律当作没给", () => {
    expect(requestedTimeoutSeconds({ timeout: 30 })).toBe(30);
    expect(requestedTimeoutSeconds({ timeout: 0 })).toBeUndefined();
    expect(requestedTimeoutSeconds({ timeout: -5 })).toBeUndefined();
    expect(requestedTimeoutSeconds({ timeout: "30" })).toBeUndefined();
    expect(requestedTimeoutSeconds({ command: "ls" })).toBeUndefined();
  });

  it("耐心表：没给按闸门、给了就等 min(timeout, 闸门)——超闸门也只等到闸门，不再 1 秒踢后台", () => {
    expect(resolveInlinePatience(undefined, 10)).toEqual({ patience: 10, overLimit: false });
    expect(resolveInlinePatience(3, 10)).toEqual({ patience: 3, overLimit: false });
    expect(resolveInlinePatience(10, 10)).toEqual({ patience: 10, overLimit: false });
    // 2026-11-07 改正：`timeout: 300` 的 typecheck（真跑 15 秒）以前 1 秒就被踢后台，白花一个回合。
    expect(resolveInlinePatience(60, 120)).toEqual({ patience: 60, overLimit: false });
    expect(resolveInlinePatience(300, 120)).toEqual({ patience: 120, overLimit: true });
    expect(resolveInlinePatience(60, 0.05)).toEqual({ patience: 0.05, overLimit: true });
  });

  it("没给 timeout：等满闸门才转后台，并说明原因", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(400);
      return text("build done");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const started = Date.now();
    const result = await call(wrapped, "npm run build");
    expect(backgroundOf(result).backgrounded).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(bodyOf(result)).not.toContain("没给 timeout");
  });

  it("timeout 没超闸门就用它：命令说好 30ms 内结束，就不必耗满 200ms 的闸门", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(300);
      return text("late");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.2, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const started = Date.now();
    const result = (await wrapped.execute("call-1", { command: "npm test", timeout: 0.03 } as never, undefined, undefined)) as {
      details?: Record<string, unknown>;
    };
    expect(backgroundOf(result).backgrounded).toBe(true);
    expect(Date.now() - started).toBeLessThan(150);
    expect(bodyOf(result)).not.toContain("原因");
  });

  it("timeout 超过闸门又真的很快跑完：在短路窗口内正常返回，不登记噪音任务", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(10);
      return text("quick");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.2, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = (await wrapped.execute("call-1", { command: "ls", timeout: 600 } as never, undefined, undefined)) as {
      content: { text: string }[];
      details?: Record<string, unknown>;
    };
    expect(result.content[0]?.text).toBe("quick");
    expect(result.details?.backgrounded).toBeUndefined();
    expect(await readJson(path.join(root, "jobs.json"))).toBeUndefined();
  });

  it("timeout 超过闸门且命令确实要跑：立刻去后台，不再把前台耗满", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(400);
      return text("long done");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.2, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const started = Date.now();
    const result = (await wrapped.execute("call-1", { command: "npm run build", timeout: 600 } as never, undefined, undefined)) as {
      content: { text: string }[];
      details?: Record<string, unknown>;
    };
    expect(backgroundOf(result).backgrounded).toBe(true);
    expect(Date.now() - started).toBeLessThan(300);
    expect(bodyOf(result)).not.toContain("超过前台上限");
    // 界面上要认得出「已转后台」：返回文本的首行带稳定记号。
    expect(result.content[0]?.text?.startsWith("[background]")).toBe(true);
  });

  it("到期兜底跟着 timeout 走：timeout=3600 的任务不会在 30 分钟被误判到期", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(500);
      return text("long done");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.2, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = (await wrapped.execute("call-1", { command: "npm run build", timeout: 3600 } as never, undefined, undefined)) as {
      details?: Record<string, unknown>;
    };
    expect(backgroundOf(result).backgrounded).toBe(true);
    const store = await readJson<{ jobs: { createdAt: string; expiresAt: string }[] }>(path.join(root, "jobs.json"));
    const job = store?.jobs[0];
    expect(job).toBeDefined();
    const lifeMs = Date.parse(job!.expiresAt) - Date.parse(job!.createdAt);
    expect(lifeMs).toBeGreaterThanOrEqual(3600_000);
    expect(lifeMs).toBeLessThan(3700_000);
  });

  it("平台自己的启停脚本即使 timeout 超限也留在本回合（重启会带走子进程）", async () => {
    const root = await runtimeRoot();
    const tool = fakeTool("bash", async () => {
      await sleep(300);
      return text("restarted");
    });
    const [wrapped] = applyToolBackground([tool], { maxSeconds: 0.2, runtimeRoot: root, sessionId: "s1", agent: "a1" });
    const result = (await wrapped.execute(
      "call-1",
      { command: "sh common/scripts/install-and-restart.sh", timeout: 600 } as never,
      undefined,
      undefined,
    )) as { content: { text: string }[]; details?: Record<string, unknown> };
    expect(result.content[0]?.text).toBe("restarted");
    expect(result.details?.backgrounded).toBeUndefined();
  });
});

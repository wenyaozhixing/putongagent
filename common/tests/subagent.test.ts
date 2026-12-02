import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createSubagentExtension,
  formatSubagentResult,
  parseArtifacts,
  resolveSubagentSettings,
  SUBAGENT_MAX_CONCURRENT_CEILING,
  SUBAGENT_ENABLED_DEFAULT,
  SUBAGENT_MAX_SECONDS,
  SUBAGENT_MAX_STEPS,
  type SubagentRunRequest,
  type SubagentRunResult,
} from "../engine/runtime/subagent.js";
import { Semaphore } from "../engine/runtime/tool-pool.js";

const settings = (over: Partial<ReturnType<typeof resolveSubagentSettings>> = {}) => ({
  ...resolveSubagentSettings({ enabled: true }),
  ...over,
});

const okResult = (over: Partial<SubagentRunResult> = {}): SubagentRunResult => ({
  status: "ok",
  summary: "status: ok\nsummary: 干完了\nartifacts:\n- a.ts",
  artifacts: ["a.ts"],
  sessionId: "sub-1",
  usage: { inputTokens: 10, outputTokens: 5, steps: 2 },
  ...over,
});

/** 最小 ExtensionAPI：只实现被测扩展真正用到的那几个钩子。 */
function fakePi(): { pi: ExtensionAPI; tool: () => any; events: Map<string, (event?: unknown) => unknown> } {
  const tools = new Map<string, any>();
  const events = new Map<string, (event?: unknown) => unknown>();
  const pi = {
    on: (name: string, handler: (event?: unknown) => unknown) => {
      events.set(name, handler);
    },
    registerTool: (tool: any) => {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;
  return { pi, tool: () => tools.get("subagent"), events };
}

const execute = (tool: any, params: Record<string, unknown>, signal?: AbortSignal) =>
  tool.execute("call-1", params, signal, undefined) as Promise<{ content: { text: string }[]; details: any }>;

describe("resolveSubagentSettings", () => {
  it("缺省：关着、并发 5、单轮 5", () => {
    const resolved = resolveSubagentSettings();
    expect(resolved.enabled).toBe(SUBAGENT_ENABLED_DEFAULT);
    expect(resolved.maxConcurrent).toBe(SUBAGENT_MAX_CONCURRENT_CEILING);
    expect(resolved.maxPerTurn).toBe(5);
    expect(resolved.maxSeconds).toBe(SUBAGENT_MAX_SECONDS);
    expect(resolved.maxSteps).toBe(SUBAGENT_MAX_STEPS);
  });

  it("并发超过 5 夹到 5（用户要求的硬上限），不报错", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveSubagentSettings({ maxConcurrent: 99 }).maxConcurrent).toBe(5);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("非法值退回缺省，0/负数抬到下限 1", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveSubagentSettings({ maxConcurrent: Number.NaN }).maxConcurrent).toBe(5);
    expect(resolveSubagentSettings({ maxSteps: 0 }).maxSteps).toBe(1);
    expect(resolveSubagentSettings({ maxPerTurn: -2 }).maxPerTurn).toBe(1);
    warn.mockRestore();
  });
});

describe("createSubagentExtension", () => {
  it("关掉时不注册工具（模型眼前没有这个工具，不占上下文）", () => {
    const { pi, tool } = fakePi();
    createSubagentExtension({ settings: settings({ enabled: false }), run: async () => okResult() })(pi);
    expect(tool()).toBeUndefined();
  });

  it("开着时注册，并把请求转成结果文本（含 session 与 usage）", async () => {
    const { pi, tool } = fakePi();
    const run = vi.fn(async (_request: SubagentRunRequest) => okResult());
    createSubagentExtension({ settings: settings(), run })(pi);
    const result = await execute(tool(), { task: "做点事" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.content[0]!.text).toContain("status: ok");
    expect(result.content[0]!.text).toContain("session: sub-1");
    expect(result.content[0]!.text).toContain("2 steps");
    expect(result.details.sessionId).toBe("sub-1");
  });

  it("单轮第 6 个直接拒绝，说明「本轮已派几个、上限多少」", async () => {
    const { pi, tool, events } = fakePi();
    const run = vi.fn(async () => okResult());
    createSubagentExtension({ settings: settings({ maxPerTurn: 5 }), run })(pi);
    events.get("agent_start")?.();
    for (let i = 0; i < 5; i += 1) await execute(tool(), { task: `活 ${i}` });
    const sixth = await execute(tool(), { task: "第六个" });
    expect(run).toHaveBeenCalledTimes(5);
    expect(sixth.details.reason).toBe("maxPerTurn");
    expect(sixth.content[0]!.text).toContain("上限 5");
  });

  it("新的一轮重置配额", async () => {
    const { pi, tool, events } = fakePi();
    const run = vi.fn(async () => okResult());
    createSubagentExtension({ settings: settings({ maxPerTurn: 1 }), run })(pi);
    events.get("agent_start")?.();
    await execute(tool(), { task: "一" });
    expect((await execute(tool(), { task: "二" })).details.reason).toBe("maxPerTurn");
    events.get("agent_start")?.();
    expect((await execute(tool(), { task: "三" })).details.status).toBe("ok");
  });

  it("同时只跑 5 个：第 6 个排队等，不报错、不丢", async () => {
    const { pi, tool } = fakePi();
    // 两个「5」是两件事：这里只验并发（把单轮额度放宽，否则先撞单轮配额）。
    const gate = new Semaphore(5);
    let running = 0;
    let peak = 0;
    const run = async (request: SubagentRunRequest): Promise<SubagentRunResult> => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return okResult({ sessionId: request.task });
    };
    createSubagentExtension({ settings: settings({ maxPerTurn: 8 }), run, semaphore: gate })(pi);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => execute(tool(), { task: `t${i}` })));
    expect(peak).toBe(5);
    expect(results.map((r) => r.details.sessionId).sort()).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"]);
  });

  it("runner 抛异常时包成 failed 交回主线，不打断", async () => {
    const { pi, tool } = fakePi();
    const run = async (): Promise<SubagentRunResult> => {
      throw new Error("模型断了");
    };
    createSubagentExtension({ settings: settings(), run })(pi);
    const result = await execute(tool(), { task: "x" });
    expect(result.content[0]!.text).toContain("status: failed");
    expect(result.content[0]!.text).toContain("模型断了");
  });

  it("外部中止时把 abort 传下去", async () => {
    const { pi, tool } = fakePi();
    const controller = new AbortController();
    const run = async (request: SubagentRunRequest): Promise<SubagentRunResult> => {
      controller.abort();
      expect(request.signal.aborted).toBe(true);
      return okResult({ status: "aborted", summary: "被中止" });
    };
    createSubagentExtension({ settings: settings(), run })(pi);
    const result = await execute(tool(), { task: "x" }, controller.signal);
    expect(result.details.status).toBe("aborted");
  });
});

describe("createSubagentExtension · 后台任务模型", () => {
  /** 等一个条件成立（落盘是异步的）。 */
  const waitFor = async (predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<void> => {
    const start = Date.now();
    while (!(await predicate())) {
      if (Date.now() - start > timeoutMs) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const readJson = async <T>(file: string): Promise<T | undefined> => {
    try {
      return JSON.parse(await readFile(file, "utf8")) as T;
    } catch {
      return undefined;
    }
  };

  it("派出去当场返回（不占这一轮），跑完登记成「已打钩」并把结论当唤醒指令", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "subagent-bg-"));
    try {
      const { pi, tool } = fakePi();
      let done = false;
      const run = async (): Promise<SubagentRunResult> => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        done = true;
        return okResult();
      };
      createSubagentExtension({ settings: settings(), run, background: { runtimeRoot: root, sessionId: "s1", agent: "a1" } })(pi);

      // 子代理还在跑，工具就已经返回了——这是整个改造的判据。
      const started = Date.now();
      const result = await execute(tool(), { task: "去数文件", title: "数文件" });
      expect(Date.now() - started).toBeLessThan(50);
      expect(done).toBe(false);
      expect(result.content[0]!.text.startsWith("[background]")).toBe(true);
      const jobId = String(result.details.jobId);
      expect(jobId).toBeTruthy();

      // 登记出来的是一条 attached 后台任务：等待器不重 spawn，界面算「在跑」。
      const jobs = await readJson<{ jobs: Array<{ id: string; attached?: boolean; subagent?: boolean; sessionId: string; instruction?: string }> }>(path.join(root, "jobs.json"));
      const job = jobs?.jobs.find((entry) => entry.id === jobId);
      expect(job?.attached).toBe(true);
      // 子代理要有自己的标记：没有它，界面上就只是一条普通后台任务（2026-11-16 用户按现象反馈）。
      expect(job?.subagent).toBe(true);
      expect(job?.sessionId).toBe("s1");

      // 跑完：状态落成「已打钩」（等待器据此叫醒会话），唤醒指令里带着结论本身。
      await waitFor(async () => (await readJson<{ state: Record<string, { signaled?: boolean }> }>(path.join(root, "job-state.json")))?.state[jobId]?.signaled === true);
      const settled = await readJson<{ jobs: Array<{ id: string; instruction?: string }> }>(path.join(root, "jobs.json"));
      expect(settled?.jobs.find((entry) => entry.id === jobId)?.instruction).toContain("干完了");
      const log = await readFile(path.join(root, "jobs", `${jobId}.log`), "utf8");
      expect(log).toContain("status: ok");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("登记不上就退回「在本回合等它回来」：结论绝不能悄悄丢掉", async () => {
    // runtimeRoot 指向一个普通文件：`jobs.json` 写不进去 → 登记失败。
    const root = await mkdtemp(path.join(tmpdir(), "subagent-bg-broken-"));
    const broken = path.join(root, "not-a-dir");
    await (await import("node:fs/promises")).writeFile(broken, "x", "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { pi, tool } = fakePi();
      createSubagentExtension({ settings: settings(), run: async () => okResult(), background: { runtimeRoot: broken, sessionId: "s1", agent: "a1" } })(pi);
      const result = await execute(tool(), { task: "x" });
      expect(result.content[0]!.text).toContain("status: ok");
      expect(result.content[0]!.text).toContain("干完了");
    } finally {
      warn.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("parseArtifacts / formatSubagentResult", () => {
  it("只认 artifacts 段，遇到下一个小标题就停", () => {
    const summary = ["status: ok", "summary: 做了两件事", "artifacts:", "- a.ts", "- b/c.ts", "notes: 不猜这里", "- d.ts"].join("\n");
    expect(parseArtifacts(summary)).toEqual(["a.ts", "b/c.ts"]);
  });

  it("没有 artifacts 段就是空数组", () => {
    expect(parseArtifacts("status: ok\nsummary: 只是回答了个问题")).toEqual([]);
  });

  it("结果文本五段：status/session/summary/artifacts/usage", () => {
    const text = formatSubagentResult(okResult({ artifacts: ["a.ts", "b.ts"] }));
    expect(text.split("\n")[0]).toBe("status: ok");
    expect(text).toContain("session: sub-1");
    expect(text).toContain("- a.ts");
    expect(text).toContain("2 steps");
  });
});

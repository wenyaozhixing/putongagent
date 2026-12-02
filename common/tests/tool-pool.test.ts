import { describe, expect, it } from "vitest";
import {
  applyToolPool,
  DEFAULT_TOOL_POOL_LIMIT,
  resolveToolPoolLimit,
  Semaphore,
  TOOL_POOL_ENV,
  type PoolableTool,
  type ToolPoolStats,
} from "../engine/runtime/tool-pool.js";

/** 造一个可控的工具：`run()` 决定它什么时候完成，用来观察并发。 */
function fakeTool(name: string, run: () => Promise<unknown>): PoolableTool {
  return { name, execute: run as PoolableTool["execute"] };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const call = (tool: PoolableTool, signal?: AbortSignal) =>
  tool.execute("call-1", undefined as never, signal, undefined) as Promise<unknown>;

describe("resolveToolPoolLimit", () => {
  it("缺省给 4，可用环境变量覆盖，0/off/unlimited 表示不限", () => {
    expect(resolveToolPoolLimit({})).toBe(DEFAULT_TOOL_POOL_LIMIT);
    expect(resolveToolPoolLimit({ [TOOL_POOL_ENV]: "2" })).toBe(2);
    expect(resolveToolPoolLimit({ [TOOL_POOL_ENV]: "0" })).toBe("unlimited");
    expect(resolveToolPoolLimit({ [TOOL_POOL_ENV]: " off " })).toBe("unlimited");
    expect(resolveToolPoolLimit({ [TOOL_POOL_ENV]: "unlimited" })).toBe("unlimited");
  });

  it("非法值回落缺省，不静默变成 1 或 0", () => {
    expect(resolveToolPoolLimit({ [TOOL_POOL_ENV]: "abc" })).toBe(DEFAULT_TOOL_POOL_LIMIT);
    expect(resolveToolPoolLimit({ [TOOL_POOL_ENV]: "-3" })).toBe(DEFAULT_TOOL_POOL_LIMIT);
    expect(resolveToolPoolLimit({ [TOOL_POOL_ENV]: "1.5" })).toBe(DEFAULT_TOOL_POOL_LIMIT);
  });
});

describe("Semaphore", () => {
  it("拒绝非法上限", () => {
    expect(() => new Semaphore(0)).toThrow();
    expect(() => new Semaphore(-1)).toThrow();
  });

  it("并发不超过上限，且 FIFO", async () => {
    const semaphore = new Semaphore(2);
    const order: number[] = [];
    const gates = [deferred(), deferred(), deferred()];
    const runs = gates.map((gate, index) =>
      semaphore.acquire().then(async (release) => {
        order.push(index);
        await gate.promise;
        release();
      }),
    );
    await Promise.resolve();
    expect(semaphore.inUse).toBe(2);
    expect(semaphore.waiting).toBe(1);
    gates[0]!.resolve();
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
    expect(order).toEqual([0, 1, 2]);
    gates[1]!.resolve();
    gates[2]!.resolve();
    await Promise.all(runs);
    expect(semaphore.inUse).toBe(0);
    expect(semaphore.peak).toBe(2);
  });

  it("排队中被取消 → 出队、不占槽、后续调用照常进", async () => {
    const semaphore = new Semaphore(1);
    const first = await semaphore.acquire();
    const controller = new AbortController();
    const waiting = semaphore.acquire(controller.signal);
    expect(semaphore.waiting).toBe(1);
    controller.abort();
    await expect(waiting).rejects.toThrow(/取消/);
    expect(semaphore.waiting).toBe(0);
    first();
    const again = await semaphore.acquire();
    expect(semaphore.inUse).toBe(1);
    again();
  });

  it("归还幂等：重复 release 不会把并发数算负", () => {
    const semaphore = new Semaphore(1);
    return semaphore.acquire().then((release) => {
      release();
      release();
      expect(semaphore.inUse).toBe(0);
    });
  });
});

describe("applyToolPool", () => {
  it("并发受上限约束，全部调用最终完成", async () => {
    const gates = Array.from({ length: 5 }, () => deferred());
    const started: number[] = [];
    const tools = gates.map((gate, index) =>
      fakeTool(`t${index}`, async () => {
        started.push(index);
        await gate.promise;
        return index;
      }),
    );
    const { tools: pooled, stats } = applyToolPool(tools, { limit: 2 });
    const runs = pooled.map((tool) => call(tool));
    // 包装后 execute 先等一次微任务（拿槽），所以这里先让微任务队列跑完再看。
    await new Promise((done) => setTimeout(done, 0));
    // 前两个立即开工，其余排队。
    expect(started).toEqual([0, 1]);
    expect(stats.active).toBe(2);
    gates[0]!.resolve();
    await new Promise((done) => setTimeout(done, 0));
    expect(started).toEqual([0, 1, 2]);
    gates.forEach((gate) => gate.resolve());
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4]);
    expect(stats.completed).toBe(5);
    expect(stats.peak).toBe(2);
    expect(stats.queued).toBe(3);
  });

  it("工具抛错也归还槽位；结果与参数原样透传", async () => {
    const seen: Array<{ id: string; params: unknown; onUpdate: boolean }> = [];
    const tools = [
      fakeTool("boom", async () => {
        throw new Error("炸了");
      }),
      {
        name: "echo",
        execute: async (id: string, params: never, _signal?: AbortSignal, onUpdate?: (update: never) => void) => {
          seen.push({ id, params, onUpdate: typeof onUpdate === "function" });
          return { ok: params };
        },
      } as unknown as PoolableTool,
    ];
    const { tools: pooled, stats } = applyToolPool(tools, { limit: 1 });
    await expect(call(pooled[0]!)).rejects.toThrow("炸了");
    expect(stats.active).toBe(0);
    const update = () => {};
    const result = await (pooled[1]!.execute as unknown as (i: string, p: unknown, s?: AbortSignal, u?: (x: unknown) => void) => Promise<unknown>)("c9", { a: 1 }, undefined, update);
    expect(result).toEqual({ ok: { a: 1 } });
    expect(seen).toEqual([{ id: "c9", params: { a: 1 }, onUpdate: true }]);
    expect(stats.completed).toBe(2);
  });

  it("豁免工具原样返回（同一引用），不受池约束", async () => {
    const codemode = fakeTool("codemode", async () => "nested");
    const bash = fakeTool("bash", async () => "shell");
    const { tools: pooled } = applyToolPool([codemode, bash], { limit: 1 });
    expect(pooled[0]).toBe(codemode);
    expect(pooled[1]).not.toBe(bash);
    expect(pooled.map((tool) => tool.name)).toEqual(["codemode", "bash"]);
  });

  it("limit=unlimited 时完全不包装（同一引用）", () => {
    const tools = [fakeTool("bash", async () => 1)];
    const { tools: pooled, stats } = applyToolPool(tools, { limit: "unlimited" });
    expect(pooled[0]).toBe(tools[0]);
    expect(stats.limit).toBe("unlimited");
  });

  it("已有统计对象被就地更新（会话级观测）", async () => {
    const stats: ToolPoolStats = { limit: 4, active: 0, peak: 0, queued: 0, completed: 0, waitedMs: 0 };
    const { tools: pooled } = applyToolPool([fakeTool("bash", async () => 1)], { limit: 1, stats });
    await call(pooled[0]!);
    expect(stats.completed).toBe(1);
  });

  it("排队等待时被取消 → 报取消，不泄漏槽位", async () => {
    const gate = deferred();
    const tools = [
      fakeTool("slow", async () => gate.promise),
      fakeTool("queued", async () => "never"),
    ];
    const { tools: pooled, stats } = applyToolPool(tools, { limit: 1 });
    const running = call(pooled[0]!);
    const controller = new AbortController();
    const queued = call(pooled[1]!, controller.signal);
    controller.abort();
    await expect(queued).rejects.toThrow(/取消/);
    gate.resolve();
    await running;
    expect(stats.active).toBe(0);
  });
});

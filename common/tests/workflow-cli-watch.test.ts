import { describe, expect, it } from "vitest";
import { watchRun, type RunPoll, type RunWatchIo } from "../server/cli/workflow.js";

/**
 * 为什么测这个：workflow CLI 以前把「服务器不认识这个 run」当成「继续等」。`workflow/runs.ts`
 * 的注册表只在内存里，重启就丢在途 run、200 条上限还会淘汰旧记录，两种情况下服务端都回 404。
 * 实测（假 404 API + 真 CLI）：连打 8 次 404，命令挂到被外部超时杀掉，stdout 空、退出码从不出现。
 * 这里用注入 io 钉住每个出口：不起服务器、不真退出。
 */
function fakeIo(polls: RunPoll[]): { io: RunWatchIo; events: string[]; polled: () => number } {
  const events: string[] = []; // 只记 sleep / print / fail：poll 次数单独数
  let index = 0;
  return {
    events,
    polled: () => index,
    io: {
      poll: async () => {
        // 没有终态却还在轮询 = 本用例要抓的 bug。给它一个明确的报错，别让它变成「测试超时」这种含糊红灯。
        if (index >= polls.length + 3) throw new Error("polled past a terminal response: the loop is spinning");
        const next = polls[Math.min(index, polls.length - 1)]!;
        index += 1;
        return next;
      },
      sleep: async (ms) => { events.push(`sleep:${ms}`); },
      print: (text, code) => { events.push(`print:${code}:${text}`); },
      fail: (text, code) => { events.push(`fail:${code}:${text}`); },
    },
  };
}

const ok = (data: unknown): RunPoll => ({ ok: true, status: 200, body: { data } as Record<string, unknown> });

describe("watchRun", () => {
  it("run 已不在服务器上（404）→ 立刻失败退出，不再轮询", async () => {
    const { io, events, polled } = fakeIo([{ ok: false, status: 404, body: { error: "Workflow run not found: ghost" } }]);
    await watchRun(io, "ghost");
    expect(polled()).toBe(1); // 关键：只问一次，不再空转
    expect(events).toHaveLength(1);
    expect(events[0]).toMatch(/^fail:1:/);
    expect(events[0]).toContain("no longer tracked");
    expect(events[0]).toContain("ghost");
  });

  it("200 但没有 run 数据 → 也当终态，不空转", async () => {
    const { io, events, polled } = fakeIo([{ ok: true, status: 200, body: {} }]);
    await watchRun(io, "s1");
    expect(polled()).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatch(/^fail:1:/);
  });

  it("blocked → 打印待人决策的 unit，退出码 2", async () => {
    const { io, events, polled } = fakeIo([ok({ done: false, status: "blocked", blockedUnit: "review" })]);
    await watchRun(io, "s2");
    expect(polled()).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatch(/^print:2:/);
    expect(events[0]).toContain('"blockedUnit": "review"');
  });

  it("done + error → stderr 报错，退出码 1", async () => {
    const { io, events } = fakeIo([ok({ done: true, status: "done", error: "boom" })]);
    await watchRun(io, "s3");
    expect(events).toEqual(["fail:1:workflow run failed: boom"]);
  });

  it("done 且 passed → 结果 JSON + 退出码 0；非 passed → 1", async () => {
    const passed = fakeIo([ok({ done: true, status: "done", result: { status: "passed", sessionId: "s4" } })]);
    await watchRun(passed.io, "s4");
    expect(passed.events[0]).toMatch(/^print:0:/);
    expect(passed.events[0]).toContain('"status": "passed"');
    const failed = fakeIo([ok({ done: true, status: "done", result: { status: "failed" } })]);
    await watchRun(failed.io, "s5");
    expect(failed.events[0]).toMatch(/^print:1:/);
  });

  it("还在跑 → 睡一个间隔再轮询，直到有终态", async () => {
    const { io, events, polled } = fakeIo([
      ok({ done: false, status: "running" }),
      ok({ done: true, status: "done", result: { status: "passed" } }),
    ]);
    await watchRun(io, "s6");
    expect(polled()).toBe(2);
    expect(events).toHaveLength(2);
    expect(events[0]).toBe("sleep:1500");
    expect(events[1]).toMatch(/^print:0:/);
  });
});

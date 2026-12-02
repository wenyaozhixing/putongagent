import { afterEach, describe, expect, it, vi } from "vitest";
import { api, CREATE_AGENT_TIMEOUT_MS } from "./src/api";
import { isNetworkError } from "./src/connection";

/**
 * 「创建成功，界面却报无法连接平台服务，还不跳转」——2026-11-06 的真实事故。
 *
 * 服务端日志 `POST /api/agents 201 584ms`，工作区与首个提交都已落地；界面拿到的是一个网络错误
 * （浏览器把「连接断了 / 等太久」归成同一句「无法连接平台服务」），于是用户以为没建成。
 *
 * 这里钉住三件事：
 *   1. 创建 / 继承走 60s 慢超时，不是通用于所有请求的 8s（整仓 git 导出 + init + commit 是十几秒的量级）；
 *   2. 网络错误后**不盲重试**非幂等 POST，而是按名字回查：已存在就算成功；
 *   3. 回查也没有（真的没建成）时，仍然给出那个网络错误——补偿不能把真失败吞掉。
 *
 * 放在 `src/` 外面与 `request-dedupe.test.ts` 同理：UI 的 tsconfig 只 include `src`。
 */

const envelope = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify({ data }), { status, headers: { "content-type": "application/json" } });

describe("创建 Agent 的慢超时与结果回查", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("响应没回来但工作区已存在：按成功处理，且 POST 只发一次", async () => {
    const calls: Array<{ method: string; path: string }> = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, path });
      if (method === "POST") throw new TypeError("Failed to fetch");
      return envelope({ name: "演示", root: "/tmp/演示", revision: "abc", description: "" });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const created = await api.agents.create("演示", "", "随便做点什么");

    expect(created.name).toBe("演示");
    // 非幂等：一次意图只能发一次，重发会让服务端撞 `Agent already exists`
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(calls.at(-1)).toEqual({ method: "GET", path: `/api/agents/${encodeURIComponent("演示")}` });
    expect(warn).toHaveBeenCalled();
  });

  it("回查也没有（404）：仍然报网络错误，不把真失败吞成成功", async () => {
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") throw new TypeError("Failed to fetch");
      return envelope({ error: "Agent not found" }, 404);
    });

    const error = await api.agents.create("没建成").catch((e: unknown) => e);

    expect(isNetworkError(error)).toBe(true);
  });

  it("创建用 60s 超时，不是通用 8s", async () => {
    const timeouts: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return new AbortController().signal;
    });
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") throw new TypeError("Failed to fetch");
      return envelope({ name: "慢演示", root: "/tmp/慢演示", revision: "abc" });
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await api.agents.create("慢演示");

    expect(CREATE_AGENT_TIMEOUT_MS).toBe(60_000);
    // 第一条就是创建那条 POST：通用 8s 会让慢盘上的整仓 git 操作凭空超时
    expect(timeouts[0]).toBe(CREATE_AGENT_TIMEOUT_MS);
  });
});

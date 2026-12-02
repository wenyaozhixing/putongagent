import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./src/api";

/**
 * 「HTTP 200，但回包形状不对」这一类的闸门。
 *
 * 现实里的来源：读到一半进程重启（重启窗口）、Windows 上的安全软件/代理改写回包、gzip 尾段被截。
 * 以前 `request()` 把「body 解析失败」回落成 `{ data: null }` 当**成功**返回，调用方把 null 写进
 * state，之后第一处 `.filter()` 就把整个视图崩掉——2026-10-29 在 Windows 版上真实出现：
 * 「这个视图出错了 / Cannot read properties of null (reading 'filter')」。
 *
 * 现在钉住两条：
 *   1. 读不成信封 → 抛错（界面走自己的错误/重试，state 停在上一份好数据）；
 *   2. 列表接口拿到 null → 空数组（用户看到「这一格是空的」，不是整屏崩溃）。
 *
 * 与 `request-timeouts.test.ts` 同理放在 `src/` 外面：UI 的 tsconfig 只 include `src`。
 */

const envelope = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify({ data }), { status, headers: { "content-type": "application/json" } });

/** 截断的 JSON：`{"data":[{"id":"s1"` —— 恰好是「读到一半没读完」的样子。 */
const truncated = (): Response =>
  new Response('{"data":[{"id":"s1"', { status: 200, headers: { "content-type": "application/json" } });

describe("响应体不完整或形状不对", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("body 解析不出来就抛错，不把 null 当成功返回", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(truncated()));
    await expect(api.sessions.list("demo")).rejects.toThrow();
  });

  it("列表接口拿到 null 时返回空数组，而不是把 null 交给界面", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(envelope(null)));
    await expect(api.sessions.list("demo")).resolves.toEqual([]);
    await expect(api.agents.skills("demo")).resolves.toEqual([]);
    await expect(api.schedules.list("demo")).resolves.toEqual([]);
  });

  it("会话详情缺 messages 时补成空数组；连对象都不是就抛错", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(envelope({ id: "s1", agent: "demo", status: "active", executionStatus: "idle", runtime: "pi", agentRevision: "r", createdAt: "", updatedAt: "" })));
    const session = await api.sessions.get("s1");
    expect(session.messages).toEqual([]);

    vi.stubGlobal("fetch", () => Promise.resolve(envelope(null)));
    await expect(api.sessions.get("s1")).rejects.toThrow();
  });

  it("错误响应照样把服务端那句 error 抬上来", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(envelope({ error: "找不到这个智能体" }, 404)));
    await expect(api.agents.prompt("demo")).rejects.toThrow("找不到这个智能体");
  });
});

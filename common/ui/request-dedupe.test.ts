import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./src/api";

/**
 * 同一时刻只发一次相同的 GET。
 *
 * 现场依据（2026-11-02 的 `api.log`）：一次点击/一次挂载会同时惊动好几处数据源（挂载、窗口聚焦、
 * SSE 事件、按钮），它们各自去拿同一份列表——日志里出现 1 秒内 3 次 `/api/agents`、18 个「3 秒窗口
 * 内同路径 ≥3 次」。服务端已经不再为这些请求付 0.4s 的代价，但它们仍然各自占一次往返、一次解析、
 * 一次重渲染。
 *
 * 钉住三件事：
 *   1. 同时在飞的同一 GET 只发一次，且两边拿到同一份结果；
 *   2. 前一次落地后再发，必须是新的一次（5 秒轮询不能被缓存吃掉）；
 *   3. 失败不能让「重试」永远拿到同一个失败（否则点重试也没用），写请求一律不合并。
 *
 * 与 `response-shape.test.ts` 同理放在 `src/` 外面：UI 的 tsconfig 只 include `src`。
 */

const envelope = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify({ data }), { status, headers: { "content-type": "application/json" } });

/** 一个能被我们决定何时回包的 fetch 桩，顺便数调用次数。 */
const gated = (): { fetch: typeof fetch; calls: () => number; release: () => void } => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetch = async (): Promise<Response> => {
    calls += 1;
    await gate;
    return envelope([]);
  };
  return { fetch: fetch as unknown as typeof fetch, calls: () => calls, release };
};

describe("同一时刻只发一次相同的 GET", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("并发的两个相同 GET 只发一次，两边拿到同一份结果", async () => {
    const stub = gated();
    vi.stubGlobal("fetch", stub.fetch);
    const first = api.sessions.list("demo");
    const second = api.sessions.list("demo");
    stub.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual([]);
    expect(b).toEqual([]);
    expect(stub.calls()).toBe(1);
  });

  it("前一次落地之后再发，是新的一次（轮询拿到的还是新数据）", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (): Promise<Response> => { calls += 1; return envelope([{ id: `s${calls}` }]); });
    await api.sessions.list("demo");
    const second = (await api.sessions.list("demo")) as unknown as Array<{ id: string }>;
    expect(calls).toBe(2);
    expect(second.map((item) => item.id)).toEqual(["s2"]);
  });

  it("失败不留在表里：重试是真的重试", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (): Promise<Response> => {
      calls += 1;
      return calls === 1 ? envelope({ error: "炸了" }, 500) : envelope([]);
    });
    await expect(api.sessions.list("demo")).rejects.toBeInstanceOf(ApiError);
    await expect(api.sessions.list("demo")).resolves.toEqual([]);
    expect(calls).toBe(2);
  });

  it("写请求不合并：两次点击就是两次意图", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", async (): Promise<Response> => { calls += 1; await gate; return envelope({ ok: true }); });
    const first = api.sessions.abort("s1");
    const second = api.sessions.abort("s1");
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(2);
  });
});

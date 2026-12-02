import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout } from "./src/api";

/**
 * `AbortSignal.timeout()` 是 Chrome 103 才有的静态方法，而精简版 Windows 包用的是机器上的
 * **系统 Edge**——老机器上可能还是 9x。那里它不存在，`fetch(path, { signal: AbortSignal.timeout(n) })`
 * 会当场抛 `TypeError`，被 `fetchOnce` 归类成网络失败：**每个请求都报「无法连接平台服务」**，
 * 首屏空白、Agent 列表永远出不来，而服务端完全正常（2026-10-17 在 Edge 92 的 Win10 上实测）。
 *
 * 这个测试钉住那个兜底：没有静态方法时也必须装上超时，不能抛。
 * 与 `request-timeouts.test.ts` 同理，放在 `src/` 外面——UI 的 tsconfig 只 include `src`。
 */
describe("fetch timeout without AbortSignal.timeout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("老浏览器（没有 AbortSignal.timeout）也要装上超时，而不是当场抛 TypeError", async () => {
    // 模拟 Edge 92：静态方法不存在。
    vi.stubGlobal("AbortSignal", class {});
    let signal: AbortSignal | null = null;
    // 请求挂住（服务端一直不回）——这时才轮到超时兜底出手。
    vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise<Response>(() => {});
    });
    vi.useFakeTimers();

    void fetchWithTimeout("/api/agents", {}, 8_000).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(signal).not.toBeNull();
    expect(signal!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(signal!.aborted).toBe(true);
  });

  it("请求提前完成就清掉兜底定时器，超时不再打在后来的请求上", async () => {
    vi.stubGlobal("AbortSignal", class {});
    let signal: AbortSignal | null = null;
    vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    vi.useFakeTimers();

    await fetchWithTimeout("/api/agents", {}, 8_000);
    vi.advanceTimersByTime(60_000);
    expect(signal!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("新浏览器仍走原生 AbortSignal.timeout", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => nativeTimeout(ms));
    vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    await fetchWithTimeout("/api/agents", {}, 8_000);
    expect(spy).toHaveBeenCalledWith(8_000);
  });
});

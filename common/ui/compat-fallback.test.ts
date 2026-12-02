import { afterEach, describe, expect, it, vi } from "vitest";
import { installCompat, type CompatTarget } from "./src/compat";

/**
 * Windows 精简版的界面跑在**机器自带的系统 Edge** 上（不打包内核），所以"浏览器是新的"这个假设
 * 不成立。2026-10-17 在 Edge 92 的 Win10 上实测过一次：`AbortSignal.timeout` 不存在 → 调用当场抛
 * TypeError → 被 `fetchOnce` 归类成网络失败 → **每个请求都报「无法连接平台服务」**，首屏 Agent
 * 列表永远空白，而服务端完全正常。
 *
 * 这个测试钉住兜底的两条边界：缺了就补上（且语义与原生一致）、有原生实现时一个字都不改。
 * 与 `request-timeouts.test.ts` 同理，放在 `src/` 外面——UI 的 tsconfig 只 include `src`。
 */
describe("老浏览器兼容兜底", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** 一个"老浏览器"的全局：`Object` 没有 `hasOwn`、`AbortSignal` 没有 `timeout`。 */
  function oldBrowser(): CompatTarget {
    return {
      Object: {},
      AbortSignal: {},
      AbortController,
      setTimeout: (handler, milliseconds) => setTimeout(handler, milliseconds),
    };
  }

  it("缺什么补什么，且补出来的 Object.hasOwn 与原生语义一致（只认自有属性）", () => {
    const scope = oldBrowser();
    expect(installCompat(scope)).toEqual(["Object.hasOwn", "AbortSignal.timeout"]);

    const inherited = { fromPrototype: 1 };
    const object = Object.create(inherited) as Record<string, unknown>;
    object.own = 2;
    expect(scope.Object.hasOwn!(object, "own")).toBe(true);
    expect(scope.Object.hasOwn!(object, "fromPrototype")).toBe(false);
    expect(scope.Object.hasOwn!({}, "own")).toBe(false);
  });

  it("补出来的 AbortSignal.timeout 到点就 abort（请求超时靠它）", async () => {
    vi.useFakeTimers();
    const scope = oldBrowser();
    installCompat(scope);

    const signal = scope.AbortSignal.timeout!(8_000);
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(signal.aborted).toBe(true);
  });

  it("已有原生实现时一个字都不改（不能拿兜底盖掉新浏览器的原生实现）", () => {
    const nativeTimeout = vi.fn((milliseconds: number) => new AbortController().signal);
    const nativeHasOwn = vi.fn(() => true);
    const scope: CompatTarget = {
      Object: { hasOwn: nativeHasOwn },
      AbortSignal: { timeout: nativeTimeout },
      AbortController,
      setTimeout: (handler, milliseconds) => setTimeout(handler, milliseconds),
    };

    expect(installCompat(scope)).toEqual([]);
    expect(scope.AbortSignal.timeout).toBe(nativeTimeout);
    expect(scope.Object.hasOwn).toBe(nativeHasOwn);
    expect(nativeTimeout).not.toHaveBeenCalled();
    expect(nativeHasOwn).not.toHaveBeenCalled();
  });

  it("幂等：补过一次之后再跑无事可做", () => {
    const scope = oldBrowser();
    expect(installCompat(scope).length).toBe(2);
    expect(installCompat(scope)).toEqual([]);
  });

  it("新环境（Node ≥20 / 新 Edge）上什么都不装——兜底不能变成常态负担", () => {
    expect(installCompat()).toEqual([]);
  });
});

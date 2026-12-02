import type { PoolableTool } from "./tool-pool.js";

/**
 * 把「一层工具装饰」装到 pi 的会话状态上，**并且活过 pi 的每次重建**。
 *
 * 为什么需要这一层：`session.agent.state.tools = wrapped` 这种写法在 pi 里是**一次性**的。
 * 每轮请求前 pi 都会走 `_preparePromptAndToolLoadout → _applyToolLoadout`，用注册表里的
 * **原始工具对象**重建 `this.agent.state.tools`（`pi-coding-agent/dist/core/agent-session.js`），
 * 于是写进去的包装被整体覆盖——2026-11-06 部署的「跑过 10 秒转后台」就是这样装了等于没装：
 * 包装写了，一轮请求之后 `state.tools` 又变回原件（评审 agent2 用 14s/45s 两条命令 + 线上 0 条
 * 登记实证，代码路径见 `pi-sdk.ts` 的 `applyToolPool`/`applyToolBackground` 调用处）。
 *
 * 做法：不在 `state.tools` 里塞一次性结果，而是**换掉 `state` 上 `tools` 这个属性本身**——
 * 存进来的一律是未包装的原件（`raw`），读出来的一律是装饰后的版本（`raw` 未变则复用同一份，
 * 顺带让并发池的信号量跨轮存活，不会被每轮重建重置）。pi 无论怎么 `state.tools = declared`，
 * 读回的都是包装版；这比「每轮补装一次」更可靠，因为补装的时机永远猜不准——
 * `_applyToolLoadout` 在 `prepareRequest` 里，没有钩子能保证排在它之后。
 *
 * 代价与边界：这是**适配层**的手法，依赖 `state.tools` 是对象上可配置的访问器
 * （pi-agent-core 的 `Agent` 用对象字面量的 get/set 定义它，天然 `configurable: true`）。
 * 将来 pi 若把 `tools` 换成不可配置属性或私有字段，`defineProperty` 会抛错——那也不该静默失效，
 * 所以 `common/tests/tool-decorator.test.ts` 用**真实的 `Agent`** 断言「重建之后仍然是包装版」。
 */

const INSTALLED = Symbol.for("proto-agent.tool-decorator");
const DECORATED = Symbol.for("proto-agent.tool-decorator.decorated");

/** 装饰过的工具带一个标记：测试与排障要能一眼看出「这层到底装上了没有」。 */
export function markDecorated<T extends PoolableTool>(tool: T): T {
  Object.defineProperty(tool, DECORATED, { value: true, configurable: true, enumerable: false });
  return tool;
}

export function isDecoratedTool(tool: unknown): boolean {
  return Boolean(tool && typeof tool === "object" && (tool as Record<symbol, unknown>)[DECORATED] === true);
}

/** 只描述装饰层需要的那部分宿主结构（pi 的 `AgentSession` / `Agent` 都满足）。 */
export interface DecoratableHost<T extends PoolableTool> {
  state: { tools: T[] };
}

interface Store<T extends PoolableTool> {
  raw: readonly T[];
  cached?: T[];
  decorate: (tools: readonly T[]) => T[];
  apply: (tools: readonly T[]) => T[];
}

function stateOf<T extends PoolableTool>(host: unknown): (DecoratableHost<T>["state"] & Record<symbol, Store<T> | undefined>) | undefined {
  const state = (host as DecoratableHost<T> | undefined)?.state;
  if (!state || typeof state !== "object") return undefined;
  return state as DecoratableHost<T>["state"] & Record<symbol, Store<T> | undefined>;
}

/**
 * 装上装饰层。返回 `false` 表示宿主不可用（拿不到 `state`）——调用方据此决定是否降级。
 *
 * 幂等：重复安装只换装饰函数，不会叠第二层访问器（叠层会让工具被包装两次，同一个命令跑两遍）。
 */
export function installToolDecorator<T extends PoolableTool>(host: DecoratableHost<T>, decorate: (tools: readonly T[]) => T[]): boolean {
  const state = stateOf<T>(host);
  if (!state) return false;

  const existing = state[INSTALLED];
  if (existing) {
    existing.decorate = decorate;
    // 让下一次读按新的装饰函数重算，但原件仍是原件。
    state.tools = existing.raw as T[];
    return true;
  }

  const store: Store<T> = {
    raw: [],
    decorate,
    apply(tools) {
      if (store.cached && store.raw.length === tools.length && store.raw.every((tool, index) => tool === tools[index])) {
        return store.cached;
      }
      store.raw = tools;
      store.cached = store.decorate(tools);
      return store.cached;
    },
  };
  const initial = Array.isArray(state.tools) ? [...state.tools] : [];
  store.raw = initial;
  Object.defineProperty(state, "tools", {
    configurable: true,
    enumerable: true,
    get: () => store.apply(store.raw),
    set: (next: readonly T[]) => {
      store.raw = Array.isArray(next) ? [...next] : [];
      store.cached = undefined;
    },
  });
  Object.defineProperty(state, INSTALLED, { value: store, configurable: true, enumerable: false });
  return true;
}

/**
 * 装饰层还在不在。**每轮派发前调一次**：pi 若换掉了整个 `agent` 对象（新 state、新的符号表），
 * 这里返回 `false`，调用方原地重装即可——这正是「装了等于没装」不会复发的那道自检。
 */
export function toolDecoratorInstalled(host: unknown): boolean {
  const state = stateOf(host);
  return Boolean(state && state[INSTALLED]);
}

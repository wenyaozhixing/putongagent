/**
 * 平台给「一批工具调用」加的并发池：**默认就并行，但有上限。**
 *
 * 起因（用户 2026-11-04 的要求）：LLM 一条消息里发出多个互不依赖的工具调用时，平台到底是并行还是排队？
 * 答案在 SDK 里：`pi-agent-core/dist/agent.js` 的 `toolExecution` 缺省就是 `"parallel"`，
 * `executeToolCallsParallel` 用 `Promise.all` 把执行并发起来（`agent-loop.js:411-460`）——**本来就是并行的**。
 * 但它没有任何并发上限：一条消息里 12 个 bash 就是 12 个 shell 同时开，谁也不拦。
 *
 * 所以这里补的是**上限**，不是并行本身：
 * 1. 交给池执行的工具，并发数不超过 {@link DEFAULT_TOOL_POOL_LIMIT}（可用环境变量覆盖，`0` = 不限）；
 * 2. 排队是 FIFO，先发起的先拿到槽位，不饿死；
 * 3. 等待期间被取消（abort）→ 直接出队并报取消，不占槽、不漏槽；
 * 4. 工具抛错也一定归还槽位（`finally`），不会把池永久堵死。
 *
 * 为什么不是「在 `tool_call` 钩子里抢锁」：钩子是被**串行**等待的（`agent-loop.js:419` 的 for 循环里
 * 逐个 `await prepareToolCall`），而「阻塞」这条路径不会触发 `tool_result`，槽位会漏。这里包的是工具
 * 自己的 `execute`，进出成对，且库方（pi）明确支持替换 `agent.state.tools`（setter 只做数组浅拷贝，
 * `agent.js:45-47`），不产生「工具集变化」的对外声明。
 *
 * 不进池的工具（{@link TOOL_POOL_EXEMPT}）：`codemode` 这类会在自己内部再调工具的，包进池会与它自己
 * 派生的子调用抢同一个槽位，深嵌套时可能自锁；`tool_search` 同属「会拉起别的工具」的一类。
 */

import { markDecorated } from "./tool-decorator.js";

export const TOOL_POOL_ENV = "PROTO_AGENT_TOOL_CONCURRENCY";

/** 缺省并发上限：够把一轮里常见的 3~6 个探针铺开，又不至于让 12 个 shell 同时抢 io。 */
export const DEFAULT_TOOL_POOL_LIMIT = 4;

/** 不进池的工具：它们自己会再调工具，进池有自锁风险。 */
export const TOOL_POOL_EXEMPT: ReadonlySet<string> = new Set(["codemode", "tool_search"]);

/**
 * 只描述池需要的那部分工具结构，方便单测与不同 SDK 版本对齐。
 *
 * 参数/回调故意用 `any`：pi 的 `AgentTool.execute` 把 `params` 与 `onUpdate` 的载荷收窄到了各自的
 * 泛型上（`Static<TParameters>` / `AgentToolResult<TDetails>`），写成 `never` 或 `unknown` 都会让
 * `AgentTool<any>[]` 不再满足这个接口（回调参数是逆变的）。池本身不碰这两个值，只原样透传。
 */
export interface PoolableTool {
  name: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute: (toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: (update: any) => void) => Promise<any>;
}

export interface ToolPoolStats {
  /** `"unlimited"` 表示不设上限（池原样放行）。 */
  limit: number | "unlimited";
  /** 此刻正在执行的数量。 */
  active: number;
  /** 本会话出现过的最大并发。 */
  peak: number;
  /** 累计排队过的调用数（不需要等的调用不计）。 */
  queued: number;
  /** 累计执行完成的调用数。 */
  completed: number;
  /** 累计排队等待的总毫秒数，用来判断上限是不是卡住了正常并行。 */
  waitedMs: number;
}

class AbortError extends Error {
  readonly name = "AbortError";
  constructor() {
    super("工具调用已取消（排队中）");
  }
}

interface Waiter {
  grant: () => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** FIFO 计数信号量：`acquire()` 返回归还函数，归还幂等。 */
export class Semaphore {
  private active = 0;
  private peakValue = 0;
  private readonly waiters: Waiter[] = [];

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`并发上限必须是 ≥1 的整数：${limit}`);
  }

  get inUse(): number {
    return this.active;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  get peak(): number {
    return this.peakValue;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new AbortError());
    if (this.active < this.limit && this.waiters.length === 0) {
      this.active += 1;
      this.peakValue = Math.max(this.peakValue, this.active);
      return Promise.resolve(this.releaser());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        grant: () => {
          if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
          this.active += 1;
          this.peakValue = Math.max(this.peakValue, this.active);
          resolve(this.releaser());
        },
        signal,
      };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new AbortError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next.grant();
    };
  }
}

export function resolveToolPoolLimit(env: NodeJS.ProcessEnv = process.env): number | "unlimited" {
  const raw = env[TOOL_POOL_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_TOOL_POOL_LIMIT;
  const value = raw.trim().toLowerCase();
  if (value === "0" || value === "unlimited" || value === "off") return "unlimited";
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_TOOL_POOL_LIMIT;
  return parsed;
}

/**
 * 把工具数组包成「经池执行」的新数组。
 *
 * 返回的 `tools` 与入参数组等长同序；被豁免的工具原样返回（同一个引用）。
 * `limit` 为 `"unlimited"` 时不做任何包装，直接返回原数组——关池就是真的不干预。
 */
export function applyToolPool<T extends PoolableTool>(
  tools: readonly T[],
  options: { limit?: number | "unlimited"; exempt?: ReadonlySet<string>; stats?: ToolPoolStats } = {},
): { tools: T[]; stats: ToolPoolStats } {
  const limit = options.limit ?? resolveToolPoolLimit();
  const exempt = options.exempt ?? TOOL_POOL_EXEMPT;
  const stats: ToolPoolStats = options.stats ?? {
    limit,
    active: 0,
    peak: 0,
    queued: 0,
    completed: 0,
    waitedMs: 0,
  };
  stats.limit = limit;
  if (limit === "unlimited") return { tools: [...tools], stats };

  const semaphore = new Semaphore(limit);
  const pooled = tools.map((tool) => {
    if (exempt.has(tool.name)) return tool;
    const wrapper = {
      ...tool,
      execute: async (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: (update: unknown) => void) => {
        const startedAt = Date.now();
        const waited = semaphore.inUse >= limit || semaphore.waiting > 0;
        const release = await semaphore.acquire(signal);
        if (waited) {
          stats.queued += 1;
          stats.waitedMs += Date.now() - startedAt;
        }
        stats.active = semaphore.inUse;
        stats.peak = Math.max(stats.peak, semaphore.peak);
        try {
          return await tool.execute(toolCallId, params, signal, onUpdate);
        } finally {
          release();
          stats.active = semaphore.inUse;
          stats.completed += 1;
        }
      },
    } as unknown as T;
    return markDecorated(wrapper as unknown as T);
  });
  return { tools: pooled, stats };
}

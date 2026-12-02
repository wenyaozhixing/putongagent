import { MEMORY_HOT_BUDGET, MEMORY_INDEX_BUDGET } from "../agent/memory.js";

/**
 * 设置项注册表：**准入判据**（见 `docs/详细设计/25-设置模型设计.md` §4.1）——
 * 只有当一项同时满足「需要跨层解析（会话 > 智能体 > 全局 > 内置）」+「必须告诉用户来源」
 * +「值是标量」时，才进这里。CRUD 面板（模型提供商 / 渠道 / 运行时目录 / 升级）留在页面里手写：
 * 把那些塞进 `type` 联合类型，等于让"加一项只改一处"变成它的反面。
 *
 * 于是这里只有三项：运行配置（运行时 + 模型）、记忆的两层上限。
 * 出站代理**不在**其中：`setGlobalDispatcher` 是进程级单例，物理上做不到 per-agent
 * （理由见设计文档 §5.3），它在注册表里只会变成一行"不可覆盖"的假控件 —— 页面改成一句人话 + 跳转。
 */

/** 记忆上限的单位是**字符**，不是 token（`injection.ts` 的 `truncate` 用的就是 `.length`）。 */
export const MEMORY_LIMIT_MIN = 200;
export const MEMORY_LIMIT_MAX = 20_000;

export interface MemoryBudgets {
  /** L1 `memory/MEMORY.md` 每轮注入的字符上限。 */
  hot: number;
  /** L2 `memory/INDEX.md` 每轮注入的字符上限。 */
  index: number;
}

/** 内置默认层：没有全局设置、也没有智能体覆盖时用它（保持历史行为）。 */
export const DEFAULT_MEMORY_BUDGETS: MemoryBudgets = { hot: MEMORY_HOT_BUDGET, index: MEMORY_INDEX_BUDGET };

/** 记忆上限这一项的两个实例：除了文案与内置值，行为完全一致。 */
export const MEMORY_LIMIT_SPEC = {
  hot: { id: "memory.hot" as const, label: "L1 热记忆（MEMORY.md）", builtin: MEMORY_HOT_BUDGET },
  index: { id: "memory.index" as const, label: "L2 索引（INDEX.md）", builtin: MEMORY_INDEX_BUDGET },
};

/**
 * 把一个上限值规整成合法值，不合法就抛（路由转成 400，不会静默落到默认）。
 *
 * 静默回退在这里特别有害：用户把上限从 1600 调到 2400，若打错一个字符就被悄悄改回 1600，
 * 他看到的只有"设置没生效"，而没有任何地方告诉他"你填的不是数字"。
 */
export function normalizeMemoryLimit(label: string, raw: unknown): number {
  const value = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} 必须是数字`);
  const rounded = Math.round(value);
  if (rounded < MEMORY_LIMIT_MIN || rounded > MEMORY_LIMIT_MAX) {
    throw new Error(`${label} 必须在 ${MEMORY_LIMIT_MIN} 到 ${MEMORY_LIMIT_MAX} 之间`);
  }
  return rounded;
}

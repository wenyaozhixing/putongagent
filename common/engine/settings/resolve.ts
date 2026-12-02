import type { AgentLocalSettings } from "./agent-local.js";
import { DEFAULT_MEMORY_BUDGETS, MEMORY_LIMIT_MAX, MEMORY_LIMIT_MIN, MEMORY_LIMIT_SPEC, type MemoryBudgets } from "./spec.js";

/**
 * 跨层解析：**会话 > 智能体 > 全局 > 内置默认**（会话层在这里不参与，它由会话自己的字段承载，
 * 只在发送时临时覆盖，从不写进这个视图 —— 所以就本文件而言是三层）。
 *
 * 这个文件是**纯函数**，不读文件、不碰 IO：三层的值由调用方读好传进来。理由不是洁癖，是
 * "显示"和"生效"必须同源——概览页显示 `1492 / 1600`，注入也必须用 1600。两处各自读一次文件，
 * 一次写一半的 `.agent/local.json` 就能让它们不一致，而那种不一致没有任何日志能定位。
 *
 * `source` 是这一层的存在意义：没有它，设置页就变成"我不知道我改的是哪一层"。
 */
export type SettingSource = "agent" | "global" | "builtin";

export interface RuntimeSelection {
  provider: string;
  model?: string;
}

export interface ResolvedSetting<T> {
  value: T;
  source: SettingSource;
  /** 不可覆盖项（今天没有，代理不进注册表）恒为 true；留着是为了让契约完整。 */
  overridable: boolean;
}

export interface MemoryLimitView extends ResolvedSetting<number> {
  builtin: number;
  min: number;
  max: number;
}

export interface SettingsView {
  runtime: ResolvedSetting<RuntimeSelection | null>;
  "memory.hot": MemoryLimitView;
  "memory.index": MemoryLimitView;
}

export interface ResolveInputs {
  /** 智能体层：`.agent/runtime.yaml`（没有就表示"跟随全局"）。 */
  agentRuntime?: RuntimeSelection;
  /** 全局层：`runtime/defaults.json` 套到启动 profile 之后、当前真正生效的那一组。 */
  globalRuntime?: RuntimeSelection;
  /** 智能体层：`.agent/local.json`。 */
  agentLocal?: AgentLocalSettings;
  /** 全局层：`runtime/settings.json`。 */
  globalMemory?: { hot?: number; index?: number };
}

function resolveMemoryLimit(spec: { builtin: number }, agentValue: number | undefined, globalValue: number | undefined): MemoryLimitView {
  const base = { overridable: true, builtin: spec.builtin, min: MEMORY_LIMIT_MIN, max: MEMORY_LIMIT_MAX };
  if (typeof agentValue === "number") return { ...base, value: agentValue, source: "agent" };
  if (typeof globalValue === "number") return { ...base, value: globalValue, source: "global" };
  return { ...base, value: spec.builtin, source: "builtin" };
}

export function resolveSettings(inputs: ResolveInputs): SettingsView {
  const agentRuntime = inputs.agentRuntime;
  const globalRuntime = inputs.globalRuntime;
  const runtime: ResolvedSetting<RuntimeSelection | null> = agentRuntime
    ? { value: agentRuntime, source: "agent", overridable: true }
    : globalRuntime
      ? { value: globalRuntime, source: "global", overridable: true }
      : { value: null, source: "builtin", overridable: true };
  return {
    runtime,
    "memory.hot": resolveMemoryLimit(MEMORY_LIMIT_SPEC.hot, inputs.agentLocal?.memory?.hot, inputs.globalMemory?.hot),
    "memory.index": resolveMemoryLimit(MEMORY_LIMIT_SPEC.index, inputs.agentLocal?.memory?.index, inputs.globalMemory?.index),
  };
}

/** 注入侧的唯一取用口：显示与生效共用同一个视图，预算不可能各算一套。 */
export function memoryBudgetsOf(view: SettingsView): MemoryBudgets {
  return { hot: view["memory.hot"].value, index: view["memory.index"].value };
}

/** 没有设置服务时的兜底（测试与无设置目录的调用方）：与历史行为逐字节一致。 */
export const FALLBACK_MEMORY_BUDGETS: MemoryBudgets = DEFAULT_MEMORY_BUDGETS;

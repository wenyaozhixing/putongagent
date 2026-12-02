import { AgentWorkspace } from "../agent/workspace.js";
import { readMemory } from "../agent/memory.js";
import { patchAgentLocal, readAgentLocal } from "./agent-local.js";
import type { GlobalSettingsStore } from "./global.js";
import type { TraceReasoningMode } from "../session/trace.js";
import type { GenePlacement } from "../session/injection.js";
import { memoryBudgetsOf, resolveSettings, type RuntimeSelection, type SettingsView } from "./resolve.js";
import { normalizeMemoryLimit, MEMORY_LIMIT_SPEC, type MemoryBudgets } from "./spec.js";

/**
 * 智能体设置的**唯一**读取口。
 *
 * 三类调用者都必须经过这里，否则"显示"与"生效"就会分家：
 *   1. 设置页（`GET /api/agents/:name/settings`）
 *   2. 概览页的记忆用量（`GET /api/agents/:name/memory` 的 `budgets`/`usage`）
 *   3. 每轮注入（`SessionService` → `injectCore` 的 `budgets`）
 *
 * 注：**不**在 `engine/defaults/` 里实现。那个目录是一个有意的叶子模块（同步读、必须在构造
 * Session/Scheduler 之前套上）；把"要读智能体工作区"的解析器放进去，会诱使别人在 `createPlatform()`
 * 里调用它，静默变成启动期 IO。
 */
export class AgentSettingsService {
  constructor(private readonly options: {
    /** 全平台设置（`runtime/settings.json`）。 */
    global: GlobalSettingsStore;
    /** 当前**生效**的全平台默认运行配置（`defaults.json` 套到启动 profile 之后的那一组）。 */
    globalRuntime: () => RuntimeSelection | undefined;
  }) {}

  /** 三层解析后的完整视图（带 `source`）。 */
  async read(agentRoot: string): Promise<SettingsView> {
    const [agentLocal, agentRuntime] = await Promise.all([
      readAgentLocal(agentRoot),
      new AgentWorkspace(agentRoot).readRuntimeConfig().catch(() => undefined),
    ]);
    return resolveSettings({
      ...(agentRuntime ? { agentRuntime: { provider: agentRuntime.provider, ...(agentRuntime.model ? { model: agentRuntime.model } : {}) } } : {}),
      ...(this.options.globalRuntime() ? { globalRuntime: this.options.globalRuntime() } : {}),
      agentLocal,
      globalMemory: this.options.global.read().memory,
    });
  }

  /** 注入侧只需要预算。**每个回合都重新解析**：改了设置下一轮就该生效，不必重启。 */
  async memoryBudgets(agentRoot: string): Promise<MemoryBudgets> {
    return memoryBudgetsOf(await this.read(agentRoot));
  }

  /**
   * 思考正文存档模式（`runtime/settings.json` → `trace.reasoning`）。
   *
   * 同步读、每轮现读：这一项是全局调试旋钮，不跟会话/智能体分层，也不需要 `source` 展示；
   * 放这里而不放注册表（`spec.ts`）是因为注册表的准入条件是「跨层解析 + 告诉用户来源」。
   * 没写或写错 → `undefined`，由 `trace.ts` 回落启动期环境变量。
   */
  traceReasoning(): TraceReasoningMode | undefined {
    return this.options.global.read().trace?.reasoning;
  }

  /**
   * 基因贴在哪（`runtime/settings.json` → `injection.genePlacement`）。同 {@link traceReasoning}：
   * 同步读、每轮现读，没写就是 `task`（缺省由 `injection.ts` 决定，这里只返回显式值）。
   */
  genePlacement(): GenePlacement | undefined {
    return this.options.global.read().injection?.genePlacement;
  }

  /** 记忆上限的写入口：`null` = 删键回到继承。 */
  async patchMemory(agentRoot: string, memory: { hot?: number | null; index?: number | null }): Promise<SettingsView> {
    const normalized: { hot?: number | null; index?: number | null } = {};
    for (const key of ["hot", "index"] as const) {
      const raw = memory[key];
      if (raw === undefined) continue;
      normalized[key] = raw === null ? null : normalizeMemoryLimit(MEMORY_LIMIT_SPEC[key].label, raw);
    }
    await patchAgentLocal(agentRoot, { memory: normalized });
    return this.read(agentRoot);
  }

  /** 记忆用量（字符），与 `budgets` 并排显示；单位同 `truncate`（`.length`），不是 token。 */
  async memoryUsage(agentRoot: string): Promise<{ hot: number; index: number }> {
    const memory = await readMemory(agentRoot);
    return { hot: memory.hot?.length ?? 0, index: memory.index?.length ?? 0 };
  }
}

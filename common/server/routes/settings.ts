import { ApiError, readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";
import { MEMORY_LIMIT_MAX, MEMORY_LIMIT_MIN, MEMORY_LIMIT_SPEC, normalizeMemoryLimit } from "../../engine/settings/spec.js";

/**
 * 设置接口：**解析后的视图**（生效值 + 来源）与写入口。
 *
 * 为什么另开一个接口，而不是改掉 `/api/defaults`、`/api/agents/:name/runtime`：那些接口有测试锁着
 * （`tests/api.test.ts` 连错误文案都断言了），也有外部客户端在用。这里只在上层做聚合视图 ——
 * 写运行时/模型时**转调** `AgentRepository.setRuntime`，写记忆上限时落到 `.agent/local.json`
 * （不进 git、不进导出，见 `engine/settings/agent-local.ts`）。
 */
export function createSettingsRoutes(deps: ApiDependencies): Route[] {
  const settings = deps.settings;
  const globalStore = deps.globalSettings;
  if (!settings || !globalStore) return [];

  type MemoryPatch = { hot?: number | null; index?: number | null };

  /** 扁平写法：`{ "memory.hot": 2400 }`，`null` = 删键回到继承。认得 0 个键就返回 undefined。 */
  const parseMemory = (data: Record<string, unknown>): MemoryPatch | undefined => {
    const patch: MemoryPatch = {};
    for (const key of ["hot", "index"] as const) {
      const id = MEMORY_LIMIT_SPEC[key].id;
      if (!(id in data)) continue;
      const raw = data[id];
      if (raw === null) { patch[key] = null; continue; }
      try { patch[key] = normalizeMemoryLimit(MEMORY_LIMIT_SPEC[key].label, raw); }
      catch (error) { throw new ApiError(400, error instanceof Error ? error.message : String(error)); }
    }
    return Object.keys(patch).length ? patch : undefined;
  };

  /** 全局层视图：值 + 来源（`global` = 用户设过，`builtin` = 内置默认）。 */
  const globalView = (): Record<string, unknown> => {
    const memory = globalStore.read().memory ?? {};
    const one = (key: "hot" | "index") => {
      const value = memory[key];
      const set = typeof value === "number";
      return {
        value: set ? value : MEMORY_LIMIT_SPEC[key].builtin,
        source: set ? "global" : "builtin",
        overridable: true,
        builtin: MEMORY_LIMIT_SPEC[key].builtin,
        min: MEMORY_LIMIT_MIN,
        max: MEMORY_LIMIT_MAX,
      };
    };
    return { "memory.hot": one("hot"), "memory.index": one("index") };
  };

  const agentPayload = async (name: string) => {
    const agent = await deps.agents.load(name);
    const [view, usage] = await Promise.all([settings.read(agent.root), settings.memoryUsage(agent.root)]);
    // `usage` 与设置的 `value` 同单位（字符）：界面写「1492 / 1600 字符」，用户才不会按 token 理解。
    return { agent: agent.name, settings: view, usage, global: globalView() };
  };

  return [
    {
      method: "GET",
      path: "/api/agents/:name/settings",
      handler: async ({ params }) => agentPayload(params.name!),
    },

    {
      method: "PATCH",
      path: "/api/agents/:name/settings",
      handler: async ({ request, params }) => {
        const agent = await deps.agents.load(params.name!);
        const data = await readJson(request);
        const known = new Set(["runtime", MEMORY_LIMIT_SPEC.hot.id, MEMORY_LIMIT_SPEC.index.id]);
        const unknown = Object.keys(data).filter((key) => !known.has(key));
        if (unknown.length) throw new ApiError(400, `不认识的设置项：${unknown.join("、")}`);

        const memory = parseMemory(data);
        const hasRuntime = "runtime" in data;
        if (!hasRuntime && !memory) throw new ApiError(400, "没有可写的设置项");

        if (hasRuntime) {
          const value = data.runtime;
          // `null` = 删掉 `.agent/runtime.yaml`，这个智能体回到「跟随全平台默认」。
          if (value === null) await deps.agents.setRuntime(agent.name, undefined);
          else {
            if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "runtime 必须是对象或 null（null = 回到全平台默认）");
            const raw = value as Record<string, unknown>;
            if (typeof raw.provider !== "string" || !raw.provider.trim()) throw new ApiError(400, "runtime.provider 必填");
            if (raw.model !== undefined && raw.model !== null && typeof raw.model !== "string") throw new ApiError(400, "runtime.model 必须是字符串");
            const model = typeof raw.model === "string" ? raw.model.trim() : "";
            await deps.agents.setRuntime(agent.name, { provider: raw.provider.trim(), ...(model ? { model } : {}) });
          }
        }
        if (memory) await settings.patchMemory(agent.root, memory);
        return agentPayload(agent.name);
      },
    },

    {
      method: "GET",
      path: "/api/settings",
      handler: async () => ({ global: globalView() }),
    },

    {
      method: "POST",
      path: "/api/settings",
      handler: async ({ request }) => {
        const data = await readJson(request);
        // 与 PATCH 同一口径：不认识的键一律 400，不静默忽略（用户改完什么都没发生是最难查的失败）。
        const known = new Set<string>(Object.values(MEMORY_LIMIT_SPEC).map((spec) => spec.id));
        const unknown = Object.keys(data).filter((key) => !known.has(key));
        if (unknown.length) throw new ApiError(400, `不认识的设置项：${unknown.join("、")}（全平台层目前只有记忆上限）`);
        const patch = parseMemory(data);
        if (!patch) throw new ApiError(400, `没有可写的设置项（认得的键：${Object.values(MEMORY_LIMIT_SPEC).map((spec) => spec.id).join("、")}）`);
        const current = globalStore.read().memory ?? {};
        const next: { hot?: number; index?: number } = { ...current };
        for (const key of ["hot", "index"] as const) {
          const value = patch[key];
          if (value === undefined) continue;
          if (value === null) delete next[key];
          else next[key] = value;
        }
        await globalStore.save({ memory: next });
        return { global: globalView() };
      },
    },
  ];
}

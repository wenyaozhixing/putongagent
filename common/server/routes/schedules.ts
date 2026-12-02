import { randomUUID } from "node:crypto";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";
import type { Scheduler } from "../../engine/schedule/scheduler.js";
import type { ScheduleStateStore, ScheduleStore } from "../../engine/schedule/types.js";
import { validateDefinition } from "../../engine/schedule/validate.js";

export interface ScheduleRouteDeps {
  scheduler: Scheduler;
  scheduleStore: ScheduleStore;
  scheduleState: ScheduleStateStore;
  /** 把「用户写下的名字」解成**身份名**（为什么：见 `createScheduleRoutes` 里的 `pinAgent`）。 */
  agents: ApiDependencies["agents"];
  /** 运行时注册表：建/改任务时校验 `runtime` 真的存在（缺省时跳过校验）。 */
  runtimes?: ApiDependencies["runtimes"];
  /** 仅在接了 Agent 锁时给出；用于把锁定 agent 的定时任务从不限定 agent 的列表里藏起来。 */
  agentPasswords?: ApiDependencies["agentPasswords"];
  agentLocks?: ApiDependencies["agentLocks"];
}

/**
 * API 仍是 UI 的入口，但**不再是唯一写入口**：定义写进 `schedules.json` 后由 `scheduler.reconcile()`
 * 生效——所以任何写者（本 API、无端口 CLI、手改文件）走的是同一条路。返回给 UI 的是
 * **合并视图**（定义 + 运行状态，按 id 拼装），前端形状不变。见 docs/详细设计/14 §七。
 */
export function createScheduleRoutes(deps: ScheduleRouteDeps): Route[] {
  /**
   * 定时任务落盘的是**身份名**，不是用户当下叫的那个名字。
   *
   * 显示名是可改的：按显示名「小助手」建的任务，在原名一改、另一个 Agent 抢到「小助手」之后，
   * 会静默地改由那个 Agent 执行——任务内容、会话、产物全换人，界面上却看不出任何变化。
   * 解不出来就 400（建一条永远执行不了的任务比报错更坑）。
   */
  const pinAgent = async (raw: unknown): Promise<string> => {
    const wanted = typeof raw === "string" ? raw.trim() : "";
    if (!wanted) throw new ApiError(400, "agent is required");
    try {
      return (await deps.agents.load(wanted)).name;
    } catch {
      throw new ApiError(400, `找不到智能体「${wanted}」，请先在智能体列表里确认它的名字`);
    }
  };

  /**
   * `runtime` 也必须在**建的时候**就校验存在性。
   *
   * 以前任何非空串都收：`scheduler.resolveRuntime` 把不认识的运行时当成「没填」，任务于是每天
   * 静默跑在 Agent 自己/平台默认的运行时上，界面上还按定义显示成用户填的那个（2026-11-07 review P2）。
   * 建一条「永远跑在别处」的任务比报错更坑，和 `pinAgent` 同一条理。
   */
  const checkRuntime = (raw: unknown): void => {
    const wanted = typeof raw === "string" ? raw.trim() : "";
    if (!wanted || !deps.runtimes) return;
    if (!deps.runtimes.has(wanted)) {
      throw new ApiError(400, `找不到运行时「${wanted}」，请先在「模型连接」里确认它已接入；否则这条任务会静默跑在别的运行时上`);
    }
  };

  return [
    // GET /api/schedules?agent=name — list definitions merged with their runtime status
    {
      method: "GET",
      path: "/api/schedules",
      handler: async ({ request, url }) => {
        const agent = url.searchParams.get("agent") ?? undefined;
        const [defs, status] = await Promise.all([
          deps.scheduleStore.list(agent),
          deps.scheduleState.all(),
        ]);
        const merged = defs.map((def) => ({ ...def, ...(status[def.id] ?? {}) }));
        if (agent || !deps.agentPasswords || !deps.agentLocks) return merged;
        const locked = await deps.agentPasswords.lockedNames();
        if (!locked.size) return merged;
        return merged.filter((task) => !locked.has(task.agent) || deps.agentLocks!.isUnlocked(task.agent, request, url));
      },
    },

    // POST /api/schedules — create a new task
    {
      method: "POST",
      path: "/api/schedules",
      status: 201,
      handler: async ({ request }) => {
        const data = await readJson(request);
        checkRuntime(data.runtime);
        const result = validateDefinition({ id: randomUUID(), agent: await pinAgent(data.agent), schedule: data.schedule, prompt: data.prompt, enabled: data.enabled, timezone: data.timezone, runtime: data.runtime, model: data.model, sessionMode: data.sessionMode, maxRuns: data.maxRuns });
        if (!result.ok) throw new ApiError(400, result.reason);
        await deps.scheduleStore.create(result.task);
        await deps.scheduler.reconcile();
        return { ...result.task, ...(await deps.scheduleState.get(result.task.id)) };
      },
    },

    // PATCH /api/schedules/:id — update a task (only the fields present are changed)
    {
      method: "PATCH",
      path: "/api/schedules/:id",
      handler: async ({ request, params }) => {
        const id = params.id!;
        const existing = await deps.scheduleStore.get(id);
        if (!existing) throw new ApiError(404, `Schedule not found: ${id}`);

        const data = await readJson(request);
        const merged: Record<string, unknown> = { ...existing };
        for (const key of ["agent", "schedule", "prompt", "timezone", "runtime", "model", "sessionMode"] as const) {
          if (typeof data[key] === "string") merged[key] = (data[key] as string).trim();
        }
        if (typeof data.enabled === "boolean") merged.enabled = data.enabled;
        // “换一个 Agent 跑”：同样钉成身份名，否则下次一改名任务就换人了。
        if (typeof data.agent === "string") merged.agent = await pinAgent(data.agent);
        // 总次数上限：数字或数字字符串都收，0 / 空串 = 清除限制（validate 会把它归成「无上限」）。
        if (data.maxRuns !== undefined) merged.maxRuns = data.maxRuns;

        checkRuntime(merged.runtime);
        const result = validateDefinition(merged);
        if (!result.ok) throw new ApiError(400, result.reason);
        await deps.scheduleStore.update(result.task);
        await deps.scheduler.reconcile();
        return { ...result.task, ...(await deps.scheduleState.get(id)) };
      },
    },

    // DELETE /api/schedules/:id — delete a task
    {
      method: "DELETE",
      path: "/api/schedules/:id",
      handler: async ({ params }) => {
        const id = params.id!;
        const existing = await deps.scheduleStore.get(id);
        if (!existing) throw new ApiError(404, `Schedule not found: ${id}`);
        await deps.scheduleStore.remove(id);
        await deps.scheduler.reconcile();
        return { deleted: id };
      },
    },

    // POST /api/schedules/:id/run — run immediately
    {
      method: "POST",
      path: "/api/schedules/:id/run",
      handler: async ({ params }) => {
        const id = params.id!;
        const existing = await deps.scheduleStore.get(id);
        if (!existing) throw new ApiError(404, `Schedule not found: ${id}`);
        return deps.scheduler.runNow(id);
      },
    },

    // POST /api/schedules/:id/reset-count — 把已执行次数清零（次数用尽后恢复调度的入口）
    {
      method: "POST",
      path: "/api/schedules/:id/reset-count",
      handler: async ({ params }) => {
        const id = params.id!;
        const existing = await deps.scheduleStore.get(id);
        if (!existing) throw new ApiError(404, `Schedule not found: ${id}`);
        return deps.scheduler.resetCount(id);
      },
    },
  ];
}

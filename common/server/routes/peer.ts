import { ApiError, readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";
import type { AddTaskInput, PeerService } from "../../engine/peer/service.js";

export interface PeerRouteDeps {
  peer: PeerService;
  /** 派活登记 job 之后要让界面知道「后台多了一条」，否则角标要等下一个周期。 */
  onChange?: () => void;
}

/**
 * 派活批次的 HTTP 面。薄到只剩参数校验与错误映射：所有判定都在 `PeerService` 里，
 * 界面与脚本走同一条路（子 Agent 登记产物也是打这个接口）。
 */
export function createPeerRoutes(deps: PeerRouteDeps): Route[] {
  const changed = (): void => {
    try {
      deps.onChange?.();
    } catch {
      /* 通知失败不影响写结果 */
    }
  };
  const wrap = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      // 领域错误一律 400：这些都是「你给的东西不对」，不是平台崩了。
      throw new ApiError(400, error instanceof Error ? error.message : String(error));
    }
  };

  return [
    // GET /api/peer/batches?ownerSessionId=... — 面板取数（已派生的行，界面不再算状态）
    {
      method: "GET",
      path: "/api/peer/batches",
      handler: async ({ url }) => {
        const ownerSessionId = url.searchParams.get("ownerSessionId");
        if (!ownerSessionId) throw new ApiError(400, "ownerSessionId is required");
        return { batches: await deps.peer.list(ownerSessionId) };
      },
    },

    // POST /api/peer/batches — 开一批活
    {
      method: "POST",
      path: "/api/peer/batches",
      status: 201,
      handler: async ({ request }) => {
        const data = await readJson(request);
        if (typeof data.ownerAgent !== "string" || !data.ownerAgent.trim()) throw new ApiError(400, "ownerAgent is required");
        if (typeof data.ownerSessionId !== "string" || !data.ownerSessionId.trim()) throw new ApiError(400, "ownerSessionId is required");
        if (typeof data.title !== "string" || !data.title.trim()) throw new ApiError(400, "title is required");
        const ownerAgent = data.ownerAgent;
        const ownerSessionId = data.ownerSessionId;
        const title = data.title;
        return wrap(() =>
          deps.peer.createBatch({
            ownerAgent,
            ownerSessionId,
            title,
            ...(typeof data.specPath === "string" ? { specPath: data.specPath } : {}),
          }),
        );
      },
    },

    // POST /api/peer/batches/:id/tasks — 加一步（顺手起子会话 + 登记静默 job）
    {
      method: "POST",
      path: "/api/peer/batches/:id/tasks",
      status: 201,
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        if (typeof data.title !== "string" || !data.title.trim()) throw new ApiError(400, "title is required");
        if (typeof data.agent !== "string" || !data.agent.trim()) throw new ApiError(400, "agent is required");
        const input: AddTaskInput = {
          title: data.title,
          agent: data.agent,
          ...(typeof data.peerSessionId === "string" ? { peerSessionId: data.peerSessionId } : {}),
          ...(Array.isArray(data.deps) ? { deps: data.deps.filter((dep: unknown): dep is string => typeof dep === "string") } : {}),
          ...(typeof data.goal === "string" ? { goal: data.goal } : {}),
          ...(typeof data.accept === "string" ? { accept: data.accept } : {}),
          ...(typeof data.timeoutMs === "number" ? { timeoutMs: data.timeoutMs } : {}),
        };
        const row = await wrap(() => deps.peer.addTask(params.id!, input));
        changed();
        return row;
      },
    },

    // POST /api/peer/batches/:id/tasks/:taskId/artifacts — 产物登记（子 Agent 打这个）
    // **必须排在 `:action` 之前**：`matchRoute` 是首个匹配即返回，`artifacts` 会被
    // `/tasks/:taskId/:action` 抢先吃掉并当成未知动作 404（2026-11-02 实测：子 Agent 全都登不上产物，
    // 只有直接改批次 JSON 才能绕过）。
    {
      method: "POST",
      path: "/api/peer/batches/:id/tasks/:taskId/artifacts",
      status: 201,
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        const kind = data.kind;
        if (kind !== "file" && kind !== "text" && kind !== "link") throw new ApiError(400, "kind must be file | text | link");
        return wrap(() =>
          deps.peer.addArtifact(params.id!, params.taskId!, {
            kind,
            ...(typeof data.path === "string" ? { path: data.path } : {}),
            ...(typeof data.messageId === "string" ? { messageId: data.messageId } : {}),
            ...(typeof data.url === "string" ? { url: data.url } : {}),
            ...(typeof data.minBytes === "number" ? { minBytes: data.minBytes } : {}),
          }),
        );
      },
    },

    // 用户动作：通过 / 打回 / 重试 / 放弃 / 叫停 / 延长
    {
      method: "POST",
      path: "/api/peer/batches/:id/tasks/:taskId/:action",
      handler: async ({ request, params }) => {
        const action = params.action;
        const batchId = params.id!;
        const taskId = params.taskId!;
        if (action === "accept") return wrap(() => deps.peer.accept(batchId, taskId));
        if (action === "retry") return wrap(() => deps.peer.retry(batchId, taskId));
        if (action === "abandon") return wrap(() => deps.peer.abandon(batchId, taskId));
        if (action === "extend") return wrap(() => deps.peer.extend(batchId, taskId));
        if (action === "cancel") return wrap(() => deps.peer.cancel(batchId, taskId));
        if (action === "rework") {
          const data = await readJson(request).catch(() => ({}) as Record<string, unknown>);
          const note = typeof data.note === "string" ? data.note : "";
          const agent = typeof data.agent === "string" && data.agent.trim() ? data.agent.trim() : undefined;
          return wrap(() => deps.peer.rework(batchId, taskId, { note, ...(agent ? { agent } : {}) }));
        }
        if (action === "reject") {
          const data = await readJson(request).catch(() => ({}) as Record<string, unknown>);
          const note = typeof data.note === "string" ? data.note : "";
          return wrap(() => deps.peer.reject(batchId, taskId, note));
        }
        throw new ApiError(404, `unknown action: ${action}`);
      },
    },

    // POST /api/peer/batches/:id/dismiss — 用户关掉这一批（只在全部落地后才允许）
    {
      method: "POST",
      path: "/api/peer/batches/:id/dismiss",
      handler: async ({ params }) => wrap(() => deps.peer.dismiss(params.id!)),
    },

    // GET /api/peer/batches/:id/plan — 任务计划（分工 + 进度 + 事件流水），顺手落盘一份
    // `/brief` 是旧名字的等价入口（简报已并入计划），保留以便老调用方不用改。
    {
      method: "GET",
      path: "/api/peer/batches/:id/plan",
      handler: async ({ params }) => wrap(() => deps.peer.plan(params.id!)),
    },
    {
      method: "GET",
      path: "/api/peer/batches/:id/brief",
      handler: async ({ params }) => wrap(() => deps.peer.plan(params.id!)),
    },

    // POST /api/peer/batches/:id/spec — 共享要求改了：版本 +1（只增不减）
    {
      method: "POST",
      path: "/api/peer/batches/:id/spec",
      handler: async ({ request, params }) => {
        const data = await readJson(request).catch(() => ({}) as Record<string, unknown>);
        return wrap(() =>
          deps.peer.bumpSpec(params.id!, { ...(typeof data.path === "string" ? { path: data.path } : {}) }),
        );
      },
    },

  ];
}

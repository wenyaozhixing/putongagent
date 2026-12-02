import { randomUUID } from "node:crypto";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";
import type { JobWaiter } from "../../engine/job/waiter.js";
import { isInFlightStatus } from "../../engine/job/types.js";
import type { JobStateStore, JobStore } from "../../engine/job/types.js";
import { validateJob } from "../../engine/job/validate.js";
import { notifyJobsChanged } from "../job-events.js";

export interface JobRouteDeps {
  jobWaiter: JobWaiter;
  jobStore: JobStore;
  jobState: JobStateStore;
  sessions: ApiDependencies["sessions"];
}

/**
 * 后台任务登记 + 会话注入。
 *
 * 与 `/api/schedules` 的分工：Scheduler 决定「什么时候**开始**一轮」；这里决定「什么时候**结束**、
 * 结束之后叫谁」。字典里没有 cron——周期任务归 Scheduler。
 *
 * `jobs.json` 仍是定义的事实来源：这里只是又一个写入口，写完立刻对账一次（条件已满足时不用等
 * 下一个 5s 周期）。
 */
export function createJobRoutes(deps: JobRouteDeps): Route[] {
  return [
    // GET /api/jobs?agent=name — list definitions merged with runtime status
    {
      method: "GET",
      path: "/api/jobs",
      handler: async ({ url }) => deps.jobWaiter.list(url.searchParams.get("agent") ?? undefined),
    },

    // POST /api/jobs — register "run this for me, wake this session when it exits"
    // body: {agent, sessionId, title?, command?, wait?, expiresIn?, instruction?}
    // `command` 是推荐路径（平台托管、事件驱动）；`wait.file/pid/after/hook` 是自己跑时的观察条件。
    {
      method: "POST",
      path: "/api/jobs",
      status: 201,
      handler: async ({ request }) => {
        const data = await readJson(request);
        // `attached` 是平台内部标记（转后台闸门专用，表示命令已经在会话里跑着）：外部造一条会得到
        // 「永不 spawn、取消/打钩/删除全部 409」的幽灵任务（评审 agent3 B4）。
        if (data.attached === true) {
          throw new ApiError(400, "attached 是平台内部标记（命令已经在会话里跑着），登记接口不接。", "job_attached");
        }
        const result = validateJob({ ...data, id: typeof data.id === "string" && data.id ? data.id : randomUUID() });
        if (!result.ok) throw new ApiError(400, result.reason);
        const job = result.job;

        // 回调目标必须真实存在且属于它自称的 Agent：否则登记成功、到点静默失败，比不登记更糟。
        let session;
        try {
          session = await deps.sessions.get(job.sessionId);
        } catch {
          throw new ApiError(400, `session not found: ${job.sessionId}`);
        }
        if (session.agent !== job.agent) {
          throw new ApiError(400, `session ${job.sessionId} belongs to agent "${session.agent}", not "${job.agent}"`);
        }

        await deps.jobStore.create(job);
        // 不用 `set`：同 id 的残留状态（终态、已敲钟）会被整份清空，命令可能被重跑一遍。
        await deps.jobState.ensure(job.id, { phase: "pending" });
        await deps.jobWaiter.reconcile();
        return { ...job, ...(await deps.jobState.get(job.id)) };
      },
    },

    /**
     * POST /api/jobs/:id/complete — **任务自己打钩**（可选的事件通道）。
     *
     * 推荐路径是 `command` 托管：平台自己起进程、自己看退出码，不需要这一条。
     * 这里留给「任务已经在别处跑」的场景（外部 CI、另一台机器、或 Agent 自己 nohup 的命令），
     * 它们跑完能用 HTTP 报告就报一声，省掉轮询延迟。
     *
     * 幂等：已结束/已取消的直接返回当前状态，不重复唤醒（同一个 id 打两次钩不会把人叫起来两次）。
     */
    {
      method: "POST",
      path: "/api/jobs/:id/complete",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        const raw = data.exitCode;
        const exitCode = typeof raw === "number" ? raw : typeof raw === "string" && /^-?\d+$/.test(raw.trim()) ? Number(raw) : undefined;
        const note = typeof data.note === "string" ? data.note.slice(0, 500) : undefined;
        const job = await deps.jobStore.get(params.id!);
        if (!job) throw new ApiError(404, `Job not found: ${params.id}`);
        // attached 任务是转后台的会话内命令：它的结束只由登记它的进程上报，否则任何人都能
        // 拿一个 id 把「命令还在跑」说成「已结束」（评审 agent3 #6）。
        if (job.attached) {
          throw new ApiError(409, "这条任务对应一条在会话里跑着的命令，结束信号只能由平台自己上报；不接受外部打钩。", "job_attached");
        }
        const status = await deps.jobWaiter.complete(params.id!, { ...(exitCode === undefined ? {} : { exitCode }), ...(note ? { note } : {}) });
        if (!status) throw new ApiError(404, `Job not found: ${params.id}`);
        return status;
      },
    },

    // POST /api/jobs/:id/cancel — 取消还没叫醒的登记
    {
      method: "POST",
      path: "/api/jobs/:id/cancel",
      handler: async ({ params }) => {
        const id = params.id!;
        const job = await deps.jobStore.get(id);
        if (!job) throw new ApiError(404, `Job not found: ${id}`);
        // 平台不拥有转后台那条命令的进程：写「已取消」只是「不再汇报」，命令照跑。
        // 返回值好看、实际没停，比拒绝更糟（评审 agent3 #2）。
        if (job.attached) {
          throw new ApiError(409, "这条命令在会话里跑着，平台不拥有它的进程：取消只会停止汇报、命令会继续。要停它请在会话里中止那一轮。", "job_attached");
        }
        return deps.jobWaiter.cancel(id);
      },
    },

    // DELETE /api/jobs/:id — remove the definition entirely
    {
      method: "DELETE",
      path: "/api/jobs/:id",
      handler: async ({ params }) => {
        const id = params.id!;
        const job = await deps.jobStore.get(id);
        if (!job) throw new ApiError(404, `Job not found: ${id}`);
        // 删定义对 attached 同样是「删掉汇报，不删命令」——命令还在跑，用户却看不到它了。
        if (job.attached) {
          throw new ApiError(409, "这条命令在会话里跑着，删掉登记只会丢掉它的结果；等它跑完或中止那一轮再删。", "job_attached");
        }
        // 删一条正在跑的任务要**真的停**：以前只删定义，进程照跑，结束后那条叫醒还会响一次
        //（定义已经不在，用户看到的是一条凭空冒出来的汇报）。cancel 会杀进程树并落 cancelled。
        const status = await deps.jobState.get(id);
        if (!status.done && status.phase !== "cancelled" && status.phase !== "fired" && status.phase !== "failed") await deps.jobWaiter.cancel(id);
        await deps.jobStore.remove(id);
        await deps.jobState.prune((await deps.jobStore.list()).map((job) => job.id), isInFlightStatus);
        // 日志也一起删：以前只删定义 + 状态，日志留在 runtime/jobs/ 里且再无入口可寻（2026-11-07 review P2）。
        deps.jobWaiter.removeLog(id);
        // 这条路径不经过等待器（删的是定义，不是状态），但界面同样要立刻少一条。
        notifyJobsChanged();
        return { deleted: id };
      },
    },

    /**
     * POST /api/sessions/:id/system-turn — 平台替用户说一句话，让 Agent 在自己会话里回一轮。
     *
     * 这句话**不进 transcript**（`startSystemTurn` 本来就是这个语义），用户只看到 Agent 的回复。
     * 后台任务回调的腿 B 就是它；单独暴露出来，Agent 也能在自己起的后台脚本末尾直接调用，
     * 不必等平台托管进程。
     */
    {
      method: "POST",
      path: "/api/sessions/:id/system-turn",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        const instruction = typeof data.instruction === "string" ? data.instruction.trim() : "";
        if (!instruction) throw new ApiError(400, "instruction is required");
        if (instruction.length > 4000) throw new ApiError(400, "instruction is too long (max 4000 chars)");
        const session = await deps.sessions.startSystemTurn(params.id!, instruction);
        return { ok: true, sessionId: session.id, executionId: session.activeExecutionId };
      },
    },
  ];
}

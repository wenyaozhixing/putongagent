import { Cron } from "croner";
import type { ScheduleDefinition, ScheduleStore, ScheduleStateStore, ScheduleTask } from "./types.js";
import type { SessionService } from "../session/service.js";
import type { Session } from "../session/types.js";
import type { AgentRepository } from "../agent/repository.js";
import type { Agent } from "../agent/types.js";
import type { RuntimeRegistry } from "../runtime/index.js";
import type { RuntimeProfile } from "../runtime/profile.js";
import { ConflictError, NotFoundError } from "../errors.js";

export interface SchedulerOptions {
  store: ScheduleStore;
  state: ScheduleStateStore;
  sessions: SessionService;
  agents: AgentRepository;
  runtimes: RuntimeRegistry;
  runtimeProfile: RuntimeProfile;
}

/** In-memory job handle keyed by task id. `fingerprint` tells reconcile() "changed" from "unchanged". */
interface JobEntry {
  job: Cron;
  fingerprint: string;
}

/** 定义指纹：只含决定"跑什么/什么时候跑"的字段，不含运行状态。 */
function fingerprint(def: ScheduleDefinition): string {
  return [def.agent, def.schedule, def.prompt, def.enabled ? "1" : "0", def.timezone ?? "", def.runtime ?? "", def.model ?? "", def.sessionMode ?? "", def.maxRuns ?? ""].join("\u0000");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Platform-built-in Scheduler. Parses cron expressions with `croner` and, at each trigger, sends the
 * prompt into a Session through SessionService. The default (`"new"`) gives every trigger a fresh
 * Session; a task may opt into `sessionMode: "reuse"` to append to its previous Session instead.
 *
 * Design invariants (docs/详细设计/14):
 * - Scheduler only decides WHEN to run; SessionService handles HOW.
 * - `schedules.json` is the single source of truth for **definitions**: `reconcile()` re-reads it and
 *   registers / unregisters / refreshes jobs, so ANY writer (API, CLI, hand edit) takes effect within
 *   one poll. Runtime status lives in the state store, so the two never clobber each other.
 * - Loading never throws: a broken file degrades to "no tasks", never a failed boot.
 * - Each trigger creates a fresh Session (or, with `sessionMode: "reuse"`, appends to the task's
 *   previous one); a task already running is skipped; failures are recorded and wait for the next schedule;
 *   missed runs are NOT replayed. A task with `maxRuns` stops being scheduled once its run count
 *   reaches that limit (the definition is never rewritten — the count lives in the state store).
 */
export class Scheduler {
  private readonly jobs = new Map<string, JobEntry>();
  private readonly runningTasks = new Set<string>();
  private readonly options: SchedulerOptions;
  private started = false;

  constructor(options: SchedulerOptions) {
    this.options = options;
  }

  /** Start: load enabled tasks and register their cron jobs. Never throws. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      const defs = await this.options.store.list();
      for (const def of defs) {
        // A process that died mid-run leaves `running: true` behind; no run survives a restart.
        const status = await this.options.state.get(def.id);
        if (status.running) await this.options.state.set(def.id, { ...status, running: false });
        if (def.enabled) await this.register(def);
      }
    } catch (error) {
      // 载入绝不致命：定时任务是锦上添花，一个坏文件不该拖垮平台启动。
      console.warn(`[warn] Scheduler 加载失败（定时任务暂不可用）：${message(error)}`);
    }
  }

  /** Stop all cron jobs. */
  async stop(): Promise<void> {
    for (const entry of this.jobs.values()) entry.job.stop();
    this.jobs.clear();
    this.runningTasks.clear();
    this.started = false;
  }

  /** Whether a task currently holds a live cron job. */
  isRegistered(id: string): boolean {
    return this.jobs.has(id);
  }

  /** Register or re-register one task's cron job. Only enabled, non-exhausted tasks hold a job. */
  async register(def: ScheduleDefinition): Promise<void> {
    if (!def.enabled) { await this.unregister(def.id); return; }
    // 次数用尽的任务不留作业：reconcile 每轮都会重新调到这里，所以判断必须放在 register 内部。
    if (await this.runLimitReached(def)) { await this.unregister(def.id); return; }

    this.jobs.get(def.id)?.job.stop();

    // 不传 timezone → croner 用进程本地时间，即**系统时区**（不是 UTC）。见 docs/详细设计/14 §三。
    const job = new Cron(def.schedule, def.timezone ? { timezone: def.timezone } : {}, () => { void this.run(def.id); });
    const next = job.nextRun();
    const status = await this.options.state.get(def.id);
    await this.options.state.set(def.id, { ...status, nextRunAt: next ? next.toISOString() : undefined });

    this.jobs.set(def.id, { job, fingerprint: fingerprint(def) });
  }

  /**
   * Unregister a task (deleted / disabled / no longer in the file). A task with no live job has no
   * "next run" — so its nextRunAt is cleared here, keeping the invariant in one place instead of at
   * every call site. (The UI hides nextRunAt for disabled tasks, but `CLI list` would otherwise show
   * a future time that can never fire.)
   */
  async unregister(id: string): Promise<void> {
    this.jobs.get(id)?.job.stop();
    this.jobs.delete(id);
    const status = await this.options.state.get(id);
    if (status.nextRunAt !== undefined) await this.options.state.set(id, { ...status, nextRunAt: undefined });
  }

  /**
   * Reconcile live jobs against the definitions file — this is what makes the file the source of truth.
   * The API calls it right after a write (instant); the server polls it (picks up external writers).
   * Never throws.
   */
  async reconcile(): Promise<void> {
    let defs: ScheduleDefinition[];
    try {
      defs = await this.options.store.list();
    } catch (error) {
      console.warn(`[warn] 读取 schedules.json 失败，本轮对账跳过：${message(error)}`);
      return;
    }
    const seen = new Set<string>();
    for (const def of defs) {
      seen.add(def.id);
      if (!def.enabled) { await this.unregister(def.id); continue; }
      if (this.jobs.get(def.id)?.fingerprint === fingerprint(def)) continue;
      await this.register(def);
    }
    for (const id of [...this.jobs.keys()]) if (!seen.has(id)) await this.unregister(id);
    await this.options.state.prune([...seen]);
  }

  /** Execute a task now; returns the merged view (definition + status). */
  async runNow(id: string): Promise<ScheduleTask> {
    const def = await this.options.store.get(id);
    if (!def) throw new NotFoundError(`Schedule not found: ${id}`);
    // 停用不是「没有这个任务」而是「现在不能跑」：显式 409，别让调用方以为跑过了。
    if (!def.enabled) throw new ConflictError(`Schedule is disabled: ${id}`);
    if (await this.runLimitReached(def)) throw new ConflictError(`Schedule reached its run limit: ${id}`);
    await this.run(id);
    const after = await this.options.store.get(id);
    if (!after) throw new Error(`Schedule was deleted while running: ${id}`);
    return { ...after, ...(await this.options.state.get(id)) };
  }

  /**
   * 把已执行次数清零，并重新对账（次数用尽的作业会重新注册）。
   * 除了手动重置，把 `maxRuns` 改大也会自然恢复——判断依据始终是 state 里的 runCount。
   */
  async resetCount(id: string): Promise<ScheduleTask> {
    const def = await this.options.store.get(id);
    if (!def) throw new NotFoundError(`Schedule not found: ${id}`);
    await this.options.state.set(id, { ...(await this.options.state.get(id)), runCount: 0 });
    await this.reconcile();
    const after = await this.options.store.get(id);
    if (!after) throw new Error(`Schedule was deleted while resetting: ${id}`);
    return { ...after, ...(await this.options.state.get(id)) };
  }

  /** 是否已达总次数上限（`maxRuns` 缺省 / 0 = 不限制）。 */
  private async runLimitReached(def: ScheduleDefinition): Promise<boolean> {
    if (!def.maxRuns) return false;
    return ((await this.options.state.get(def.id)).runCount ?? 0) >= def.maxRuns;
  }

  /**
   * Which Runtime/model this run uses. A task may override the Agent's own preference; each field
   * falls back in turn, but a Runtime and the model chosen for it stay a pair — a model is only
   * inherited from a source whose Runtime we actually use, so a dead/foreign pair is never created.
   * Order: task override → Agent's `.agent/runtime.yaml` → platform default.
   */
  private resolveRuntime(def: ScheduleDefinition, agent: Agent): { runtime: string; model?: string } {
    const { runtimes, runtimeProfile } = this.options;
    // 不认识的运行时以前被当成「没填」静默回落：任务每天跑在别的运行时上，界面上却按定义显示。
    // 建任务时已经会 400（`routes/schedules.ts` 的 checkRuntime），这里兜住手改文件/历史数据。
    if (def.runtime && !runtimes.has(def.runtime)) {
      console.warn(`[warn] 定时任务 ${def.id} 指定的运行时「${def.runtime}」没有接入，本次将按 Agent/平台默认运行时执行`);
    }
    const taskRuntime = def.runtime && runtimes.has(def.runtime) ? def.runtime : undefined;
    const agentRuntime = agent.runtime?.provider && runtimes.has(agent.runtime.provider) ? agent.runtime.provider : undefined;
    if (taskRuntime) return { runtime: taskRuntime, model: def.model ?? runtimeProfile.model };
    if (agentRuntime) return { runtime: agentRuntime, model: def.model ?? agent.runtime?.model ?? runtimeProfile.model };
    return { runtime: runtimeProfile.provider, model: def.model ?? runtimeProfile.model };
  }

  /**
   * Resolve the Session this run should use. `undefined` = create a fresh one.
   * Only `sessionMode: "reuse"` may reuse, and only when the last Session is still reusable:
   * it exists, is not mid-turn, and belongs to the same Agent (an Agent change invalidates it).
   */
  private async reusableSessionId(def: ScheduleDefinition): Promise<string | undefined> {
    if (def.sessionMode !== "reuse") return undefined;
    const lastSessionId = (await this.options.state.get(def.id)).lastSessionId;
    if (!lastSessionId) return undefined;
    let session: Session;
    try {
      session = await this.options.sessions.get(lastSessionId);
    } catch {
      // 会话被删/取不到：回退新建，不是错误。
      return undefined;
    }
    if (session.executionStatus === "running") return undefined;
    if (session.agent !== def.agent) return undefined;
    return session.id;
  }

  /** Internal: run a task — a fresh Session (or a reused one) with the prompt sent into it. */
  private async run(id: string): Promise<void> {
    if (this.runningTasks.has(id)) return;

    const def = await this.options.store.get(id);
    if (!def || !def.enabled) return;

    // 也看持久化的标志：覆盖"崩在运行中"留下的 running: true。
    const before = await this.options.state.get(id);
    if (before.running) return;
    // cron 触发的兜底：次数用尽的任务不该有作业，这里再挡一次。
    if (await this.runLimitReached(def)) return;

    this.runningTasks.add(id);
    // 触发即计数：失败的触发也占一次名额（否则「上限」永远可能达不到）。
    await this.options.state.set(id, { ...before, running: true, lastRunAt: new Date().toISOString(), runCount: (before.runCount ?? 0) + 1 });

    try {
      const agent = await this.options.agents.load(def.agent);
      // 存量任务（CLI 建的、或老版本按显示名建的）在开跑时就把名字钉成身份名：
      // 显示名是可改的，不改的话“小助手”这个名字被别的 Agent 抢走后，这条任务会静默地换人执行。
      if (agent.name !== def.agent) {
        await this.options.store.update({ ...def, agent: agent.name }).catch(() => undefined);
      }
      const { runtime, model } = this.resolveRuntime(def, agent);

      // 复用同一个会话，或新建一个。runNow 与 cron 触发共用这一条路径。
      const sessionId = (await this.reusableSessionId(def)) ?? (await this.options.sessions.create({
        agent: agent.name,
        agentRoot: agent.root,
        agentRevision: agent.revision,
        runtime,
        model,
        ...(agent.runtime?.permissions ? { permissions: agent.runtime.permissions } : {}),
      })).id;

      // Persist the run's Session before executing: a failed — or crashed — run must still be openable
      // from the UI, and the outcome below may never be reached.
      await this.options.state.set(id, { ...(await this.options.state.get(id)), lastSessionId: sessionId });

      const outcome = await this.options.sessions.startSendAndWait(sessionId, def.prompt);
      await this.options.state.set(id, {
        ...(await this.options.state.get(id)),
        lastRunStatus: outcome.kind === "completed" ? "success" : "failed",
        lastError: outcome.kind === "error" ? outcome.message : undefined,
      });
    } catch (error) {
      await this.options.state.set(id, { ...(await this.options.state.get(id)), lastRunStatus: "failed", lastError: message(error) });
    } finally {
      this.runningTasks.delete(id);
      // 这一轮跑完正好用尽次数 → 摘掉作业（nextRunAt 随之清空），不再有下一轮。
      const spent = await this.runLimitReached(def);
      if (spent) await this.unregister(id);
      const next = spent ? undefined : this.jobs.get(id)?.job.nextRun();
      await this.options.state.set(id, { ...(await this.options.state.get(id)), running: false, nextRunAt: next ? next.toISOString() : undefined });
    }
  }
}

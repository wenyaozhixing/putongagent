import type { WorkflowRunResult } from "./runner.js";

/**
 * In-memory registry of Workflow runs owned by THIS server process.
 *
 * A run is started by `POST /api/agents/:name/workflows/:id/run`, or auto-started by
 * `POST /api/agents` so a freshly forked Agent immediately begins its onboarding Workflow, which
 * returns as soon as the run's Session exists so the UI can watch it live. The run then proceeds in the background and
 * records its outcome here for a caller (the CLI, the UI) to poll. Like the Scheduler, nothing is
 * persisted: a server restart drops in-flight runs, whose Sessions are recovered as stale.
 */
export type WorkflowRunStatus = "running" | "blocked" | "done";

export interface WorkflowRunRecord {
  sessionId: string;
  agent: string;
  workflow: string;
  startedAt: string;
  finishedAt?: string;
  done: boolean;
  /** `blocked` means a `type: human` gate is waiting for a decision (see the approve route). */
  status: WorkflowRunStatus;
  /** The unit whose human gate is holding the run, when `status` is `blocked`. */
  blockedUnit?: string;
  /** Workspace paths with uncommitted changes, attached while blocked (see `suggest.ts`). */
  changedPaths?: string[];
  /** Paths the human should consider approving, attached while blocked (see `suggest.ts`). */
  suggestedPaths?: string[];
  /**
   * Repository this run works on when it is NOT the Agent workspace (platform self-development).
   * 批准时要用它判断白名单：人的批准只对「Agent 资产」限白名单，平台源码树的提交由批准范围自己划界。
   */
  repoRoot?: string;
  result?: WorkflowRunResult;
  error?: string;
}

const MAX_RECORDS = 200;

export class WorkflowRunRegistry {
  private readonly runs = new Map<string, WorkflowRunRecord>();

  start(record: Pick<WorkflowRunRecord, "sessionId" | "agent" | "workflow"> & { repoRoot?: string }): WorkflowRunRecord {
    const entry: WorkflowRunRecord = { ...record, startedAt: new Date().toISOString(), done: false, status: "running" };
    this.runs.set(entry.sessionId, entry);
    this.prune();
    return entry;
  }

  /**
   * 从磁盘接管一条重启前停在人工门的 run（见 `WorkflowRunService.hydrate`）。
   *
   * 不覆盖已存在的记录：本进程里真在跑的那条是更新的事实。
   */
  adopt(record: { sessionId: string; agent: string; workflow: string; blockedUnit: string; startedAt?: string; repoRoot?: string }): boolean {
    if (this.runs.has(record.sessionId)) return false;
    this.runs.set(record.sessionId, {
      sessionId: record.sessionId,
      agent: record.agent,
      workflow: record.workflow,
      startedAt: record.startedAt ?? new Date().toISOString(),
      done: false,
      status: "blocked",
      blockedUnit: record.blockedUnit,
      ...(record.repoRoot ? { repoRoot: record.repoRoot } : {}),
    });
    return true;
  }

  finish(sessionId: string, result: WorkflowRunResult): void {
    const run = this.runs.get(sessionId);
    if (!run) return;
    run.done = true;
    run.status = "done";
    run.blockedUnit = undefined;
    run.finishedAt = new Date().toISOString();
    run.result = result;
  }

  /** The run paused on a human gate: not done, and waiting at `unitId`. */
  block(sessionId: string, unitId: string): void {
    const run = this.runs.get(sessionId);
    if (!run) return;
    run.done = false;
    run.status = "blocked";
    run.blockedUnit = unitId;
  }

  /** A blocked run has been decided on and is executing again. */
  resume(sessionId: string): void {
    const run = this.runs.get(sessionId);
    if (!run) return;
    run.status = "running";
    run.blockedUnit = undefined;
  }

  fail(sessionId: string, error: string): void {
    const run = this.runs.get(sessionId);
    if (!run) return;
    run.done = true;
    run.status = "done";
    run.blockedUnit = undefined;
    run.finishedAt = new Date().toISOString();
    run.error = error;
  }

  get(sessionId: string): WorkflowRunRecord | undefined {
    return this.runs.get(sessionId);
  }

  list(): WorkflowRunRecord[] {
    return [...this.runs.values()];
  }

  /** Drop the oldest finished runs once the map grows past the cap; running ones are kept. */
  private prune(): void {
    if (this.runs.size <= MAX_RECORDS) return;
    const finished = [...this.runs.values()].filter((run) => run.done).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const run of finished) {
      if (this.runs.size <= MAX_RECORDS) break;
      this.runs.delete(run.sessionId);
    }
  }
}

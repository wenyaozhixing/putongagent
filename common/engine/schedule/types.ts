/** User-defined schedule definition (the fields the user/Agent provides). */
export interface ScheduleDefinition {
  id: string;
  agent: string;
  /** Cron expression (e.g. "0 9 * * *"). Only cron syntax is supported. */
  schedule: string;
  prompt: string;
  enabled: boolean;
  timezone?: string;
  /** 运行这个任务的 Runtime（可选）。不填 = 跟随 Agent 的 `.agent/runtime.yaml`，再不行回落平台默认。 */
  runtime?: string;
  /** 运行这个任务的模型（可选）。只在指定了 runtime 时生效；不填 = 用该 runtime 的默认模型。 */
  model?: string;
  /**
   * 会话复用模式（可选，缺省 `"new"`）。
   * - `"new"`：每次触发都新建一个 Session。默认值——一次触发是一件独立的事，不该继承上一轮的上下文
   *   （上一轮跑到一半停掉、或带着失败的中间结论，会原样渗进下一轮）。
   * - `"reuse"`：触发时若 lastSessionId 指向一个可复用会话（存在、空闲、且属于同一 Agent），
   *   就往该会话追加本轮消息；否则回退为新建。要「同一条任务接着上次聊」时显式选它。
   */
  sessionMode?: "new" | "reuse";
  /**
   * 总执行次数上限（可选，缺省 / 0 = 不限制）。
   * 实际次数累计在状态里（`ScheduleStatus.runCount`），每次触发（含失败）与「立即运行」各计 1 次；
   * 达到上限后调度器不再为它注册 cron 作业（正在跑的那一轮仍跑完），
   * 提高上限或重置次数后自动恢复。
   */
  maxRuns?: number;
}

/** Runtime status tracked by the Scheduler. Never written by the definition store. */
export interface ScheduleStatus {
  lastRunAt?: string;
  lastRunStatus?: "success" | "failed";
  lastError?: string;
  nextRunAt?: string;
  running?: boolean;
  /** Session created by the latest run, so the UI can open that run's conversation. */
  lastSessionId?: string;
  /** 已经执行的次数（只增不减，除非显式重置）。仅状态，不写回定义。 */
  runCount?: number;
}

/** Merged view returned by the API/UI (definition + status joined by id). */
export interface ScheduleTask extends ScheduleDefinition, ScheduleStatus {}

/** Persisted shape of runtime/schedules.json — definitions only. */
export interface ScheduleStoreData {
  tasks: ScheduleDefinition[];
}

/** Persisted shape of runtime/schedule-state.json — status only, keyed by task id. */
export interface ScheduleStateData {
  state: Record<string, ScheduleStatus>;
}

/** Definition storage. */
export interface ScheduleStore {
  /** Without `agent`, returns every definition (the Scheduler needs all of them); with it, only that Agent's. */
  list(agent?: string): Promise<ScheduleDefinition[]>;
  get(id: string): Promise<ScheduleDefinition | null>;
  create(task: ScheduleDefinition): Promise<void>;
  update(task: ScheduleDefinition): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Runtime-status storage. */
export interface ScheduleStateStore {
  all(): Promise<Record<string, ScheduleStatus>>;
  get(id: string): Promise<ScheduleStatus>;
  set(id: string, status: ScheduleStatus): Promise<void>;
  /** Drop entries whose task no longer exists (orphan cleanup on reconcile). */
  prune(keepIds: readonly string[]): Promise<void>;
}

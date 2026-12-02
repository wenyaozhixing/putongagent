/**
 * 后台任务回调（Job）——「等待条件 → 唤醒会话」。
 *
 * 它不是 Scheduler：Scheduler 回答「**什么时候开始**一轮」，Job 回答「**什么时候结束、结束之后叫谁**」。
 * 两者只共享骨架（定义与状态分家、reconcile 对账、坏文件降级），语义不重叠（见
 * `artifacts/design/2026-10-23-job-callback-chain.md`）。
 *
 * 为什么需要它：一轮对话结束后执行槽就释放了，Agent 失去发言权。Agent 自己 `nohup` 起的长任务
 * 平台看不见（没人看退出码、没人会在结束时叫它回来），于是「完成后通知你」永远等不到。
 *
 * V0 范围：**平台只负责等条件、到点把原会话叫起来**，不托管进程、不代 Agent 说话。
 * 之所以敢这样砍：Agent 醒了自己 read 日志就能给出结论；而托管进程、退出码、渠道推送
 * 都有更贵的代价，等这条最小链路跑通再按痛感加（V1/V2）。
 */

/** 等待条件。给了多个时**全部满足**才算满足（AND）；一个都不给则只能靠 `expiresAt` 定时叫醒。 */
export interface JobWait {
  /**
   * 只等任务自己打饱（`POST /api/jobs/:id/complete`）——事件驱动，毫秒级、带退出码。
   * 这是主路径：任务跑完那一刻自己报，平台不需要去猜。
   */
  hook?: boolean;
  /** 该路径出现即满足（文件或目录都算）。轮询兜底用。 */
  file?: string;
  /** 该进程消失即满足（`kill(pid, 0)` 失败）。轮询兜底用，分不清成败。 */
  pid?: number;
  /** 注册后经过该时长即满足（`"30s"` / `"5m"` / `"2h"` / `"1d"`，纯数字按秒）。 */
  after?: string;
}

/** 谁登记的。`fallback` 留给 V2 的「空承诺兜底」，V0 只会写入 agent / api。 */
export type JobOrigin = "agent" | "api" | "fallback";

/** 托管命令：平台自己 spawn 它，进程一退出，平台当场就知道（真退出码，事件驱动）。 */
export interface JobCommand {
  /** 要跑的命令。`shell: true` 由 Node 自己选 `/bin/sh -c` 还是 `cmd /c`，一份代码跨平台。 */
  run: string;
  /** 工作目录。缺省 = 平台进程的 cwd（建议显式给，别赌）。 */
  cwd?: string;
  /** 追加的环境变量。 */
  env?: Record<string, string>;
}

/** 一条登记（只由人/Agent/API 写；运行状态在另一个文件里）。 */
export interface JobDefinition {
  id: string;
  agent: string;
  /** 到点被唤醒的会话。必填——回调目标就是它。 */
  sessionId: string;
  /** 一句话说明，进提醒文案与 UI 列表。 */
  title: string;
  /**
   * 托管命令（**推荐路径**）。给了它，平台自己起进程、自己看退出，不需要 Agent 拼任何钩子；
   * 此时 `wait` 只用来兜底（比如再加个 `expiresAt`）。
   */
  command?: JobCommand;
  /**
   * 命令**已经在会话里跑着**（`tool-background` 把超时的 shell 命令转后台时用）。
   *
   * 两层意思：给等待器——别再 spawn 一份，同一件事做两遍（构建/部署跑两次）；给界面——这不是
   * 「只挂了个观察条件」的空任务，角标里要算「在跑」（2026-11-06 用户按这个现象反馈过）。
   */
  attached?: boolean;
  wait: JobWait;
  /** 唤醒时给 Agent 的指令；缺省用平台模板（见 `defaultInstruction`）。 */
  instruction?: string;
  /** 到这个时刻无论如何都叫醒（条件未满足也提醒一次）。缺省 = 创建后 30 分钟。 */
  expiresAt: string;
  /**
   * 派活批次（`engine/peer`）的归属标记。平台不解释它们，只是**不许丢**——
   * 白名单一旦漏了，登记时被丢弃、回写时再抹一遍，批次就永远找不到自己的任务。
   */
  batchId?: string;
  taskId?: string;
  /**
   * 静默任务：结束那一刻**只落状态**，不注入指令、不唤醒任何会话。
   *
   * 为什么需要：派活任务的目标会话是「干活的子 Agent」，它跑完不需要被人叫起来再解释一遍
   * ——叫醒它等于凭空多一轮对话：既烧钱，又会让界面看到子会话在动，误判成「还在干」。
   */
  silent?: boolean;
  /**
   * 这条后台任务是**子代理**（另一个会话在干），不是一条 shell 命令。
   *
   * 只影响显示：界面据此把它标成「子代理」并优先显示任务名（`JobsPanel`），角标计数、等待器判活、
   * 回插路径都与普通后台任务完全一致——子代理后台化就是「后台自己给自己开一个新会话」，不该有第二套机制。
   */
  subagent?: boolean;
  enabled: boolean;
  createdAt: string;
  origin: JobOrigin;
}

/** 为什么被叫醒。`hook` = 任务自己打饱（主路径）；`expires` = 条件没等到，到点提醒。 */
export type JobFireReason = "hook" | "exit" | "lost" | "file" | "pid" | "after" | "expires" | "cancel" | "rework";

/**
 * 运行状态（只由 JobWaiter 写）。
 *
 * `firing` 是刻意存在的中间态：先落盘「正在叫醒」再去叫，进程若在两步之间崩掉，
 * 重启后它可以被当作待重试处理——**重复叫醒一次**远好过**永远不叫醒**。
 */
export type JobPhase = "pending" | "running" | "firing" | "fired" | "failed" | "cancelled";

/** 终态：落定之后只接受「到期提醒之后结果才到」这一种回退。 */
export const TERMINAL_PHASES: readonly JobPhase[] = ["fired", "failed", "cancelled"];

export function isTerminalPhase(phase: JobPhase): boolean {
  return TERMINAL_PHASES.includes(phase);
}

/**
 * 唯一允许回退终态的情形：已经提醒过（`fired`）、结果之后才到、还没补说过（`lateDelivered`）。
 * 三处判据共用这一份——按「说出口了没有」判，不按理由（`expires`/`file`/`pid`/`lost` 一视同仁）。
 */
export function canReviveLate(status: JobStatus): boolean {
  return status.phase === "fired" && status.resultDelivered !== true;
}

/**
 * 不可能是孤儿的条目：已出结果 / 已判定结束 / 在跑 / 正在叫醒。
 * `prune` 的保护谓词三处（waiter、CLI remove、HTTP delete）共用这一份，别各写一套。
 */
export function isInFlightStatus(status: JobStatus): boolean {
  return (
    status.signaled === true ||
    status.done === true ||
    status.phase === "firing" ||
    status.phase === "fired" ||
    status.phase === "running"
  );
}

export interface JobStateTransition {
  /** 只有当前 phase 在名单里才写；不在就原样返回。 */
  from?: readonly JobPhase[];
  to?: JobPhase;
  patch?: Partial<JobStatus> | ((previous: JobStatus) => Partial<JobStatus>);
  /** 明确允许从终态回退：只给「已经提醒过、结果之后才到」用。 */
  reviveFromTerminal?: boolean;
  /** 锁内附加条件：返回 false 就不写（例如「已经有结果了就不许取消」）。 */
  unless?: (previous: JobStatus) => boolean;
}

export interface JobStatus {
  phase: JobPhase;
  /** 托管进程的 pid（只有 `command` 型才有）。 */
  pid?: number;
  /** 托管进程启动时间。 */
  startedAt?: string;
  /** 托管进程的日志文件（`runtime/jobs/<id>.log`）。 */
  logPath?: string;
  /** 进程被信号终止时是哪个信号（`SIGTERM` 等）。 */
  signal?: string;
  /** 满足条件/到点的时间。 */
  firedAt?: string;
  reason?: JobFireReason;
  /** 触发时观察到的细节（退出码、哪条路径出现了、pid 不在了、到期了……），进提醒文案。 */
  detail?: string;
  /** 任务自报的退出码（只有事件回调能带上；轮询永远拿不到）。 */
  exitCode?: number;
  /**
   * 失败时的输出末行（≤200 字，只有退出码非 0 或结果丢失时才落）。
   *
   * 为什么落盘：叫醒指令要自带结论，模型才能**零工具调用**说清「失败在哪」——否则它只能回去读日志，
   * 而那一趟就是回调慢 65 秒里最大的一块（v1.1 C1/E6，2026-11-07 三家评审一致）。
   */
  lastOutput?: string;
  /**
   * 命令已经跑完了（退出码/判定结果都已确定），**绝不能再起第二次**。
   *
   * 存在的理由：会话忙时叫醒会退避重试，重试期间状态必须记住「命令已经结束」——
   * 否则下一个对账周期会把它当成「还没起过」再 spawn 一遍（构建/装机被重复执行的后果不堪设想）。
   */
  done?: boolean;
  /**
   * 任务已自己敲过饱（`job.js complete` 写的标记），等下一个对账周期唤醒。
   * 用途：打完钩的 CLI 不一定要能连上平台（桌面版端口随机、服务可能正在重启），
   * 只要标记落了盘，平台起来后一定能把人叫醒。
   */
  signaled?: boolean;
  /**
   * attached 任务「到期提醒」已经发过一次。
   *
   * 转后台的命令没有 pid 可探测，到期只能提醒一次；但命令可能还在跑，所以到期**不是终态**
   * （phase 仍为 `pending`）。没有这个标记，每个对账周期都会重复提醒同一条。
   */
  expiresWarned?: boolean;
  /** 结束结果（退出码/note）已经送达过一次：同一条结果不再叫醒第二次，也不再补说。 */
  resultDelivered?: boolean;
  /** 已尝试唤醒的次数（会话忙会重试）。 */
  attempts?: number;
  /** 下次重试时间（退避）。 */
  nextAttemptAt?: string;
  lastError?: string;
}

/** 定义 + 状态合并视图（列表接口用）。 */
export interface JobTask extends JobDefinition, JobStatus {}

export interface JobStoreData {
  jobs: JobDefinition[];
}

export interface JobStateData {
  state: Record<string, JobStatus>;
}

export interface JobStore {
  /** 不给 agent 返回全部（对账需要）；给了只返回该 Agent 的。 */
  list(agent?: string): Promise<JobDefinition[]>;
  get(id: string): Promise<JobDefinition | null>;
  create(job: JobDefinition): Promise<void>;
  update(job: JobDefinition): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface JobStateStore {
  all(): Promise<Record<string, JobStatus>>;
  get(id: string): Promise<JobStatus>;
  /**
   * 字段级合并写：读-改-写必须在**同一把锁**内完成。
   *
   * 起因（复评 P1-2/P1-3）：`get()` → `set()` 之间到的结果（`finishJob` 写 `signaled/exitCode`）
   * 会被整份覆盖抹掉，而那里是「命令真结束了」唯一的送达机会。窗口实测 p99 0.76ms，
   * 但它是每一条任务都有的固定概率，不是理论风险。
   *
   * `patch` 可以是函数，入参是锁内读到的最新状态；值为 `undefined` 的字段会被删掉。
   */
  update(id: string, patch: Partial<JobStatus> | ((previous: JobStatus) => Partial<JobStatus>)): Promise<JobStatus>;
  /** 丢掉定义已不存在的状态（对账时清孤儿）。 */
  /** `protect` 在锁内对每个待删条目跑：返回 true 的留着（已出结果 / 在跑 / 正在叫醒的都不可能是孤儿）。 */
  prune(keepIds: readonly string[], protect?: (status: JobStatus) => boolean): Promise<void>;
  /**
   * 锁内 CAS：当前 phase 不在 `from` 里就原样返回（不写盘）。
   *
   * 存在的理由：守卫散在十几个写入方里时，每个都判自己手里的**快照**，`get` 到 `set` 之间别人
   * 写的状态就被悄悄盖回去（第七轮实测 5 个格子失效：叫停的任务被拉回 `pending` 又叫醒一次）。
   * 判定只该发生在**锁内**、只该有一处。新增写入方从这里走，不必记得写 if。
   */
  transition(id: string, change: JobStateTransition): Promise<JobStatus>;
  /** 只在没有状态时写入：`add` 用它，别把同 id 残留的结果清掉。 */
  ensure(id: string, status: JobStatus): Promise<JobStatus>;
}

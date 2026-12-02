import path from "node:path";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import type { SessionService } from "../session/service.js";
import { canReviveLate, isInFlightStatus, isTerminalPhase } from "./types.js";
import type { JobDefinition, JobFireReason, JobStateStore, JobStateTransition, JobStatus, JobStore, JobTask } from "./types.js";
import { capLogSize, isProcessAlive, JOB_LOG_MAX_BYTES, killProcessTree, readLogLastLine, removeJobLogs, startJobProcess, type JobProcessHandle } from "./process.js";
import { describeWait, parseDuration } from "./validate.js";
import { JOB_TIME_KEYS, withLocalTimes } from "../time/display.js";
import { describeSignal, signaledStatus } from "./signal.js";
// CLI（另一个进程、没有 SessionService）也要用这两条纯函数，实现搬到 signal.ts，这里保留出口。
export { describeSignal, signaledStatus } from "./signal.js";

export interface JobWaiterOptions {
  store: JobStore;
  state: JobStateStore;
  /** 只用到这两个能力，测试可以传最小桩。 */
  sessions: Pick<SessionService, "startSystemTurn" | "postNotice">;
  /** 现在几点；测试用它钉住时钟。 */
  now?: () => Date;
  /** 会话忙时的重试退避（毫秒），用完即判失败并在会话里留一条可见提醒。 */
  retryDelaysMs?: number[];
  /** 托管任务的日志目录（`runtime/jobs/`）。 */
  jobsDir: string;
  /** 单个日志文件的上限（字节）。默认 `JOB_LOG_MAX_BYTES`；测试用它压低阈值。 */
  logMaxBytes?: number;
  /** 终态任务的保留期（毫秒）。默认 7 天；`0` = 关掉自动清理。 */
  retentionMs?: number;
  /** 清理扫描的节流间隔（毫秒）。默认 10 分钟——别让 5s 的对账每轮都 readdir 一遍。 */
  pruneIntervalMs?: number;
  /**
   * 任一任务的状态/定义发生变化时回调一次（同步、可以抛，抛了会被吞）。
   *
   * 存在的理由：界面的「后台 N 条」以前只能靠前端 5s 轮询（空闲时 20s）才刷出来，登记完要等
   * 五六秒才出现。等待器是唯一知道「变了」的地方，让它喊一声，界面就能即时更新。
   */
  onChange?: () => void;
}

/** 约 42 分钟内重试 5 次：够等到用户说完当前那轮，又不至于永远挂着。 */
const DEFAULT_RETRY_DELAYS = [5_000, 30_000, 120_000, 600_000, 1_800_000];

/** 终态任务留 7 天：够复盘，又不至于让定义/状态/日志只增不减（2026-11-07 review P2）。 */
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** 清理扫描节流：每 10 分钟扫一次就够，磁盘不差分秒。 */
const DEFAULT_PRUNE_INTERVAL_MS = 10 * 60 * 1000;

/** 定义已不在的日志至少这么旧才删：刚 spawn、定义还没落盘的那一瞬间不能误删。 */
const ORPHAN_LOG_MIN_AGE_MS = 60 * 60 * 1000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `EPERM` 说明进程存在但没权限发信号 —— 仍然算活着。 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 只有「会话忙」值得等；会话没了/参数不对重试也不会变好。
 *
 * 现在 `startSystemTurn` 忙时会把这一轮**排进收件箱**而不是抛错，所以这条重试路径基本走不到了。
 * 留着它当兜底：任何其它路径又抛出 busy（比如另一处直接写回合）时，宁可退避重试，也不要
 * 把「任务已经结束」这件事丢掉。
 */
function isRetryable(reason: string): boolean {
  return /busy|running execution|in progress/i.test(reason);
}

/** 「这是哪件事」的一句话事实：只用在「始终没能说出口」的收口提示里（见 `abandonReport`）。 */
function noticeFor(job: JobDefinition, reason: JobFireReason, detail: string): string {
  // `describeSignal` 的 detail 自带「任务已结束（退出码 0）」，和下面的「已结束」叠在一起就是
  // 「已结束（任务已结束（退出码 0））」（第六轮 P2/P3 文案项）。
  const body = detail.startsWith("任务已结束")
    ? detail.replace(/^任务已结束（?/, "").replace(/）$/, "")
    : detail;
  const head =
    reason === "expires"
      ? `后台任务「${job.title}」到点仍未回报`
      : reason === "lost"
        ? `后台任务「${job.title}」进程已不在`
        : `后台任务「${job.title}」已结束`;
  return body ? `${head}（${body}）` : head;
}

/**
 * 平台等待器：轮询 `jobs.json` 里每条未完成的登记，条件满足（或到期）就把原会话叫起来。
 *
 * 设计不变式（与 Scheduler 同构，见 docs/详细设计/14）：
 * - `jobs.json` 是**定义**的唯一事实来源：谁写（API / CLI / 手改）都在一个周期内生效。
 * - 运行状态只写 `job-state.json`，两者绝不互相覆盖。
 * - 载入绝不致命：坏文件降级成「没有任务」，不拖垮启动。
 * - **先落盘再叫醒**（`firing`），重启后能续；重复叫醒一次好过永远不叫醒。
 * - 不插队：会话正忙就退避重试，用户当前那轮永远优先。
 */
export class JobWaiter {
  private readonly options: JobWaiterOptions;
  private readonly retryDelays: number[];
  private running = false;
  /** 本进程正在盯着的托管进程；平台重启后这个表是空的，只能靠 pid 认领。 */
  private readonly handles = new Map<string, JobProcessHandle>();
  /** 本周期写过状态的 id：`prune` 的名单取自周期开头的快照，不带上这些就会把刚登记的任务连带状态删掉。 */
  private readonly touched = new Set<string>();
  /** 上次清理扫描的时间：节流用（见 `pruneRetired`）。 */
  private lastPruneAt = 0;

  constructor(options: JobWaiterOptions) {
    this.options = options;
    this.retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  /**
   * 清孤儿状态：只删「定义确实已经没有了」的 id。
   *
   * `jobs` 是**周期开头**的快照，而删的是磁盘上最新的状态——周期里另一个进程刚 `job.js add`
   * 并敲钟的任务，会被当成孤儿连 `signaled/exitCode` 一起抹掉，只能干等到期才叫一句
   * 「到点仍未回报」（复评 P1/P2 阻塞 1）。所以删之前重读一次名单，再并上本周期写过状态的 id。
   */
  /**
   * 吸收退出钩子留下的标记（`runtime/jobs/signals/<id>.json`）。
   * 钩子只新建文件、不读-改-写状态；判定和写盘都在这里、在锁内。`from` 不含终态，
   * 所以哪怕标记晚到一小时也拉不回已落定的任务。
   */
  private async absorbExitSignals(): Promise<void> {
    const dir = path.join(this.options.jobsDir, "signals");
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      if (!name.endsWith(".json")) {
        await unlink(file).catch(() => undefined);
        continue;
      }
      const id = name.slice(0, -".json".length);
      let note = "平台重启过，这条转后台的命令可能已被中断，先看日志再决定要不要重跑";
      try {
        const parsed = JSON.parse(await readFile(file, "utf8")) as { note?: unknown };
        if (typeof parsed.note === "string" && parsed.note.trim()) note = parsed.note;
      } catch {
        // 标记写成半份也照样合并（宁可多叫醒一次，不可永远不叫醒）。
      }
      await this.transitionStatus(id, {
        from: ["pending", "running", "firing"],
        to: "pending",
        patch: { signaled: true, done: true, detail: note },
      });
      await unlink(file).catch(() => undefined);
    }
  }

  private async pruneOrphans(jobs: readonly JobDefinition[]): Promise<void> {
    const touched = [...this.touched];
    this.touched.clear();
    const latest = await this.options.store.list();
    const keep = new Set<string>([...jobs.map((job) => job.id), ...latest.map((job) => job.id), ...touched]);
    // 名单算出来到真正读盘之间还有约 1ms：这期间刚登记并敲钟的条目在锁内按「已出结果 / 在跑 /
    // 正在叫醒」保护起来，别让它连结果一起被删（第六轮 P1 阻塞残留窗口）。
    await this.options.state.prune([...keep], isInFlightStatus);
  }

  /** 删一条任务的日志：`job.js remove` / `DELETE /api/jobs/<id>` 与保留期清理共用这一处。 */
  removeLog(id: string): void {
    removeJobLogs(this.options.jobsDir, id);
  }

  /**
   * 保留期清理：终态且超期的任务，定义 / 状态 / 日志一起删。
   *
   * 以前三份数据只增不减：单机跑两周就攒下 485 条定义（269KB）+ 485 条状态（192KB）+ 487 个日志，
   * 而 `reconcile` 每 5s 整份读+解析一遍（2026-11-07 review P2）。判据只认「终态 + 超期」，
   * 正在跑、结果还没送达的（`resultDelivered === false`）一律不碰。
   */
  private async pruneRetired(): Promise<void> {
    const retentionMs = this.options.retentionMs ?? DEFAULT_RETENTION_MS;
    if (retentionMs <= 0) return;
    const at = this.now().getTime();
    if (at - this.lastPruneAt < (this.options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS)) return;
    this.lastPruneAt = at;

    const jobs = await this.options.store.list();
    const keep = new Set(jobs.map((job) => job.id));
    // 孤儿日志与保留期无关：删任务时因 fd 未关而没删成的日志（Windows）要靠它兜底，
    // 所以放在「有东西要清」的早退之前。
    await this.sweepOrphanLogs(keep, at);
    const retired: JobDefinition[] = [];
    for (const job of jobs) {
      const status = await this.options.state.get(job.id);
      if (!isTerminalPhase(status.phase)) continue;
      // 结果还没送达的可能还会「迟到补说」一次，删掉就永远说不出口了。
      if (status.resultDelivered === false) continue;
      const settledAt = Date.parse(status.firedAt ?? job.expiresAt ?? job.createdAt);
      if (!Number.isFinite(settledAt) || at - settledAt < retentionMs) continue;
      retired.push(job);
    }
    if (retired.length === 0) return;

    for (const job of retired) {
      keep.delete(job.id);
      try {
        await this.options.store.remove(job.id);
      } catch {
        /* 另一个进程刚删过：它已经不在盘上了，继续清状态与日志 */
      }
      removeJobLogs(this.options.jobsDir, job.id);
    }
    // 这些 id 的状态也一起清掉（不能被「终态受保护」的谓词挡住，这正是要清的）。
    await this.options.state.prune([...keep]);
    console.warn(`[job] 清掉 ${retired.length} 条过期后台任务（保留期 ${Math.round(retentionMs / 86_400_000)} 天）`);
  }

  /** 定义早就没了、日志还躺在 `runtime/jobs/` 里的孤儿（删任务时被留下的），过一小时兜底清掉。 */
  private async sweepOrphanLogs(keep: ReadonlySet<string>, at: number): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.options.jobsDir);
    } catch {
      return;
    }
    for (const name of names) {
      const matched = /^(.+)\.log(?:\.1)?$/.exec(name);
      if (!matched) continue;
      const id = matched[1]!;
      if (keep.has(id)) continue;
      const file = path.join(this.options.jobsDir, name);
      try {
        const info = await stat(file);
        if (at - info.mtimeMs < ORPHAN_LOG_MIN_AGE_MS) continue;
        await unlink(file);
      } catch {
        /* 刚被别的进程删掉 / 正被写：下个周期再看 */
      }
    }
  }

  /** 所有状态写入都走这里：写盘一次、通知一次，调用方不必记得配哪条。 */
  /**
   * 带前置态的写入：判定在锁内做（`JobStateStore.transition`），不再靠调用方手里的快照。
   * 所有会「把状态拉回去」的地方（叫停后又被写回、终态被覆盖）都从这里走。
   */
  private async transitionStatus(id: string, change: JobStateTransition): Promise<JobStatus> {
    const next = await this.options.state.transition(id, change);
    this.touched.add(id);
    this.notifyChange();
    return next;
  }

  /**
   * 字段级合并写：读-改-写在 store 的锁内完成（`state.update`）。
   *
   * 所有「叫醒过程中」的写回都必须走这里：那几毫秒里 `finishJob` 可能刚写完
   * `signaled`/`exitCode`/`detail`，整份覆盖会把它抹掉，而这是结果唯一的送达机会。
   */
  private async patchStatus(
    id: string,
    patch: Partial<JobStatus> | ((previous: JobStatus) => Partial<JobStatus>),
  ): Promise<JobStatus> {
    const next = await this.options.state.update(id, patch);
    this.touched.add(id);
    this.notifyChange();
    return next;
  }

  /** 通知失败绝不影响任务本身：UI 更新慢一点不是错误，把对账打断才是。 */
  private notifyChange(): void {
    try {
      this.options.onChange?.();
    } catch {
      /* 忽略：订阅方自己的问题 */
    }
  }

  /** 启动：把上次进程遗留的 `firing` 归位，并清掉定义已删的状态。绝不抛。 */
  async start(): Promise<void> {
    const startedAt = this.now().getTime();
    try {
      const [jobs, state] = await Promise.all([this.options.store.list(), this.options.state.all()]);
      for (const job of jobs) {
        const status = state[job.id];
        if (status?.phase === "firing") {
          // 上次在「已落盘、还没叫醒」之间崩了。托管任务当成待重试（宁可再叫一次）；
          // attached 的命令却可能已经跟着平台一起被杀：按「不确宁」收敛成 `lost`，
          // 别写 `done`—— `done` + 到期提醒的 keepAlive 会让它每个周期重叫一次、永远不到头（复评 P0-2）。
          await this.patchStatus(job.id, (previous) =>
            job.attached
              ? {
                  phase: "pending",
                  signaled: true,
                  done: true,
                  expiresWarned: true,
                  nextAttemptAt: undefined,
                  // 已经打钩（命令真的结束了）就别把它说成「可能已被中断」：
                  // 状态里已有 `exitCode`/`detail`，照原话叫醒即可（复评 P3 低）。
                  reason: previous.signaled ? "hook" : "lost",
                  detail: previous.signaled
                    ? previous.detail ?? "任务已结束"
                    : "平台重启过，这条转后台的命令可能已被中断；先读日志确认，再决定要不要重跑（不要盲目重复执行）。",
                }
              : { ...previous, phase: "pending", done: true, nextAttemptAt: undefined },
          );
          continue;
        }
        // 退避窗口是给「本进程重试」用的：进程都重启了，那点等待不该继续生效，
        // 否则重启后还要再干等到退避到点（默认最长 30 分钟）才叫第一声。
        if (status?.nextAttemptAt) {
          await this.patchStatus(job.id, { nextAttemptAt: undefined });
        }
        // 转后台的 shell 命令只活在「登记它的那个平台进程」里：进程一重启，没有任何东西能替它敲钟
        // （`process.once("exit")` 对 kill -9 / OOM 不生效）。不在这里当场判定，会话要干等到
        // `expiresAt`（最长 30 分钟）才有第一次唤醒——评审 agent2 P0-2 / agent3 高。
        if (
          job.attached === true &&
          Date.parse(job.createdAt) < startedAt &&
          !status?.signaled &&
          !status?.done &&
          status?.phase !== "fired" &&
          status?.phase !== "failed" &&
          status?.phase !== "cancelled"
        ) {
          await this.patchStatus(job.id, {
            phase: "pending",
            signaled: true,
            done: true,
            // 这条路径的事实是「不确定还在不在跑」，不是「已经有结果了」。
            reason: "lost",
            nextAttemptAt: undefined,
            detail: "平台重启过，这条转后台的命令可能已被中断；先读日志确认，再决定要不要重跑（不要盲目重复执行）。",
          });        }
        // `running` 保持不动：托管进程可能还活着（detached），下一个对账周期去认领。
      }
      await this.pruneOrphans(jobs);
      // 启动时状态可能已被上一轮改写（`firing` → `pending`）：界面拿到的应该是归位后的样子。
      if (state && Object.keys(state).length) this.notifyChange();
    } catch (error) {
      console.warn(`[warn] 后台任务加载失败（等待器仍可用）：${message(error)}`);
    }
  }

  /** 一个对账周期：判定所有未完成的登记。返回本周期内被叫醒的条数。 */
  async reconcile(): Promise<number> {
    // 定时器可能在上一次还没跑完时再次触发；重叠只会重复判定同一批任务。
    if (this.running) return 0;
    this.running = true;
    let fired = 0;
    try {
      // 先吸收退出钩子的标记（钩子只新建文件，不碰共享状态）。
      // 必须在 try 里：它一抛异常，`running` 就会永远卡在 true，对账静默停摆到重启为止。
      await this.absorbExitSignals();
      const jobs = await this.options.store.list();
      for (const job of jobs) {
        if (!job.enabled) continue;
        const status = await this.options.state.get(job.id);
        if (status.phase === "fired" || status.phase === "cancelled" || status.phase === "failed") continue;
        if (status.nextAttemptAt && Date.parse(status.nextAttemptAt) > this.now().getTime()) continue;

        // 任务已自己敲过饱（`job.js complete`）：事件到了，立刻叫醒。
        if (status.signaled) {
          // 重启清扫写的是 `lost`（进程不在了，不确定它到底跑完了没）：按 `hook`（已结束）叫醒的
          // 话，同一句话里就会出现「已结束」与「可能已被中断」并存（复评 agent3 B2）。
          // 其余情况一律 `hook`——包括到期提醒之后才到的结果：`status.reason` 是上次提醒的理由，
          // 不是这一次的理由，照抄它会落回 `expires` 的「只提醒不终态」分支，结果又送不出去。
          const wakeReason: JobFireReason = status.reason === "lost" ? "lost" : "hook";
          if (await this.fire(job, wakeReason, status.detail ?? "任务已结束", status.exitCode)) fired += 1;
          // 投递抛错时 `fire` 返回 false：那是「没叫醒」，不该计进本周期送达数（复评 p1 口径纠正）。
          continue;
        }

        // 命令已经结束过、只是叫醒还没成功（会话忙在退避）：只重试叫醒，**绝不重跑命令**。
        if (status.done) {
          if (await this.fire(job, status.reason ?? "exit", status.detail ?? "任务已结束", status.exitCode)) fired += 1;
          continue;
        }

        // 托管命令：平台自己起、自己看退出；这里有 else 就不必走轮询判定。
        // `attached` 例外：命令已经在会话里跑着（`tool-background` 转后台），再 spawn 就是跑两遍。
        if (job.command && !job.attached) {
          if (await this.advanceManaged(job, status)) fired += 1;
          continue;
        }

        // attached（命令在会话里跑着）到期只是**提醒**，不是终态：落成 fired 之后
        // `signaledStatus` 会拒收，命令真跑完了结果也永远送不到（评审 agent3 阻塞 1）。
        // 已经提醒过一次就不再重复判到期——它自己敲钟时上面的 `signaled` 分支会叫醒。
        if (job.attached && status.expiresWarned) continue;

        const verdict = await this.evaluate(job);
        if (!verdict) continue;
        if (await this.fire(job, verdict.reason, verdict.detail)) fired += 1;
      }
      await this.pruneOrphans(jobs);
      // 保留期清理：终态任务过期后定义/状态/日志一起删（内部 10 分钟节流）。
      await this.pruneRetired();
    } catch (error) {
      console.warn(`[warn] 后台任务对账失败：${message(error)}`);
    } finally {
      this.running = false;
    }
    return fired;
  }

  /**
   * 推进一条托管命令。返回本周期是否已经把它叫醒了。
   *
   * 三种情形：
   * 1. 本进程正在盯 → 什么都不做，等 `exit` 事件（事件驱动，零轮询）。
   * 2. 状态是 `running` 但没有在盯（平台重启过）→ pid 还活着就认领，等它自己结束；
   *    pid 不在了说明进程已经结束、退出码再也拿不到 → 仍然叫醒，让 Agent 读日志判断。
   * 3. 还没起过 → 起进程，把 pid/日志路径落盘，然后挂 `exit` 事件。
   */
  private async advanceManaged(job: JobDefinition, status: JobStatus): Promise<boolean> {
    // 已经结束过（退避重试叫醒中）：这里绝不能重新 spawn。
    if (status.done) return false;
    // 已经在叫醒（`firing` 已落盘、正等 `startSystemTurn`）：同样是「判定已完成」，不能再起进程。
    // `fs.watch` 每 100ms 就会对账一次，不认这个中间态就会把同一条命令跑两遍（构建/部署跑两次）。
    if (status.phase === "firing" || this.firing.has(job.id)) return false;

    // 到期兜底排在最前：托管进程卡死时不能让它拖到天荒地老，叫醒前先把进程树收掉。
    if (Date.parse(job.expiresAt) <= this.now().getTime()) {
      this.stopProcess(job.id, status);
      await this.fire(job, "expires", `到点仍未结束，已尝试终止进程${status.logPath ? `；日志 ${status.logPath}` : ""}`);
      return true;
    }

    if (this.handles.has(job.id)) {
      // 运行中也要盯大小：上限只在 spawn 前看一次，对一次性任务等于没有（2026-11-07 review P2）。
      this.capLog(job, status);
      return false;
    }

    if (status.phase === "running") {
      if (status.pid && isProcessAlive(status.pid)) {
        this.capLog(job, status);
        return false;
      }
      await this.fire(
        job,
        "lost",
        `进程已不在（pid ${status.pid ?? "未知"}），退出码取不到了，请看日志判断${status.logPath ? `：${status.logPath}` : ""}`,
        undefined,
        readLogLastLine(status.logPath ?? this.logPathOf(job.id)),
      );
      return true;
    }

    let handle: JobProcessHandle;
    try {
      handle = startJobProcess(job, this.options.jobsDir);
    } catch (error) {
      await this.fire(job, "exit", `命令没能启动：${message(error)}`);
      return true;
    }
    this.handles.set(job.id, handle);
    // 字段合并：`status` 是 `reconcile` 开头读的快照，进程启动这几百毫秒里命令可能已经结束并上报，
    // 整份写回会把 `signaled`/`exitCode` 抹掉（复评 P3 中）。
    // 起进程这几百毫秒里用户可能已经叫停：把 `cancelled` 写回 `running` 会让它跑完又叫醒一次
    // （第七轮矩阵实测 45/200 复活）。
    await this.transitionStatus(job.id, {
      from: ["pending", "running"],
      to: "running",
      patch: {
        pid: handle.pid,
        startedAt: this.now().toISOString(),
        logPath: handle.logPath,
      },
    });

    void handle.exited.then(async (result) => {
      this.handles.delete(job.id);
      if (result.spawnError) {
        await this.fire(job, "exit", `命令没能启动：${result.spawnError}`);
        return;
      }
      const tail = handle.logPath ? `；日志 ${handle.logPath}` : "";
      if (result.signal) {
        await this.fire(job, "lost", `进程被信号 ${result.signal} 终止，退出码不可信${tail}`, undefined, readLogLastLine(handle.logPath));
        return;
      }
      // 失败末行：托管命令原来只给退出码，模型还得再花一次工具调用去 tail 日志（2026-11-07 review P2）。
      // 成功时不留（那只是噪音），只在失败/丢失时读一次。
      const failed = result.code !== undefined && result.code !== 0;
      await this.fire(
        job,
        "exit",
        `退出码 ${result.code ?? "未知"}${tail}`,
        result.code ?? undefined,
        failed ? readLogLastLine(handle.logPath) : undefined,
      );
    });
    return false;
  }

  private logPathOf(id: string): string {
    return path.join(this.options.jobsDir, `${id}.log`);
  }

  /** 运行中截断一张日志。失败只是少省一点磁盘，绝不能影响对账。 */
  private capLog(job: JobDefinition, status: JobStatus): void {
    capLogSize(status.logPath ?? this.logPathOf(job.id), this.options.logMaxBytes ?? JOB_LOG_MAX_BYTES);
  }

  /** 终止一条托管任务（无论是不是本进程起的）。 */
  private stopProcess(jobId: string, status: JobStatus): void {
    const handle = this.handles.get(jobId);
    if (handle) {
      this.handles.delete(jobId);
      handle.kill();
      return;
    }
    if (status.pid) killProcessTree(status.pid);
  }

  /** 条件判定。返回 null 表示还没到；否则给出原因与给人看的细节。 */
  private async evaluate(job: JobDefinition): Promise<{ reason: JobFireReason; detail: string } | null> {
    const wait = job.wait;
    const at = this.now().getTime();

    // `hook` 不参与轮询判定：它等的是任务自己打饱（见下面 signaled / complete），
    // 轮询永远不该替它宣布完成。
    if (wait.file) {
      try {
        await stat(wait.file);
        return { reason: "file", detail: `文件已出现：${wait.file}` };
      } catch {
        /* 还没出现：继续看别的条件 */
      }
    }

    if (wait.pid !== undefined && !isPidAlive(wait.pid)) {
      return { reason: "pid", detail: `进程 ${wait.pid} 已结束` };
    }

    if (wait.after) {
      const ms = parseDuration(wait.after);
      if (ms !== null && at >= Date.parse(job.createdAt) + ms) {
        return { reason: "after", detail: `${wait.after} 已到` };
      }
    }

    if (Date.parse(job.expiresAt) <= at) {
      return { reason: "expires", detail: `等待条件未满足（${describeWait(wait)}），到点提醒一次` };
    }

    return null;
  }

  /** 正在叫醒的任务：同一条任务被两个来源同时判定结束时（对账 + HTTP 打钩），只叫一次。 */
  private readonly firing = new Set<string>();

  /** 先落盘「正在叫醒」，再叫；失败按退避回退成待重试，用尽则判失败并留可见提醒。 */
  private async fire(job: JobDefinition, reason: JobFireReason, detail: string, exitCode?: number, lastOutput?: string): Promise<boolean> {
    // 会话与状态都是异步读的，两个来源可能同时走到这里，各写一条收件箱——同一件事会被说两遍。
    if (this.firing.has(job.id)) return false;
    this.firing.add(job.id);
    try {
      return await this.fireOnce(job, reason, detail, exitCode, lastOutput);
    } finally {
      this.firing.delete(job.id);
    }
  }

  private async fireOnce(job: JobDefinition, reason: JobFireReason, detail: string, exitCode?: number, lastOutput?: string): Promise<boolean> {
    const current = await this.options.state.get(job.id);
    // `running` 也允许：托管进程刚退出时状态还是 running。
    if (current.phase !== "pending" && current.phase !== "firing" && current.phase !== "running") return false;

    const attempts = (current.attempts ?? 0) + 1;
    // 失败末行随结果一起落盘：叫醒那一轮用它拼「失败末行：…」，模型不必再读日志。
    const extra: Partial<JobStatus> = {
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(lastOutput ? { lastOutput } : {}),
    };
    // 保留 pid / logPath：醒来那一轮要靠 logPath 去读日志。
    // 字段级合并 + 终态守卫：这几毫秒里命令可能刚结束（`finishJob` 落 `signaled`），也可能刚被叫停
    // （`cancel` 落 `cancelled`）。整份写回会把它们抹掉，而那是结果唯一的送达机会——
    // 抹掉之后用户点了叫停照样被叫醒、退出码也没了（复评 P2 阻塞 1、2）。
    const firing = await this.patchStatus(job.id, (previous) => {
      if (previous.phase === "fired" || previous.phase === "failed" || previous.phase === "cancelled") return {};
      return {
        phase: "firing",
        reason,
        // 结果已到就保留原话，别把「命令已结束（退出码 9）」改写成「到点提醒一次」。
        detail: previous.signaled ? previous.detail ?? detail : detail,
        attempts,
        ...extra,
      };
    });
    if (firing.phase === "fired" || firing.phase === "failed" || firing.phase === "cancelled") return false;

    // 静默任务：只落状态，不叫醒任何人（见 JobDefinition.silent）。
    if (job.silent) {
      // 判断也放进锁内：这几毫秒里用户可能刚点过「叫停」，那就不能再盖成 fired。
      await this.patchStatus(job.id, (previous) =>
        previous.phase === "firing"
          ? {
              phase: "fired",
              firedAt: this.now().toISOString(),
              reason,
              detail: previous.signaled ? previous.detail ?? detail : detail,
              attempts,
              ...extra,
            }
          : {},
      );
      return true;
    }

    // 用合并后的状态：`firing` 落盘那几毫秒里结果可能已到（`detail` 会是「命令已结束（退出码 7）」），
    // 还拿调用方传的「到点提醒一次」去叫醒，用户就会看到「已结束」和「到点提醒」并排（复评 P3 低）。
    const settled = await this.options.state.get(job.id);
    const settledDetail = settled.signaled ? settled.detail ?? detail : detail;
    const instruction = job.instruction?.trim() || defaultInstruction(job, reason, settledDetail, { lastOutput: settled.lastOutput, exitCode: settled.exitCode });
    // attached 任务的「到期」只是提醒，不是弃权：它的结束信号只可能来自登记它的那个进程
    // （`tool-background` 的 finishJob）。落成 fired 之后 `signaledStatus` 会拒收，
    // 命令真跑完了结果也永远送不到——评审 agent3 阻塞 1 / agent2 P0-1。
    const keepAlive = job.attached === true && reason === "expires";
    try {
      // 会话正忙时这里**不会**报错：`startSystemTurn` 会把这一轮排进会话的收件箱，等用户这一轮
      // 说完再自己开口。后台任务结束不该抢前台的话轮，也不该因为抢不到就判失败。
      // 空闲时也走同一条路（`deferIdle`）：用户可能就在输入框里打字，回车那一刻唯一的回合不该被
      // 一轮后台汇报抢走——他要说的那句话本来就能把这件事顺带带走。
      // 幂等键：一条任务的一次叫醒只开口一次。退避重试与重启后的「再叫一次」（`start` 把 `firing`
      // 归位成 `pending`）都会再走到这行，同一个键第二次进来会被认出来是同一件事（见 `deliveryKey`）。
      // 键里带 `reason`：同一条任务换了理由才叫醒（先 `hook` 后 `expires`）是两件事，不接。
      await this.options.sessions.startSystemTurn(job.sessionId, instruction, { notice: noticeFor(job, reason, settledDetail), deferIdle: true, deliveryKey: `job:${job.id}:${reason}` });
      // 字段级合并：`signaled`/`exitCode` 只增不减。投递期间到的结果若被这份写回抹掉，而
      // `expiresWarned` 已落盘，那条结果就永远送不到了（复评 P1-2：窗口 p99 0.76ms，但每条任务都有）。
      await this.patchStatus(job.id, (previous) => {
        if (previous.phase === "fired" || previous.phase === "failed" || previous.phase === "cancelled") return {};
        // 投递期间结果到了：落成 fired 之后 `reconcile` 会早退，那条结果就永远不会被说出口。
        // 留成 pending＋signaled，下个周期按 hook 补叫一次（复评 P1 高 / P2 阻塞 3）。
        // 判据是**时机**不是理由：`file/pid/after/exit/lost` 走同一段代码，同样有这个窗口
        // （第六轮 P1 阻塞：只绑 `expires` 时，file 路径的退出码与 note 一辈子说不出口）。
        const keep = keepAlive || (settled.signaled !== true && previous.signaled === true);
        return {
          phase: keep ? "pending" : "fired",
          ...(keep ? { expiresWarned: true, nextAttemptAt: undefined } : { firedAt: this.now().toISOString() }),
          reason,
          // 结果已到就保留它的事实描述，别把「命令已结束（退出码 0）」改写成「到点提醒一次」。
          detail: previous.signaled ? previous.detail ?? detail : detail,
          attempts,
          // 这一次是真把结果说出口了（`expires` 只是提醒，不算送达）：之后同一条结果再上报
          // 就不能被当成「迟到补说」重复叫醒（第十轮 P1 阻塞 2）。
          ...(keep || reason === "expires" ? {} : { resultDelivered: true }),
          ...extra,
        };
      });
      return true;
    } catch (error) {
      const reasonText = message(error);
      const delay = isRetryable(reasonText) ? this.retryDelays[attempts - 1] : undefined;
      if (delay !== undefined) {
        await this.patchStatus(job.id, (previous) => ({
          phase: "pending",
          // 已经判定结束了：退避期间只重试叫醒，不能重跑命令（见 JobStatus.done）。
          ...(previous.signaled ? {} : { done: true }),
          reason,
          detail: previous.signaled ? previous.detail ?? detail : detail,
          attempts,
          ...extra,
          lastError: reasonText,
          nextAttemptAt: new Date(this.now().getTime() + delay).toISOString(),
        }));
        return false;
      }
      // 会话已经不在了：这条结果无处可报，但必须留下原因，而不是只在日志里悄悄失败。
      const gone = /Session not found/i.test(reasonText);
      const why = gone ? `会话已不存在（${job.sessionId}），这条结果无处可报：${reasonText}` : reasonText;
      await this.patchStatus(job.id, { phase: "failed", done: true, reason, detail, attempts, ...extra, lastError: why });
      // 至少让用户在会话里看到「有这么个任务结束了但没汇报上」，而不是彻底沉默。
      await this.options.sessions
        .postNotice(job.sessionId, `${noticeFor(job, reason, detail)}，但没能自动汇报（${reasonText}）。`)
        .catch(() => undefined);
      return false;
    }
  }

  /**
   * 任务自己打饱（`POST /api/jobs/:id/complete`）：**事件驱动的主路径**。
   *
   * 不轮询、不猜：任务跑完那一刻自己把退出码送上来，平台当场把会话叫醒。
   * 幂等：已结束/已取消的登记直接返回当前状态，不重复唤醒。任务不存在返回 null（路由判 404）。
   */
  async complete(id: string, payload: { exitCode?: number; note?: string } = {}): Promise<JobStatus | null> {
    const job = await this.options.store.get(id);
    if (!job) return null;
    const current = await this.options.state.get(id);
    // attached 的结束信号只认登记它的那个进程（`finishJob`）：这条 id 在工具回执里明文给了模型，
    // 也落在 `jobs.json` 里——任何知道 id 的人都能「替命令宣布结束」就是语义混用（评审 agent3 #6）。
    if (job.attached) {
      console.warn(`[job] 拒绝为 attached 任务 ${id} 打钩：它的结束只由登记它的进程上报`);
      return current;
    }
    if (current.done) return current;
    // 到期提醒只是提醒、不是终态：提醒之后走 HTTP 打钩送来的结果必须还能收下来，
    // 否则这条结果与退出码被准入守卫静默丢掉（第六轮 P2 阻塞）。
    // 按「说出口了没有」判，不按理由：`expires`/`file`/`pid`/`lost` 一律允许补说一次。
    const afterExpiry = canReviveLate(current);
    if (current.phase !== "pending" && current.phase !== "firing" && !afterExpiry) return current;
    if (afterExpiry) {
      await this.transitionStatus(id, {
        from: ["fired"],
        to: "pending",
        patch: { reason: undefined, firedAt: undefined },
        reviveFromTerminal: true,
      });
    }

    // 先落盘再叫醒：投递正撞上 `fire` 的去重（`firing` 中）时，`fire` 会直接返回 false，
    // 结果连磁盘都没上，退出码与 note 就永久消失了（复评 P1/P2 阻塞 2）。
    // `signal` 只落「已打钩」，叫醒仍由下面这次 `fire` 完成，不会重复开口。
    await this.signal(id, payload);
    await this.fire(job, "hook", describeSignal(payload), payload.exitCode);
    return this.options.state.get(id);
  }

  /**
   * 只落「已打钩」标记，不直接唤醒（`job.js complete` 落盘的那条路）。
   *
   * 存在的理由：桌面版端口是随机的、服务也可能正在重启，打钩方没把握能把 HTTP 送到。
   * 标记落了盘，平台起来后的第一个对账周期就会把会话叫醒——**宁可晚 5 秒，不能丢**。
   */
  async signal(id: string, payload: { exitCode?: number; note?: string } = {}): Promise<JobStatus | null> {
    const job = await this.options.store.get(id);
    if (!job) return null;
    // attached 的结束信号只认登记它的那个进程：任何知道 id 的人都能「替它宣布结束」的话，
    // 回调就不可信了（同 `complete` 的守卫）。
    if (job.attached) {
      console.warn(`[job] 拒绝为 attached 任务 ${id} 打钩：它的结束只由登记它的进程上报`);
      return this.options.state.get(id);
    }
    let kept: JobStatus | null = null;
    const merged = await this.patchStatus(id, (previous) => {
      const next = signaledStatus(previous, payload);
      kept = next;
      // `signaledStatus` 用 `delete` 清退避窗口，但它是 patch：显式 `undefined` 才会真的删掉，
      // 否则结果还得再等最长 30 分钟的退避（复评 P2 中）。
      return next ? { ...next, nextAttemptAt: undefined } : {};
    });
    return kept ?? merged;
  }

  /** 合并视图（定义 + 状态），供 API/UI 列表用。 */
  async list(agent?: string): Promise<JobTask[]> {
    const [jobs, state] = await Promise.all([this.options.store.list(agent), this.options.state.all()]);
    // 附一份本地写法（`createdAtLocal` …）：`GET /api/jobs` 与 `job.js list` 是同一个出口，
    // Agent 读它、界面也读它。UTC 原值不进不动，只多几个字段（见 `engine/time/display.ts`）。
    return jobs.map((job) => withLocalTimes({ ...job, ...(state[job.id] ?? { phase: "pending" as const }) }, JOB_TIME_KEYS));
  }

  /** 取消一条登记（还没叫醒过才有效）。 */
  async cancel(id: string): Promise<JobStatus> {
    const job = await this.options.store.get(id);
    const status = await this.options.state.get(id);
    // attached 的进程不归平台所有（它在会话的工具调用里）：写 cancelled 只意味着「不再汇报」，
    // 命令照跑——那是撒谎。不改状态，让调用方（路由）对用户说实话（评审 agent3 #2）。
    if (job?.attached) {
      console.warn(`[job] 拒绝取消 attached 任务 ${id}：平台不拥有它的进程，取消只会停止汇报`);
      return status;
    }
    // 已经出结果的登记不能改写成「已取消」：那会把 `signaled`/`exitCode`/`firedAt` 抹掉，
    // 一条已经叫醒过的任务又变回「从没发生过」（复评 P3 中）。
    if (status.phase === "fired" || status.phase === "failed") return status;
    // 结果已经送到盘上、只是还没说出口（`pending + signaled`）：这时写「已取消」会让
    // 「点了叫停但结果在盘上」永远送达不了（第六轮 P1 中）。
    if (status.signaled === true) return status;
    // 取消托管任务必须真的把进程收掉，否则「取消了但还在跑」比不取消更糟。
    this.stopProcess(id, status);
    // `firedAt` 在这里是「落定的时间」：保留期清理按它算，没有它就只能拿早已过去的
    // `expiresAt` 兜底，刚叫停的任务会被当成超期条目立刻清掉。
    return this.patchStatus(id, (previous) =>
      previous.phase === "fired" || previous.phase === "failed"
        ? {}
        : { phase: "cancelled", reason: "cancel", firedAt: this.now().toISOString() },
    );
  }
}

/**
 * 后台任务结果只有一种文本：一行事实。
 *
 * 2026-11-07 用户第三次要求「更简单」后的定稿。此前给的是「怎么说话」的指令（只汇报结论、不许调工具、
 * 只回已结清、接着上一条说）——它们和正在干的事互相打架：同一句插进正在跑的回合，就成了「丢下手上的
 * 活、当场收尾」（实盘：三条长回合在插话后 4～21 秒内停住）。现在只给事实：忙就插进当前回合，闲就叫醒
 * 它说一句，两条路径同一份文本，没有需要过滤或剔除的句子。
 */
export function reportLine(
  job: JobDefinition,
  reason: JobFireReason,
  detail: string,
  extra: { lastOutput?: string; exitCode?: number } = {},
): string {
  const failed = extra.exitCode !== undefined && extra.exitCode !== 0;
  const fact =
    reason === "expires"
      ? `${job.title}：到点还没回来（${detail}）`
      : reason === "lost"
        ? `${job.title}：进程没了，退出码没拿到（${detail}）`
        : `${job.title}：结束（${detail}）`;
  // 失败时带上日志末行：有它，不读日志也能说清哪儿出错。
  const tail = extra.lastOutput && (failed || reason === "lost") ? `\n失败末行：${extra.lastOutput}` : "";
  return `【后台任务】${fact}${tail}；别重跑`;
}

/** 旧名字（job.js 与 waiter 的调用点还用它）：就是 `reportLine`。 */
export const defaultInstruction = reportLine;

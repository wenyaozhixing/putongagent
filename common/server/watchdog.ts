/**
 * 看门狗：平台进程**意外退出**时把它拉起来。
 *
 * 真事 2026-10-14：平台被外部 systemd cgroup 连坐杀掉，因为没有兜底，下线了 10 分 43 秒，
 * 直到有人手动起。本模块给两种运行形态补上兜底：
 *   - CLI / 发行版（`common/scripts/server.mjs`）：`start` 起一个**监督进程**，它再起平台，
 *     平台一死就按退避重启；`stop` 停监督进程，它转停平台、且**不会**再拉起。
 *   - Windows / macOS 桌面壳（`common/desktop/lite/launcher.js`、`common/desktop/lite-macos/main.swift`）：
 *     启动器本来就是 sidecar 的监督者（指数退避重启 + 起来后重载页面），这部分**不在本模块**里，
 *     列在这里是为了说明"为什么后端自己不用管进程级拉活"。
 *
 * 只做一件事：进程级拉活。**不**做单轮恢复（那是 `session/service.ts` 的 `recoverStaleExecutions`
 * 与回合级 WAL 的事），也**不**保"被杀前没落盘的内容"。
 *
 * 平台判断走 `platforms/index.js`，本文件不出现 OS 分支（见 platform-boundary 测试）。
 */

/** 第 `attempt` 次失败后的重启延迟（毫秒）：1s、2s、4s…封顶 `maxMs`。 */
export function backoffDelay(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  const n = Math.max(1, attempt);
  return Math.min(baseMs * 2 ** (n - 1), maxMs);
}

/**
 * 「请把我重新拉起来」的退出码（重启端点走这条）。
 *
 * 为什么需要它：退出码 0 是**正常停止**的意思。以前看门狗对 0 和非 0 一视同仁地拉起，于是
 * 一次只打到平台本体的 `stop`（pid 文件失效时就是这种）会被看门狗悄悄撤销 —— 2026-11-01 实测
 * api.log.1 里 61 次 `exited (code 0, signal null); restarting in …`，人以为停了，其实一直在起来。
 * 现在：0 = 停，{@link RELAUNCH_EXIT_CODE} = 要重启，其余 = 崩了（退避重启）。
 */
export const RELAUNCH_EXIT_CODE = 75;

export interface WatchdogPolicyOptions {
  /** 首次退避，默认 1000ms。 */
  baseMs?: number;
  /** 退避上限，默认 30000ms。 */
  maxMs?: number;
  /** 连续存活超过这么久，就把失败计数归零，默认 60000ms。 */
  stableMs?: number;
  /**
   * 连续失败到这个数就停止拉活，交给上层（systemd）接手，默认 10。
   *
   * 没有上限的拉活是「静默重启风暴」：看门狗每分钟拉起一次，systemd 的 `NRestarts` 一直是 0、
   * journal 里一行没有，`systemctl status` 显示 active —— 外面看是健康的，实际平台在反复死。
   * 有上限之后：看门狗放手 → 进程退出（非 0）→ systemd 的 Restart= 记账，次数用尽后单元进入
   * failed，`systemctl status` 里能看见原因。
   */
  maxAttempts?: number;
}

/**
 * 退避策略：连续失败指数递增，**稳定运行一段时间后归零**。
 *
 * 归零这一步是关键——只在"刚起来就死"时累计，平台正常跑了几分钟再偶发崩一次，从 1s 重新来，
 * 不会因为历史失败次数把重启拖到 30s。避免"起来就死"变成重启风暴，同时不做"永久放弃"：
 * 平台是本地长驻服务，卡死的旧实例比多试几次更糟。
 */
export class WatchdogPolicy {
  private failures = 0;
  private stableTimer: NodeJS.Timeout | undefined;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly stableMs: number;
  private readonly maxAttempts: number;

  constructor(options: WatchdogPolicyOptions = {}) {
    this.baseMs = options.baseMs ?? 1000;
    this.maxMs = options.maxMs ?? 30_000;
    this.stableMs = options.stableMs ?? 60_000;
    this.maxAttempts = options.maxAttempts ?? 10;
  }

  /**
   * 被监督的进程退出了：取消稳定计时、累计一次失败，返回下次重启前该等多久。
   * 连续失败次数已超过上限时返回 `undefined`——意思是「别拉了，交给上层」。
   */
  onExit(): number | undefined {
    this.clearStableTimer();
    this.failures += 1;
    if (this.failures > this.maxAttempts) return undefined;
    return backoffDelay(this.failures, this.baseMs, this.maxMs);
  }

  /** 被监督的进程（重新）起来了：`stableMs` 内不再退出就把失败计数归零。 */
  onStarted(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = undefined;
      this.failures = 0;
    }, this.stableMs);
    this.stableTimer.unref?.();
  }

  /** 累计的连续失败次数（用于日志）。 */
  get attempts(): number {
    return this.failures;
  }

  dispose(): void {
    this.clearStableTimer();
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = undefined;
    }
  }
}

/**
 * 卡死判定：「进程还活着，但 HTTP 已不应答」。
 *
 * 进程级监督只看得到退出，看不到「事件循环被同步阻塞/死锁」——2026-10-25 撞过：进程在、端口不听、
 * 日志空白，没人重启它，直到有人手动发现。这里只做计数判断（不碰进程、不开定时器），便于单测。
 */
export class HangDetector {
  private failures = 0;
  private readonly threshold: number;

  constructor(threshold = 3) {
    this.threshold = Math.max(1, threshold);
  }

  /** 喂一次探测结果；返回 true 表示连续失败已达阈值（该判定卡死）。 */
  observe(ok: boolean): boolean {
    if (ok) {
      this.failures = 0;
      return false;
    }
    this.failures += 1;
    return this.failures >= this.threshold;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }
}

/** 被监督进程的最小句柄——只暴露监督需要的三件事，便于测试注入假实现。 */
export interface SupervisedChild {
  readonly pid: number | undefined;
  kill(signal: NodeJS.Signals): void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export interface SupervisorOptions {
  /** 起一个被监督进程。每次（重）启动都会调用。 */
  spawn: () => SupervisedChild;
  /** 因 `stop()` 而停下的子进程彻底退出后调用——调用方通常在这里结束自己。 */
  onStopped?: () => void;
  /** 连续失败超过策略上限：调用方应当放手（通常非 0 退出，把重启交给 systemd 记账）。 */
  onGiveUp?: (attempts: number) => void;
  log?: (message: string) => void;
  policy?: WatchdogPolicy;
}

/**
 * 进程监督器：起子进程，死了就按策略重启；`stop()` 之后不再重启。
 *
 * 与"停止"的约定：`stop()` 先把 `stopping` 置位**再**杀子进程，所以子进程退出触发的 `onExit`
 * 不会安排重启。调用方负责把 SIGTERM/SIGINT 接到 `stop()` 上（见 `server.mjs supervise`）。
 */
export class Supervisor {
  private child: SupervisedChild | undefined;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | undefined;
  private readonly policy: WatchdogPolicy;

  constructor(private readonly options: SupervisorOptions) {
    this.policy = options.policy ?? new WatchdogPolicy();
  }

  start(): void {
    if (this.stopping) return;
    this.spawnOnce();
  }

  /** 停止监督：不再重启，杀掉当前子进程。`onStopped` 会在它退出后回调。 */
  stop(signal: NodeJS.Signals = "SIGTERM"): void {
    if (this.stopping) return;
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    if (this.child) this.child.kill(signal);
    else this.options.onStopped?.(); // 两次重启之间被叫停：没有子进程可等
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  /**
   * 强制重启当前子进程（「活着但不应答」时用）。用 SIGKILL 是故意的：它要让退出看起来像崩溃，
   * 走正常退避重启；发 SIGTERM 会被平台当成优雅停机（退出码 0），反而会被认成「主动停止」而不重起。
   */
  forceRestart(reason: string): void {
    if (this.stopping || !this.child) return;
    this.log(`force restart: ${reason}`);
    this.child.kill("SIGKILL");
  }

  private spawnOnce(): void {
    const child = this.options.spawn();
    this.child = child;
    this.policy.onStarted();
    this.log(`started (pid ${child.pid ?? "?"})`);
    child.onExit((code, signal) => {
      if (this.child === child) this.child = undefined;
      if (this.stopping) {
        this.options.onStopped?.();
        return;
      }
      // 退出码 0 且没有信号 = 它自己决定停下（不是崩了）。这时把它拉起来等于**撤销「停」这个决定**：
      // 一次只打到平台本体（没打到看门狗）的 `stop` 会被无声无息地推翻，人看到的是「怎么不停重启」。
      if (code === RELAUNCH_EXIT_CODE && signal === null) {
        this.log("relaunch requested");
        this.scheduleRestart(0);
        return;
      }
      if (code === 0 && signal === null) {
        this.log("exited cleanly (code 0) — 认作主动停止，不再拉起");
        this.options.onStopped?.();
        return;
      }
      const delay = this.policy.onExit();
      if (delay === undefined) {
        this.log(`exited (code ${code}, signal ${signal}); 连续失败 ${this.policy.attempts} 次，停止拉活（交给上层）`);
        this.options.onGiveUp?.(this.policy.attempts);
        return;
      }
      this.log(`exited (code ${code}, signal ${signal}); restarting in ${delay}ms (attempt ${this.policy.attempts})`);
      this.scheduleRestart(delay);
    });
  }

  private scheduleRestart(delay: number): void {
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.stopping) this.spawnOnce();
    }, delay);
    // **不** unref：子进程退出后，这个待重启的定时器就是看门狗唯一的存活理由。unref 掉的话
    // 事件循环会在退避窗口里空掉、看门狗自己退出——真事 2026-10-14：kill -9 平台后日志写了
    // "restarting in 1000ms"，进程随即消失，平台再没人拉起。
  }

  private log(message: string): void {
    this.options.log?.(`[watchdog] ${message}`);
  }
}

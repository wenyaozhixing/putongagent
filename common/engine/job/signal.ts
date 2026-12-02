import { canReviveLate, isTerminalPhase } from "./types.js";
import type { JobStatus } from "./types.js";

/**
 * `describeSignal` / `signaledStatus`：**纯函数**，不碰盘、不碰会话。
 *
 * 单独一个文件是为了给 `job.js complete` 用：CLI 是另一个进程，而 `waiter.ts` 的类型面拖着
 * `SessionService`——为一个「把 signaled 标记落盘」的小函数把整个会话层拉进 CLI 进程不值得，
 * 也正是这条缺口让 `complete` 子命令长期只存在于注释里（2026-11-07 review P2）。
 */

/** 默认的唤醒指令（`hook`/`file`/`pid`/`after`/`expires` 共用一套）。 */
export function describeSignal(payload: { exitCode?: number; note?: string } = {}): string {
  return [
    payload.exitCode === undefined ? "任务已结束" : `任务已结束（退出码 ${payload.exitCode}）`,
    payload.note?.trim(),
  ]
    .filter(Boolean)
    .join("；");
}

/**
 * 「已打钩」的状态。已结束/已取消的登记返回 null（幂等：同一个 id 打两次钩不会叫醒两次）。
 * 抽出来是因为 CLI 进程里没有 `JobWaiter`（它需要 SessionService），只能自己拼这份状态。
 */
export function signaledStatus(
  current: JobStatus,
  payload: { exitCode?: number; note?: string; lastOutput?: string } = {},
): JobStatus | null {
  // 「已经提醒过」不是终点：`file/pid/after/lost` 的判定之后命令才结束时，结果同样要送达。
  // 原来只放行 `reason === "expires"`，于是 file/pid 判定之后的退出码与 note 静默消失
  // （第七轮 P1 阻塞 2）。判据按**是否已说出口**，不按理由；`lateDelivered` 保证只补一次。
  const lateAfterFire = canReviveLate(current);
  if (!lateAfterFire && isTerminalPhase(current.phase)) return null;
  const next: JobStatus = {
    ...current,
    phase: "pending",
    signaled: true,
    resultDelivered: true,
    detail: describeSignal(payload),
    ...(payload.exitCode === undefined ? {} : { exitCode: payload.exitCode }),
    ...(payload.lastOutput ? { lastOutput: payload.lastOutput } : {}),
  };
  // 打钩意味着「立刻该叫醒」，退避窗口不再适用。
  delete next.nextAttemptAt;
  return next;
}

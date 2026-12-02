/**
 * 平台的连接状态。
 *
 * 「发布到 dev」会停掉并重启**正在给这个页面提供服务的那个进程**，所以页面必然会短暂断连。
 * 这一层把这件事从"一堆错误弹窗"变成一个可订阅的状态：离线时界面显示一条"正在重连"，
 * 恢复后自动把界面带回正轨（补数据、必要时换到新构建）。
 *
 * 这里只放纯逻辑（状态迁移、构建号比对），不碰 DOM —— 可以直接测。
 */
import { currentLocale, translate } from "./i18n/index.js";

/**
 * fetch 层面的失败（连接被拒 / 超时），与 HTTP 非 2xx 区分开：
 * 前者意味着"平台在重启"，不是业务错误，不该弹错误横幅。
 */
export class NetworkError extends Error {
  /**
   * 底层原因（`TimeoutError` / `AbortError` / `TypeError` 及其原文）。
   *
   * 这句话只给排障用，不进界面：对用户而言「连不上」和「等太久」是同一件事。但少了它，
   * 2026-11-06 那次「创建成功却报断连」只能靠猜——当时是超时还是连接被断开，日志里查不出来。
   */
  readonly detail?: string;
  constructor(message = translate(currentLocale(), "connection.unreachable"), detail?: string) {
    super(message);
    this.name = "NetworkError";
    this.detail = detail;
  }
}

export function isNetworkError(error: unknown): boolean {
  return error instanceof NetworkError;
}

export interface ConnectionStatus {
  online: boolean;
  /**
   * 这一次离线是不是**平台自己宣布的**「我在重启」（收到 `/api/events` 的 `restarting` 帧）。
   *
   * 有它才能把「正在重启」和「已经死了」分开：前者是预期内的几秒，后者才需要用户动手。
   */
  restarting: boolean;
  /** 最近一次成功探活看到的构建号；用来判断"平台是不是换了一版"。 */
  buildId: string | null;
  /** 离线→在线的次数。界面靠它决定"重连后要不要补一次数据"。 */
  reconnects: number;
}

let status: ConnectionStatus = { online: true, restarting: false, buildId: null, reconnects: 0 };
const listeners = new Set<(status: ConnectionStatus) => void>();

export function connectionStatus(): ConnectionStatus {
  return status;
}

export function subscribeConnection(listener: (status: ConnectionStatus) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(next: ConnectionStatus): void {
  status = next;
  for (const listener of [...listeners]) listener(status);
}

/** 一次成功（或探活成功）之后调用。带上构建号时一并更新，`reconnects` 只在离线→在线时加。 */
export function markOnline(buildId?: string | null): void {
  const wasOffline = !status.online;
  const nextBuildId = buildId ?? status.buildId;
  if (!wasOffline && nextBuildId === status.buildId) return;
  publish({ online: true, restarting: false, buildId: nextBuildId, reconnects: status.reconnects + (wasOffline ? 1 : 0) });
}

/** 请求在超时 + 重试后仍然失败时调用。 */
export function markOffline(): void {
  if (!status.online && !status.restarting) return;
  publish({ ...status, online: false, restarting: false });
}

/**
 * 平台主动发来「我要重启了」（服务端写 SSE `restarting` 帧后退出）。
 *
 * 这不是故障：重启窗口通常几秒，界面该说「正在重启」而不是「已断开」——后者听起来像平台死了，
 * 用户的反应是去重装或重启电脑（2026-11-06 反馈原话就是这个）。真正的「连不上」仍走 markOffline。
 */
export function markRestarting(): void {
  if (!status.online && status.restarting) return;
  publish({ ...status, online: false, restarting: true });
}

/**
 * 构建号变了才需要刷新页面。首次（还没有基线）不算变化 —— 否则刚打开就白刷一次。
 */
export function shouldReloadForBuild(previous: string | null, current: string | null): boolean {
  return current !== null && previous !== null && current !== previous;
}

/**
 * 服务端在启动时恢复“被重启打断”的在途轮次，写进 `session.lastError` 的原文
 * （见 common/engine/session/service.ts 的 `recoverStaleExecutions`）。
 *
 * 平台主动重启（发布到 dev）必然打断正在跑的那一轮，这是重启的预期副作用，不是“执行失败”。
 * 界面据此显示中性提示，而不是红色错误，避免用户误以为任务真的失败了。
 * 服务端若改动该文案，这里失配时只是退回红色错误展示，不会更糟。
 */
export const SERVER_RESTART_INTERRUPTION = "Execution interrupted by server restart";

export function isServerRestartInterruption(message: string | null | undefined): boolean {
  return typeof message === "string" && message.trim() === SERVER_RESTART_INTERRUPTION;
}

/**
 * 用户自己按了「停止」时，服务端把 `executionStatus` 置为 `cancelled`，并在 `lastError` 里留下这两句
 * 内部文案之一（见 common/engine/session/service.ts 的 `abort` 与 `cancelled` 分支）。
 * 主动停止不是执行失败：界面不该用红字把 Runtime 名、模型名和这句英文一起摆出来。
 */
/**
 * 用户停下来的是**平台自己起的自动汇报**（后台任务结果回执），不是他自己发的那一轮。
 *
 * 两句提示不能混：停自己那一轮可以说「直接重新发送即可继续」，停自动汇报的人压根没发过东西。
 */
export const SYSTEM_REPORT_CANCELLATION = "System report cancelled by user";

export const USER_CANCELLATION_MESSAGES = ["Execution cancelled by user", "Execution cancelled", SYSTEM_REPORT_CANCELLATION];

export function isUserCancellation(message: string | null | undefined): boolean {
  return typeof message === "string" && USER_CANCELLATION_MESSAGES.includes(message.trim());
}

export function isSystemReportCancellation(message: string | null | undefined): boolean {
  return typeof message === "string" && message.trim() === SYSTEM_REPORT_CANCELLATION;
}

/**
 * 这一句是**服务端产出**的中文原文标记，用来认出「汇报没送达」那条消息，不是界面文案：
 * 它必须与服务端写入的字符串逐字一致，所以不翻译（全仓唯一一处有意保留的中文匹配串）。
 *
 * 平台放弃了自动汇报（重试用尽，见服务端 `abandonReport`）。
 *
 * 这不是执行失败：模型/运行时都没错，只是那批后台结果始终没能自动说出来。界面不该把它画成红色
 * 「执行失败 + 运行时/模型」，而要一条中性的「后台汇报未送达」。
 */
export const REPORT_ABANDONED_MARKER = "件事没能说出口";

export function isReportAbandonment(message: string | null | undefined): boolean {
  return typeof message === "string" && message.includes(REPORT_ABANDONED_MARKER);
}

/**
 * 事实 → 一行字。
 *
 * 引擎只给状态码与数字（`derive.ts` 的纪律），这层负责翻译成人话、决定颜色。
 * 这里不许自己编状态——`status` 不认识就回落，不从别的字段「推断」一个更顺眼的说法。
 *
 * 2026-11-02 用户要求：状态要有一眼能认的标识（完成/运行中/失败）、要显示耗时、
 * 要按一下就能进那个 agent 的对话。所以这里的输出是三个零件：徽标、耗时、跳转。
 */

import { currentLocale, translate } from "../i18n/index.js";
import type { MsgKey } from "../i18n/dict.zh.js";
import type { PeerBatchView, PeerRowView } from "./types.js";

function t(key: MsgKey, vars?: Record<string, string | number>): string {
  return translate(currentLocale(), key, vars);
}

/** 徽标的语气：`run` 在跑、`ok` 成了、`bad` 没成、`idle` 还没轮到或已停。 */
export type BadgeTone = "run" | "ok" | "bad" | "idle";

export interface StatusBadge {
  label: string;
  tone: BadgeTone;
}

export function statusBadge(row: PeerRowView): StatusBadge {
  switch (row.status) {
    case "running":
      return { label: t("peer.status.running"), tone: "run" };
    case "done":
      return { label: t("peer.status.done"), tone: "ok" };
    case "review":
      return { label: t("peer.status.review"), tone: "ok" };
    case "queued":
      return { label: t("peer.status.queued"), tone: "idle" };
    case "pending":
      return { label: t("peer.status.pending"), tone: "idle" };
    case "cancelled":
      return { label: t("peer.status.cancelled"), tone: "idle" };
    case "rejected":
      return { label: t("peer.status.rejected"), tone: "bad" };
    case "failed":
      return {
        label: typeof row.exitCode === "number" ? t("peer.status.failedCode", { code: row.exitCode }) : t("peer.status.failed"),
        tone: "bad",
      };
    case "expired":
      return { label: t("peer.status.expired"), tone: "bad" };
    case "noOutput":
      return { label: t("peer.status.noOutput"), tone: "bad" };
    case "stuck":
      return { label: t("peer.status.stuck"), tone: "bad" };
    case "sessionGone":
      return { label: t("peer.status.sessionGone"), tone: "bad" };
    case "stale":
      return { label: t("peer.status.stale"), tone: "bad" };
    default:
      return { label: t("peer.status.pending"), tone: "idle" };
  }
}

/**
 * 耗时：只把毫秒数说成人话。没有数字就不说（`null`），不显示 0 秒、不猜。
 * 秒级取整向上，免得刚开跑就写「0 秒」。
 */
export function durationText(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return t("peer.duration.sec", { n: totalSec });
  const minutes = Math.floor(totalSec / 60);
  const restSec = totalSec % 60;
  if (minutes < 60) return restSec ? t("peer.duration.minSec", { m: minutes, r: restSec }) : t("peer.duration.min", { m: minutes });
  return t("peer.duration.hour", { h: Math.floor(minutes / 60), m: minutes % 60 });
}

// `\w` 不含中文，中文目录名会让长路径整段留下来（2026-11-06 补测发现），所以按 Unicode 字母/数字收。
const LONG_PATH = /(?:\/[\p{L}\p{N}._\-]*)+\/([\p{L}\p{N}._\-]+)/gu;

/**
 * 任务描述压成一句：题面里的长绝对路径只留文件名。
 * 用户要「简明扼要」（2026-11-02），而题面是为了让人看懂，不是为了给人一条能复制的路径。
 */
export function conciseTitle(title: string): string {
  return title.replace(LONG_PATH, (match, name: string) => (match.split("/").filter(Boolean).length >= 3 ? `…/${name}` : match));
}

/**
 * 收起行后缀：现在在跑的那一步。没有在跑的就什么都不加——
 * 「正在准备」「编排中」这类话在事实里没有依据，写了就是编。
 *
 * 两个以上同时在跑时只说人话「2 步同时进行」，不堆名字（一行如果塞满 agent 名字，
 * 收起行就失去「一眼」的意义）。
 */
export function runningLine(batch: PeerBatchView): string | null {
  const running = batch.rows.filter((row) => row.status === "running");
  if (!running.length) return null;
  if (running.length > 1) return t("peer.summary.runningMany", { n: running.length });
  const row = running[0]!;
  const duration = durationText(row.elapsedMs);
  return duration
    ? t("peer.summary.running", { agent: row.agent, duration })
    : t("peer.summary.runningNoTime", { agent: row.agent });
}

/** 收起行的一句话：做完几步；有没成的就再报个数；最后接一句现在在干什么。数字都来自事实。 */
export function summaryLine(batch: PeerBatchView): string {
  const progress = t("peer.summary.progress", { done: batch.doneCount, total: batch.total });
  const withFailed = batch.failedCount > 0 ? t("peer.summary.failed", { progress, n: batch.failedCount }) : progress;
  const running = runningLine(batch);
  return running ? `${withFailed} · ${running}` : withFailed;
}

/**
 * 收起行整句：进度 +（这批活的）任务简介。
 *
 * 只有「0/2 步完成 · 2 步同时进行」时，人在协作窗口看不出这批活是干什么的
 * （2026-11-06 用户按截图要求「后面加任务简介」）。简介取自批次标题——那是派活时
 * 人自己写的目标，不是界面猜的。
 *
 * 顺序是进度在前、简介在后：一行放不下时被省略号吃掉的必须是简介，不能是进度。
 */
export function stripLine(batch: PeerBatchView): string {
  const progress = summaryLine(batch);
  const brief = conciseTitle(batch.title).trim();
  return brief ? `${progress} · ${brief}` : progress;
}

/**
 * 这批活算不算「完了」：每条都到了终态，且没有一条还在等人拍板。
 *
 * 2026-11-07 用户要求：活干完了，面板上的「关闭」就该把整条横条一起收掉，别一直挂着。
 * `review`（待验收）不算完——那时关上就把「接受/打回」两颗按钮一起藏了，人反而没法处置。
 */
export function isBatchFinished(batch: PeerBatchView): boolean {
  return batch.rows.length > 0 && batch.rows.every((row) => !["running", "queued", "pending", "review"].includes(row.status));
}

/**
 * 这条横条该不该画。
 *
 * 关掉过的那批通常不画（记忆在服务端），但**只要它还有没落的步骤就照画**：服务端靠 `dispatch` /
 * `addTask` 清标记，万一哪条路径漏了，新活被藏住比多挂一条横条糟得多（2026-11-07 复查）。
 * `closing` 是刚点了「关闭」、服务端还没回话的那一批：先乐观收起。
 */
export function shouldShowBatch(batch: PeerBatchView, closing: string | null = null): boolean {
  if (batch.id === closing) return false;
  return !(batch.dismissed && isBatchFinished(batch));
}

/**
 * 排队中在等哪一步。以前 `blockedBy` 引擎给了、界面从来不画，于是第 4、5 步只能看到「排队中」，
 * 看不出卡在哪（评审 05 阻断 1）。没有上游可写时不说。
 */
export function waitingLine(row: PeerRowView): string | null {
  return row.blockedBy ? t("peer.task.waiting", { title: conciseTitle(row.blockedBy.title) }) : null;
}

/** 一行下面的小字：等待原因 / 第几次派活 / 失败与返工原因，三选一且不堆废话。 */
export function noteLine(row: PeerRowView): string | null {
  const detail = row.failureDetail ?? row.rejectNote ?? null;
  if (detail) return detail;
  const waiting = waitingLine(row);
  if (waiting) return row.attempts > 1 ? `${waiting} · ${t("peer.task.attempts", { n: row.attempts })}` : waiting;
  if (row.attempts > 1) return t("peer.task.attempts", { n: row.attempts });
  return null;
}

/** 产物的可见描述：只说事实（文件名/自动登记/校验不过），不假装预览过。 */
export function artifactLine(row: PeerRowView): string | null {
  const artifact = row.artifact;
  if (!artifact) return null;
  if (!artifact.verified) return t("peer.artifact.unverified");
  if (artifact.auto) return t("peer.artifact.auto");
  if (artifact.kind === "file" && artifact.path) return artifact.path.split("/").pop() ?? artifact.path;
  if (artifact.kind === "link" && artifact.url) return artifact.url;
  return t("peer.artifact.text");
}

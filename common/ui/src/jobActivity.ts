/**
 * 「后台有几条任务在跑」的显示模型，纯逻辑、不碰 React（可单测）。
 *
 * 为什么要它：Agent 登记的后台任务跟用户有关系，但用户不该看见 job id。界面要说的话只有一句
 * ——侧栏「对话」旁边一个数字，悬停才看标题与状态。
 *
 * 口径（与服务端 `JobStatus.phase` 对齐，见 common/engine/job/types.ts）：
 * - `running` / `firing` → 还没结束（托管进程活着，或已经判定结束、正在叫醒会话）；
 * - `pending` → 还没结束（还没起、或条件没满足；退避重试中也算）；
 * - `fired` / `cancelled` / `failed` → 终态，**不计数**（否则角标永远不归零）。
 */

import { currentLocale, translate } from "./i18n/index.js";

/** 只取界面用得到的字段：接口给的是 definition + status 合并视图。 */
export interface JobTaskView {
  id: string;
  title: string;
  /** 发起这条任务的会话——任务跑完的回执回的就是它（见 `jobsForSession`）。 */
  sessionId?: string;
  phase?: string;
  startedAt?: string;
  createdAt?: string;
  done?: boolean;
  exitCode?: number;
  detail?: string;
  /** 关掉的任务不会被对账，永远不会结束；不计入角标。 */
  enabled?: boolean;
  /** 托管命令。有它才是「平台在跑一条命令」（见 `isWatching`）。 */
  command?: { run: string };
  /** 子代理登记的任务（另一个会话在干）：界面标成「子代理」，其余口径与普通后台任务一致。 */
  subagent?: boolean;
  /** 命令已经在会话里跑着、平台只是等它结束（`tool-background` 转后台）：**算「在跑」**。 */
  attached?: boolean;
  /** 等待条件。只有条件、没有命令的任务是「在等」，不是「在跑」。 */
  wait?: { hook?: boolean; file?: string; pid?: number; after?: string };
  /**
   * 派活批次（`engine/peer`）的标记。
   * 这类任务有自己的面板（「协作 N 步」），同一批活不在这里数第二遍——
   * 否则输入框上方会同时出现「协作 0/1 步做完」和「后台 1 条任务在跑」，说的是同一件事。
   */
  batchId?: string;
}

/** 展开清单里的一行：**只给用户看的东西**（没有 job id、没有日志路径）。 */
export interface JobRowView {
  id: string;
  title: string;
  /** 服务端 `JobStatus.phase` 原样带过来；怎么翻译成「进行中/排队中」由界面决定。 */
  phase: string;
  /** 这一条是子代理还是普通后台任务（另一个会话在干 vs 一条命令在跑）。 */
  subagent?: boolean;
  /** 已经跑了多久（`startedAt` 优先，退回 `createdAt`）；算不出来就不显示。 */
  elapsedMs?: number;
}

export interface JobCounts {
  /** 还没结束的条数——侧栏那个数字。 */
  total: number;
  /**
   * 悬停提示：逐条列标题，最多 5 条，其余折成「等 N 条」。
   * **单行**拼接（`；`）：这段文字最终进 HTML 的 `title` 属性，浏览器会把换行压成空格，
   * 用 `\n` 排版等于白写。
   */
  detail: string;
  /** 同口径的任务清单：收起时只用 total/detail，展开时逐条列出来。 */
  rows: JobRowView[];
}

const TERMINAL = new Set(["fired", "cancelled", "failed"]);

/** 一条任务在界面上算不算「还没结束」。终态一律不算。 */
/**
 * 只在等条件、平台没有在跑任何命令的任务（`--file` / `--pid` / `--after` / `--hook`）。
 *
 * 为什么单独判：没有命令就没有东西在跑，说成「后台 N 条任务在跑」是错话；而且协作链收尾的
 * 观察器正是这一类——上面已经有「协作 1/5 步完成」，下面再来一句「后台 1 条在跑」，
 * 用户看到的就是同一件事说两遍（2026-11-02 用户按这个口径反馈）。
 */
export function isWatching(task: JobTaskView): boolean {
  if (task.command?.run) return false;
  // 超时转后台的命令没有 `command`（平台不托管、不 spawn），但它实实在在在跑。
  if (task.attached) return false;
  const wait = task.wait;
  // 既没命令也没等待条件：判断不了，按原口径当「在跑」，不凭空吞掉一条任务。
  if (!wait) return false;
  return Boolean(wait.hook || wait.file || wait.after || typeof wait.pid === "number");
}

export function isJobActive(task: JobTaskView): boolean {
  // `done` 只表示「命令已结束、等叫醒重试」，那一刻人还没被叫回来，所以仍算未完成。
  // 关掉的登记不会被对账（`reconcile` 直接跳过），永远到不了终态——不能让它把角标钉住。
  return task.enabled !== false && !TERMINAL.has(task.phase ?? "pending");
}

/**
 * 只留**当前会话发起**的任务。
 *
 * 为什么角标要按会话而不是按 Agent：任务跑完，平台是把那条会话叫起来接着干活（见
 * `engine/job/waiter.ts` 的 `fire()`），回执落在发起它的会话里。若按 Agent 显示，同一个 Agent
 * 下每条会话都会挂着别人发起的任务，看上去像「这条会话在忙」——2026-10-29 用户按这个口径反馈过。
 * 没有选中会话（新建中）时返回空：宁可暂时不显示，也不把上个会话的任务挂到新会话头上。
 */
export function jobsForSession(tasks: readonly JobTaskView[], sessionId: string | undefined): JobTaskView[] {
  if (!sessionId) return [];
  return tasks.filter((task) => task.sessionId === sessionId);
}

/**
 * 角标与展开清单共用的「哪些任务算数」：派活批次归协作面板数（同一批活不数第二遍），
 * 只在等条件的观察器不算（它们没在跑任何东西，见 `isWatching`）。
 */
export function activeJobs(tasks: readonly JobTaskView[]): JobTaskView[] {
  return tasks.filter((task) => !task.batchId && !isWatching(task)).filter(isJobActive);
}

/** `2026-11-06T12:56:23Z` → 毫秒；坏值当没有，不编一个 0 出来。 */
function timestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function toRow(task: JobTaskView, now: number): JobRowView {
  const started = timestamp(task.startedAt) ?? timestamp(task.createdAt);
  const elapsedMs = started === undefined ? undefined : Math.max(0, now - started);
  return { id: task.id, title: task.title, phase: task.phase ?? "pending", elapsedMs, ...(task.subagent ? { subagent: true } : {}) };
}

/** 展开清单：和角标同一批任务，顺序照服务端给的来（新的在前由服务端决定）。 */
export function jobRows(tasks: readonly JobTaskView[], now: number = Date.now()): JobRowView[] {
  return activeJobs(tasks).map((task) => toRow(task, now));
}

export function jobCounts(tasks: readonly JobTaskView[], now: number = Date.now()): JobCounts {
  const active = activeJobs(tasks);
  const kind = translate(currentLocale(), "jobs.row.subagent");
  // 收起时那一行是唯一可见的地方：子代理要在这里也能认出来，只写任务名就跟普通后台任务没区别。
  const titles = active.slice(0, 5).map((task) => `· ${task.subagent ? `${kind}：` : ""}${task.title}`);
  if (active.length > 5) titles.push(translate(currentLocale(), "job.more", { count: active.length }));
  return { total: active.length, detail: titles.join("；"), rows: active.map((task) => toRow(task, now)) };
}

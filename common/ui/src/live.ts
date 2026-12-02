import type { LiveSegment } from "./types.js";
import { currentLocale, translate } from "./i18n/index.js";

/**
 * The slice of a Runtime AgentEvent the live projection reads. Declared structurally, not imported
 * from the engine, because the wire is JSON and this is the only shape the browser actually touches.
 */
export interface LiveAgentEvent {
  type?: string;
  text?: string;
  tool?: string;
  callId?: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
  attempt?: number;
  maxAttempts?: number;
  message?: string;
}

/**
 * 一条会话的实时投影，**按执行（executionId）分桶**。
 *
 * 之前是按会话存一个数组、只在用户点发送时清空。那假设了「一轮对话 = 一次 send」，而回调、重启续跑
 * 的 system 回合并不经过 send：它们的思考/工具事件被折进了上一轮的数组里。等回复落盘成为最后一条
 * 消息，那段混合投影被当作「本轮的过程」挂到新回复上方，而真正属于它的那条回复退成历史行（历史行
 * 不带过程块）——屏幕上就成了「上一轮的正文 → 更早那轮的思考/工具 → 新回复」。
 *
 * 按执行分桶后，过程块只认自己那一轮，跟着 `message.executionId` 走；一轮结束也不丢（切 tab、
 * 刷新、回调插队都不影响）。
 */
export interface LiveTurns {
  /** executionId → 该轮的过程投影。 */
  turns: Record<string, LiveSegment[]>;
  /** 桶的创建顺序（老的在前），用来裁剪掉太旧的轮次。 */
  order: string[];
  /** 正在跑的那一轮；没有在跑时为 undefined。 */
  running?: string;
}

/** 保留最近几轮的过程投影：够覆盖「上一条回复 + 正在跑的这一轮」，又不让长会话无限涨。 */
export const LIVE_TURN_LIMIT = 8;

export function emptyLiveTurns(): LiveTurns { return { turns: {}, order: [] }; }

/** 这一轮的过程投影；没有就是 undefined（旧数据、页面刚打开时都可能没有）。 */
export function liveTurnSegments(state: LiveTurns | undefined, executionId: string | undefined): LiveSegment[] | undefined {
  if (!state || !executionId) return undefined;
  return state.turns[executionId];
}

/**
 * 正在跑的这一轮的实时投影该由谁渲染。
 *
 * - `live`：这一轮还没有回复落盘 → 由底部那块渲染，**永远排在转录最后**。平台自己起的轮不产生
 *   user 消息，最后一条消息往往是上一轮的回答；把实时块画在它前面，新内容就长到了旧回答上方。
 * - `transcript`：这一轮的回复已经落进转录（终态事件比刷新早到的那一下）→ 由那条消息自己带头
 *   渲染（`answerTrace`），底部再画一遍就是同一段正文出现两次。
 * - `none`：没在跑。
 */
export function liveTraceOwner(input: { running: boolean; runningExecutionId?: string; answerExecutionId?: string }): "live" | "transcript" | "none" {
  if (!input.running) return "none";
  if (input.runningExecutionId && input.runningExecutionId === input.answerExecutionId) return "transcript";
  return "live";
}

/**
 * 底部那块「正在跑」的兜底投影该认哪一轮：只有**最后一条消息自己所属的那一轮**（user 消息已进转录、
 * 回复还没落盘的那一百多毫秒）。
 *
 * 不能改成「最近一个没落盘、又有内容的桶」：被打断的轮次（用户点停止、平台重启）永远不会有回复落盘，
 * 桶会一直躺在内存里，于是每发一条新消息，底部都先把**上一次**的思考画出来，等新一轮第一个事件到了
 * 再换掉——用户看到的就是「刚发出去就翻出旧思考」。
 */
export function awaitingReplyExecutionId(last: { role: string; executionId?: string } | undefined, hasAnswer: boolean): string | undefined {
  if (hasAnswer || !last || last.role !== "user") return undefined;
  return last.executionId;
}

/**
 * 丢掉某一轮已缓存的投影，但保留它的桶位置。
 *
 * 用在两处「同一轮的事件会从头再发一遍」的地方：新一轮开始（status running / 快照里在跑），以及
 * 重连后的 replay。不先清空就会把同一条正文叠加两遍。
 */
export function resetLiveTurn(state: LiveTurns | undefined, executionId: string | undefined, limit: number = LIVE_TURN_LIMIT): LiveTurns {
  const base = state ?? emptyLiveTurns();
  if (!executionId) return base;
  const turns = { ...base.turns, [executionId]: [] };
  const order = base.order.includes(executionId) ? base.order : trim([...base.order, executionId], turns, limit);
  return { turns, order, running: executionId };
}

/**
 * 一条 `status` 事件说「这个会话在跑」时该不该重开桶。
 *
 * **只有这一轮刚开始才清空**：`executionId` 还是同一个，就说明这一轮已经在跑、事件已经攒在桶里——
 * 再清一次会把已经产生的思考与工具调用抹掉，最后那条回复的过程块只剩 `status` 之后的那几步。
 * 这正是「后台任务在跑时结束 → 平台广播一次状态 → 回复里前面的思考不见了」的成因：入队、计数变化
 * 都会在回合中途发 `status`，它们**不是**新的开始。
 *
 * 与 `resetLiveTurn` 的分工：重连时的 snapshot 是**从头重放**事件（replay），必须清空重来；
 * 而 running 的 status 是增量，同一轮不能清。
 */
export function startLiveTurn(state: LiveTurns | undefined, executionId: string | undefined, limit: number = LIVE_TURN_LIMIT): LiveTurns {
  const base = state ?? emptyLiveTurns();
  if (!executionId) return base;
  if (base.running === executionId) return base;
  return resetLiveTurn(base, executionId, limit);
}

/** 一轮结束：不再有「正在跑」的那一轮，但过程投影留着，它还要挂在那条回复上。 */
export function endLiveTurn(state: LiveTurns | undefined, executionId?: string): LiveTurns {
  if (!state) return emptyLiveTurns();
  if (!state.running) return state;
  // 终态事件若属于**另一**轮（几乎不会，但别让迟到的旧帧把新一轮标成结束），不动。
  if (executionId && state.running !== executionId) return state;
  return { ...state, running: undefined };
}

/**
 * 折一个 AgentEvent 进**它自己那一轮**的投影。
 *
 * `executionId` 缺失（旧服务端、或某条非回合事件）时退回一个共享桶：宁可集中在一处，也不要
 * 把事件悄悄丢掉让过程块凭空消失。
 */
export function applyLiveEventToTurn(state: LiveTurns | undefined, executionId: string | undefined, event: LiveAgentEvent, limit: number = LIVE_TURN_LIMIT): LiveTurns {
  const base = state ?? emptyLiveTurns();
  const key = executionId ?? "unknown";
  const current = base.turns[key] ?? [];
  const next = applyLiveEvent(current, event);
  // 不展示的事件（started/completed/cancelled）返回原数组：没有变化就别造新对象，否则每个
  // 无关事件都会触发一次整树重渲染。
  if (next === current) return base;
  const turns = { ...base.turns, [key]: next };
  const order = trim(base.order.includes(key) ? base.order : [...base.order, key], turns, limit);
  return { turns, order, running: executionId ?? base.running };
}

/** 裁到 `limit` 个桶，从最老的删起；只删桶，不改传入的 order。 */
function trim(order: string[], turns: Record<string, LiveSegment[]>, limit: number): string[] {
  if (order.length <= limit) return order;
  const next = order.slice(order.length - limit);
  for (const key of order) if (!next.includes(key)) delete turns[key];
  return next;
}

/**
 * Fold one AgentEvent into one turn's projection, returning a new list.
 *
 * Pure and React-free so the pairing rules can be tested without a Runtime or a browser. Events the
 * projection does not display (started/completed/cancelled) are returned unchanged — and the caller
 * relies on that identity to skip re-renders.
 */
export function applyLiveEvent(list: LiveSegment[], event: LiveAgentEvent): LiveSegment[] {
  if (event.type === "reasoning" && typeof event.text === "string") return extendText(list, "thinking", event.text);
  if (event.type === "message_delta" && typeof event.text === "string") return extendText(list, "text", event.text);
  if (event.type === "tool_started") return [...list, { kind: "tool", callId: event.callId ?? "", tool: event.tool ?? "tool", input: event.input, done: false }];
  if (event.type === "tool_completed") return completeTool(list, event);
  if (event.type === "run_retry") return noticeSegment(list, retryNotice(event));
  return list;
}

/**
 * A provider retry is one status line, not a growing log: a second retry replaces the first rather
 * than stacking a wall of them. A retry that keeps failing still leaves exactly one line on screen.
 */
function noticeSegment(list: LiveSegment[], text: string): LiveSegment[] {
  const last = list[list.length - 1];
  if (last && last.kind === "notice") return [...list.slice(0, -1), { kind: "notice", text }];
  return [...list, { kind: "notice", text }];
}

/** Human wording for a `run_retry` event; the provider's message is appended when it has one. */
function retryNotice(event: LiveAgentEvent): string {
  const attempt = typeof event.attempt === "number" ? event.attempt : 1;
  const max = typeof event.maxAttempts === "number" ? event.maxAttempts : attempt;
  const message = typeof event.message === "string" ? event.message.trim() : "";
  return message
    ? translate(currentLocale(), "live.retryWithMessage", { attempt, max, message })
    : translate(currentLocale(), "live.retry", { attempt, max });
}

/** A same-kind delta extends the open segment; a kind change opens the next one. */
function extendText(list: LiveSegment[], kind: "thinking" | "text", text: string): LiveSegment[] {
  const last = list[list.length - 1];
  if (last && last.kind === kind) return [...list.slice(0, -1), { kind, text: last.text + text }];
  return [...list, { kind, text }];
}

/**
 * Fill a tool's result into its `tool_started` segment, matched by `callId`.
 *
 * The name on `tool_completed` is deliberately **not** copied: Claude and DSH both report `"tool"`
 * there — the real name arrives only with `tool_started` (see the adapters). Only the result fields
 * are taken, so those Runtimes keep showing `bash`, not `tool`.
 *
 * An unmatched completion (a start we never saw, or a provider whose ids did not pair) opens its own
 * segment rather than vanishing.
 */
function completeTool(list: LiveSegment[], event: LiveAgentEvent): LiveSegment[] {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const segment = list[index];
    if (segment?.kind === "tool" && segment.callId === (event.callId ?? "")) {
      const next = [...list];
      next[index] = { ...segment, output: event.output, isError: event.isError === true, done: true };
      return next;
    }
  }
  return [...list, { kind: "tool", callId: event.callId ?? "", tool: event.tool ?? "tool", output: event.output, isError: event.isError === true, done: true }];
}

/** A tool's arguments as display text: a bare string, the `command`/`cmd` field, else compact JSON. */
export function formatToolInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object") {
    const args = input as Record<string, unknown>;
    const command = args.command ?? args.cmd;
    if (typeof command === "string") return command;
  }
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
}

/**
 * 某一轮第一次被**这个页面**看到在跑的时刻（executionId → 毫秒）。
 *
 * 只给「平台自己起的轮」当计时锚：那类轮不写 user 消息，从转录反推只会得到上一轮发言的时间
 * （闲置两小时后后台汇报 → 「思考 2h」）。锚在内存里按 executionId 记，切 tab 卸载再挂载也不会
 * 从头计时；页面刷新后从刷新那一刻起算，偏差只可能是几分钟的量级，不会出现小时。
 */
const turnStarts = new Map<string, number>();

export function turnStartAt(executionId: string | undefined): number {
  if (!executionId) return Date.now();
  const seen = turnStarts.get(executionId);
  if (seen !== undefined) return seen;
  const now = Date.now();
  turnStarts.set(executionId, now);
  // 只留最近的键，别让长会话把这个 Map 撑大。
  if (turnStarts.size > LIVE_TURN_LIMIT * 4) {
    const oldest = turnStarts.keys().next().value;
    if (oldest !== undefined) turnStarts.delete(oldest);
  }
  return now;
}

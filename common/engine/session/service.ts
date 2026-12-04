import { randomUUID } from "node:crypto";
import type { RuntimeRegistry, RuntimeSession, RuntimeAdapter, AgentEvent, AgentEventUnsubscribe, RuntimePermissionConfig, PermissionPreset, ThinkingEffort } from "../runtime/index.js";
import { isThinkingEffort, DEFAULT_THINKING_EFFORT, PERMISSION_PRESETS, DEFAULT_PERMISSION_PRESET } from "../runtime/index.js";
import type { ModelConnection } from "../model-connections/types.js";
import type { ModelConnectionStore } from "../model-connections/store.js";
import { appendInbox, appendInboxOnce, consumeInbox, INBOX_OFFER_LIMIT, noteInboxOffered, readInbox, readSaidKeys, removeInbox, setInboxMuted, upsertInboxQuiet, type SessionInboxItem } from "./inbox.js";
import type { MessageStatus, Session, SessionAttachment, SessionMessage, SessionStore, SessionSummary } from "./types.js";
import { buildContext, HEAD_BUDGET, renderMessageText, renderMessagesText, splitForTrim, type AttachmentScope } from "./context.js";
import { runOneShotPrompt, summarizeMessagesWithRuntime } from "./runtime-summary.js";
import { parseConnectionModelId } from "../runtime/model-catalog.js";
import { fingerprintInjectedAssets, fingerprintInjectedMemory } from "./assets.js";
import { injectCore, workspaceContract, controlContract, jobContract, COMPACTION_NOTICE, STALE_NOTICE, sessionStateNotice, detectReplyLanguage, languageDirective, panelSignature, type GenePlacement, type ReplyLanguage } from "./injection.js";
import { attachmentDir, describeAttachment, ensureAttachmentDir, listAttachmentFiles, removeAttachmentDir, sessionStatePath, sweepOrphanAttachmentDirs } from "./attachments.js";
import { TurnLog, readTurnLogText, removeSessionTurnLogs, removeTurnLog, sweepTurnLogs, turnLogFile } from "./turn-log.js";
import { archiveTurnLog, removeSessionTraces, sweepTraces, type TraceOutcome, type TraceReasoningMode } from "./trace.js";
import { listPanels } from "../agent/panels.js";
import { ConflictError, NotFoundError } from "../errors.js";
import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from "../settings/spec.js";
export interface CreateSessionOptions { agent: string; agentRoot: string; agentRevision: string; runtime: string; model?: string; permissions?: RuntimePermissionConfig; thinkingEffort?: ThinkingEffort; /** Initial display name. Used by non-UI callers (channels/schedules) that know what the conversation is about; absent means the sidebar derives one from the opening message. */ title?: string; }
export interface SessionServiceOptions {
  store: SessionStore;
  runtimes: RuntimeRegistry;
  modelConnections: ModelConnectionStore;
  /**
   * Platform default Runtime, used to heal sessions bound to a Runtime that no longer exists.
   * 函数形式让"全局默认"运行期可改：用户在设置页换掉默认运行时后，这里读到的就是新值。
   */
  fallbackRuntime?: string | (() => string | undefined);
  /**
   * 平台默认模型，用来救回「模型绑定已失效」的会话（见 `healModel`）。与 `fallbackRuntime` 同形：
   * 函数形式让设置页改的全局默认在下一轮就生效。
   */
  fallbackModel?: string | (() => string | undefined);
  /** Current revision of an Agent, recorded when a runtime session is (re)built. */
  agentRevision?: (agent: string) => Promise<string | undefined>;
  /**
   * 记忆上限的解析（`engine/settings/service.ts`）。每回合调用一次，所以改完设置下一轮就生效。
   *
   * 缺省时不注入预算 = 内置默认（`DEFAULT_MEMORY_BUDGETS`）：测试与无设置目录的调用方不必构造它。
   */
  settings?: {
    memoryBudgets(agentRoot: string): Promise<MemoryBudgets>;
    /** 思考正文存档模式（`runtime/settings.json` 的 `trace.reasoning`），**每轮现读**：改配置下一轮生效。 */
    traceReasoning?(): TraceReasoningMode | undefined;
    /** 基因贴在哪（`injection.genePlacement`），同 `traceReasoning`：每轮现读，改配置下一轮生效。 */
    genePlacement?(): GenePlacement | undefined;
  };
  /** 收件箱补发的延迟（毫秒）。测试会把它压短，生产用默认值。 */
  inboxDrainDelayMs?: number;
}
const DEFAULT_PERMISSION: RuntimePermissionConfig = { preset: DEFAULT_PERMISSION_PRESET, approval: "never" };
/** Upper bound on a user-set conversation title; longer input is truncated, not rejected. */
export const SESSION_TITLE_MAX = 120;
/**
 * Cap on the events replayed to a subscriber that arrives mid-turn. A turn streams one event per
 * token delta, so the buffer is bounded: past the cap the oldest deltas are dropped (the fold in
 * the UI tolerates a missing `tool_started`, so a trimmed replay still renders).
 */
const TURN_EVENT_BUFFER_MAX = 20_000;
/**
 * How long a new send waits for a turn the user already stopped to unwind.
 *
 * Stopping kills the Runtime turn, so nothing more can come out of it; the wait only gives
 * `execute`'s `finally` the chance to release the registry slot in the normal case. Past it the slot
 * is taken anyway — a Session the user can no longer send to is worse than a slot released early.
 */
const ABORT_SETTLE_GRACE_MS = 3_000;
/**
 * 终态已写盘、槽位还没释放的那段「假的忙」最多等多久。
 *
 * 这段窗口只有一次 `store.update` + `emitStatus` 的长度（毫秒级），250ms 足够兜住 CI 上的慢磁盘；
 * 等不到也照常报 busy——宁可偶尔拒一次，也不能为了等一个卡死的 finally 把发送挂住 3 秒。
 */
const RELEASE_GRACE_MS = 250;
/**
 * How long the platform waits for a Runtime to confirm it stopped before writing it off.
 *
 * The user's stop has already taken effect by then (`controller.abort()` + `executionStatus: cancelled`),
 * so this only bounds the cleanup call. It must exist: a Runtime whose `abort()` waits for its turn to go
 * idle can never confirm while that turn is wedged, and the platform must not wait for it.
 */
const RUNTIME_ABORT_TIMEOUT_MS = 3_000;
/**
 * 结果一到，最多等多久就开口说（也是「同一批」的合并窗口）。
 *
 * 原来是 8 秒：实测用户视角是「任务 10:23:05 结束、10:24:18 才看到回应」，其中 8 秒纯属干等。
 * 2 秒够把「同一瞬间结束的几条」并成一轮，又不至于让人以为平台卡住了；用户刚开过口仍然优先
 * （`deferIdle`），那批结果跟着他那一轮说，一句话都不会丢（v1.1 B2/B3，2026-11-07 三家评审）。
 */
const INBOX_DRAIN_DELAY_MS = 2_000;
/**
 * 一次后台汇报最多试几轮（失败 / 被用户停掉都算）。
 *
 * 重试是有意义的（模型抖动、网络、用户手滑点了停止），但必须**有终点**：没有上限的 8 秒重试会
 * 在对话里反复刷同一条错误，而且每一轮都真实消耗一次模型调用。到顶就把这几条结清，并留下一条
 * 看得见的失败说明（哪几件事没说出口、为什么）——不静默丢，也不无限刷。
 */
const REPORT_ATTEMPT_LIMIT = 3;
/**
 * 已经提过一次、还差一次才算送到的那批，下一次再提要等常规补发的几倍。
 *
 * 这句话已经进过一轮上下文：用户随时可能自己开口把它带走，平台紧跟着把刚说过的事再说一遍就是
 * 噪音。慢一个量级（生产 8s → 64s）只是**兜底**——没人再说话时，它也得有个终点。
 */
const INBOX_REOFFER_FACTOR = 8;
/**
 * 收件箱兜底对账的间隔。
 *
 * 补发本来是事件驱动的（回合收尾时排一个计时器），但事件可能根本没发生：进程被强杀、计时器随进程
 * 消失、某条路径的 `finally` 没走到。盘上的记录还在，只是没人管了。五秒一次的成本只是遍历内存里
 * 那些「有账没结」的会话 id，不读目录、不扫盘。
 */
const INBOX_SWEEP_MS = 5_000;
/**
 * 连续这么多轮没带稳定块，就无脑补发一次（兜底，见 `stableAge`）。
 *
 * 为什么是 30：一次补发约 4K 字符，30 轮均摊后每轮 0.14K，比环境和公理都小；而真实会话里一段
 * 指令错过 30 轮还没被发现，代价远不止 4K。有压缩信号的 Runtime 不必等它，会在信号来时就补。
 */
export const STABLE_AGE_LIMIT = 30;
/** One in-flight turn. `settled` resolves in `execute`'s `finally`, i.e. when the slot is freed. */
type Execution = { id: string; controller: AbortController; settled: Promise<void>; settle: () => void };
type TurnOutcome = { kind: "completed"; content: string } | { kind: "error"; message: string; content?: string } | { kind: "cancelled"; content?: string };
/**
 * Reason a turn that produced nothing at all is reported as a failure instead of a success.
 *
 * A Runtime settles its turn with `agent_completed` even when the model returned empty content, and
 * the platform used to persist that as a `completed` execution — the user saw "no reaction", the
 * transcript grew an empty assistant message, and nothing pointed at the cause. Only a turn with
 * neither text nor tool activity is flagged: a turn that ran tools but had no prose to add is still
 * a real turn and must keep completing (see `awaitTurn`).
 */
const EMPTY_REPLY_MESSAGE = "模型返回空内容（本轮既没有文本回复，也没有任何工具调用）";
/**
 * 用户按停止/开口时，被停掉的是**平台自己起的汇报轮**——写进 `lastError` 的原文。
 *
 * 与用户停掉自己那一轮分开：那句提示「直接重新发送即可继续」对从来没发过东西的人不成立。
 */
export const SYSTEM_REPORT_CANCELLED = "System report cancelled by user";

/**
 * `execute` 正常会把失败写进会话；它自己再抛出来的那种（会话在回合中途被删，连 `catch` 里的
 * `get` 都拿不到）没有第二个读者——放任它就是一个 unhandledRejection，Node 默认拿它杀进程
 * （2026-10-26 后台汇报投递时复现）。
 */
function warnLostSession(sessionId: string, error: unknown): void {
  console.warn(`[session] turn ended with no session left to record it: ${sessionId}: ${String(error)}`);
}

export class SessionService {
  private readonly executions = new Map<string, Execution>();
  /**
   * 已删除会话的短墓碑。
   *
   * 删除与某一轮「已经读到会话、正等着写盘」之间存在窗口：`store.update` 不检查文件是否存在，
   * 会把删掉的会话重新写出来（连同收件箱）。墓碑让这一段窗口里的写入直接失败；TTL 只是防止
   * Map 无限增长（同一 UUID 不可能在 60s 内被重建）。
   */
  private readonly tombstones = new Map<string, NodeJS.Timeout>();
  /**
   * In-flight user-message persistence per session.
   *
   * `abort` must wait for it before reading the session. Otherwise a stop that lands while the send
   * is still writing its first snapshot reads the **pre-send** file, then writes that snapshot back
   * after the send completes — erasing the user message that was just persisted. The transcript then
   * looks like the message never existed.
   */
  private readonly pendingPersists = new Map<string, Promise<unknown>>();
  private readonly eventHub = new Map<string, Set<(event: AgentEvent) => void>>();
  /**
   * Subscribers of every session's live events, tagged with session + Agent (the global stream) and
   * with the **execution** they belong to.
   *
   * The execution tag is not decoration: a session runs many turns, and the client keeps each turn's
   * thinking/tool projection separately so it can hang it under the reply it explains. Without the
   * tag the client can only bucket by session, and a turn that starts without a client-side `send`
   * (a job callback, a post-restart system turn) gets folded into the previous turn's projection —
   * which then renders in the wrong place, between the two replies.
   */
  private readonly liveListeners = new Set<(sessionId: string, agent: string, event: AgentEvent, executionId?: string) => void>();
  /** Subscribers of execution-status transitions, so any page can show who is running. */
  private readonly statusListeners = new Set<(session: Session, systemTurn: boolean, finishedExecutionId?: string) => void>();
  /**
   * 哪些会话「还有后台结果没说」——`sweepInbox` 的索引，**多报不多事、绝不漏报**。
   *
   * 不是事实来源（事实在落盘的收件箱里），只是「值得去看一眼的会话」名单：兜底对账每五秒遍历它，
   * 不必去读整个目录。所以名单里多一个的代价只是一次空读（`readInbox` 立刻返回空并摘掉它），
   * 少一个才会让某条后台结果永远没人说——宁可留着，让下一轮对账去证明它是空的。
   * 界面上没有对应显示：数字只按整个 Agent 算一次（侧栏），逐会话再报一遍就是重复。
   */
  private readonly inboxPending = new Set<string>();
  /** 正在补发中的会话：挡住同一批汇报被两个 drain 同时说出去。 */
  private readonly draining = new Set<string>();
  /** 收件箱的补发计时器：同一会话只排一个，重复调度没有意义。 */
  private readonly drainTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; reoffer: boolean }>();
  /** The current turn's events per session, replayed to a subscriber that connects mid-turn. */
  private readonly turnEvents = new Map<string, AgentEvent[]>();
  /**
   * The running turn's write-ahead log per session. See `turn-log.ts`: it lets a reply survive a
   * restart/crash that kills the turn mid-flight instead of vanishing with the process's memory.
   */
  private readonly turnLogs = new Map<string, TurnLog>();
  /**
   * Wall-clock of the last event on each in-flight turn. The UI reads it as "最近输出 Ns 前": a turn
   * that is quiet for minutes must look quiet, and a page that just (re)connected must not reset that
   * clock to zero just because the replay arrived now.
   */
  private readonly lastTurnEventAt = new Map<string, number>();
  /** sessionId → Agent, so a live event can be attributed without another store read. */
  private readonly sessionAgent = new Map<string, string>();
  /**
   * 正在跑的那一轮的运行时句柄，用来「插话」（见 {@link trySteer}）。
   *
   * 不靠会话快照里的 `runtimeSessionId`：那是落盘值，回合刚开跑的几十毫秒里还没写进去，而插话恰恰
   * 就发生在那个窗口——后台任务结束得再快也不会比它慢多少。这里存的是活句柄，且带 executionId，
   * 免得一个提前释放的旧回合把新回合的句柄删掉。
   */
  private readonly liveHandles = new Map<string, { executionId: string; adapter: RuntimeAdapter; handle: RuntimeSession }>();
  /**
   * 正在跑的这一轮是「平台自己发起的」（后台任务结果汇报、崩溃恢复后的续跑）。
   *
   * 界面必须能分清这两种 running：用户自己发的那一轮，停止键停的是「我刚说的话」；平台自动起的那一轮，
   * 用户根本没发过东西，却突然看到「运行中」和一个停止键——不说清楚就像有别人在用他的会话。
   */
  private readonly systemTurns = new Set<string>();
  /**
   * 正在跑的那一轮「打算替谁说哪几条」——平台汇报轮有，用户那一轮带着待汇报时也有。
   *
   * 消费必须等这一轮**真的说完**（见 `execute` 的 finally 与 {@link consumeDelivered}），不能一开跑就删：
   * 用户随时可以插话把平台这一轮挤掉，那时汇报一句都没说出口，先删就是永久丢失。
   *
   * `primary`：这一轮就是为说它们而开的（专为汇报的一轮、重试、补发），或**平台自己起的轮**
   * （重启核验）——说完即结清。
   * `extra`：只是顺手携带（用户自己那一轮），平台验不了他提没提——要提两次。
   */
  private readonly reportConsumption = new Map<string, { sessionId: string; agentRoot: string; primary: string[]; extra: string[] }>();
  /**
   * 每个会话：上一轮把稳定块（记忆 + 能力清单）带到了哪个版本的上下文里。
   *
   * 键是「Runtime 会话 + 注入资产指纹 + 记忆指纹」——三者都没变，就说明这份块还在模型眼前，
   * 这一轮不必重发；任一变了（Evolution 提交、写了记忆、Runtime 会话重建）就必须重发。
   * 只放内存：进程重启后表空，接下来那一轮补发一次，代价是一条 4K 消息，而漏发的代价是模型不知道规则。
   */
  private readonly stableInjected = new Map<string, string>();
  /**
   * 会话的上下文被 Runtime 自己压缩过（Claude Code 的 `compact_boundary`）：模型眼前那一份稳定块
   * 可能已经跟着旧对话一起被摘要掉了，下一轮必须补发一次。补完立即清掉——留着就变成每轮都重发。
   */
  private readonly contextCompacted = new Set<string>();
  /**
   * 距上次带稳定块过了几轮，给没有压缩信号的 Runtime 兜底。
   *
   * 只有 Claude Code 会明确告诉你「我压过上下文了」（见 `context_compacted`）；ACP 系没有等价通知，
   * 平台看不见它内部做了什么。于是再加一层与信号无关的保险：连续超过 {@link STABLE_AGE_LIMIT} 轮
   * 没带就无脑补一次。代价是 4K / 30 ≈ 0.14K 每轮，比「模型忘了规则却没人知道」便宜得多。
   */
  private readonly stableAge = new Map<string, number>();
  /**
   * 插进某一轮的后台结果：`executionId → 哪几条 + 它之后有没有再说话`。
   *
   * 插话的目的是「让这一轮顺手读进去」，像读到一个工具结果那样自然，所以送达判据不看平台有没有插
   * 成功（运行时只保证「进了输入队列」），而看一个可观察的信号：插进去之后这一轮还有没有 assistant
   * 输出。有 → 它确实在那一轮里消化了，本轮说完即结清，不再另开一轮补说；没有（话落在收尾的缝口里、
   * 这一轮失败或被停止）→ 一条都不算，记录原样留在盘上，等下一次自然开口。
   */
  private readonly steeredReports = new Map<string, { sessionId: string; agentRoot: string; ids: string[]; replied: boolean }>();
  /**
   * 汇报重试预算：**每批**失败了几次；送达或放弃后清零。
   *
   * `ids` 在第一次失败时定下来：重试期间新到的后台结果是另一笔账，不能被别人的三次失败一起
   * 收口（那等于静默丢掉一条刚发生的汇报）。
   */
  private readonly reportAttempts = new Map<string, { count: number; ids: string[] }>();
  /** 被用户的话让位（不是用户按停止、也不是失败）的那一轮。 */
  private readonly preempted = new Set<string>();
  /**
   * 用户按了「停止」的那一轮。
   *
   * 与 `preempted` 分开：让位要丢掉半截输出（用户没要过那段话），按停止要保留已经流出的字。
   * 但两者对汇报状态的收尾相同——都必须算 `cancelled`，不能落进 `noteReportFailure`。
   */
  private readonly stopped = new Set<string>();
  /**
   * 用户主动停掉了一次自动汇报：不再自动重来，留给他下一次发言时一并说。
   *
   * 「停止」就是「别再自己开口了」。8 秒后自动再开一轮，等于他的停止根本没生效，而且三次之后
   * 还会留下一句「试了 3 次仍没说出口」的假话——三次全是他自己按的停止。
   */
  private readonly suppressedReports = new Set<string>();
  constructor(private readonly options: SessionServiceOptions) {
    // 兜底对账（见 {@link sweepInbox}）：`unref` 让它不拖住进程退出。
    setInterval(() => this.sweepInbox(), INBOX_SWEEP_MS).unref?.();
  }
  subscribeEvents(sessionId: string, listener: (event: AgentEvent) => void): AgentEventUnsubscribe {
    const set = this.eventHub.get(sessionId) ?? new Set<(event: AgentEvent) => void>();
    set.add(listener);
    this.eventHub.set(sessionId, set);
    // A late subscriber (tab switch, reconnect, page reload) is replayed the in-flight turn's events
    // it missed, so a running turn reads as running instead of looking like it just started.
    for (const event of this.turnEvents.get(sessionId) ?? []) { try { listener(event); } catch { /* a broken listener must not abort the replay for the rest */ } }
    return () => { const current = this.eventHub.get(sessionId); if (!current) return; current.delete(listener); if (!current.size) this.eventHub.delete(sessionId); };
  }
  /** Every Agent event from every session, tagged with its session, Agent and execution. */
  subscribeLive(listener: (sessionId: string, agent: string, event: AgentEvent, executionId?: string) => void): AgentEventUnsubscribe { this.liveListeners.add(listener); return () => { this.liveListeners.delete(listener); }; }
  /**
   * Execution-status transitions (`running` → terminal), delivered whenever a session changes.
   *
   * `finishedExecutionId` 只在终态出现：它告诉界面「刚刚结束的是哪一轮」。终态时
   * `session.activeExecutionId` 已经清空，少了这个参数，UI 就找不到那一轮刚流出来的过程与正文，
   * 平台轮（没有 user 消息当锚）会有一百多毫秒的空白，刷新失败时甚至一直不显示。
   */
  subscribeStatus(listener: (session: Session, systemTurn: boolean, finishedExecutionId?: string) => void): AgentEventUnsubscribe { this.statusListeners.add(listener); return () => { this.statusListeners.delete(listener); }; }
  /** The in-flight turn's events so far; empty once the turn settled. */
  bufferedEvents(sessionId: string): AgentEvent[] { return [...(this.turnEvents.get(sessionId) ?? [])]; }
  /** When the in-flight turn last produced an event; `undefined` once the turn settled. */
  lastEventAt(sessionId: string): number | undefined { return this.lastTurnEventAt.get(sessionId); }
  /**
   * The execution currently in flight for a session; `undefined` once it settled.
   *
   * The event stream tags every live event with it, and the replay path needs it too: a client that
   * (re)connects mid-turn must be able to tell "these replayed events are turn X from the start"
   * from "one more delta for the turn I already have", or it would double the streamed text.
   */
  activeExecutionId(sessionId: string): string | undefined { return this.executions.get(sessionId)?.id; }
  /**
   * 这一轮是不是平台自己起的（后台汇报 / 重启续跑）。
   *
   * 重连快照要带上它：快照只有「谁在跑」，没有这个标记时，刷新一次就会把平台汇报轮误当成用户
   * 那一轮，计时错回「上一轮发言到现在」（闲置两小时后后台汇报 → 「思考 2h」）。
   */
  isSystemTurn(sessionId: string): boolean { return this.systemTurns.has(sessionId); }
  private emitStatus(session: Session, finishedExecutionId?: string): void {
    // 只有「正在跑」的回合才谈得上是不是平台自己起的；终态一律是 false，否则界面在回合结束后
    // 还会把这次运行画成「平台起的轮」（停止按钮文案、计时锚都靠它）。
    const systemTurn = session.executionStatus === "running" && this.systemTurns.has(session.id);
    for (const listener of [...this.statusListeners]) { try { listener(session, systemTurn, finishedExecutionId); } catch { this.statusListeners.delete(listener); } }
  }
  private broadcast(sessionId: string, event: AgentEvent): void {
    this.turnLogs.get(sessionId)?.append(event);
    this.lastTurnEventAt.set(sessionId, Date.now());
    const buffer = this.turnEvents.get(sessionId);
    if (buffer) { buffer.push(event); if (buffer.length > TURN_EVENT_BUFFER_MAX) buffer.splice(0, buffer.length - TURN_EVENT_BUFFER_MAX); }
    const agent = this.sessionAgent.get(sessionId) ?? "";
    const executionId = this.executions.get(sessionId)?.id;
    // 插进去的那句话有没有被这一轮消化：唯一可观察的证据是它之后又说了话（见 `steeredReports`）。
    const steered = executionId ? this.steeredReports.get(executionId) : undefined;
    if (steered && event.type === "message_delta" && event.text.trim()) steered.replied = true;
    for (const listener of [...this.liveListeners]) { try { listener(sessionId, agent, event, executionId); } catch { this.liveListeners.delete(listener); } }
    const set = this.eventHub.get(sessionId);
    if (!set) return;
    for (const listener of [...set]) { try { listener(event); } catch { set.delete(listener); } }
  }
  async create(options: CreateSessionOptions): Promise<Session> { const now = new Date().toISOString(); const title = options.title?.trim().slice(0, SESSION_TITLE_MAX); const session: Session = { id: randomUUID(), agent: options.agent, agentRoot: options.agentRoot, agentRevision: options.agentRevision, runtime: options.runtime, model: options.model, ...(title ? { title } : {}), permissions: options.permissions ?? DEFAULT_PERMISSION, thinkingEffort: options.thinkingEffort ?? DEFAULT_THINKING_EFFORT, status: "active", executionStatus: "idle", messages: [], createdAt: now, updatedAt: now }; await this.options.store.create(session); this.sessionAgent.set(session.id, session.agent); return session; }
  async get(id: string): Promise<Session> { const session = await this.options.store.get(id); if (!session) throw new NotFoundError(`Session not found: ${id}`); session.messages ??= []; session.executionStatus ??= "idle"; session.thinkingEffort ??= DEFAULT_THINKING_EFFORT; this.sessionAgent.set(session.id, session.agent); return session; }
  async list(agent?: string, archived?: boolean): Promise<Session[]> { return this.options.store.list(agent, archived); }
  /** List projection for the sidebar: no transcripts, safe to poll. See `SessionSummary`. */
  async listSummaries(agent?: string, archived?: boolean): Promise<SessionSummary[]> { return this.options.store.listSummaries(agent, archived); }
  /** Per-Agent session counts for the agent list; reads the directory, not the files. */
  async countByAgent(): Promise<Map<string, number>> { return this.options.store.countByAgent(); }
  async lastActivityByAgent(owners?: readonly { name: string; root: string }[]): Promise<Map<string, number>> { return this.options.store.lastActivityByAgent(owners); }
  /**
   * 启动恢复：把上次进程遗留的 `running` 收口。
   *
   * `bootSessions` 让调用方把「已扫过的那份会话表」传进来：启动时两次恢复原本各扫一遍全库
   * （实测 ~200ms），而两次扫的是同一批文件、中间没有任何写入。不传照旧自己扫。
   */
  async recoverStaleExecutions(bootSessions?: readonly Session[]): Promise<number> {
    const sessions = bootSessions ? [...bootSessions] : await this.options.store.list();
    let recovered = 0;
    for (const session of sessions) { if (session.executionStatus !== "running" || this.executions.has(session.id)) continue; await this.settleStaleExecution(session, "Execution interrupted by server restart"); recovered += 1; }
    // 重启前没补发的待汇报：现在没有在跑的回合，排一次补发。收件箱是落盘的，不会随进程一起没。
    for (const session of sessions) {
      let pending: SessionInboxItem[];
      try {
        pending = await readInbox(session.agentRoot, session.id);
      } catch (error) {
        // 读不出来 ≠ 空：当成空会让这一批汇报从此没人管。保留登记，晚点再试。
        console.warn(`[session] 读不出 ${session.id} 的收件箱，稍后重试：${error instanceof Error ? error.message : String(error)}`);
        this.inboxPending.add(session.id);
        this.scheduleDrain(session.id, this.reofferDelay());
        continue;
      }
      if (!pending.length) continue;
      // 整批被用户叫停过：等他下一次发言时一起说，别在重启后自己开口。
      const unmuted = pending.filter((item) => !item.muted);
      if (!unmuted.length) continue;
      this.inboxPending.add(session.id);
      // 已经提过一次的（在等第二次），重启也别急着马上再说一遍。
      const alreadyOffered = unmuted.every((item) => (item.offers ?? 0) > 0);
      this.scheduleDrain(session.id, alreadyOffered ? this.reofferDelay() : undefined, alreadyOffered);
    }
    // Recovery consumed the drafts of the interrupted turns; any `.ndjson` left is an orphan from a
    // turn that settled just before the process died. A fresh boot has no in-flight turns, so sweep —
    // and sweep the attachment directories of sessions that no longer exist (deletes before this fix
    // left them behind, and they are what actually filled the disk).
    for (const root of new Set(sessions.map((session) => session.agentRoot))) {
      await sweepTurnLogs(root);
      // 证据目录也要淘汰：没有 GC 的 trace 会变成第二个 `attachments/`（那个目录已堆到 177MB
      // 且从未被清理过）。年龄 + 总量双下限，最旧先走。
      await sweepTraces(root).catch(() => undefined);
      await sweepOrphanAttachmentDirs(root, new Set(sessions.filter((session) => session.agentRoot === root).map((session) => session.id)));
    }
    return recovered;
  }
  /**
   * Sessions pin the Runtime they were created with. When the Runtime profile changes (a Runtime is
   * renamed or dropped), those bindings go stale and every send fails. Rebinding them to the platform
   * default at start-up — clearing the handle so the next send rebuilds from history — keeps the
   * conversation usable instead of stranding it.
   */
  async recoverStaleRuntimeBindings(bootSessions?: readonly Session[]): Promise<number> {
    let recovered = 0;
    for (const session of bootSessions ?? (await this.options.store.list())) {
      if (this.options.runtimes.has(session.runtime)) continue;
      const target = this.fallbackRuntimeName();
      if (!target) continue;
      session.runtime = target;
      session.runtimeSessionId = undefined;
      session.updatedAt = new Date().toISOString();
      await this.options.store.update(session);
      recovered += 1;
    }
    return recovered;
  }

  /** Runtime for a session, healing a stale binding in place so the turn can still run. */
  private async runtimeFor(session: Session): Promise<RuntimeAdapter> {
    if (this.options.runtimes.has(session.runtime)) return this.options.runtimes.get(session.runtime);
    const target = this.fallbackRuntimeName();
    if (!target) throw new Error(`Runtime not registered: ${session.runtime}`);
    session.runtime = target;
    session.runtimeSessionId = undefined;
    session.updatedAt = new Date().toISOString();
    await this.options.store.update(session);
    return this.options.runtimes.get(target);
  }

  /**
   * 把「模型绑定已失效」的会话就地救回平台默认模型。
   *
   * 会话在创建时把模型固化成 `connection:<连接id>:<模型>`。连接被删掉再重建会拿到新的 id（编辑
   * 同一份连接则 id 不变），于是绑在老 id 上的每条对话都成了孤儿；更早的会话还可能根本没有 model
   * 字段（那会儿平台还没配过模型）。两种情况以前都会在下次发言时炸掉：死引用直接抛
   * `... model connection not found: <uuid>` 给用户看，而缺 model 时运行时退回它自带的默认模型
   * ——平台按设计塞给 SDK 的凭据库是空的，于是报「No API key found」。
   *
   * 与 `runtimeFor` 同一套做法：在真要用它的那一刻原地修好、写回会话，存量对话不需要迁移就
   * 自己恢复可用。故意不提示用户：他要的是这条对话能继续跑，而不是收到一条他没选过的绑定的通报。
   */
  private async healModel(session: Session, connections: ModelConnection[]): Promise<boolean> {
    const current = session.model;
    if (current) {
      const parsed = parseConnectionModelId(current);
      if (!parsed || connections.some((connection) => connection.id === parsed.connectionId)) return false;
    }
    const fallback = typeof this.options.fallbackModel === "function" ? this.options.fallbackModel() : this.options.fallbackModel;
    const next = fallback?.trim();
    // 没有可用的默认模型：保持原样，让失败信息指向真实问题，而不是假装已经选好了模型。
    if (!next || next === current) return false;
    console.warn(`[session] ${session.id} 的模型绑定已失效（${current ?? "未设置"}），改用平台默认模型：${next}`);
    // 活着的那个句柄是按旧模型建的，必须一起丢掉，下一轮才会按新模型重建（同 `setModel`）。
    await this.disposeRuntimeSession(session);
    session.model = next;
    session.runtimeSessionId = undefined;
    session.updatedAt = new Date().toISOString();
    await this.options.store.update(session);
    return true;
  }

  private fallbackRuntimeName(): string | undefined {
    const fallback = typeof this.options.fallbackRuntime === "function" ? this.options.fallbackRuntime() : this.options.fallbackRuntime;
    if (fallback && this.options.runtimes.has(fallback)) return fallback;
    const first = this.options.runtimes.names()[0];
    return first && this.options.runtimes.has(first) ? first : undefined;
  }

  async startSend(id: string, prompt: string, attachments: SessionAttachment[] = []): Promise<Session> {
    if (!prompt.trim() && !attachments.length) throw new Error("Prompt is required");
    await this.preemptSystemTurn(id);
    await this.awaitIdle(id);
    await this.awaitReleased(id);
    if (this.executions.has(id)) throw new ConflictError(`Session is busy: ${id}`);
    const persist = this.persistUserMessage(id, prompt, attachments);
    // 存**原始** promise：它会被下面的 `await persist` 接住；再派生一个 `.then(...)` 存进来，
    // 派生那个没人 await，一次写盘失败就会变成 unhandledRejection（Node 默认终止整个进程）。
    this.pendingPersists.set(id, persist);
    try {
      const pending = await persist;
      // A reused runtime session is handed only this turn, so it gets the same rendering the rebuild
      // path produces: attachments named by absolute path. Building that string here and letting the
      // rebuild branch replace it keeps both forms identical — previously this branch's hint was
      // silently discarded on every first send.
      void this.execute(id, renderMessageText(pending.userMessage, this.scopeOf(pending.session)), pending.executionId, pending.controller)
        .catch((error) => warnLostSession(id, error));
      return pending.session;
    } finally {
      if (this.pendingPersists.get(id) === persist) this.pendingPersists.delete(id);
    }
  }

  /** Persist the user message + running state before the turn starts. See `pendingPersists`. */
  private async persistUserMessage(
    id: string,
    prompt: string,
    attachments: SessionAttachment[],
  ): Promise<{ session: Session; executionId: string; controller: AbortController; userMessage: SessionMessage }> {
    const session = await this.get(id);
    if (session.executionStatus === "running") await this.settleStaleExecution(session, "Execution interrupted by server restart");
    session.status = "active";
    const executionId = randomUUID();
    const controller = new AbortController();
    this.assertAlive(id);
    this.beginExecution(id, executionId, controller);
    try {
      // 用户发起的一轮接手：上一轮可能是平台自动汇报，标记必须清掉，不能把它当成系统轮。
      this.systemTurns.delete(id);
      // 用户开口了：他停掉的那次汇报不再算「别说」——这一轮自己就会顺带把它说完（见 `execute` 的注入）。
      this.suppressedReports.delete(id);
      // 盘上的「别说」也一起解除；读失败只记日志，不能拖垮这一轮发送。
      void setInboxMuted(session.agentRoot, id, false).catch((error: unknown) => console.warn(`[session] 解除收件箱叫停标记失败：${error instanceof Error ? error.message : String(error)}`));
      this.turnEvents.set(id, []);
      this.turnLogs.set(id, new TurnLog(turnLogFile(session.agentRoot, id, executionId)));
      const now = new Date().toISOString();
      // 用户消息原样落盘：规则在基因里（第 1 条），不在消息前另拼一句（2026-11-05 用户要求）。
      const userText = prompt;
      const userMessage: SessionMessage = { id: randomUUID(), role: "user", text: userText, ...(attachments.length ? { attachments } : {}), status: "running", executionId, createdAt: now };
      session.messages.push(userMessage);
      session.executionStatus = "running";
      session.activeExecutionId = executionId;
      session.lastError = undefined;
      session.updatedAt = now;
      this.assertAlive(id);
      await this.options.store.update(session);
      this.emitStatus(session);
      return { session, executionId, controller, userMessage };
    } catch (error) {
      // 这一步失败时磁盘上还没有 running：必须自己把槽位还回去，否则会话永久 busy。
      this.releaseFailedExecution(id, executionId);
      throw error;
    }
  }
  /**
   * Append a platform-authored message to the transcript WITHOUT running a turn.
   *
   * The platform sometimes has to speak in the conversation itself: a Workflow parking on a human
   * gate says so here, and a human's chat reply that decides that gate is recorded here too. Writing
   * the message without driving the Runtime keeps one readable conversation while the Workflow keeps
   * owning the actual state — the reply is evidence, not the decision's storage.
   */
  async postNotice(id: string, text: string, role: "user" | "assistant" = "assistant"): Promise<Session> {
    const session = await this.get(id);
    if (!text.trim()) return session;
    this.assertAlive(id);
    const now = new Date().toISOString();
    session.messages.push({ id: randomUUID(), role, text, status: "completed", createdAt: now });
    session.updatedAt = now;
    this.assertAlive(id);
    await this.options.store.update(session);
    // A client refreshes the transcript on a terminal event; a notice is exactly that, so reuse the
    // signal instead of inventing a second one the UI would also have to learn.
    this.broadcast(id, { type: "agent_completed", content: text });
    // 前端只对 reasoning / text_delta / tool_* 与 status 做反应，`agent_completed` 它是忽略的。
    // 不补这一次 status，这类平台留言（工作流审批提示、汇报失败的说明）要等下一次刷新才看得见。
    this.emitStatus(session);
    return session;
  }

  /**
   * 记一条**事实**，但**不叫醒任何人**（notice）。与 {@link postNotice} 的区别就是「花不花一个回合」。
   *
   * - `postNotice` 往会话里写一条可见消息：用户当场看到，代价是界面多一条气泡；
   * - 这里只落进收件箱，而且不登记进「待补发」——所以**不排计时器、不开回合、不烧一次全量上下文**。
   *   这个会话下一次自然开口时（用户说话、后台结果汇报），它跟着那一轮一起进上下文；用户一直不说话，
   *   它就静静躺在盘上，一个 token 也不花。重启也不丢（收件箱是落盘的）。
   *
   * 为什么需要这个语义：「模型连接变了」「知识库更新了」「派出去的任务已被接单」这类事实**不等于有事
   * 要汇报**。为了告诉 Agent 一句状态就开一整轮，成本是一整轮 prefill，而它真正需要的只是「下次看的
   * 时候知道」。这类事实写 `quiet`，写清楚就行。
   *
   * `key` 是**快照键**：同名旧值还没被读到就被新值覆盖（状态类事实只要最新值）；已经读到过则当新事
   * 再记一条（变了就得再说一遍）。不传 `key` 就是一条一次性事实，只去重完全相同的文本。
   *
   * 返回落盘后的那条项；文本为空时返回 `null`（静默忽略——一条空事实没有意义，不该变成一个错误）。
   */
  async queueNotice(id: string, text: string, meta: { key?: string } = {}): Promise<SessionInboxItem | null> {
    const body = text.trim();
    if (!body) return null;
    const session = await this.get(id);
    // 会话刚被删：不能因为「先把话落盘」又把收件箱/目录建回来。
    this.assertAlive(id);
    const key = meta.key?.trim();
    if (key) {
      const { item } = await upsertInboxQuiet(session.agentRoot, id, { key, instruction: body });
      return item;
    }
    const item: SessionInboxItem = {
      id: randomUUID(),
      instruction: body,
      notice: body.replace(/\s+/g, " ").slice(0, 80),
      createdAt: new Date().toISOString(),
      quiet: true,
    };
    // 完全相同的文本已经有一份待说就不重复记（同一句话写两遍不会带来新信息）。
    const existing = (await readInbox(session.agentRoot, id)).find((entry) => entry.quiet && entry.instruction === body);
    if (existing) return existing;
    await appendInbox(session.agentRoot, id, [item]);
    return item;
  }
  async startSendAndWait(id: string, prompt: string, attachments: SessionAttachment[] = []): Promise<TurnOutcome> {
    if (!prompt.trim() && !attachments.length) throw new Error("Prompt is required");
    await this.preemptSystemTurn(id);
    await this.awaitIdle(id);
    await this.awaitReleased(id);
    if (this.executions.has(id)) throw new ConflictError(`Session is busy: ${id}`);
    const persist = this.persistUserMessage(id, prompt, attachments);
    // 同 startSend：只存原始 promise，避免派生 promise 的 rejection 无人接。
    this.pendingPersists.set(id, persist);
    try {
      const pending = await persist;
      // 与 `startSend` 同一口径：附件按绝对路径交给 Runtime，没有附件时这段渲染就等于原文。
      return await this.execute(id, renderMessageText(pending.userMessage, this.scopeOf(pending.session)), pending.executionId, pending.controller);
    } finally {
      if (this.pendingPersists.get(id) === persist) this.pendingPersists.delete(id);
    }
  }
  /**
   * 平台自动汇报正在说话时用户开口了：让位。
   *
   * 这条不变式只有一边可以被抢：能被抢的**只有**平台自己起的那一轮（后台结果汇报），用户自己那一轮
   * 永远不会被抢。不抢的代价是用户明明看到有人在说话却发不出去，只能排队等一轮几十秒的汇报说完——
   * 而他的一句话本来就能把这件事带走（下一轮上下文里就带着那条待汇报）。
   *
   * 被抢掉的那条汇报不会丢：它还在收件箱里，这一轮收尾时算「没说完」保留（见 `execute` 的 finally）。
   */
  private async preemptSystemTurn(id: string): Promise<void> {
    const execution = this.executions.get(id);
    if (!execution || !this.systemTurns.has(id)) return;
    // 记下「这是我们主动让位」：收尾时据此不写半截正文（用户从没要过这段输出）、不计失败次数
    // （这批结果会跟着用户刚说的那一轮一起说）。用户按停止走的是另一条路（见 `abort`）。
    this.preempted.add(execution.id);
    // **只 abort 平台侧 controller 不够**：运行时自己的在途轮还在（pi-sdk 的 `expectingTurn` 未清），
    // 用户紧接着的 send 会被适配器以 `Pi SDK session is busy` 拒绝——用户明明看到平台在说话，回车却是
    // 一条红色失败。让位必须和用户按停止一样真的停掉 runtime；并且在释放槽位**之前**停，旧轮随后的
    // 事件仍归属旧 executionId，不会串进用户的新一轮。
    const live = this.liveHandles.get(id);
    if (live && live.executionId === execution.id && live.adapter.capabilities().cancel) {
      try { await live.adapter.abort(live.handle); } catch { /* 停不掉也继续 abort controller：平台侧仍要让位 */ }
    }
    execution.controller.abort();
    await Promise.race([execution.settled, new Promise<void>((resolve) => { setTimeout(resolve, ABORT_SETTLE_GRACE_MS).unref(); })]);
    // 这一轮的收尾由这里负责：`execute` 一旦看到 abort 就直接放手，不写状态（停止/让位一律由发起的
    // 一方落账，见 `abort`）。不写的话会话会停在 `running`，下一个回合的 `persistUserMessage` 就会把它
    // 当成「上一轮被杀」，把半截草稿折回对话——正是用户没要过的那半句。
    const latest = await this.get(id).catch(() => undefined);
    if (!latest || latest.activeExecutionId !== execution.id) return;
    latest.executionStatus = "cancelled";
    latest.lastError = undefined;
    latest.activeExecutionId = undefined;
    this.setMessageStatus(latest, execution.id, "cancelled");
    latest.updatedAt = new Date().toISOString();
    await this.options.store.update(latest).catch(() => undefined);
    this.emitStatus(latest, execution.id);
  }

  /**
   * Runs a turn the platform itself asked for, without inventing a user message.
   *
   * Used by crash recovery that must speak in the conversation after a restart (verify the deploy,
   * report what changed). The instruction is passed to the Runtime but is NOT written to the
   * transcript, so the user sees only the Agent's own reply — no synthetic "user" bubble. Runtimes
   * that rebuild their context each turn still receive it, because it is appended to the projection.
   *
   * 会话正忙时不抢回合：这句话先落盘（收件箱），等这一轮收尾再折进下一次上下文（见 `persistInstruction`）。
   * `meta.inboxIds` 表示这些话**已经在收件箱里**——补发路径用它，免得同一件事被排上两遍。
   * `meta.deferIdle`：会话空闲也**先不开口**，只排队；给用户几秒先说话（后台任务回调就用这条）。
   * `meta.deliveryKey`：这件事的幂等键（如 `job:<id>:exit`）。**说过的就不再开一轮**——等待器的退避
   * 重试、重启后的第二次叫醒都会走到这里，靠它认出「已经报过了」。不传就当每次都是新事。
   */
  async startSystemTurn(id: string, instruction: string, meta: { notice?: string; inboxIds?: string[]; deferIdle?: boolean; deliveryKey?: string } = {}): Promise<Session> {
    const text = instruction.trim();
    if (!text) throw new Error("Instruction is required");
    const session = await this.get(id);
    await this.awaitIdle(id);
    // 会话正忙（用户正在聊），不要打断、也不要报错：把这一轮挂进收件箱，等当前回合收尾再补。
    // 一次执行结果不值得抢用户的话轮。
    if (this.executions.has(id)) return this.queueSystemTurn(session, text, meta);
    // 平台让 Agent 说的话一律**先落盘**再开口，空闲路径也一样。
    //
    // 只留在调用方的参数里是不够的：这一轮随时可能被用户的一句话让位（见 `preemptSystemTurn`），
    // 也可能走到一半进程被杀。指令不落盘，那一轮就人间蒸发——重启核验停在这一步，用户看到的是
    // 「Agent 说正在重启，然后没有下文」。落盘之后，被让位/被杀都只剩「下一轮再说」，不会丢。
    const inboxIds = meta.inboxIds?.length ? meta.inboxIds : await this.persistInstruction(session, text, meta.notice, meta.deliveryKey);
    // 一条也没留下来：这件事已经说出口过了（幂等键命中）。不再开会话——重复汇报要整整一轮的成本，
    // 而它带来的新信息是零。返回会话本身：调用方（等待器）据此照常收尾，不必知道这里什么都没做。
    if (!inboxIds.length) return session;
    // 空闲也不代表「现在就该我说话」：用户可能正在输入框里打字，回车那一刻唯一的回合被他抢走，
    // 他的消息就要等一整轮后台汇报说完。所以先排队，几秒后还没人说话才自己开口。
    if (meta.deferIdle) {
      this.scheduleDrain(id);
      return session;
    }
    // 这些话是不是已经说过了：补发从读到开跑之间隔着几次读盘（这里可能是同一个会话被两次叫醒、
    // 也可能刚被别的回合顺手说掉）。还在盘上才开口——同一件事说两遍比晚几秒更糟。
    if (meta.inboxIds?.length) {
      let still: SessionInboxItem[];
      try {
        still = await readInbox(session.agentRoot, id);
      } catch (error) {
        // 读不出来就**先不开口**：盘上的记录还在，交给下一次补发（不把它记成一次模型失败）。
        console.warn(`[session] 读不出 ${id} 的收件箱，暂缓这一轮：${error instanceof Error ? error.message : String(error)}`);
        return session;
      }
      if (!still.some((item) => inboxIds.includes(item.id))) return session;
    }
    // 落盘这一步会让出事件循环：同一会话的另一次叫醒（后台任务同时结束）可能就在这期间开了轮。
    // 再确认一次，绝不覆盖执行槽位（覆盖会让上一轮的 `settled` 永远不 resolve，所有等待都卡死）。
    if (this.executions.has(id)) return this.queueSystemTurn(session, text, { ...meta, inboxIds });
    if (session.executionStatus === "running") {
      await this.settleStaleExecution(session, "Execution interrupted by server restart");
      // 上面这一下让出了执行权（读盘），回来的路上可能已经有别的回合开跑——例如同一会话的两个后台
      // 任务同时结束，两次叫醒都在这一瞬间醒来。再确认一次，忙就排队，绝不开第二个回合。
      if (this.executions.has(id)) return this.queueSystemTurn(session, text, meta);
    }
    session.status = "active";
    const executionId = randomUUID();
    const controller = new AbortController();
    this.assertAlive(id);
    this.beginExecution(id, executionId, controller);
    try {
      // 平台自己起的一轮：界面要能说出「这不是你发的消息」。
      this.systemTurns.add(id);
      // 这一轮要复述的收件箱项：登记在开跑**之前**，`execute` 就不会把同一批指令再注入一遍；
      // 结清则等这一轮真的说完（见 `consumeDelivered`）。
      this.reportConsumption.set(executionId, { sessionId: id, agentRoot: session.agentRoot, primary: inboxIds, extra: [] });
      this.turnEvents.set(id, []);
      this.turnLogs.set(id, new TurnLog(turnLogFile(session.agentRoot, id, executionId)));
      session.executionStatus = "running";
      session.activeExecutionId = executionId;
      session.lastError = undefined;
      session.updatedAt = new Date().toISOString();
      this.assertAlive(id);
      await this.options.store.update(session);
      this.emitStatus(session);
      void this.execute(id, text, executionId, controller, true)
        .catch((error) => warnLostSession(id, error));
      return session;
    } catch (error) {
      // 同 persistUserMessage：写盘失败时磁盘上没有 running，槽位必须自己还。
      this.releaseFailedExecution(id, executionId);
      throw error;
    }
  }

  /**
   * 会话忙时平台这一轮的落点：先落盘（保证），再插一句话进当前回合（加速）。
   *
   * 顺序不能反：插话成功不等于送达（见 `steeredReports`），而进程在「落盘」与「插话」之间被杀时，
   * 盘上那条记录才是唯一还活着的东西。
   * `meta.inboxIds` 非空表示这些话本来就在收件箱里，不再追加一份。
   */
  private async queueSystemTurn(
    session: Session,
    text: string,
    meta: { notice?: string; inboxIds?: string[]; deferIdle?: boolean; deliveryKey?: string },
  ): Promise<Session> {
    // 这里不用管 `deferIdle`：会话本来就不是空闲的，本来也没在抢谁的回合。
    const ids = meta.inboxIds?.length ? meta.inboxIds : await this.persistInstruction(session, text, meta.notice, meta.deliveryKey);
    // 已经说过的就不往这一轮里插了：插话是「让正在跑的回合多看到一条事实」，同一件事看到两遍只会
    // 让它多回一段。
    if (!ids.length) return session;
    const steeredExecution = await this.trySteer(session, text);
    if (steeredExecution) this.noteSteered(steeredExecution, session, ids);
    return session;
  }

  /**
   * 把一条平台指令写进收件箱，返回它的 id。
   *
   * 只写收件箱、**不碰会话记录**：那条「⏳ 待汇报」占位消息既不是 Agent 说的话，也不参与推理，
   * 而整份快照覆盖写还会把别处刚改的字段盖回去。`notice` 是「一直没能说出口」时那句人话的标题，
   * 没给就截指令首行。
   *
   * `deliveryKey` 是幂等键，返回**空数组**表示这件事已经说过、不必再开口（见 `startSystemTurn` 的
   * 早退）。已经躺在收件箱里（还没说出口）的则不重复写一份，返回那条已有的 id——叫醒照旧。
   */
  private async persistInstruction(session: Session, instruction: string, notice?: string, deliveryKey?: string): Promise<string[]> {
    // 会话可能刚刚被删：不能因为「先把话落盘」又把收件箱/目录建回来。
    this.assertAlive(session.id);
    if (deliveryKey && (await readSaidKeys(session.agentRoot, session.id)).has(deliveryKey)) return [];
    const item: SessionInboxItem = {
      id: randomUUID(),
      instruction,
      notice: notice?.trim() || instruction.replace(/\s+/g, " ").slice(0, 80),
      createdAt: new Date().toISOString(),
      ...(deliveryKey ? { key: deliveryKey } : {}),
    };
    // 判重与落盘在同一个锁里：同一件事同时从两条路进来（退避重试 + 重启后的叫醒）只留一条。
    const appended = deliveryKey
      ? await appendInboxOnce(session.agentRoot, session.id, { ...item, key: deliveryKey })
      : ((await appendInbox(session.agentRoot, session.id, [item])), true);
    this.inboxPending.add(session.id);
    // 有新的事实要说了：「别说」只针对用户当时停下的那一批。新事件一声不吭，比多提一遍更糟。
    this.suppressedReports.delete(session.id);
    // 新结果不该排在一条 64s 的 reoffer 计时器后面。
    this.promoteDrain(session.id);
    if (appended) return [item.id];
    // 盘上已经有同键的一条（还没说出口）：拿它的 id 继续叫醒，不重复写。
    const existing = (await readInbox(session.agentRoot, session.id)).find((entry) => entry.key === deliveryKey);
    return existing ? [existing.id] : [];
  }

  /**
   * 把一条「后台任务结束了」的事实插进正在跑的那一轮，返回**被插进去的那一轮**（没插进去就没有）。
   *
   * 位置由运行时给：模型在「当前这轮的工具调用做完、下一次模型调用之前」读到它，所以它**不会**打断
   * 手上正在跑的命令，也不会缩短这一轮。插不进去（运行时没这能力、handle 已不在跑、这句话被输入
   * 处理器吃掉、它自己抛了）就安静返回——这只是加速，落盘那条记录保证最终会说出来。
   */
  private async trySteer(session: Session, instruction: string): Promise<string | undefined> {
    const live = this.liveHandles.get(session.id);
    // 这一处以前静默返回：事后看到「以为插了、其实没插」，却分不清是运行时没能力、句柄不在、还是判据
    // 太严（2026-11-07 实盘：任务在这一轮中途结束，收件箱进了一条，日志里一个字都没有）。
    if (!live?.adapter.steer) {
      console.log(`[session] 这一轮没有可插话的运行时句柄，改为轮末补说：${session.id}`);
      return undefined;
    }
    try {
      if (await live.adapter.steer(live.handle, instruction)) {
        console.log(`[session] 后台结果已插入正在跑的一轮：${session.id} ${live.executionId}`);
        return live.executionId;
      }
      // 插不进去**必须留痕**：没有这一行，事后只能看到一个「以为插了、其实没插」的收件箱条目，
      // 分不清是运行时没能力、还是判据太严（2026-11-07：找这个根因时日志里一个字都没有）。
      console.warn(`[session] 后台结果没能插进正在跑的一轮，改为轮末补说：${session.id}`);
      return undefined;
    } catch (error) {
      console.warn(`[session] 插话抛错，改为轮末补说：${session.id} ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** 记下「哪几条后台结果进了哪一轮」，收尾时按它判这一轮有没有真的把它们说出去（见 `steeredReports`）。 */
  private noteSteered(executionId: string, session: Session, ids: string[]): void {
    const existing = this.steeredReports.get(executionId);
    // 又一次插话就把「说过」重置：判据必须是**这次**插进去之后它又说了话。一轮里连着插两句时，
    // 前一句引起的那段输出不能当代替后一句的送达证据（后一句可能落在收尾的缝口里，压根没被读到）。
    if (existing) {
      for (const id of ids) if (!existing.ids.includes(id)) existing.ids.push(id);
      existing.replied = false;
      return;
    }
    this.steeredReports.set(executionId, { sessionId: session.id, agentRoot: session.agentRoot, ids: [...ids], replied: false });
  }


  /**
   * 兜底对账：把「有一件事等着说、但没人排补发」的会话捡回来。
   *
   * 只看内存里登记过的会话，不扫目录：每 5 秒把所有会话文件读一遍是不可接受的开销。登记发生在
   * 「先落盘、后登记」之后（`enqueueSystemTurn` 与启动恢复），所以刚发生的不会被漏掉；反过来，
   * 盘上已经空了（别处消费过）会在下一次 `drainInbox` 里自动把登记清掉。
   */
  private sweepInbox(): void {
    for (const id of [...this.inboxPending]) {
      if (this.executions.has(id) || this.draining.has(id) || this.drainTimers.has(id)) continue;
      this.scheduleDrain(id);
    }
  }

  /**
   * 会话空闲后，把收件箱里的待汇报合并成**一轮**说完。
   *
   * 合并是刻意的：三个后台任务同时结束时，用户要的是「三件事的结论」，不是三轮独立的问-答。
   * 忙就再排一次（用户优先），绝不并发开第二轮。
   */
  private async drainInbox(id: string): Promise<void> {
    // 用户叫停过：计时器可能是在停止之前排上的；到点也绝不能自己开口。
    if (this.suppressedReports.has(id)) { this.inboxPending.delete(id); return; }
    // `draining` 挡的是「上一个 drain 正卡在开回合的半路」：那期间收件箱还没消费，第二次进来会
    // 把同一批汇报再说一遍。忙（有回合在跑）则只是往后挪。
    if (this.executions.has(id) || this.draining.has(id)) { this.scheduleDrain(id); return; }
    this.draining.add(id);
    try {
      // 读会话放在 `try` 里：`draining` 是个只会由 `finally` 摘掉的锁，抛在锁外面就等于把这把锁
      // 永久留在原地——该会话从此再也不会补发。
      const session = await this.get(id).catch((error: unknown) => {
        console.warn(`[session] 读不出要补发的会话 ${id}，稍后再试：${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      if (!session) { this.scheduleDrain(id); return; }
      let items: SessionInboxItem[];
      try {
        items = await readInbox(session.agentRoot, id);
      } catch (error) {
        // 读错误不当空：保留登记，晚点再试；绝不能把这一批删掉或记成一次模型失败。
        console.warn(`[session] 读不出 ${id} 的收件箱，稍后重试：${error instanceof Error ? error.message : String(error)}`);
        this.inboxPending.add(id);
        this.scheduleDrain(id, this.reofferDelay());
        return;
      }
      if (!items.length) { this.inboxPending.delete(id); return; }
      // 整批都不值得为它开一轮：用户叫停过的旧结果（等他下次发言）、以及 `quiet` 的事实（本来就不值
      // 一轮）。它们留在盘上，这个会话下次自然开口时跟着那一条进上下文（见 `execute` 的收件箱注入）。
      if (items.every((item) => item.muted || item.quiet)) { this.inboxPending.delete(id); return; }
      // 归档的会话不会自己跳出来说话：它已经不在侧栏里，突然冒出一轮回复比不说更让人意外。
      // 记录留在盘上，取消归档时重新入库（见 `setArchived`）。
      if (session.archived) { this.inboxPending.delete(id); return; }
      // 每条结果就是一行事实：多件就并成几行，不再拼抬头、不再叠「接着说」的话（2026-11-07 简化）。
      const instruction =
        items.length === 1 ? items[0].instruction : items.map((item) => item.instruction).join("\n");
      // 先跑起来，再消费：反过来的话，进程在这两步之间被杀就会把「任务已经结束」这件事实永久
      // 弄丢。重复汇报一次是可修正的噪音，漏掉一次汇报是不可修正的失信。
      try {
        // 把 id 一起交进去：开跑时登记「这一轮要复述哪些项」，说完才结清（见 `consumeDelivered`）。
        // 开跑就删会把「用户插话把这一轮挤掉」变成「这条后台结果永远没人说」。
        await this.startSystemTurn(id, instruction, { inboxIds: items.map((item) => item.id) });
        this.inboxPending.add(id);
      } catch (error) {
        // 没跑起来：项还在盘上，但这次尝试也要计数——否则一个永远起不来的回合会被无限重试。
        this.noteReportFailure(id, items.map((item) => item.id));
        console.warn(`[session] 后台汇报补发失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      this.draining.delete(id);
    }
  }

  /**
   * 排一个补发计时器（每会话一个）。`unref` 让它不拖住进程退出。
   *
   * `reoffer` = 「已提过一次、等很久再提」的长计时器。它只该等那批**已经进过上下文**的结果；
   * 新到的后台结果不能被它拖住（见 `promoteDrain`）。
   */
  private scheduleDrain(id: string, delayMs?: number, reoffer = false): void {
    // 用户刚主动停掉一次自动汇报：不要再自己开口，等他自己说话（那时这些话跟着他那一轮走）。
    if (this.suppressedReports.has(id)) return;
    if (this.drainTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.drainTimers.delete(id);
      void this.drainInbox(id).catch(() => undefined);
    }, delayMs ?? this.options.inboxDrainDelayMs ?? INBOX_DRAIN_DELAY_MS);
    timer.unref?.();
    this.drainTimers.set(id, { timer, reoffer });
  }

  private clearDrainTimer(id: string): void {
    const existing = this.drainTimers.get(id);
    if (existing) { clearTimeout(existing.timer); this.drainTimers.delete(id); }
  }

  /** 新到的后台结果不该排在一条 64s 的 reoffer 计时器后面：把它换回正常延迟。 */
  private promoteDrain(id: string): void {
    if (this.drainTimers.get(id)?.reoffer) this.rescheduleDrain(id);
  }

  /** 「已经提过一次、还差一次」的那批再提一次要等多久（见 {@link INBOX_REOFFER_FACTOR}）。 */
  private reofferDelay(): number { return (this.options.inboxDrainDelayMs ?? INBOX_DRAIN_DELAY_MS) * INBOX_REOFFER_FACTOR; }
  /**
   * 把已有的补发计时器换成新的（同一会话只留最新的那个）。
   *
   * 用在「刚提过一次、该等很久再提」的地方：用户正在聊天时补发会不断往后挪，那些 8 秒的滚动计时器
   * 如果不换掉，就会在他这一轮刚说完 8 秒后把同一件事再说一遍。
   */
  private rescheduleDrain(id: string, delayMs?: number, reoffer = false): void {
    this.clearDrainTimer(id);
    this.scheduleDrain(id, delayMs, reoffer);
  }
  async complete(id: string): Promise<Session> { const session = await this.get(id); if (this.executions.has(id)) throw new ConflictError(`Session has a running execution: ${id}`); return this.setStatus(id, "completed"); }
  /**
   * Delete a session and everything it owns on disk.
   *
   * The transcript JSON is only the visible half: the uploaded/generated attachments and any leftover
   * turn draft live beside it under the Agent root. Dropping just the JSON left those megabytes behind
   * forever, so "deleted" conversations were the largest consumers of the data root.
   */
  async delete(id: string): Promise<void> {
    const session = await this.get(id);
    if (this.executions.has(id)) throw new ConflictError(`Session is busy: ${id}`);
    // 从这里开始，任何「已读到会话、正等着写盘」的平台轮都必须失败，而不是把会话写回来。
    this.markDeleted(id);
    try {
      await this.disposeRuntimeSession(session);
      // Attachments and drafts first: if this throws the session is still listed and the delete can be
      // retried, which is strictly better than a transcript gone but its payload stranded on disk.
      await removeAttachmentDir(session.agentRoot, session.id);
      await removeSessionTurnLogs(session.agentRoot, session.id);
      await removeSessionTraces(session.agentRoot, session.id);
      await removeInbox(session.agentRoot, session.id);
      // 排着的补发也要一起撤：计时器到点会来读一个已经不存在的会话，然后每隔几秒再试一次。
      this.clearDrainTimer(session.id);
      this.inboxPending.delete(session.id);
      this.systemTurns.delete(session.id);
      this.reportAttempts.delete(session.id);
      this.suppressedReports.delete(session.id);
      for (const [executionId, record] of this.reportConsumption) if (record.sessionId === session.id) this.reportConsumption.delete(executionId);
      for (const [executionId, record] of this.steeredReports) if (record.sessionId === session.id) this.steeredReports.delete(executionId);
      await this.options.store.delete(id);
    } catch (error) {
      // 删除失败：会话还在，不能让它被墓碑锁 60 秒（用户重试删除/继续发消息都得能用）。
      this.clearDeleted(id);
      throw error;
    }
  }
  /**
   * 置顶 / 取消置顶。故意**不动** `updatedAt`：列表顺序按 `updatedAt` 排，置顶要的是「排到前面
   * 但组内保持原序」，改 `updatedAt` 会把会话在置顶组里也顶到最前，还会把「最近活动」时间说错。
   */
  async setPinned(id: string, pinned: boolean): Promise<Session> { const session = await this.get(id); session.pinned = pinned; await this.options.store.update(session); return session; }
  /**
   * 一次性纯文本调用：不建消息、不落盘、不给工具，用完立即 dispose。
   *
   * 渠道用它判定「这句话是不是要求换会话」这类轻量分类。**失败与超时都返回 `undefined`**——
   * 调用方一律按"没判断出来"处理（不换会话），绝不因为判定不出而把用户消息吞掉。
   */
  async oneShotText(sessionId: string, prompt: string, timeoutMs = 4_000): Promise<string | undefined> {
    const session = await this.get(sessionId).catch(() => undefined);
    if (!session) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const runtime = await this.runtimeFor(session);
      const connections = await this.options.modelConnections.listForRuntime();
      return await runOneShotPrompt({
        runtime,
        agentPath: session.agentRoot,
        // 独立 sessionId：别让这个一次性会话和真会话共用附件/工作目录。
        sessionId: `${session.id}-oneshot`,
        agentRevision: session.agentRevision,
        model: session.model,
        signal: controller.signal,
        connections,
      }, prompt);
    } catch (error) {
      console.warn(`[warn] 一次性模型调用失败（按未判定处理）：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async setArchived(id: string, archived: boolean): Promise<Session> {
    const session = await this.get(id);
    session.archived = archived;
    session.updatedAt = new Date().toISOString();
    await this.options.store.update(session);
    // 归档：撤掉排着的补发，不再自动开回合；取消归档：盘上还有待汇报就重新排上。
    this.clearDrainTimer(id);
    if (archived) { this.inboxPending.delete(id); return session; }
    let hasPending = false;
    // `quiet` 的不算：取消归档不该因为一条「下次看的时候知道」的事实就给用户开一轮。
    try { hasPending = (await readInbox(session.agentRoot, id)).some((item) => !item.muted && !item.quiet); }
    catch (error) {
      // 读不出来就当成「有账」：交给 drain 重试，别因为一次读盘失败把待汇报当成没有。
      console.warn(`[session] 读不出 ${id} 的收件箱，取消归档后稍后重试：${error instanceof Error ? error.message : String(error)}`);
      hasPending = true;
    }
    if (hasPending) {
      this.inboxPending.add(id);
      this.scheduleDrain(id);
    }
    return session;
  }
  /**
   * Renames a conversation. Unlike the config setters (model/runtime/thinking), a title is pure UI
   * metadata and never reaches the Runtime, so the live runtime session is left untouched — no
   * context rebuild, and it works while a turn is running. An empty title clears back to the derived
   * label. The length cap keeps a pasted wall of text from becoming a session file's title.
   */
  async setTitle(id: string, title: string): Promise<Session> { const session = await this.get(id); const trimmed = title.trim().slice(0, SESSION_TITLE_MAX); session.title = trimmed || undefined; session.updatedAt = new Date().toISOString(); await this.options.store.update(session); return session; }
  /**
   * Rebinds a live session to another Runtime. The previous Runtime session cannot follow, so
   * its handle is cleared and the next send rebuilds it from this session's history — the same
   * path already used when the model changes or the server restarts.
   */
  async setRuntime(id: string, runtime: string, model?: string): Promise<Session> {
    const next = runtime.trim();
    if (!next) throw new Error("Runtime is required");
    if (!this.options.runtimes.has(next)) throw new Error(`Runtime not registered: ${next}`);
    const session = await this.get(id);
    if (this.executions.has(id)) throw new ConflictError(`Session is busy: ${id}`);
    await this.disposeRuntimeSession(session);
    session.runtime = next;
    if (model !== undefined) session.model = model.trim() || undefined;
    session.runtimeSessionId = undefined;
    session.updatedAt = new Date().toISOString();
    await this.options.store.update(session);
    return session;
  }

  async setModel(id: string, model: string): Promise<Session> { const trimmed = model.trim(); if (!trimmed) throw new Error("Model is required"); const session = await this.get(id); if (this.executions.has(id)) throw new ConflictError(`Session is busy: ${id}`); await this.disposeRuntimeSession(session); session.model = trimmed; session.runtimeSessionId = undefined; session.updatedAt = new Date().toISOString(); await this.options.store.update(session); return session; }
  async setPermissions(id: string, permissions: RuntimePermissionConfig): Promise<Session> { if (!PERMISSION_PRESETS.includes(permissions.preset)) throw new Error(`Invalid permission preset: ${permissions.preset}`); const session = await this.get(id); if (this.executions.has(id)) throw new ConflictError(`Session is busy: ${id}`); await this.disposeRuntimeSession(session); session.permissions = { preset: permissions.preset, approval: permissions.approval ?? "never" }; session.runtimeSessionId = undefined; session.updatedAt = new Date().toISOString(); await this.options.store.update(session); return session; }
  /**
   * Thinking effort is Session configuration, not a Runtime capability the platform can switch
   * mid-session: the handle is cleared so the next send rebuilds with the new level.
   */
  async setThinkingEffort(id: string, effort: ThinkingEffort): Promise<Session> { if (!isThinkingEffort(effort)) throw new Error(`Invalid thinking effort: ${effort}`); const session = await this.get(id); if (this.executions.has(id)) throw new ConflictError(`Session is busy: ${id}`); await this.disposeRuntimeSession(session); session.thinkingEffort = effort; session.runtimeSessionId = undefined; session.updatedAt = new Date().toISOString(); await this.options.store.update(session); return session; }
  async abort(id: string): Promise<Session> {
    // 等发送方把 user message 落盘：否则这里读到的是发送前的快照，下面的写回会把刚发的消息抹掉
    // （见 pendingPersists 的说明）。
    await this.pendingPersists.get(id)?.catch(() => undefined);
    // 用户按了停止 = 这个会话「现在别自己开口」：不问停的是平台汇报轮还是他自己那一轮。
    // 只压制系统轮时，他停掉自己那一轮之后 INBOX_DRAIN_DELAY_MS（2s）补发就自己另开一轮，界面上看
    // 就是「点了停止还在想」（证据见 runtime/designs/stop-mute.design.yaml）。汇报不丢：收件箱留着，
    // 他下一次开口时跟着那一轮一起说（`persistUserMessage` 解除这个标记）。也别把用户的「停」记成
    // 一次「说不出口」的失败（失败三次本该是一句真话，而不是他连按三次停止）。
    const wasSystemTurn = this.systemTurns.has(id);
    this.suppressedReports.add(id); this.reportAttempts.delete(id); this.clearDrainTimer(id);
    const session = await this.get(id);
    // 落到盘上：重启/部署后进程里的 suppressedReports 会丢，盘上的「别说」不能跟着丢。
    void setInboxMuted(session.agentRoot, id, true).catch((error: unknown) => console.warn(`[session] 标记收件箱已叫停失败：${error instanceof Error ? error.message : String(error)}`));
    // **平台侧取消先做，而且不等运行时。** 顺序是这条命令的全部意义：`controller.abort()` 才是让这一轮
    // 结束、让界面变回空闲的那一步，而通知运行时是一次**可能永不返回**的外部调用——pi 的
    // `AgentSession.abort()` 会 `await waitForIdle()`（等这一轮彻底安静，含正在跑的工具），任何一处不响应
    // 取消信号，它就永远不 resolve。曾经把它放在前面：用户点停止 → 请求挂在运行时 → controller 永不
    // abort、状态永不写 cancelled、超出前端 8s 超时后还被误判成离线，界面看上去就是「点了没反应」，
    // 而且取消后进度看门狗会自锁（`handle.aborting`），只剩 24 小时的轮次超时能救 → 只能重启平台。
    const execution = this.executions.get(id);
    const wasRunning = Boolean(execution) || session.executionStatus === "running";
    if (wasRunning) {
      if (execution) this.stopped.add(execution.id);
      execution?.controller.abort();
      const latest = await this.get(id);
      const executionId = latest.activeExecutionId;
      if (executionId) { await this.turnLogs.get(id)?.flush(); const text = await readTurnLogText(session.agentRoot, id, executionId); if (text.trim()) this.appendDraftOnce(latest, text, "cancelled", executionId); }
      latest.executionStatus = "cancelled";
      latest.lastError = wasSystemTurn ? SYSTEM_REPORT_CANCELLED : "Execution cancelled by user";
      if (executionId) this.setMessageStatus(latest, executionId, "cancelled");
      latest.activeExecutionId = undefined; latest.updatedAt = new Date().toISOString();
      await this.options.store.update(latest);
      this.emitStatus(latest, executionId);
    }
    // 运行时那一步是**尽力而为**：带上界、失败只记日志。它超时说明运行时已经不听使唤，下一轮 `send`
    // 会重建会话（`resumeSession` 抛错 → `createSession`），绝不能让它把「停止」本身拖住。
    this.abortRuntimeQuietly(session);
    return this.setStatus(id, "aborted");
  }
  /**
   * 通知运行时停止它自己那一轮，**不阻塞调用方**。
   *
   * 所有适配器的 `abort()` 都是「让 runtime 侧安静下来」，语义上是外部 I/O：进程型要等退出、SDK 型要
   * 等 idle。给它一个上界（{@link RUNTIME_ABORT_TIMEOUT_MS}），超时就只留一行日志——平台的取消已经
   * 生效了，这里只是收尾。
   */
  private abortRuntimeQuietly(session: Session): void {
    const runtime = this.options.runtimes.has(session.runtime) ? this.options.runtimes.get(session.runtime) : undefined;
    if (!session.runtimeSessionId || !runtime?.capabilities().cancel) return;
    const runtimeSessionId = session.runtimeSessionId;
    void (async () => {
      const work = (async () => {
        const connections = await this.options.modelConnections.listForRuntime();
        const handle = await runtime.resumeSession(runtimeSessionId, this.runtimeContext(session, connections));
        await runtime.abort(handle);
      })();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), RUNTIME_ABORT_TIMEOUT_MS); timer.unref?.(); });
      try {
        const result = await Promise.race([work.then(() => "done" as const), timeout]);
        if (result === "timeout") console.warn(`[session] 运行时 ${session.runtime} 在 ${RUNTIME_ABORT_TIMEOUT_MS}ms 内没有确认停止（平台侧已取消，下一轮会重建会话）：${session.id}`);
      } catch (error) {
        // 运行时可能早就没了（进程退出、句柄过期）：取消已经生效，这里的失败不需要惊动用户。
        console.log(`[session] 运行时 ${session.runtime} 取消时报告：${error instanceof Error ? error.message : String(error)}`);
      } finally { if (timer) clearTimeout(timer); }
    })();
  }
  /** Register an in-flight turn; its `settled` resolves when `execute` frees the slot. */
  private beginExecution(id: string, executionId: string, controller: AbortController): void {
    // 一个会话同时只跑一轮是硬约束。覆盖槽位会让前一回合的 `settled` 永远不 resolve——所有
    // `awaitIdle` 的调用方（用户下一条消息、补发）从此卡死，而界面上只看得到「一条回复没结束」。
    const running = this.executions.get(id);
    if (running) throw new ConflictError(`Session has a running execution: ${id} (${running.id})`);
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    this.executions.set(id, { id: executionId, controller, settled, settle });
  }

  /**
   * `beginExecution` 之后、`execute` 真正开跑之前的失败回滚。
   *
   * 这条路径上会话还没写成 `running`，`abort()` 不会 abort controller，`awaitIdle` 也就永远等不到
   * 释放；一次写盘失败（EPERM/ENOSPC）会把会话永久锁成 `Session is busy`，连收件箱都 drain 不动。
   * 所以这里必须把槽位和这一轮已经登记的临时状态一起还回去。
   */
  private releaseFailedExecution(id: string, executionId: string): void {
    const execution = this.executions.get(id);
    if (execution?.id !== executionId) return; // 槽位已经属于别的轮次：不要动它
    this.executions.delete(id);
    execution.settle();
    this.systemTurns.delete(id);
    this.reportConsumption.delete(executionId);
    this.steeredReports.delete(executionId);
    this.preempted.delete(executionId);
    this.stopped.delete(executionId);
    if (this.liveHandles.get(id)?.executionId === executionId) this.liveHandles.delete(id);
    this.turnEvents.delete(id);
    this.turnLogs.delete(id);
    this.lastTurnEventAt.delete(id);
  }

  /** 标记会话正在被删除（短 TTL）；写盘路径用它挡住「删除瞬间的复活」。 */
  private markDeleted(id: string): void {
    const existing = this.tombstones.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => this.tombstones.delete(id), 60_000);
    timer.unref?.();
    this.tombstones.set(id, timer);
  }

  private clearDeleted(id: string): void {
    const timer = this.tombstones.get(id);
    if (timer) clearTimeout(timer);
    this.tombstones.delete(id);
  }

  private assertAlive(id: string): void {
    if (this.tombstones.has(id)) throw new NotFoundError(`Session not found: ${id}`);
  }

  /**
   * Wait out a turn the user already stopped; fail only if a LIVE turn owns the Session.
   *
   * `Session is busy` used to be thrown whenever the registry held a slot — including the slot of a
   * turn whose abort had already been issued. The UI showed the Session as idle (abort had written
   * `executionStatus: cancelled`), yet every new message was rejected, and nothing was running that
   * could ever clear it: the conversation was unusable until a restart. An aborted turn's Runtime is
   * already killed, so waiting for it — and, if it overstays, taking the slot — is what the caller
   * means by "send".
   */
  private async awaitIdle(id: string): Promise<void> {
    const execution = this.executions.get(id);
    if (!execution || !execution.controller.signal.aborted) return;
    await Promise.race([execution.settled, new Promise<void>((resolve) => { setTimeout(resolve, ABORT_SETTLE_GRACE_MS).unref(); })]);
    const still = this.executions.get(id);
    if (still?.id === execution.id && still.controller.signal.aborted) {
      console.warn(`[session] aborted turn still owned the session after ${ABORT_SETTLE_GRACE_MS}ms; releasing it so the session stays usable: ${id}`);
      this.executions.delete(id);
      execution.settle();
    }
  }

  /**
   * 等「已经结束、但槽位还没释放」的那几十毫秒过去。
   *
   * `execute` 的顺序是：先把终态写盘（`executionStatus: succeeded`），`finally` 里才删槽位。
   * 这中间有一个真实窗口：界面已经是「空闲」，可 `executions` 还占着，下一句话直接被拒成
   * "Session is busy"——用户没做错任何事，却发不出去。本机 I/O 快，窗口小到看不见；CI 上磁盘慢
   * 就必现（2026-12-04 在 GitHub Runner 上 4 条用例因此变红）。
   *
   * 判据用**盘上的状态**而不是计时：盘上说还在跑，就是真在跑，立刻返回让调用方报 busy（不耽误
   * 「并发发送必须被拒」那条不变式）；盘上说已经结束了，才等槽位。
   */
  private async awaitReleased(id: string): Promise<void> {
    const execution = this.executions.get(id);
    if (!execution) return;
    const snapshot = await this.get(id).catch(() => undefined);
    // 真在跑（或读不出状态）：不替调用方决定，交给下面的 `executions.has` 报 busy。
    if (!snapshot || snapshot.executionStatus === "running") return;
    await Promise.race([execution.settled, new Promise<void>((resolve) => { setTimeout(resolve, RELEASE_GRACE_MS).unref(); })]);
  }

  private async execute(sessionId: string, prompt: string, executionId: string, controller: AbortController, promptNotInTranscript = false): Promise<TurnOutcome> {
    let unsubscribe: AgentEventUnsubscribe | undefined;
    /** 会话文件没写成 → 本轮草稿是回复的唯一拷贝，`finally` 里不能删（见 catch 分支）。 */
    let keepDraft = false;
    /** 归档 trace 需要的元信息；`get` 失败时会是 undefined，那就退回原来的"删草稿"。 */
    let traceOwner: { agentRoot: string; agent: string } | undefined;
    /** 本轮的结局，按真实分支填写；默认 `unknown`（比如被新一轮挤掉、提前返回的路径）。 */
    let traceOutcome: TraceOutcome = "unknown";
    let traceError: string | undefined;
    /** 这一轮是被用户的话让位（而不是用户按停止、也不是失败）。 */
    let preemptedTurn = false;
    // The buffers this turn owns. A turn released early (see `awaitIdle`) can outlive its slot while
    // the next turn already owns them; an unconditional `delete` in `finally` would then wipe the
    // newer turn's replay buffer and close its draft log out from under it.
    const ownEvents = this.turnEvents.get(sessionId);
    const ownLog = this.turnLogs.get(sessionId);
    try {
      const session = await this.get(sessionId); const connections = await this.options.modelConnections.listForRuntime(); await this.healModel(session, connections); const runtime = await this.runtimeFor(session); let handle: RuntimeSession; let rebuilt = false;
      traceOwner = { agentRoot: session.agentRoot, agent: session.agent };
      const assetsFingerprint = await fingerprintInjectedAssets(session.agentRoot).catch(() => undefined);
      const assetsStale = assetsFingerprint !== undefined && session.assetsFingerprint !== assetsFingerprint;
      if (session.runtimeSessionId && assetsStale) { await this.disposeRuntimeSession(session); session.runtimeSessionId = undefined; }
      if (!session.runtimeSessionId) await this.refreshAgentRevision(session);
      const context = this.runtimeContext(session, connections);
      if (!session.runtimeSessionId) { handle = await runtime.createSession(context); rebuilt = true; session.runtimeSessionId = handle.id; }
      else { try { handle = await runtime.resumeSession(session.runtimeSessionId, context); } catch { handle = await runtime.createSession(context); rebuilt = true; session.runtimeSessionId = handle.id; } }
      if (rebuilt) { if (assetsFingerprint !== undefined) session.assetsFingerprint = assetsFingerprint; session.updatedAt = new Date().toISOString(); await this.options.store.update(session); }
      this.liveHandles.set(sessionId, { executionId, adapter: runtime, handle });
      let maxInputTokens: number | undefined; if (session.model && runtime.getModelContextLimit) { try { maxInputTokens = await runtime.getModelContextLimit(session.model); } catch {} }
      // A Runtime that does NOT keep its own cross-turn context (`sessionResume !== true` — codex and the
      // `*-headless` CLIs: each send starts a fresh process) has no history to continue from. The platform
      // must hand it the projected transcript EVERY turn, or a short reply ("A", "批准") arrives with
      // nothing to refer to and reads as an empty task. A Runtime that does keep context is unchanged:
      // it gets just the new text. This is what `sessionResume` is declared for.
      const runtimeKeepsContext = runtime.capabilities().sessionResume === true;
      let sendPrompt = prompt;
      if (rebuilt || !runtimeKeepsContext) {
        sendPrompt = await this.buildProjectedPrompt(session, runtime, maxInputTokens, controller.signal, connections);
        // A system turn's instruction is not part of the transcript, so a rebuilt/projected prompt
        // must carry it explicitly or a non-resuming Runtime would receive an empty task.
        if (promptNotInTranscript) sendPrompt = `${sendPrompt}\n\n${prompt}`;
      }
      // Re-read agent.md and skills/ every turn, so an Evolution commit is live next turn. The control
      // contract tells the Agent how to request a restart (and to announce it in its reply first).
      const control = controlContract(session.id);
      // 后台任务契约：跨回合任务先登记再承诺（到点由 JobWaiter 叫醒本会话）。
      const job = jobContract(session.id, session.agent);
      // 记忆上限**每回合**重新解析（智能体可覆盖全局）：改完设置下一轮就生效，不用重启。
      // 读不到就用内置默认 —— 一个读不动的设置文件不该让整回合发不出去。
      let budgets = DEFAULT_MEMORY_BUDGETS;
      if (this.options.settings) {
        try { budgets = await this.options.settings.memoryBudgets(session.agentRoot); }
        catch (error) { console.warn(`[settings] 读取 ${session.agent} 的记忆上限失败，本轮用内置默认：${error instanceof Error ? error.message : String(error)}`); }
      }
      // 待汇报的后台结果**跟着这一轮走**：任何一轮（用户发的、平台兜底的）开跑时都看一眼收件箱，
      // 有就顺带说一句——不必等会话空闲，也不必专门为它开一轮。平台兜底那一轮自己要说的那些
      // （`primary`）已经在 prompt 里了，这里只补上没进过这一轮的。
      const record = this.reportConsumption.get(executionId);
      const known = new Set([...(record?.primary ?? []), ...(record?.extra ?? [])]);
      let inboxItems: SessionInboxItem[] = [];
      try { inboxItems = await readInbox(session.agentRoot, session.id); }
      catch (error) {
        // 读不出来就这一轮先不带 digest：盘上的记录还在，收尾后会再排一次补发。
        console.warn(`[session] 读不出 ${session.id} 的收件箱，本轮不带待汇报：${error instanceof Error ? error.message : String(error)}`);
      }
      const pending = inboxItems.filter((item) => !known.has(item.id));
      if (pending.length) {
        // 待汇报的后台结果就贴在用户这一轮后面，一行一件事实，不附「怎么说」的要求。
        sendPrompt = `${sendPrompt}\n\n${pending.map((item) => item.instruction).join("\n")}`;
        // 平台自己起的这一轮（重启核验）与用户那一轮不同：指令是平台下的，回复也就这一份，说了就是
        // 说到了——记进 `primary`，说完即结清。记成 `extra` 的话，平台会按「验不了提没提」再补说一遍，
        // 用户看到的就是同一件事被报两遍（8 秒后专门开一轮把上一条回复再概括一次）。
        const ids = pending.map((item) => item.id);
        const platformTurn = this.systemTurns.has(sessionId);
        const target = record ?? { sessionId: session.id, agentRoot: session.agentRoot, primary: [] as string[], extra: [] as string[] };
        (platformTurn ? target.primary : target.extra).push(...ids);
        this.reportConsumption.set(executionId, target);
      }
      // 稳定块（记忆 + 能力清单）只在「模型眼前没有或已过期」时重发：首轮、资产/记忆变了、Runtime
      // 会话重建，以及每轮都重建上下文的 Runtime（codex / `*-headless`）。其余轮只带 gene + 环境，
      // 省掉每轮约 4K 字符，也让同一份规则不在历史里堆 N 份。指纹读不到就当作变了（宁可多发）。
      const memoryFingerprint = await fingerprintInjectedMemory(session.agentRoot).catch(() => undefined);
      // 面板清单也进失效判据：Agent 常在回合中间新建面板，而稳定块只在指纹变化时重发。不把清单算进来，
      // 它写完的那个面板要等最多 STABLE_AGE_LIMIT 轮才出现在自己的注入里（设计 32 §4.2）。
      const panelFingerprint = await listPanels(session.agentRoot).then((list) => panelSignature(list.panels)).catch(() => undefined);
      // 上限也算失效判据：注入正文的截断点与「超限多少字符」都随 `budgets` 变（每回合从设置重新解析），
      // 只看内容指纹的话，改完上限模型还在看旧截断版本，最长要等 STABLE_AGE_LIMIT 轮。
      const stableKey = `${session.runtimeSessionId ?? ""}:${assetsFingerprint ?? ""}:${memoryFingerprint ?? ""}:${panelFingerprint ?? ""}:${budgets.hot}/${budgets.index}`;
      // 稳定块补发的三种理由：Runtime 刚压缩过上下文（模型眼前那块没了）、连续多轮没带（没信号的
      // Runtime 兜底）、以及指纹/上限/会话变了。前两种都是「可能已经丢了」，所以还要额外告它一句为什么。
      const compacted = this.contextCompacted.has(session.id);
      const age = (this.stableAge.get(session.id) ?? 0) + 1;
      const stale = age > STABLE_AGE_LIMIT;
      const stable = compacted || stale || rebuilt || !runtimeKeepsContext || assetsFingerprint === undefined || memoryFingerprint === undefined || panelFingerprint === undefined || this.stableInjected.get(session.id) !== stableKey;
      const notice = compacted ? COMPACTION_NOTICE : stale ? STALE_NOTICE : undefined;
      // 两种「可能丢了」的时机都附带一句：状态文件在哪。它只在真正的拐点上付一次钱，不是每轮都发——
      // 把目标每轮注入才是漂移的另一个来源（目标本身会变），所以这里只指路，不代它记。
      const noticeWithState = notice ? `${notice}\n\n${sessionStateNotice(sessionStatePath(session.agentRoot, session.id))}` : undefined;
      const genePlacement = this.options.settings?.genePlacement?.();
      // 交付目录先建出来：注入了「写这里」就真得有这个目录——Agent 的交付工具不止 write 一种，
      // cp / python / 重定向都不会替它建父目录。
      await ensureAttachmentDir(session.agentRoot, session.id);
      // 回答语言取「最近一条有语言信号的用户消息」：用户回「ok」「继续」时本轮没有信号，只看这一轮
      // 就不加提示、于是又可能第一句跑成英文。回溯到最近一条能判定的用户消息，语言才稳。
      let replyLanguage: ReplyLanguage | null = null;
      for (let i = session.messages.length - 1; i >= 0 && !replyLanguage; i -= 1) {
        const message = session.messages[i];
        if (message?.role !== "user" || !message.text) continue;
        replyLanguage = detectReplyLanguage(message.text);
      }
      sendPrompt = await injectCore(session.agentRoot, sendPrompt, [workspaceContract(attachmentDir(session.agentRoot, session.id)), ...(control ? [control] : []), ...(job ? [job] : [])], budgets, { stable, ...(noticeWithState ? { notice: noticeWithState } : {}), ...(genePlacement ? { genePlacement } : {}), language: languageDirective(replyLanguage) });
      const outcome = await this.awaitTurn(sessionId, runtime, handle, sendPrompt, controller, (unsub) => (unsubscribe = unsub)); const latest = await this.get(sessionId); if (latest.activeExecutionId !== executionId) return outcome; if (controller.signal.aborted || latest.status === "aborted" || latest.status === "completed") { if (this.preempted.has(executionId) || this.stopped.has(executionId)) traceOutcome = "cancelled"; return outcome; }
      // 只有真的发出去了才记下这轮带了哪个版本：发之前写，发送失败就会以为模型看过了。
      if (stable) this.stableInjected.set(session.id, stableKey);
      this.stableAge.set(session.id, stable ? 0 : age);
      if (compacted) this.contextCompacted.delete(session.id);
      switch (outcome.kind) {
        case "completed": {
          this.setMessageStatus(latest, executionId, "completed");
          const produced = await this.collectProducedAttachments(latest);
          latest.messages.push({ id: randomUUID(), role: "assistant", text: outcome.content, ...(produced.length ? { attachments: produced } : {}), status: "completed", executionId, createdAt: new Date().toISOString() });
          latest.executionStatus = "succeeded";
          latest.lastError = undefined;
          traceOutcome = "completed";
          break;
        }
        case "error": {
          // The streamed text is real output: a wedged/stalled turn that produced an answer before it
          // died must keep it, or the reply the user already read disappears from the transcript.
          this.setMessageStatus(latest, executionId, "failed");
          const partial = outcome.content?.trim();
          // 平台汇报轮的半截输出没人要过，而且这批结果会重试；留着只会变成断掉的「报告」气泡。
          if (partial && !this.systemTurns.has(sessionId)) this.appendDraftOnce(latest, partial, "failed", executionId);
          latest.executionStatus = "failed"; latest.lastError = outcome.message;
          traceOutcome = "failed"; traceError = outcome.message;
          break;
        }
        case "cancelled": {
          // Aborting a wedged turn must not erase what it already streamed — the draft the user was
          // reading is the only copy of it (see the same reasoning on the `error` branch).
          // 例外：这一轮是**被用户的话让位**的平台汇报（见 `preemptSystemTurn`）——用户从没要过
          // 这段输出，留着就是一条说到一半的气泡，下一句回复还得跟它并排站着。
          preemptedTurn = this.preempted.has(executionId);
          this.setMessageStatus(latest, executionId, "cancelled");
          const partial = outcome.content?.trim();
          if (partial && !preemptedTurn) this.appendDraftOnce(latest, partial, "cancelled", executionId);
          latest.executionStatus = "cancelled";
          latest.lastError = preemptedTurn ? undefined : this.systemTurns.has(sessionId) ? SYSTEM_REPORT_CANCELLED : "Execution cancelled";
          traceOutcome = "cancelled"; break;
        }
      }
      latest.activeExecutionId = undefined; latest.updatedAt = new Date().toISOString(); await this.options.store.update(latest);
      this.emitStatus(latest, executionId);
      return outcome;
    } catch (error) {
      // 落到这里的多半不是执行失败，而是**存盘失败**（原子写 rename 被别的进程占着）。此时
      // `get` 读到的是磁盘上的旧快照（本类没有内存态），本轮已经产生的回复只在内存对象和 ndjson
      // 草稿里——不把草稿折回来，用户刚读到的那条回复会随这次写失败一起消失（2026-10-18 Windows
      // `EPERM: operation not permitted, rename` 事故）。
      const latest = await this.get(sessionId);
      if (latest.activeExecutionId !== executionId) return { kind: "error", message: String(error) };
      const message = error instanceof Error ? error.message : String(error);
      traceOwner = { agentRoot: latest.agentRoot, agent: latest.agent };
      const aborted = controller.signal.aborted;
      preemptedTurn = this.preempted.has(executionId);
      traceOutcome = aborted ? "cancelled" : "failed";
      traceError = message;
      this.setMessageStatus(latest, executionId, aborted ? "cancelled" : "failed");
      if (!preemptedTurn && !this.systemTurns.has(sessionId) && !latest.messages.some((item) => item.executionId === executionId && item.role === "assistant")) {
        await this.turnLogs.get(sessionId)?.flush();
        const draft = await readTurnLogText(latest.agentRoot, sessionId, executionId);
        if (draft.trim()) latest.messages.push({ id: randomUUID(), role: "assistant", text: draft, status: aborted ? "cancelled" : "failed", executionId, createdAt: new Date().toISOString() });
      }
      latest.executionStatus = aborted ? "cancelled" : "failed"; latest.lastError = message; latest.updatedAt = new Date().toISOString(); latest.activeExecutionId = undefined;
      // 这次写如果又失败，也不能把「本轮失败」本身变成一个 rejection：错误必须回到调用方，
      // 而草稿要留给启动恢复（`settleStaleExecution`）下次再折一次。
      await this.options.store.update(latest).catch(() => { keepDraft = true; });
      this.emitStatus(latest, executionId);
      return { kind: aborted ? "cancelled" : "error", message };
    }
    finally {
      unsubscribe?.();
      // 必须在删标记之前读：下面要靠它分辨「这一轮是平台在汇报」还是「用户自己那一轮带着待汇报」。
      const wasSystemTurn = this.systemTurns.has(sessionId);
      const execution = this.executions.get(sessionId);
      if (execution?.id === executionId) { this.executions.delete(sessionId); execution.settle(); this.systemTurns.delete(sessionId); }
      if (this.liveHandles.get(sessionId)?.executionId === executionId) this.liveHandles.delete(sessionId);
      // 槽位一空就看一眼收件箱：后台任务的汇报趁现在补，但晚几秒——用户想接着说，先让人说。
      const preemptedNow = this.preempted.delete(executionId);
      this.stopped.delete(executionId);
      const steered = this.steeredReports.get(executionId);
      this.steeredReports.delete(executionId);
      // 插进这一轮的后台结果：它之后又说了话，就说明它真在这一轮里读到了（像读到一个工具结果）——
      // 并进本轮的「说到过」里，本轮说完即结清，不再另开一轮补说。没再说话、或这一轮没说完，一条都
      // 不算：记录原样留在盘上，等下一次自然开口。
      if (steered?.replied && traceOutcome === "completed") this.adoptSteered(executionId, steered);
      const report = this.reportConsumption.get(executionId);
      if (report) {
        // 说完了：结账，别排下一次（否则立刻把同一批再说一遍）。
        if (traceOutcome === "completed") void this.consumeDelivered(executionId);
        // 被用户的话让位：这批没丢（还在盘上），马上会跟着用户刚开口的那一轮一起说。
        // 不写「别说」、也不记失败——用户不是在叫停，他只是在说话。
        else if (preemptedNow) {
          this.reportConsumption.delete(executionId);
          this.inboxPending.add(sessionId);
          this.rescheduleDrain(sessionId, this.reofferDelay(), true);
        }
        // 平台汇报轮没说完。用户主动按了停止 ≠ 说不出口：不再自动重来、也不计失败次数。
        else if (wasSystemTurn) {
          this.reportConsumption.delete(executionId);
          if (traceOutcome === "cancelled") {
            this.suppressedReports.add(sessionId);
            this.reportAttempts.delete(sessionId);
          } else this.noteReportFailure(sessionId, [...report.primary, ...report.extra]);
        }
        // 用户自己那一轮带着待汇报却没说完：不计数（他可能只是想打断自己那句话），把本轮的
        // 消费记录摘掉，交给下一次调度。
        else {
          this.reportConsumption.delete(executionId);
          if (!this.executions.has(sessionId)) this.scheduleDrain(sessionId);
        }
      } else if (!this.executions.has(sessionId)) this.scheduleDrain(sessionId);
      if (this.turnEvents.get(sessionId) === ownEvents) this.turnEvents.delete(sessionId);
      if (this.turnLogs.get(sessionId) === ownLog) this.turnLogs.delete(sessionId);
      if (!this.executions.has(sessionId)) this.lastTurnEventAt.delete(sessionId);
      if (keepDraft) await ownLog?.close({ keepDraft });
      // 归档 trace：草稿里的工具轨迹是这轮"到底干了什么"的唯一硬证据，落成独立文件后再删草稿。
      // 归档本身 best-effort（`TurnLog.close` 内部吞掉一切异常），失败时退回原来的删除行为。
      else {
        const reasoningMode = this.options.settings?.traceReasoning?.();
        await ownLog?.close({
          ...(traceOwner ? { trace: { ...traceOwner, sessionId, executionId, outcome: traceOutcome, ...(traceError ? { error: traceError } : {}), ...(promptNotInTranscript ? {} : { prompt }), ...(reasoningMode ? { reasoningMode } : {}) } } : {}),
        });
      }
    }
  }
  /**
   * 把「已经在这一轮里消化掉」的插话并进本轮的交付记录，走同一条结清路径（{@link consumeDelivered}）。
   *
   * 并进 `primary` 而不是 `extra`：这一批要的判据是「像读到一个工具结果那样，读到就算说过」，不应
   * 再走「提两次」——那会让它紧接着又说一遍，正好是用户最烦的那种重复。
   */
  private adoptSteered(executionId: string, steered: { sessionId: string; agentRoot: string; ids: string[] }): void {
    const record = this.reportConsumption.get(executionId)
      ?? { sessionId: steered.sessionId, agentRoot: steered.agentRoot, primary: [], extra: [] };
    record.extra = record.extra.filter((id) => !steered.ids.includes(id));
    for (const id of steered.ids) if (!record.primary.includes(id)) record.primary.push(id);
    this.reportConsumption.set(executionId, record);
  }

  /**
   * 一轮真的说完之后，把这一轮「已经说到」的收件箱项删掉。
   *
   * 按 id 逐条删而不是清空文件：补发跑着的那几百毫秒里新到的后台结果不该被顺手删掉。
   *
   * 送到没送到，分两种：这一轮**为说它而生**（`primary`：专为汇报开的一轮、重试、补发、平台发起
   * 的重启核验轮）——说完了那句回复就是用户读到的东西，结清；只是**顺手携带**（`extra`：用户自己
   * 那句话）——平台验不了他到底提没提，只记一次「提过」，下一次再提一次才结清。宁可多说一遍，
   * 不可静默弄丢；但平台自己下的那一轮不算「验不了」——它本就被要求说，说来两遍只是噪音。
   *
   * 没结清的不在几秒后重来：它已经进过一轮上下文，再提的机会是**下一次自然开口**，兜底才等
   * `INBOX_REOFFER_FACTOR` 倍（见 `reofferDelay`）。否则就成了「8 秒内把刚说过的同一件事又说一遍」。
   */
  private async consumeDelivered(executionId: string): Promise<void> {
    const record = this.reportConsumption.get(executionId);
    if (!record) return;
    this.reportConsumption.delete(executionId);
    const ids = [...record.primary];
    if (record.extra.length) {
      const offered = await noteInboxOffered(record.agentRoot, record.sessionId, record.extra).catch(() => undefined);
      ids.push(...record.extra.filter((id) => (offered?.find((item) => item.id === id)?.offers ?? 0) >= INBOX_OFFER_LIMIT));
    }
    this.reportAttempts.delete(record.sessionId);
    const consumed = ids.length
      ? await consumeInbox(record.agentRoot, record.sessionId, ids).catch((error: unknown) => {
        console.warn(`[session] 结清 ${record.sessionId} 的收件箱失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      })
      : true;
    let rest: SessionInboxItem[];
    try {
      rest = await readInbox(record.agentRoot, record.sessionId);
    } catch (error) {
      // 结清/复查任何一步读不出来，都不能把 pending 删掉：那会让这条会话从此不再补发。
      console.warn(`[session] 复查 ${record.sessionId} 的收件箱失败，保留待汇报：${error instanceof Error ? error.message : String(error)}`);
      this.inboxPending.add(record.sessionId);
      this.rescheduleDrain(record.sessionId, this.reofferDelay(), true);
      return;
    }
    if (!rest.length && consumed === false) {
      this.inboxPending.add(record.sessionId);
      this.rescheduleDrain(record.sessionId, this.reofferDelay(), true);
      return;
    }
    // 剩下的都是被用户叫停过的旧结果：不要自动重来；他下次发言会带走。
    if (!rest.some((item) => !item.muted)) { this.inboxPending.delete(record.sessionId); return; }
    // 有**从没提过**的新结果 → 正常延迟；全部是「还差第二次」的旧结果 → 长延迟。
    const fresh = rest.some((item) => !item.muted && (item.offers ?? 0) === 0);
    this.inboxPending.add(record.sessionId);
    if (fresh) this.rescheduleDrain(record.sessionId);
    else this.rescheduleDrain(record.sessionId, this.reofferDelay(), true);
  }
  /**
   * 一次汇报尝试没成：计数 + 退避；到顶就收口（见 {@link abandonReport}）。
   *
   * 退避从 `INBOX_DRAIN_DELAY_MS` 起翻倍（生产：8s、16s），不另设一套参数——测试把那个延迟压短时，
   * 这里也跟着短，不必再多一个只在测试里用到的旋钮。
   */
  private noteReportFailure(sessionId: string, ids: string[]): void {
    // 预算只覆盖**同一批**：重试期间新到的后台结果是另一笔账，不能被前一批的失败一起收口。
    // 取两批的交集：这一轮新捎带的 B 不计数，等 A 收口后它按新批次重新排队。
    const previous = this.reportAttempts.get(sessionId);
    const overlap = previous ? previous.ids.filter((id) => ids.includes(id)) : [];
    const count = previous && overlap.length ? previous.count + 1 : 1;
    const batch = previous && overlap.length ? overlap : ids;
    this.reportAttempts.set(sessionId, { count, ids: batch });
    if (count < REPORT_ATTEMPT_LIMIT) {
      const base = this.options.inboxDrainDelayMs ?? INBOX_DRAIN_DELAY_MS;
      this.scheduleDrain(sessionId, base * count);
      return;
    }
    void this.abandonReport(sessionId, count, batch).catch(() => undefined);
  }

  /**
   * 汇报重试用尽：把**这一批**从收件箱结清，并在会话里留一条**看得见**的失败说明。
   *
   * 只结清试过的那几条：重试期间新到的后台结果一次都还没提过，它们要重新排队（新的预算）。
   * 这里只写最后一句真话（哪几件事没说出口、试了几次），不伪造 Agent 的发言，也不继续重试：
   * 静默丢弃会让用户永远不知道后台结果存在，无限重试则把同一段错误反复刷进对话。
   */
  private async abandonReport(sessionId: string, attempts: number, batch: string[]): Promise<void> {
    this.reportAttempts.delete(sessionId);
    const session = await this.get(sessionId).catch(() => undefined);
    if (!session) return;
    let all: SessionInboxItem[];
    try {
      all = await readInbox(session.agentRoot, sessionId);
    } catch (error) {
      // 读不出来就**不能宣称结清**：保留 pending，等盘可读后再处理（比静默丢掉好）。
      console.warn(`[session] 放弃汇报时读不出 ${sessionId} 的收件箱，保留待汇报：${error instanceof Error ? error.message : String(error)}`);
      this.inboxPending.add(sessionId);
      this.scheduleDrain(sessionId, this.reofferDelay());
      return;
    }
    const doomed = all.filter((item) => batch.includes(item.id));
    const rest = all.filter((item) => !batch.includes(item.id));
    if (!doomed.length) {
      // 这一批已经不在盘上（被别的回合说掉了）：不用发言，但新到的那些还得有人管。
      if (rest.length) { this.inboxPending.add(sessionId); this.scheduleDrain(sessionId); }
      else this.inboxPending.delete(sessionId);
      return;
    }
    const titles = [...new Set(doomed.map((item) => item.notice))].join("；");
    session.lastError = `平台有 ${doomed.length} 件事没能说出口（试了 ${attempts} 次，已停下）：${titles}。原始记录与日志仍在平台上，可直接查看；这一条不会再重试。`;
    session.updatedAt = new Date().toISOString();
    // 先落这句真话，再结清那几条。反过来的话，写盘失败就成了「没说出来、也没告诉用户没说」——
    // 与「宁可多说一遍，不可漏说一次」正好相反。写不成就不结清，留给下一轮（新的重试预算）。
    try { await this.options.store.update(session); } catch (error) {
      console.warn(`[session] 放弃汇报的说明没写成，${sessionId} 的待汇报保留：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    await consumeInbox(session.agentRoot, sessionId, doomed.map((item) => item.id)).catch(() => undefined);
    if (rest.length) { this.inboxPending.add(sessionId); this.scheduleDrain(sessionId); }
    else this.inboxPending.delete(sessionId);
    this.emitStatus(session);
  }

  /** Re-read the Agent's revision so a rebuilt session reports the revision it now runs. */
  private async refreshAgentRevision(session: Session): Promise<void> {
    if (!this.options.agentRevision) return;
    try { session.agentRevision = (await this.options.agentRevision(session.agent)) ?? session.agentRevision; } catch { /* keep the pinned revision */ }
  }

  private async disposeRuntimeSession(session: Session): Promise<void> {
    this.stableInjected.delete(session.id);
    this.stableAge.delete(session.id);
    this.contextCompacted.delete(session.id);
    if (!session.runtimeSessionId) return;
    const runtime = this.options.runtimes.has(session.runtime) ? this.options.runtimes.get(session.runtime) : undefined;
    try { await runtime?.disposeSession?.(session.runtimeSessionId); } catch { /* stale handle is best-effort */ }
  }

  private runtimeContext(session: Session, connections: ModelConnection[]) { return { agentPath: session.agentRoot, agentRevision: session.agentRevision, sessionId: session.id, agent: session.agent, model: session.model, connections, permissions: session.permissions ?? DEFAULT_PERMISSION, thinkingEffort: session.thinkingEffort ?? DEFAULT_THINKING_EFFORT }; }
  private scopeOf(session: Session): AttachmentScope { return { agentRoot: session.agentRoot, sessionId: session.id }; }

  /**
   * 这一轮该挂到助手消息上的交付文件。
   *
   * 判据不是「盘上新出现的」而是「这份 transcript 还没反映的」：**文件名不在任何消息上，或者大小和
   * 挂着它的那条消息记下的不一样**。后者对应「Agent 把交付物原地改了名不变、内容变了」——只认名字
   * 的话，评审回来改出的 v2 永远不出卡片，用户只看到回复里一句路径，以为文件没给。
   *
   * 对着 transcript 做差集（而不是回合开始前拍快照）意味着失败那轮写出的文件会被下一轮捡起来，不丢。
   */
  private async collectProducedAttachments(session: Session): Promise<SessionAttachment[]> {
    const recorded = new Map<string, number>();
    for (const message of session.messages) for (const attachment of message.attachments ?? []) recorded.set(attachment.id, attachment.size);
    const files = await listAttachmentFiles(session.agentRoot, session.id);
    const produced = files.filter((file) => recorded.get(file.id) !== file.size).map((file) => file.id);
    const described = await Promise.all(produced.map((id) => describeAttachment(session.agentRoot, session.id, id, { direction: "out" })));
    return described.filter((attachment): attachment is SessionAttachment => attachment !== null);
  }

  /**
   * The projected transcript handed to a Runtime that cannot continue from its own history: a fresh
   * runtime session (a rebuild), or a Runtime that never keeps context (`sessionResume !== true`), which
   * needs this every turn.
   */
  private async buildProjectedPrompt(session: Session, runtime: RuntimeAdapter, maxInputTokens: number | undefined, signal: AbortSignal | undefined, connections: ModelConnection[]): Promise<string> {
    const scope = this.scopeOf(session);
    const { older } = splitForTrim(session.messages);
    const olderText = renderMessagesText(older, scope);
    let headSummary: string | undefined;
    if (olderText.length > HEAD_BUDGET) headSummary = await summarizeMessagesWithRuntime({ runtime, agentPath: session.agentRoot, sessionId: session.id, agentRevision: session.agentRevision, model: session.model, maxInputTokens, signal, connections }, older);
    return buildContext(session, { maxInputTokens, headSummary }).prompt;
  }
  private awaitTurn(sessionId: string, runtime: { subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe; send(session: RuntimeSession, input: { type: "text"; text: string }): Promise<void> }, handle: RuntimeSession, prompt: string, controller: AbortController, setUnsub: (unsub: AgentEventUnsubscribe) => void): Promise<TurnOutcome> { return new Promise<TurnOutcome>((resolve) => { let settled = false; let content = ""; let sawTool = false; let unsubscribe: AgentEventUnsubscribe = () => undefined; const cleanup = () => { controller.signal.removeEventListener("abort", onAbort); unsubscribe(); }; const finish = (outcome: TurnOutcome) => { if (settled) return; settled = true; cleanup(); resolve(outcome); }; const onAbort = () => finish({ kind: "cancelled", content }); const listener = (event: AgentEvent) => { this.broadcast(sessionId, event); switch (event.type) { case "message_delta": content += event.text; return; case "tool_started": case "tool_completed": sawTool = true; return; case "agent_completed": { const answered = event.content || content; if (!answered.trim() && !sawTool) { finish({ kind: "error", message: EMPTY_REPLY_MESSAGE }); return; } finish({ kind: "completed", content: answered }); return; } case "agent_error": finish({ kind: "error", message: event.message, content }); return; case "run_cancelled": finish({ kind: "cancelled" }); return; case "context_compacted": this.contextCompacted.add(sessionId); return; default: return; } };       // An abort that landed BEFORE this point has no listener to fire: an `AbortSignal` never
      // replays `abort`, so the turn would wait on a Runtime that is already dead and keep its
      // registry slot forever — which is exactly the "Session is busy" the user could not escape.
      if (controller.signal.aborted) { finish({ kind: "cancelled", content }); return; }
      controller.signal.addEventListener("abort", onAbort);
      unsubscribe = runtime.subscribe(handle, listener);
      setUnsub(unsubscribe);
      // Same race, narrower window: the abort can land between the check above and the send below.
      // Sending anyway would start a Runtime turn nobody waits for — the child process stays alive
      // with no reader, which is how a stopped turn left an orphaned `claude` behind.
      if (controller.signal.aborted) { finish({ kind: "cancelled", content }); return; }
      void runtime.send(handle, { type: "text", text: prompt }).catch((error) => finish({ kind: "error", message: error instanceof Error ? error.message : String(error), content }));
    });
  }
  private async settleStaleExecution(session: Session, reason: string): Promise<void> {
    // 收尾的回合可能正是平台自己起的那一轮：标记不跟着走，`systemTurns` 会一直留着这条 id。
    this.systemTurns.delete(session.id);
    // A draft left by the killed turn is the only surviving copy of its output: fold it into a visible
    // reply before the session is marked failed, then drop the draft. No draft → no extra message.
    const executionId = session.activeExecutionId;
    if (executionId) {
      const text = await readTurnLogText(session.agentRoot, session.id, executionId);
      if (text.trim()) this.appendDraftOnce(session, text, "cancelled", executionId);
      // 被重启打断的回合正是最值得复盘的样本（崩溃现场只有草稿里有），先把证据归档再删。
      const reasoningMode = this.options.settings?.traceReasoning?.();
      const archived = await archiveTurnLog(turnLogFile(session.agentRoot, session.id, executionId), {
        agentRoot: session.agentRoot, agent: session.agent, sessionId: session.id, executionId,
        outcome: "interrupted", error: reason, startedAt: session.updatedAt,
        ...(reasoningMode ? { reasoningMode } : {}),
      });
      if (!archived) await removeTurnLog(session.agentRoot, session.id, executionId);
    }
    session.executionStatus = "failed"; session.lastError = reason; if (executionId) this.setMessageStatus(session, executionId, "failed"); session.activeExecutionId = undefined; session.updatedAt = new Date().toISOString(); await this.options.store.update(session); this.emitStatus(session, executionId);
  }
  /**
   * 取消/失败时把已流出的草稿折进会话——但 Runtime 恢复会话时可能把**上一轮的回复**再回放一遍，
   * 直接 push 会出现一条与上一条一模一样的助手气泡（用户会以为回复重复了）。同样的文本已经在
   * 会话里就不再追加；不改变"草稿是唯一拷贝时必须保留"的语义。
   */
  private appendDraftOnce(session: Session, text: string, status: "cancelled" | "failed", executionId: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (session.messages.some((message) => message.role === "assistant" && message.text.trim() === trimmed)) return;
    session.messages.push({ id: randomUUID(), role: "assistant", text, status, executionId, createdAt: new Date().toISOString() });
  }
  private setMessageStatus(session: Session, executionId: string, status: MessageStatus): void { const message = [...session.messages].reverse().find((item) => item.executionId === executionId && item.role === "user"); if (message) message.status = status; }
  private async setStatus(id: string, status: Session["status"]): Promise<Session> { const session = await this.get(id); session.status = status; session.updatedAt = new Date().toISOString(); await this.options.store.update(session); return session; }
}

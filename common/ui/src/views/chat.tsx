import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AlertTriangle, Bot, Brain, Check, ChevronDown, ChevronUp, Download, Eye, FileText, Paperclip, RefreshCw, Send, Sparkles, Square, X } from "lucide-react";
import type { LiveSegment, PermissionPreset, Session, SessionAttachment, SessionMessage, ThinkingEffort, WorkflowRun } from "../types";
import { api, attachmentUrl } from "../api";
import { sameJson } from "../data-equality";
import { PeerPanel } from "../peer/PeerPanel";
import { JobsPanel } from "../jobs/JobsPanel";
import { connectionStatus, isReportAbandonment, isServerRestartInterruption, isSystemReportCancellation, isUserCancellation, subscribeConnection } from "../connection";
import { Markdown } from "../components/Markdown";
import { CopyButton } from "../components/CopyButton";
import { PreviewDrawer } from "../components/PreviewDrawer";
import { isPreviewable } from "../preview";
import { previewStore, shouldClosePreviewForSession } from "../preview-store";
import { splitTurnText } from "../toolPreview";
import { newQueueId, type QueuedSend } from "../sendQueue";
import { decideStick } from "../chat-scroll";
import type { JobCounts } from "../jobActivity";
import { awaitingReplyExecutionId, liveTraceOwner, liveTurnSegments, turnStartAt, type LiveTurns } from "../live";
import { deriveRunActivity } from "../runActivity";
import { currentLocale, type MsgKey } from "../i18n";
import { describeError, productErrorMessage } from "../error-text";
import { runtimeLabel } from "../catalog";
import { useT } from "../i18n/locale";
import { formatTime } from "../i18n/format";
import { TraceBlocks } from "./TraceBlocks";
import { MicButton } from "../components/MicButton";

interface ChatProps {
  session: Session | null;
  /**
   * The tab is still finding out which session it shows.
   *
   * `session === null` means two very different things: "this agent has no conversation yet" (show
   * the empty state, offer 新对话) and "the answer has not arrived yet". Without this flag the second
   * one renders as the first — which is why opening an agent, or reloading the page after a restart,
   * briefly flashed a brand-new conversation before the real one appeared.
   */
  loading?: boolean;
  /**
   * 会话的全部过程投影，**按执行分桶**（见 ../live 的 `LiveTurns`）：思考/工具/插话按 Runtime
   * 发出的顺序排列，每个桶只属于一轮。界面按 `message.executionId` 把它们挂到各自那条回复上，
   * 从不反过来推断 Runtime 做了什么。
   */
  turns?: LiveTurns;
  /**
   * 会话权限档，只给两档：`read-only`（只读）与 `danger-full-access`（完全访问）。
   *
   * 三档里的 `workspace-write` 对没有路径沙箱的运行时（pi-sdk）与「完全访问」等价，摆出来等于宣称一个
   * 不存在的隔离；对真有沙箱的运行时它又是另一个东西 —— 两档消除了这种「同名不同义」。默认即「完全访问」
   * （见 permissions.ts 的 `DEFAULT_PERMISSION_PRESET`）：一个要动手干活的智能体默认得够得着工作区外
   * 的文件与命令，要收敛时由用户主动切「只读」。
   */
  permission: PermissionPreset;
  onPermissionChange: (preset: PermissionPreset) => void | Promise<void>;
  /** Request modalities the session's model is known to accept; undefined means unknown. */
  modelInput?: string[];
  /** Current thinking level; a session always runs at a concrete level. */
  thinkingEffort: ThinkingEffort;
  onThinkingChange: (effort: ThinkingEffort) => void | Promise<void>;
  onSend: (text: string, attachments?: Array<{ id: string; name: string }>) => Promise<boolean>;
  onAbort: () => void;
  onNew: () => void;
  /**
   * 正在跑的这轮是不是平台自己起的（后台任务结果汇报、重启后续跑）。
   *
   * 只用来说明**停止键停的是什么**、以及计时从哪算起：这类轮次没有 user 消息当锚，从转录反推
   * 会得到「上一轮发言到现在」。别再拿它另造一个状态徽标——同一个事实在两个地方各画一遍，
   * 正是之前界面变乱的原因。
   */
  systemTurn?: boolean;
  /**
   * 刚刚结束、但转录可能还没刷回来的一轮 executionId（见 App 的 `finishedTurns`）。
   *
   * 终态时服务端已经清空 activeExecutionId；没有用户消息当锚的平台轮只能靠它找到自己刚流出来的
   * 过程与正文，否则会先消失、等刷新回来再从下面跳出来（刷新失败则一直不显示）。
   */
  finishedExecutionId?: string;
  /** 当前会话的排队消息（App 级管理：离开对话页后仍会继续发）。 */
  queued?: QueuedSend[];
  onEnqueue?: (item: QueuedSend) => void;
  onDropQueued?: (itemId: string) => void;
  /**
   * 这个智能体还没结束的后台任务（数量 + 逐条标题）。
   *
   * 放在输入框正上方而不是侧栏：Agent 说「任务在后台跑着」时，用户的眼睛在对话框里，
   * 角标要出现在他正看的地方。这里只说「有几条、叫什么」，Job 的 id 永远不给用户看。
   */
  jobs?: JobCounts;
  /**
   * 这个智能体的工作区。只影响**显示**：过程块里的绝对路径写成相对路径（`artifacts/x.md`），
   * 命令与工具参数里的完整原文仍在展开后的详情里（见 `path-display.ts`）。
   */
  root?: string | null;
  /**
   * 这个智能体挂着密码。
   *
   * 只给抽屉用：附件与面板的字节要过服务端那道锁，而 `iframe` 带不了 `x-agent-token`，也不能把令牌拼进
   * 地址（被预览的页面读得到 `location.href`）——只能降级成一句说明 + 在新标签里打开（设计 31 §11）。
   */
  agentLocked?: boolean;
}

/** Platform levels; each Runtime maps them onto its own native reasoning levels. */
/**
 * 两档，不是三档。中档 `workspace-write` 在不同运行时含义不同（pi-sdk 上等于完全访问），无法诚实地
 * 用一个标签表达；只读与完全访问则处处成立 —— 只读靠收窄工具集实现，完全访问就是平台默认。
 */
const PERMISSION_OPTIONS = [
  { value: "read-only", labelKey: "chat.permission.readOnly", descriptionKey: "chat.permission.readOnly.desc", icon: Eye },
  { value: "danger-full-access", labelKey: "chat.permission.full", descriptionKey: "chat.permission.full.desc", icon: AlertTriangle },
] as const satisfies ReadonlyArray<{ value: PermissionPreset; labelKey: MsgKey; descriptionKey: MsgKey; icon: typeof Eye }>;

const DEFAULT_THINKING_EFFORT: ThinkingEffort = "medium";
const THINKING_OPTIONS = [
  { value: "low", labelKey: "chat.thinking.low", descriptionKey: "chat.thinking.low.desc" },
  { value: "medium", labelKey: "chat.thinking.medium", descriptionKey: "chat.thinking.medium.desc" },
  { value: "high", labelKey: "chat.thinking.high", descriptionKey: "chat.thinking.high.desc" },
  { value: "max", labelKey: "chat.thinking.max", descriptionKey: "chat.thinking.max.desc" },
] as const satisfies ReadonlyArray<{ value: ThinkingEffort; labelKey: MsgKey; descriptionKey: MsgKey }>;

/** Format a timestamp as a compact clock time（跟随界面语言：`14:05` / `2:05 PM`）。 */
function formatClock(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "";
  return formatTime(parsed, currentLocale());
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Whether a browser can render this type on its own. Everything else has no in-browser viewer, so
 * "opening" it means handing it to the OS: the click downloads instead of opening a blank tab that
 * flashes and vanishes.
 */
function opensInBrowser(mime: string): boolean {
  return mime.startsWith("image/") || mime.startsWith("video/") || mime.startsWith("audio/")
    || mime.startsWith("text/")
    || mime === "application/pdf" || mime === "application/json"
    || mime === "application/xml" || mime === "application/yaml";
}

/**
 * One attachment chip.
 *
 * 图片在消息里不走这个形状了（见 `MessageAttachment`：直接铺开看），这里剩下的用途是**输入框上方的
 * 待发送附件**和**消息里的非图片文件**。
 *
 * 两种入口的差别只有主区点击行为：给了 `onOpen` 就交给它（消息里的文件走「本机软件打开」），没给就
 * 保持锚点语义——浏览器能渲染的开新标签，其余按下载。右侧那个按钮永远只下载。
 */
function AttachmentChip({ attachment, sessionId, onRemove, onOpen, actionLabel }: { attachment: SessionAttachment; sessionId: string; onRemove?: () => void; onOpen?: () => void; actionLabel?: string }) {
  const t = useT();
  const url = attachmentUrl(sessionId, attachment.id);
  const isImage = attachment.mime.startsWith("image/");
  const inline = opensInBrowser(attachment.mime);
  const action = actionLabel ?? (onOpen ? t("chat.attachment.openWithApp") : inline ? t("chat.attachment.open") : t("chat.attachment.download"));
  const body = (
    <>
      {isImage
        ? <img className="attachment-chip-thumb" src={url} alt="" loading="lazy" />
        : <span className="attachment-chip-icon" aria-hidden="true"><FileText size={16} /></span>}
      <span className="attachment-chip-text">
        <span className="attachment-chip-name" title={attachment.name}>{attachment.name}</span>
        <span className="attachment-chip-size">
          {formatBytes(attachment.size)}{attachment.direction === "out" ? t("chat.attachment.out") : ""}
        </span>
      </span>
    </>
  );
  return (
    <div className={`attachment-chip ${isImage ? "is-image" : "is-file"} ${attachment.direction}`}>
      {onOpen
        ? <button type="button" className="attachment-chip-main" onClick={onOpen} title={`${action} ${attachment.name}`} aria-label={`${action} ${attachment.name}`}>{body}</button>
        : <a
          className="attachment-chip-main"
          href={url}
          {...(inline ? { target: "_blank", rel: "noopener noreferrer" } : { download: attachment.name })}
          title={`${action} ${attachment.name}`}
          aria-label={`${action} ${attachment.name}`}
        >{body}</a>}
      <a
        className="attachment-chip-action"
        href={url}
        download={attachment.name}
        title={t("chat.attachment.download")}
        aria-label={`${t("chat.attachment.download")} ${attachment.name}`}
      ><Download size={14} /></a>
      {onRemove && (
        <button type="button" className="attachment-chip-action remove" aria-label={t("chat.attachment.remove", { name: attachment.name })} onClick={onRemove}>
          <X size={13} />
        </button>
      )}
    </div>
  );
}

/**
 * 消息里的一个附件：图片直接铺在气泡里，其它类型交给本机软件打开。
 *
 * 以前图片在这张列表里也只是一个 34×34 的方块，等于「传上去了，但你看不到」——图片是唯一一类
 * 用户真正想一眼看到内容的东西，所以它单独一条路：内联显示 + 点击看原图（灯箱在 `Chat` 里）。
 *
 * 文件走 `openAttachment`：系统默认程序打不开（没关联程序 / 无桌面）就**自动下载并说一句**，
 * 不能点了没反应。
 */
function MessageAttachment({ attachment, sessionId, agent, onOpenImage }: { attachment: SessionAttachment; sessionId: string; agent: string; onOpenImage: (image: { url: string; name: string }) => void }) {
  const t = useT();
  const [hint, setHint] = useState<string | undefined>(undefined);
  const url = attachmentUrl(sessionId, attachment.id);
  const download = (): void => {
    const link = document.createElement("a");
    link.href = url;
    link.download = attachment.name;
    link.click();
  };
  if (attachment.mime.startsWith("image/")) {
    return (
      <figure className="message-image">
        <button type="button" className="message-image-open" onClick={() => onOpenImage({ url, name: attachment.name })} aria-label={t("chat.image.view", { name: attachment.name })}>
          <img src={url} alt={attachment.name} loading="lazy" />
        </button>
        <figcaption className="message-image-meta">
          <span className="attachment-chip-name" title={attachment.name}>{attachment.name}</span>
          <span className="attachment-chip-size">{formatBytes(attachment.size)}{attachment.direction === "out" ? t("chat.attachment.out") : ""}</span>
          <a className="attachment-chip-action" href={url} download={attachment.name} title={t("chat.attachment.download")} aria-label={`${t("chat.attachment.download")} ${attachment.name}`}>
            <Download size={13} />
          </a>
        </figcaption>
      </figure>
    );
  }
  const open = async (): Promise<void> => {
    setHint(undefined);
    try {
      const result = await api.sessions.openAttachment(sessionId, attachment.id);
      if (result.opened) return;
      download();
      // 「不是你本机的页面」和「这台机器没有能打开它的程序」不是一回事，说清是哪一种。
      setHint(t(result.reason === "remote" ? "chat.attachment.remoteDownload" : "chat.attachment.openedAsDownload"));
    } catch {
      // 接口本身不可用（旧版服务端 / 网络）——退化成和以前一样的下载，别让点击变成静默失败。
      download();
      setHint(t("chat.attachment.openedAsDownload"));
    }
  };
  /**
   * 能在这里看的类型，主区点击先开右侧抽屉（一边聊一边看）；「用本机软件打开」留在下载按钮旁边
   * 的行为不变（抽屉里也有这一项）。看不了的（Office、压缩包）仍然走系统程序。
   */
  const previewable = isPreviewable(attachment.mime);
  const openPreview = (): void => previewStore.open({
    source: "attachment",
    sessionId,
    agent,
    id: attachment.id,
    name: attachment.name,
    mime: attachment.mime,
    direction: attachment.direction,
  });
  return (
    <div className="message-attachment-file">
      <AttachmentChip
        attachment={attachment}
        sessionId={sessionId}
        onOpen={previewable ? openPreview : () => void open()}
        actionLabel={previewable ? t("preview.open") : undefined}
      />
      {hint && <div className="attachment-hint">{hint}</div>}
    </div>
  );
}

export function Chat({ session, loading, turns, permission, onPermissionChange, modelInput, thinkingEffort, onThinkingChange, onSend, onAbort, onNew, systemTurn = false, finishedExecutionId, queued = [], onEnqueue, onDropQueued, jobs, root = null, agentLocked = false }: ChatProps) {
  const t = useT();
  const [input, setInputState] = useState("");
  /**
   * 草稿按会话存 sessionStorage：发布/重启后页面会自动刷新一次去拿新界面，不能把用户正在
   * 敲的半句话弄丢。函数名保持 `setInput`，调用处不用改。
   */
  const draftKey = session ? `proto-agent:draft:${session.id}` : null;
  const setInput = (value: string): void => {
    setInputState(value);
    if (!draftKey) return;
    try { if (value) sessionStorage.setItem(draftKey, value); else sessionStorage.removeItem(draftKey); } catch { /* 隐私模式等：忽略 */ }
  };
  const [attachments, setAttachments] = useState<SessionAttachment[]>([]);
  useEffect(() => {
    if (!draftKey) { setInputState(""); return; }
    try { setInputState(sessionStorage.getItem(draftKey) ?? ""); } catch { setInputState(""); }
    // 附件跟着会话走：草稿能留在各自会话里（sessionStorage 按会话分开），附件不行——它已经传到了
    // 上一条会话的目录下，留着只会被当成本条会话的附件发出去。
    setAttachments([]);
  }, [draftKey]);
  // 排队消息由 App 级 effect 管理（切走对话页/智能体也会继续发）；Chat 只负责显示与入队。
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [approval, setApproval] = useState<WorkflowRun | null>(null);
  // A Workflow running inside this Session can park on a human gate. The Session itself looks idle
  // then — only the run knows — so the pending decision is polled from the run list.
  useEffect(() => {
    if (!session?.agent) { setApproval(null); return; }
    let disposed = false;
    const check = async () => {
      try {
        const runs = await api.workflows.runs(session.agent);
        if (!disposed) setApproval(runs.find((item) => item.sessionId === session.id && item.status === "blocked") ?? null);
      } catch { /* the run list is best-effort */ }
    };
    void check();
    const timer = window.setInterval(() => { void check(); }, 5000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [session?.id, session?.agent]);
  const fileRef = useRef<HTMLInputElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** 输入框那一块：麦克风的波形要悬在它的正中央，所以要它的真实位置。 */
  const composerRef = useRef<HTMLDivElement>(null);
  const permissionRef = useRef<HTMLDivElement>(null);
  const thinkingRef = useRef<HTMLDivElement>(null);
  const running = session?.executionStatus === "running";
  /**
   * 平台连接状态（见 ../connection）。
   *
   * 断连时后台已经不在了，但 `session.executionStatus` 仍停在 "running"——状态事件的唯一来源
   * 就是那条已经断掉的 SSE。不自己读这个状态，界面就会一直画「正在思考 · 12m」，把「平台死了」
   * 显示成「模型很慢」：2026-11-02 用户报的正是这个（后台起不来，聊天计时照走，一句提示都没有）。
   */
  // 第三个参数是 SSR 快照：界面渲染测试用 react-dom/server 跑到这里，缺了会抛
  // "Missing getServerSnapshot"。服务端渲染没有连接可探，按「在线」渲染即可。
  const online = useSyncExternalStore(subscribeConnection, connectionStatus, connectionStatus).online;
  /** 需要空闲才能改的设置（权限/思考强度）用它；**不要**拿它去禁输入框。 */
  const busy = !session || running;
  // Only a known absence of image support is worth saying. Unknown has to stay quiet, or every
  // model whose modalities could not be resolved would carry a warning that may well be false.
  const imagesUnsupported = modelInput !== undefined && !modelInput.includes("image");
  const hasImageAttachment = attachments.some((attachment) => attachment.mime.startsWith("image/"));
  /** 某一轮的过程投影；没缓存（旧会话、页面刚打开）就是 undefined。 */
  const turnOf = (executionId: string | undefined): LiveSegment[] | undefined => liveTurnSegments(turns, executionId);
  // 正在跑的那一轮：优先看会话当前执行，其次看投影自己记的（服务端快照滞后时也能对上）。
  const runningSegments = turnOf(session?.activeExecutionId) ?? turnOf(turns?.running);
  const lastMessage = session?.messages[session.messages.length - 1];
  const answer = lastMessage?.role === "assistant" ? lastMessage : undefined;
  const earlierMessages = answer && session ? session.messages.slice(0, -1) : session?.messages ?? [];
  /**
   * 还没落盘的投影，**只有它就是当前这一轮**时才配画在底部：终态事件比转录刷新早到的那一百多毫秒里，
   * 它是答案的唯一拷贝。
   *
   * 判据必须是 executionId，而不是「最近一个没落盘、又有内容的桶」。被打断的轮次（用户点停止、
   * 平台重启）永远不会有回复落盘，它的桶就一直留在内存里；按「最近一个没落盘的」去找，此后每发一条
   * 新消息，底部都会先把**上一次**的思考画出来，等新一轮的第一个事件到了再换掉——看着就像「刚发出去
   * 就翻出旧思考」。所以：最后一条消息是这一轮的 user 消息、回复还没来，才是它。
   */
  const pending = turnOf(awaitingReplyExecutionId(lastMessage, Boolean(answer)));
  // 刚结束、但转录还没刷回来的那一轮。平台轮没有 user 消息当锚，旧逻辑（只认最后一条 user 消息）
  // 找不到它；终态 status 现在会带上 finishedExecutionId，用它把内存里的过程/正文继续画在底部。
  const finishing = !running && finishedExecutionId && answer?.executionId !== finishedExecutionId
    ? turnOf(finishedExecutionId)
    : undefined;
  // 过程投影现在有唯一的归属——它自己那一轮，而不是「最后进来的那些段」。正在跑的那一轮才在
  // 底部画成活的投影；已经结束的轮次挂在它自己的回复行上（见下方的 `answerTrace` 与历史行）。
  const live = runningSegments?.length ? runningSegments : finishing?.length ? finishing : (answer ? undefined : pending);
  // 这份投影是不是已经落在转录里的那条回答自己的桶：是的话由 `answerTrace` 渲染，底部不能再画一遍。
  const liveFromAnswer = Boolean(answer?.executionId && (session?.activeExecutionId === answer.executionId || turns?.running === answer.executionId));
  const currentThinking = THINKING_OPTIONS.find((option) => option.value === thinkingEffort) ?? THINKING_OPTIONS.find((option) => option.value === DEFAULT_THINKING_EFFORT)!;
  // 会话可能存着旧的 `workspace-write`（老默认）。界面只有两档，一律把它按它所等价的那一档呈现：
  // 对 pi-sdk 它就等于「完全访问」；对真有沙箱的运行时，那也是它下一次动开关之前的实际档位。
  const effectivePermission: PermissionPreset = permission === "read-only" ? "read-only" : "danger-full-access";
  const currentPermission = PERMISSION_OPTIONS.find((option) => option.value === effectivePermission)!;
  const CurrentPermissionIcon = currentPermission.icon;

  useEffect(() => {
    if (!permissionOpen) return;
    const close = (event: MouseEvent): void => {
      if (!permissionRef.current?.contains(event.target as Node)) setPermissionOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [permissionOpen]);

  useEffect(() => {
    if (!thinkingOpen) return;
    const close = (event: MouseEvent): void => {
      if (!thinkingRef.current?.contains(event.target as Node)) setThinkingOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [thinkingOpen]);

  const [now, setNow] = useState(() => Date.now());
  // 「思考 Ns」的起点是**这一轮本身**开始的时间，不是这个组件开始观察它的时间。用本地时钟（挂载时
  // 记一下 now）会在切 tab 时清零：切到非对话视图会卸载 Chat，再切回来就是全新的 `running` ——
  // 同一轮却像刚起步。所以锚在发起这一轮的那条 user 消息上（服务端时间），重挂载 / 刷新都还是同一个数。
  const turnStartedAt = ((): number => {
    if (!running) return Date.now();
    // 平台自己起的轮没有 user 消息：从转录是推不出起点的，只能用它这一轮**被第一次看到在跑**的时刻。
    // 用「最后一条 user 消息」会算成上一轮发言到现在——闲置两小时后后台汇报，屏幕上就是「思考 2h」。
    if (systemTurn) return turnStartAt(session?.activeExecutionId);
    const lastUser = [...(session?.messages ?? [])].reverse().find((message) => message.role === "user");
    const parsed = lastUser ? Date.parse(lastUser.createdAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : turnStartAt(session?.activeExecutionId);
  })();
  useEffect(() => {
    // 断连时把计时**停住**：`now` 不再前进，elapsed 就冻在断连前那一刻。继续走等于宣称一个
    // 根本没在发生的进度（后台进程都没了），用户会以为模型还在思考。
    if (!running || !online) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [running, online]);

  // 时钟可能比服务端慢一点（或这条消息时间来自上一次重新加载），别显示出负数。
  const elapsed = running ? Math.max(0, Math.floor((now - turnStartedAt) / 1000)) : 0;
  // 当前在做什么由 ../runActivity 判定（React-free，可单测）；这里只取结果。
  const activeSegment = running ? live?.[live.length - 1] : undefined;
  const activity = running ? deriveRunActivity({ segment: activeSegment, elapsed }) : undefined;
  // A finished turn's trace belongs to the answer row it explains — above that answer's own text,
  // not floating above the whole row where it reads as belonging to nothing. While the run is in
  // flight there is no answer row yet, so the trace renders in the projection instead.
  // Declared here, after `elapsed`: the elements read it, and a closure that runs before this point
  // would hit the temporal dead zone.
  // 一轮的文本在数据里是**一条**消息，但在时间线上分几段：过程中的插话由过程块就地渲染，末尾那段
  // 才是答案。段与落库文本对得上（`exact`）时才这么分；对不上——中途才打开这个会话，段是残缺的
  // ——就把文本整体交给转录：不能在这里渲染一半、又在那里渲染一遍。
  // 答案那一轮自己的过程投影。用**它自己的桶**（而不是「最近进来的段」）：一轮结束后桶还在，
  // 所以回调、续跑回合插进来也抢不走它，过程块不会跑到新回复上去。
  /**
   * 一条助手消息的过程块**和**它自己该渲染的那段正文。
   *
   * 两种模式的区别只在「过程中的插话由谁画」：
   * - 段和落库文本对得上（`exact`）→ `transcript`：插话按时间位置就地成泡，消息行只留末尾那段答案；
   * - 对不上（中途才打开会话，段是残缺的）→ `none`：插话不在这里画，整条文本交给消息行。
   *
   * 这个判定必须对**每一条**助手消息都做，而不是只给最后一条做。历史行原先一律用 `none`，
   * 而它刚跑完时用的是 `transcript`：`none` 不画插话，插话两侧的思考就并进同一个过程块——
   * 块数从 2 变 1，块的键（执行 id + 段下标）跟着变，用户展开的那块整块缩回去。用户看到的是
   * 「我发一句话，思考块就缩到一起了」（2026-11-12 报的就是这个）。
   */
  const traceFor = (message: SessionMessage): { leading?: ReactNode; displayText?: string } => {
    if (message.role !== "assistant") return {};
    const segments = turnOf(message.executionId);
    if (!segments?.length) return {};
    const pieces = splitTurnText(segments);
    // 比两边**去掉首尾空白**：claude / codex / dsh 落库前会 `.trim()`，拿原文直接比会因一个结尾换行
    // 判定「对不上」而退回整条气泡——那正是要修的旧行为。trim 只动首尾，不会掩盖内容差异。
    const exact = (pieces.inline.map((item) => item.text).join("") + pieces.trailing).trim() === message.text.trim();
    return {
      leading: <TraceBlocks segments={segments} running={false} text={exact ? "transcript" : "none"} nested keyPrefix={message.executionId} root={root} />,
      displayText: exact ? pieces.trailing : message.text,
    };
  };
  /** 最后一条回复：过程块挂在它自己的行上（运行中的投影见下方 `traceOwner`）。 */
  const answerTrace = answer ? traceFor(answer) : {};
  /** 正在跑的这一轮的实时投影由谁渲染：底部（`live`）还是转录取代（`transcript`）。 */
  const traceOwner = liveTraceOwner({ running: Boolean(running), runningExecutionId: session?.activeExecutionId, answerExecutionId: answer?.executionId });
  /**
   * 「用户按了停止」之后那句解释。
   *
   * 停自己那一轮和停平台的自动汇报是两件不同的事：后者那句「直接重新发送即可继续」对从来没发过
   * 东西的人是句空话，而这批后台结果也确实还留着——服务端不会因为这次停止就把它结清。
   */
  const stopNotice = !session || session.executionStatus === "running" ? null
    : isSystemReportCancellation(session.lastError)
      ? { name: t("chat.stop.report.name"), body: t("chat.stop.report.body") }
      : isUserCancellation(session.lastError)
        ? { name: t("chat.stop.user.name"), body: t("chat.stop.user.body") }
        : null;
  /**
   * 失败那一格的文案：分类标题 + 人话正文 + 可折叠原文（见 `../error-text`）。
   *
   * 原文（英文 SDK 报错、本机 docs 路径）默认收起：它是排障材料，不是给等结果的人读的。
   */
  const failure = session?.lastError ? describeError(session.lastError) : null;
  /**
   * 贴底跟随：**只有**用户本来就贴着底部时才自动滚到底部。
   *
   * 这个 effect 的依赖里有 `live`，而流式输出每来一个 delta 都会改它——无条件滚的话，用户根本
   * 没法往上翻（正在思考/生成时尤其明显）。所以：用户自己往上滚了就停止跟随，只在这三种情况下
   * 继续跟——刚切会话、用户刚发出一条**新**消息、用户又滚回底部。
   *
   * 判据的细节与为什么不能写成「最后一条是 user」见 `../chat-scroll` 的 `decideStick`。那边的坑
   * 是这个 effect 曾经踩过的：回复整轮跑完才落盘，于是「最后一条是 user」在整个思考/生成期间恒真，
   * 每个流式分片都把上翻的人拽回底部。
   */
  const pinnedRef = useRef(true);
  const lastSessionRef = useRef<string | undefined>(undefined);
  /** 上一帧看到的最后一条消息 id：用来认出**新出现**的 user 消息，而不是「最后一条是 user」。 */
  const seenLastMessageIdRef = useRef<string | undefined>(undefined);
  const [showJump, setShowJump] = useState(false);
  /** 正在大图看的附件（灯箱）。放会话层是因为它要盖住整个窗口，而不是藏在某条消息里。 */
  const [image, setImage] = useState<{ url: string; name: string } | null>(null);
  const openImage = (next: { url: string; name: string }): void => setImage(next);
  useEffect(() => {
    if (!image) return;
    const close = (event: KeyboardEvent): void => { if (event.key === "Escape") setImage(null); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [image]);
  /** 正把文件拖在输入框上：只认「拖的是文件」，拖选中的文字/链接不改外观。 */
  const [dropActive, setDropActive] = useState(false);
  /** dragenter/dragleave 每进出一个子元素都会触发，用计数区分「真的离开了输入框」。 */
  const dragDepthRef = useRef(0);
  // 拖到输入框以外的地方时，浏览器默认会直接打开这个文件、把聊天页顶掉。整个窗口拦掉默认动作；
  // 输入框自己的 onDrop 照常收文件（这里只 preventDefault，不 stopPropagation）。
  useEffect(() => {
    const blockFileDrop = (event: DragEvent): void => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    window.addEventListener("dragover", blockFileDrop);
    window.addEventListener("drop", blockFileDrop);
    return () => {
      window.removeEventListener("dragover", blockFileDrop);
      window.removeEventListener("drop", blockFileDrop);
    };
  }, []);
  const nearBottom = (el: HTMLDivElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  useLayoutEffect(() => {
    const container = messagesRef.current;
    if (!container) return;
    const messages = session?.messages ?? [];
    const decision = decideStick({
      sessionSwitched: lastSessionRef.current !== session?.id,
      pinned: pinnedRef.current,
      lastMessage: messages[messages.length - 1],
      seenLastMessageId: seenLastMessageIdRef.current,
    });
    lastSessionRef.current = session?.id;
    seenLastMessageIdRef.current = decision.seenLastMessageId;
    if (decision.stick) container.scrollTop = container.scrollHeight;
    pinnedRef.current = nearBottom(container);
    setShowJump(!pinnedRef.current);
  }, [session?.id, session?.messages.length, session?.messages[session.messages.length - 1]?.id, session?.messages[session.messages.length - 1]?.text, session?.executionStatus, session?.lastError, live]);

  const onMessagesScroll = (): void => {
    const container = messagesRef.current;
    if (!container) return;
    pinnedRef.current = nearBottom(container);
    setShowJump(!pinnedRef.current);
  };

  /**
   * 列的**宽度**变了要重算一次贴底：打开/关闭预览抽屉会让正文重新折行（变窄一般变高），
   * 屏幕就会停在旧位置、看着像往下掉了一截。上面那条 `useLayoutEffect` 的依赖全是内容，宽度不在其中。
   */
  useEffect(() => {
    const container = messagesRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) container.scrollTop = container.scrollHeight;
      setShowJump(!nearBottom(container));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  /** 切了会话就把抽屉里的附件关掉：它属于上一个会话，留着等于看串了。切到**别的 Agent** 不关：
   *  那份附件仍按旧会话 id 读得到（`/api/sessions/:id/attachments/...` 与当前 Agent 无关），
   *  用户切回来还想接着看；`session` 为空只在切换途中（`openTab` 把 `tab.session` 置空等加载），
   *  那不是「换了会话」，更不能当依据——否则切一次就再也回不来了。 */
  useEffect(() => {
    if (session?.agent) previewStore.setActiveAgent(session.agent);
    if (shouldClosePreviewForSession(previewStore.get(session?.agent), session)) previewStore.close(session?.agent);
  }, [session?.id, session?.agent]);

  // Grow the composer with its content, from a two-line minimum up to the CSS cap.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 200)}px`;
  }, [input, session?.id]);

  /**
   * Uploads as soon as a file is chosen, because the send request carries only attachment metadata.
   * One file failing does not discard the others, and the reason is shown rather than logged.
   */
  const pickFiles = async (files: FileList | null) => {
    if (!files || !session) return;
    setUploading(true);
    setUploadError(null);
    const rejected: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const stored = await api.sessions.uploadAttachment(session.id, file.name, file);
        setAttachments((prev) => [...prev, stored]);
      } catch (error) {
        rejected.push(t("chat.upload.error", { name: file.name, message: error instanceof Error ? error.message : String(error) }));
      }
    }
    if (rejected.length) setUploadError(rejected.join(t("chat.upload.sep")));
    setUploading(false);
  };

  const addPastedFiles = async (clipboard: DataTransfer | null) => {
    const files = clipboard ? Array.from(clipboard.files) : [];
    if (files.length) await pickFiles(files as unknown as FileList);
  };

  /** 拖着文件进来、经过、离开、松手：走进度量与选文件同一条路（`pickFiles`），不另写上传。 */
  const isFileDrag = (transfer: DataTransfer | null): boolean => !!transfer?.types.includes("Files");
  const onDragEnter = (event: React.DragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    if (session && !uploading) setDropActive(true);
  };
  const onDragOver = (event: React.DragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = session && !uploading ? "copy" : "none";
  };
  const onDragLeave = (event: React.DragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(event.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDropActive(false);
  };
  const onDropFiles = (event: React.DragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDropActive(false);
    if (uploading) return;
    void pickFiles(event.dataTransfer.files);
  };

  const choosePermission = (next: PermissionPreset): void => {
    setPermissionOpen(false);
    // 比的是**存下来的**档位，不是折叠后的显示档位。存量 `workspace-write` 会话在界面上按它等价
    // 的那一档显示（见上面的 effectivePermission），若拿折叠值来比，「完全访问」永远等于「当前值」
    // → 点了没反应，这一档就再也改不掉了。
    if (next === permission) return;
    void onPermissionChange(next);
  };

  /**
   * 把转写结果插入输入框的**光标处**，并在它后面补一个空格：
   * 用户常常是先打了半句再说后半句（「把这段翻译成英文：」+ 说一段中文），直接 `setInput(text)`
   * 会把他已经打的字覆盖掉；追加到末尾又会插在错误的上下文里。
   *
   * 读光标要用 DOM（`selectionStart`），React 的受控值里没有这个信息；所以先算好新值与新光标位置，
   * 再在下一帧（DOM 已按新值画好）把光标放回去。
   */
  const insertTranscript = (text: string): void => {
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? input.length;
    const end = textarea?.selectionEnd ?? start;
    const before = input.slice(0, start);
    const after = input.slice(end);
    // 两边都是中文时不要硬塞空格（「你好」+「世界」中间加空格反而奇怪）；只有挨着英文/数字才补。
    const needsSpace = before.length > 0 && /[A-Za-z0-9]$/.test(before) && !/^\s/.test(text);
    const inserted = `${needsSpace ? " " : ""}${text}${/\s$/.test(text) || !after ? "" : " "}`;
    const next = `${before}${inserted}${after}`;
    setInput(next);
    const caret = before.length + inserted.length;
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(caret, caret);
    });
  };

  const submit = async () => {
    const text = input.trim();
    if ((!text && !attachments.length) || uploading || !session) return;
    // Only metadata travels from here; the bytes are already on disk.
    const payload = attachments.map((attachment) => ({ id: attachment.id, name: attachment.name }));
    setInput("");
    setAttachments([]);
    // 正在跑的是**平台自己起的汇报轮**：这句话直接发。服务端会让汇报让位（它要说的那件事正好跟着
    // 用户这句话一起说掉），用户永远排在最前面。跑的若是用户自己那一轮，才排队——一个会话同时只
    // 跑一轮是硬约束，不排队就会两边抢同一个回合。排队不报错、不回滚输入，本轮结束自动接着发。
    if (running && !systemTurn) {
      onEnqueue?.({ id: newQueueId(), text, attachments: payload });
      return;
    }
    const sent = await onSend(text, payload);
    // 没发出去（多半是这一轮刚被后台汇报占住）：排进队列，别把字退回输入框。App 级发送器会重试。
    if (!sent) onEnqueue?.({ id: newQueueId(), text, attachments: payload });
  };

  if (!session && loading) {
    // A skeleton, not the empty state: the conversation exists, we just have not read it back yet.
    return (
      <div className="chat-page-empty" aria-busy="true">
        <div className="chat-loading" aria-label={t("chat.loading")}>
          <span /><span /><span />
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="chat-page-empty">
        <div className="chat-empty-card">
          <div className="chat-empty-icon"><Sparkles size={22} /></div>
          <div>
            <strong>{t("chat.empty.title")}</strong>
            <span>{t("chat.empty.body")}</span>
          </div>
          <button className="primary" onClick={onNew}>{t("chat.empty.new")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="chat-layout">
      <PreviewDrawer agent={session?.agent ?? ""} locked={agentLocked} />
      <div className="chat-panel">
        {approval && (
          <div className="approval-bar" role="status">
            <span>{t("chat.approval", { workflow: approval.workflow, unit: approval.blockedUnit ?? "" })}</span>
          </div>
        )}
        <div className="messages" ref={messagesRef} onScroll={onMessagesScroll}>
          <div className="messages-inner">
            {/* 历史行：过程投影还在内存里（最近 `LIVE_TURN_LIMIT` 轮）就带过程块，更早的没有——
                投影不落盘，重新打开会话时历史行的过程块本来就不存在。发一句话就让上一轮的思考整块
                消失是另一回事，那才是要修的。 */}
            {earlierMessages.map((message) => {
              const trace = traceFor(message);
              return <MessageRow key={message.id} message={message} sessionId={session.id} agent={session.agent} leading={trace.leading} displayText={trace.displayText} onOpenImage={openImage} />;
            })}
            {/* Once the transcript holds the answer, its row takes over: the thinking and the tools
                move inside it and this text would be the same words a second time. Until that row
                exists this projection is the only copy, so it is what keeps the answer on screen.
                一回合刚开始、还没有任何事件时它也要在——那时里面只有一行活动头，而“还活着”正是
                推理期唯一需要说的事。 */}
            {answer && <MessageRow key={answer.id} message={answer} sessionId={session.id} agent={session.agent} leading={answerTrace.leading} displayText={answerTrace.displayText} onOpenImage={openImage} />}
            {/* 正在跑的这一轮**永远画在转录的最后**，哪怕最后一条消息是上一轮的回答。

                顺序必须由位置表达，不能只由「要不要画」表达：平台自己起的轮（后台结果汇报、重启
                续跑）不产生 user 消息，最后一条消息就是上一轮的回答——把实时块写在它前面时，新的
                思考与正文会长在旧回答**上方**，而贴底滚动让屏幕一直停在旧回答上，整轮看起来像
                什么都没发生，结束时新内容才从上面跳下来。

                它自己的回复已经落进转录时（终态比刷新早到的那一下），由那条消息带头渲染
                （`answerTrace`），这里再画一遍就是同一段正文出现两次。 */}
            {traceOwner === "live" && <TraceBlocks segments={live ?? []} running activity={activity} text="here" keyPrefix={session?.activeExecutionId} root={root} />}
            {/* 断连时这一轮不会再有任何事件进来：给一条就地提示，别让「停在最后的思考」看起来
                像正常进行中。提示条顶上还有一条全局的（见 notices.ts）。 */}
            {running && !online && (
              <div className="run-notice chat-offline-note" role="status">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{t("chat.offline.runNotice")}</span>
              </div>
            )}
            {/* 轮次刚结束、转录还没刷回来的那一瞬：这段正文还只存在于内存里，是屏幕上的唯一拷贝。
                平台轮的最后一条消息往往是**上一轮**的回答，所以判据不能再要求「没有 answer」——
                只要这一轮刚结束（finishedExecutionId，见上）且还没被转录接管，就画在底部。 */}
            {!running && live?.length && !liveFromAnswer ? <TraceBlocks segments={live} running={false} text="here" root={root} /> : null}
            {session.lastError && session.executionStatus !== "running" && (
              /* 用户按了停止：本轮是被叫停的，不是失败——给一条中性提示，不摆 Runtime/模型的报错原文。
                 判据只认「停」的那句话本身（见 `stopNotice`）：状态是 cancelled、但平台上留下的是
                 **别的原因**（比如后台结果重试用尽），那件事必须照实显示，不能被一句「本轮已停止」盖掉。 */
              stopNotice ? (
                <div className="message-row stop-notice" key="execution-error">
                  <div className="message-avatar restart" aria-hidden="true"><Square size={13} /></div>
                  <div className="message-body">
                    <div className="message-meta"><span className="message-name">{stopNotice.name}</span></div>
                    <div className="message-bubble restart-bubble">{stopNotice.body}</div>
                  </div>
                </div>
              ) : isServerRestartInterruption(session.lastError) ? (
                /* 平台主动重启必然打断正在跑的那一轮，这不是“执行失败”：给一条中性提示，不要红字。 */
                <div className="message-row restart-notice" key="execution-error">
                  <div className="message-avatar restart" aria-hidden="true"><RefreshCw size={15} /></div>
                  <div className="message-body">
                    <div className="message-meta"><span className="message-name">{t("chat.restart.name")}</span></div>
                    <div className="message-bubble restart-bubble">{t("chat.restart.body")}</div>
                  </div>
                </div>
              ) : isReportAbandonment(session.lastError) ? (
                /* 平台放弃了自动汇报：模型/运行时都没错，别用「执行失败 + 运行时/模型」的红字。 */
                <div className="message-row stop-notice" key="execution-error">
                  <div className="message-avatar restart" aria-hidden="true"><Square size={13} /></div>
                  <div className="message-body">
                    <div className="message-meta"><span className="message-name">{t("chat.reportFailed")}</span></div>
                    <div className="message-bubble restart-bubble">{session.lastError}</div>
                  </div>
                </div>
              ) : (
                <div className="message-row system-error" key="execution-error">
                  <div className="message-avatar error" aria-hidden="true"><AlertTriangle size={15} /></div>
                  <div className="message-body">
                    <div className="message-meta"><span className="message-name">{failure?.title ? t(failure.title) : t("chat.failed")}</span><span className="message-runtime">{runtimeLabel(session.runtime)}{session.model ? ` · ${session.model}` : ""}</span></div>
                    <div className="message-bubble error-bubble">
                      {failure?.body ?? session.lastError}
                      {failure?.detail && (
                        <details className="error-detail">
                          <summary>{t("error.detail.label")}</summary>
                          <pre>{failure.detail}</pre>
                        </details>
                      )}
                    </div>
                  </div>
                </div>
              )
            )}
          </div>
          {showJump && (
            <button className="jump-bottom" type="button" onClick={() => { const container = messagesRef.current; if (container) { container.scrollTop = container.scrollHeight; pinnedRef.current = true; setShowJump(false); } }}>
              <ChevronDown size={14} /> {t("chat.jumpBottom")}
            </button>
          )}
        </div>
        {image && (
          <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={image.name} onClick={() => setImage(null)}>
            <button type="button" className="image-lightbox-close" onClick={() => setImage(null)} aria-label={t("chat.image.close")}>
              <X size={18} />
            </button>
            <img src={image.url} alt={image.name} onClick={(event) => event.stopPropagation()} />
            <div className="image-lightbox-name">{image.name}</div>
          </div>
        )}
        <div className="composer-wrap">
          {session && <PeerPanel sessionId={session.id} />}
          {jobs && jobs.total > 0 && <JobsPanel counts={jobs} />}
          {queued.length > 0 && (
            <div className="composer-queue" aria-label={t("chat.queue.label")}>
              <div className="composer-queue-head">
                {t("chat.queue.head", { n: queued.length, note: systemTurn ? t("chat.queue.noteNow") : t("chat.queue.noteAfter") })}
              </div>
              {queued.map((item, index) => (
                <div className="composer-queue-item" key={item.id}>
                  <span className="composer-queue-index">{index + 1}</span>
                  <span className="composer-queue-text">{item.text || t("chat.queue.attachments", { n: item.attachments.length })}</span>
                  <button
                    type="button"
                    className="composer-queue-drop"
                    title={t("chat.queue.drop")}
                    aria-label={t("chat.queue.drop")}
                    onClick={() => onDropQueued?.(item.id)}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div
            ref={composerRef}
            className={`composer${dropActive ? " is-dropping" : ""}`}
            onDragEnter={onDragEnter}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDropFiles}
          >
            {dropActive && (
              <div className="composer-drop-hint" aria-hidden="true">
                <Paperclip size={15} />
                <span>{t("chat.dropHint")}</span>
              </div>
            )}
            {(attachments.length > 0 || uploading || uploadError) && (
              <div className="composer-attachments">
                {attachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.id}
                    attachment={attachment}
                    sessionId={session.id}
                    onRemove={() => setAttachments((prev) => prev.filter((item) => item.id !== attachment.id))}
                  />
                ))}
                {uploading && <span className="composer-uploading"><span className="run-spinner small" aria-hidden="true" />{t("chat.uploading")}</span>}
                {uploadError && <span className="composer-upload-error">{productErrorMessage(uploadError)}</span>}
                {imagesUnsupported && hasImageAttachment && (
                  <span className="composer-warning">
                    <AlertTriangle size={12} aria-hidden="true" />
                    {t("chat.imagesUnsupported")}
                  </span>
                )}
              </div>
            )}
            <textarea
              ref={textareaRef}
              value={input}
              disabled={!session}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); }
                if (e.key === "Escape" && running) onAbort();
              }}
              onPaste={(e) => void addPastedFiles(e.clipboardData)}
              placeholder={running
                ? systemTurn
                  ? t("chat.placeholder.system")
                  : t("chat.placeholder.running")
                : t("chat.placeholder.idle")}
              rows={2}
            />
            <div className="composer-actions">
              <div className="composer-left">
                <button className="attach" title={t("chat.attach")} aria-label={t("chat.attach")} onClick={() => fileRef.current?.click()} disabled={!session || uploading}>
                  <Paperclip size={18} />
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => { void pickFiles(e.target.files); e.target.value = ""; }}
                />
                <div className="permission-switch-wrap" ref={permissionRef}>
                  <button
                    type="button"
                    className={`permission-switch ${permissionOpen ? "open" : ""}`}
                    disabled={busy}
                    title={t("chat.permission.switchTitle")}
                    aria-haspopup="menu"
                    aria-expanded={permissionOpen}
                    onClick={() => setPermissionOpen((open) => !open)}
                  >
                    <CurrentPermissionIcon size={14} />
                    <span>{t(currentPermission.labelKey)}</span>
                    <ChevronUp size={13} />
                  </button>
                  {permissionOpen && (
                    <div className="permission-menu" role="menu">
                      {PERMISSION_OPTIONS.map((option) => {
                        const Icon = option.icon;
                        const selected = option.value === effectivePermission;
                        return (
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            key={option.value}
                            className={`menu-item ${selected ? "selected" : ""}`}
                            onClick={() => choosePermission(option.value)}
                          >
                            <Icon size={15} />
                            <span className="menu-item-text">
                              <strong>{t(option.labelKey)}</strong>
                              <small>{t(option.descriptionKey)}</small>
                            </span>
                            {selected && <Check size={14} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
              <div className="composer-right">
                <div className="thinking-switch-wrap" ref={thinkingRef}>
                  <button
                    type="button"
                    className={`thinking-switch ${thinkingOpen ? "open" : ""}`}
                    disabled={busy}
                    title={t("chat.thinking.switchTitle")}
                    aria-haspopup="menu"
                    aria-expanded={thinkingOpen}
                    onClick={() => setThinkingOpen((open) => !open)}
                  >
                    <Brain size={14} />
                    <span>{t(currentThinking.labelKey)}</span>
                    <ChevronUp size={13} />
                  </button>
                  {thinkingOpen && (
                    <div className="thinking-menu" role="menu">
                      {THINKING_OPTIONS.map((option) => {
                        const selected = option.value === thinkingEffort;
                        return (
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            key={option.value}
                            className={`menu-item ${selected ? "selected" : ""}`}
                            onClick={() => { setThinkingOpen(false); void onThinkingChange(option.value); }}
                          >
                            <span className="menu-item-text">
                              <strong>{t(option.labelKey)}</strong>
                              <small>{t(option.descriptionKey)}</small>
                            </span>
                            {selected && <Check size={14} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                {running && (
                  <button className="send stop" title={systemTurn ? t("chat.stopReport.title") : t("chat.stop.title")} aria-label={systemTurn ? t("chat.stopReport.aria") : t("chat.stop.title")} onClick={onAbort}>
                    <Square size={14} fill="currentColor" />
                  </button>
                )}
                {(!running || Boolean(input.trim()) || attachments.length > 0) && (
                  <button
                    className="send"
                    title={running ? (systemTurn ? t("chat.send.titleYield") : t("chat.send.titleQueue")) : t("chat.send.title")}
                    aria-label={running ? (systemTurn ? t("chat.send.title") : t("chat.send.ariaQueue")) : t("chat.send.title")}
                    onClick={() => void submit()}
                    disabled={(!input.trim() && !attachments.length) || uploading}
                  >
                    <Send size={16} />
                  </button>
                )}
                <MicButton sessionId={session?.id} disabled={!session || uploading} onText={insertTranscript} anchor={composerRef} />
              </div>
            </div>
          </div>
          <div className="composer-hint">{running ? (systemTurn ? t("chat.hint.system") : t("chat.hint.running")) : t("chat.hint.idle")}</div>
        </div>
      </div>
    </div>
  );
}

function MessageRow({ message, sessionId, agent, leading, displayText, onOpenImage }: { message: SessionMessage; sessionId: string; agent: string; leading?: ReactNode; displayText?: string; onOpenImage: (image: { url: string; name: string }) => void }) {
  const t = useT();
  const isUser = message.role === "user";
  const attachments = message.attachments ?? [];
  // 插话已经在过程块里按时间位置渲染过了：这里只留末尾那段答案（`displayText`）。
  // 没传就是整条消息（旧路径 / 段与转录对不上时的兜底）。
  const text = displayText ?? message.text;
  return (
    <div className={`message-row ${message.role}`}>
      {!isUser && (
        <div className="message-avatar" aria-hidden="true"><Bot size={16} /></div>
      )}
      <div className="message-body">
        {!isUser && (
          <div className="message-meta">
            <span className="message-name">{t("chat.assistant")}</span>
            <span className="message-time">{formatClock(message.createdAt)}</span>
          </div>
        )}
        {leading}
        {(text || attachments.length > 0) && (
          <div className="message-bubble">
            {attachments.length > 0 && (
              <div className="message-attachments">
                {attachments.map((attachment) => (
                  <MessageAttachment key={attachment.id} attachment={attachment} sessionId={sessionId} agent={agent} onOpenImage={onOpenImage} />
                ))}
              </div>
            )}
            {text && (isUser
              ? <p className="user-text">{text}</p>
              : <Markdown text={text} />)}
          </div>
        )}
        {text?.trim() && <div className="message-actions"><CopyButton text={text} /></div>}
      </div>
    </div>
  );
}

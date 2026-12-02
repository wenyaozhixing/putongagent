import { Component, Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Archive, ArchiveRestore, CircleCheck, Clock, Download, MessageSquare, MessageSquarePlus, MoreVertical, PanelLeftClose, PanelLeftOpen, Pencil, Pin, RotateCcw, Search, SlidersHorizontal, Trash2, X } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { api, allAgentTokens, ApiError, forgetAgentToken, hasAgentToken, onAgentTokensChange } from "./api";
import { agentTitle, buildProviderGroups, effectiveModelId, modelLabel, runtimeCovers, runtimeLabel } from "./catalog";
import { LiteProvider, useLite } from "./lite";
import { PasswordDialog, UnlockDialog } from "./components/agent-password";
import { ModelPicker } from "./components/model-picker";
import { RuntimePicker } from "./components/runtime-picker";
import { PanelMenu } from "./components/PanelMenu";
import { ConfirmDialog, ContentModal, ErrorBanner, executionLabel, MessageDialog, RenameDialog, SessionTitle, sessionMatchesQuery, sessionTitle } from "./components/shared";
import { FeedbackPanel } from "./components/feedback-panel";
import { ExportDialog } from "./components/export-dialog";
import { downloadBlob } from "./download";
import { NoticeBar } from "./components/notice-bar";
import { TabBar } from "./components/tabbar";
import { applyLiveEventToTurn, endLiveTurn, resetLiveTurn, startLiveTurn, type LiveAgentEvent, type LiveTurns } from "./live";
import { connectionStatus, isNetworkError, markOnline, markRestarting, shouldReloadForBuild, subscribeConnection, type ConnectionStatus } from "./connection";
import { formatRoute, isView, parseRoute, sameRoute, type Route, type View } from "./route";
import { markRunning, mergeSession, pinnedFirst, readWorkspace, reorder, writeWorkspace, type SavedTab } from "./ui-state";
import { jobCounts, jobsForSession } from "./jobActivity";
import { sameJson } from "./data-equality";
import { useT } from "./i18n/locale";
import { usePreviewTarget } from "./preview-store";
import type { MsgKey } from "./i18n";
import { canFlushQueue } from "./queue";
import { isSessionBusy } from "./session-busy";
import { loadStoredQueues, storeQueue, type QueuedSend } from "./sendQueue";
import { applySkin, cacheSkin } from "./skin";
import { buildNotices, dismissNotice, NOTICE_HEIGHT, readDismissed } from "./notices";
import { UpdaterProvider, useUpdaterSource } from "./use-updater";
import type { ActiveRuntime, Agent, AgentExportSelection, AgentRuntime, AgentUiData, AgentUiEntry, ModelConnection, PermissionPreset, RuntimeInfo, Session, SessionSummary, ThinkingEffort, UpgradeStatus } from "./types";
import type { JobTaskView } from "./jobActivity";
import { isJobActive } from "./jobActivity";
import { EMPTY_AGENT_UI } from "./types";
import { AgentEditDialog } from "./agents/AgentEditDialog";
import { AgentGlyph } from "./agents/AgentGlyph";
import { Chat } from "./views/chat";
import { Home } from "./views/home";
import { Overview } from "./views/overview";
import { Schedules } from "./views/schedules";
import { AgentSettings } from "./views/agent-settings";
import { Settings } from "./views/settings";
import { AboutPage } from "./views/about";
import { HelpPage } from "./views/help";
import { LegalPage } from "./views/legal";
import { MarketPage } from "./views/market";
import { LegalGate, useLegalAcceptance } from "./components/legal-gate";
import { CrashPanel } from "./components/crash-panel";

/**
 * 一个打开的 agent 页。
 *
 * `view` / `sessionId` 在这里是**记忆**（上次在这个 tab 上停在哪），只在切回来时用；
 * 「现在在哪」以 URL 为准（见 `route.ts`）：当前 tab 的这两个字段由 route 单向写下来。
 * `session` 是这个 tab 已加载的会话详情。
 */
interface TabState { agent: Agent; view: View; sessionId: string | null; sessions: SessionSummary[]; session: Session | null; loaded: boolean; }
/**
 * `footer` 的项不进主导航，渲染在侧边栏左下角（设置这类"永远在那儿"的入口）。
 *
 * `labelKey` 而不是 `label`：这几个入口是外壳的一部分，必须跟着界面语言走（见 `i18n/`）。
 * 字典里取不到词会退化成 key 本身，一眼能看出漏翻，不会静默显示中文。
 */
const nav: Array<{ id: View; labelKey: MsgKey; icon: ReactNode; footer?: boolean; hidden?: boolean }> = [
  { id: "overview", labelKey: "nav.assets", icon: <Activity size={16} /> },
  { id: "chat", labelKey: "nav.chat", icon: <MessageSquare size={16} /> },
  { id: "schedules", labelKey: "nav.schedules", icon: <Clock size={16} /> },
  // 「设置」= **这个智能体**的设置（运行时/模型、记忆上限，以及指向全平台项的出口）。
  // 左下角打当前智能体的设置，而不是全平台页面：新建/fork 之后第一眼看到的是这个 agent 的侧栏，
  // 那里却弹出一个平台级页面，层级就是打架的（全平台设置在齿轮里）。
  // 图标故意**不是齿轮**：右上角那枚齿轮代表平台级设置，两处同图标＋同文案时，用户只能点进去才知道
  // 自己改的是哪一层（issue #26）。这里用滑块＝「调这个智能体的参数」，齿轮留给全平台。
  { id: "settings", labelKey: "nav.settings", icon: <SlidersHorizontal size={16} />, footer: true },
];

/**
 * 侧栏左下的平台级入口（不是这个智能体的 `view`，所以不进 `nav`：那个数组的 id 是 `View`）。
 *  渲染方式与 `footerNav` 一致：同一个 `nav-item`，与会话列表用外层的分割线隔开。
 *  文案必须**带字**：「跳到一整页」的入口不出现纯图标（见 `components/tabbar.tsx` 的注释）。
 *
 *  现在这里**没有**「帮助」了：左下角是一枚带字的「设置」（上方的 `footerNav`），帮助改由三处
 *  **带文字**的入口承担——平台设置目录的常驻末项、智能体设置页底部、首页页脚。以前那枚问号图标
 *  正是 `tabbar.tsx` 明确否决过的形态：卡住的人不会去猜一个问号是导航。
 */
const footerLinks: Array<{ id: string; label: string; icon: ReactNode; title: string }> = [];

/** 侧栏真正渲染的导航（`hidden` 的入口不出现，但仍在 `nav` 里，深链的面包屑还认得出它）。 */
const visibleNav = nav.filter((item) => !item.hidden);
const footerNav = visibleNav.filter((item) => item.footer);

/**
 * 会话列表的签名：内容没变就不动状态，免得每 5 秒白白重渲染一次整个工作区。
 * 提到模块级是因为「轮询」「切 tab 立即补拉」「SSE 说某 Agent 多了条会话」三条路都要用它。
 */
function sessionsSignature(list: SessionSummary[]): string {
  return list.map((s) => `${s.id}|${s.preview}|${s.title ?? ""}|${s.executionStatus}`).join("\n");
}

/**
 * 把接口返回的完整会话收缩成列表项。侧栏只吃摘要；`preview` 需要与后端存储的截断长度一致
 * （200 字符），否则本地新建的会话标题会和轮询回来的不一致。
 */
function toSummary(session: Session): SessionSummary {
  return {
    id: session.id,
    agent: session.agent,
    archived: !!session.archived,
    pinned: !!session.pinned,
    ...(session.title !== undefined ? { title: session.title } : {}),
    executionStatus: session.executionStatus,
    status: session.status,
    preview: (session.messages[0]?.text ?? "").slice(0, 200),
    messageCount: session.messages.length,
    updatedAt: session.updatedAt,
  };
}

/** 流式增量的攒帧窗口（ms）：足够把每秒几十条 delta 合并成最多 20 次渲染，肉眼无差别。 */
const LIVE_FLUSH_MS = 50;

/** 队首被「还在跑」顶回来多少次后说一句人话（6 × 2s ≈ 12s：够让一次正常收尾过去，又不会让人干等）。 */
const BUSY_STREAK_NOTICE = 6;

export function App() {
  const t = useT();
  /**
   * 首启条款接受。
   *
   * 挂在 App 的最前面（早于任何数据加载）：条款只依赖随包文本，不依赖后端，所以断网/后端刚启动
   * 时也打得开；而"没同意过"那一刻，任何界面（包括侧栏、提示条）都不该露出来。
   */
  const gate = useLegalAcceptance();
  const [agents, setAgents] = useState<Agent[]>([]);
  /** 展示层元数据（分组/背景图/图标 + 老版本存在平台侧的显示名）；还没取到用空数据。 */
  const [agentUi, setAgentUi] = useState<AgentUiData>(EMPTY_AGENT_UI);
  /**
   * 名字只在**一处**合成：Agent 资产里的 `display_name`（没设就是空）。
   *
   * 卡片、侧栏、页头、tab 标题都读这一份。以前各处自己拼一套：有的读身份名、有的读平台侧旧值——
   * 于是同一个 Agent 能同时叫两个名字。平台侧那份已由启动迁移搬进资产，这里不再兜底：
   * 两个来源就是两个真相，界面读得到而查重读不到的名字正是同名卡的来源。
   */
  const titledAgents = useMemo(() => agents.map((item) => ({ ...item, displayName: item.displayName ?? null })), [agents]);
  /** tab 标题与卡片/侧栏同源：显示名兜底身份名，一处算好，别在各处各算一套。 */
  const agentTitles = useMemo(() => Object.fromEntries(titledAgents.map((item) => [item.name, agentTitle(item.name, item.displayName)])), [titledAgents]);
  /** 正在编辑信息的 Agent（已解锁才会出现在这里）。 */
  const [editTarget, setEditTarget] = useState<Agent | null>(null);
  const [tabs, setTabs] = useState<Record<string, TabState>>({});
  /**
   * 「现在在哪」= URL。它取代了原来的 `activeName` state：刷新、后退、前进、直接黏一个链接进来，
   * 都走同一个真相，界面不再自己留一份（那正是"发布后自动刷新就回到首页"的根因）。
   */
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  /** "重新打开一次当前页"的计数器：让加载 effect 能因为"用户又点了一次打开"而重跑（见 openTab）。 */
  const [reloadTick, setReloadTick] = useState(0);
  /**
   * 上次的工作区记忆，在**渲染期**先抓到手里。
   * 必须早于任何一次写入：挂载后那个写入 effect 会先以空 tabs 跑一次，如果恢复等到那时候才去读，
   * 读到的就已经是被自己清空的记忆了（这个坑真埋过一次：两个 tab 只能恢复一个）。
   */
  const savedRef = useRef<SavedTab[] | null>(null);
  if (savedRef.current === null) savedRef.current = readWorkspace(sessionStorage);
  /** 记忆还没恢复前不写回（否则会把上一条渲染的空 tabs 盖上去）。 */
  const [memoryReady, setMemoryReady] = useState(false);
  const [runtime, setRuntime] = useState<ActiveRuntime | null>(null);
  /**
   * 精简版启动器在跑（`/api/platform` 的 `launcher`）：首启门的「不同意，退出」才有地方可去。
   * 它和 `protocolAgentDesktop` 桥是一回事的两种实现（见 `desktop.ts` 与 `components/legal-gate.tsx`）。
   */
  const [launcher, setLauncher] = useState(false);
  /**
   * 启动降级：这台机器上没有 git。挂一条常驻提示，因为受影响的（版本历史、派生、自进化提交）
   * 都是**用户看得见的功能**——不说清楚，用户只会看到"历史是空的"、"点派生报错"。
   */
  const [gitMissing, setGitMissing] = useState(false);
  /** 平台 os：提示条按平台指名道姓（Windows 说 Git for Windows，Linux 说 git）。 */
  const [platformOs, setPlatformOs] = useState<string | null>(null);
  /**
   * 顶部提示条（没有 git、有新版本……）与用户关掉过哪些提示。
   *
   * 「关过就不再提示」要跨启动记住：✗ 只对本次会话有效的提示等于没给 ✗。
   */
  const updater = useUpdaterSource();
  const [dismissedNotices, setDismissedNotices] = useState(readDismissed);
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([]);
  /**
   * 运行时目录（逐 runtime 健康检查 + 逐个模型连接的模型发现）是否已经回来。
   *
   * 这份目录冷启动要十几秒（见 `loadRuntimes`），而在这期间 `runtimes` 是空数组。空数组不等于
   * “没有可用的运行时”——把两者混同，界面就会在每次打开/重启后先报一句“运行时不可用”，几秒后自己
   * 又好了。所以这里单独记“问过没有”，让“还不知道”和“确实不可用”分开。
   */
  const [runtimesLoaded, setRuntimesLoaded] = useState(false);
  /** 顶栏（tab 栏右端）「反馈」弹窗。放在 App 顶层而不是某个页里：反馈与“当前看的是哪一页”无关。 */
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [connections, setConnections] = useState<ModelConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  /**
   * 删除时发现该 Agent 还有任务在跑：先弹一句「还有 N 个任务」，用户确认后才真删。
   *
   * 存在理由：删除会 abort 掉正在跑的那一轮。以前列表里误点一下就静默杀掉了别人的活，
   * Windows 上还会因为子进程没退完而回 EBUSY。现在服务端默认拒删（409 `AGENT_RUNNING`），
   * 这里把那个数字变成一次明确的二次确认。
   */
  const [pendingForceDelete, setPendingForceDelete] = useState<{ name: string; running: number } | null>(null);
  /** 是否要弹「输入密码」弹窗；`then` 记住解锁后要做什么。 */
  const [unlockTarget, setUnlockTarget] = useState<{ agent: Agent; then: "open" | "manage" | "delete" | "export" | "edit"; view?: View; /** 解锁后要继续的那次导出的勾选。 */ selection?: AgentExportSelection } | null>(null);
  /** 是否要弹「设置/修改密码」弹窗。 */
  const [passwordTarget, setPasswordTarget] = useState<Agent | null>(null);
  /** sessionId → 该会话按执行分桶的过程投影（见 ./live 的 LiveTurns）。 */
  const [live, setLive] = useState<Record<string, LiveTurns>>({});
  /** sessionId → agent：所有正在跑的会话。由全局事件流的 snapshot / status 维护。 */
  const [running, setRunning] = useState<Record<string, string>>({});
  /**
   * sessionId → 正在跑的这一轮是不是平台自己起的（后台任务汇报 / 重启后续跑）。
   *
   * 用户自己发的那一轮不进这个表。它只用于两件事：判断计时锚（平台轮没有 user 消息当锚）与说明
   * 停止键停的是什么。**不要**再拿它造一个额外的状态徽标——同一事实画两遍，界面就会变乱。
   */
  const [systemTurns, setSystemTurns] = useState<Record<string, boolean>>({});
  /**
   * sessionId → 刚刚结束的那一轮 executionId。
   *
   * 终态 status 到达后、会话快照刷新回来之前，这一轮的正文/过程只存在于内存投影里。平台轮没有
   * user 消息当锚，旧逻辑找不到它，正文会先消失再从下面跳出来；刷新失败还会一直不显示。刷新成功
   * 且转录里已经出现该 executionId 的助手消息后清掉；新一轮开始也清掉。
   */
  const [finishedTurns, setFinishedTurns] = useState<Record<string, string>>({});
  /**
   * sessionId → 本地排队消息。
   *
   * 放在 App 而不是 Chat：用户排完一句话切去概览/定时任务、甚至切到别的智能体，这一轮结束时
   * 仍要自动发出去。Chat 卸载后队列和 flush 不能一起消失。
   */
  const [queues, setQueues] = useState<Record<string, QueuedSend[]>>({});
  const [queueTick, setQueueTick] = useState(0);
  const queueFlushing = useRef(new Set<string>());
  /** 全局事件流（`/api/events`）现在通不通。运行中的快照兼底靠它定频率（见下方 1s 轮询）。 */
  const sseAlive = useRef(false);
  /**
   * 流式增量先攒一帧（50ms）再落一次状态。
   *
   * 以前每条 `message_delta` / `reasoning` 都直接 `setLive`，也就是每个 token 一次整段转录重渲染 —
   * 而重渲染里还包含把**正在变长的** Markdown 全文重解析一遍。攒一帧把渲染次数压到每秒最多 20 次，
   * 屏幕上完全看不出差别（人眼分辨不到 50ms 的文本追加）。
   */
  const liveQueue = useRef<Array<{ sessionId?: string; executionId?: string; event: LiveAgentEvent }>>([]);
  const liveFlushTimer = useRef(0);
  const queueRetryAt = useRef(new Map<string, number>());
  const queueAttempts = useRef(new Map<string, number>());
  /** 每个会话「队首被服务端以还在跑顶回来」的连续次数：到阈值只说一次人话，不靠无限重试撑着。 */
  const queueBusyStreak = useRef(new Map<string, number>());
  // 刷新/重新打开页面后把本标签页里各会话的队列读回来。
  useEffect(() => {
    setQueues(loadStoredQueues(typeof sessionStorage === "undefined" ? undefined : sessionStorage));
  }, []);
  useEffect(() => {
    for (const [sessionId, items] of Object.entries(queues)) storeQueue(typeof sessionStorage === "undefined" ? undefined : sessionStorage, sessionId, items);
  }, [queues]);
  /** 解锁 token 变化时 +1，用来重建全局事件流（EventSource 不能改请求头，token 只能走 URL）。 */
  const [tokenVersion, setTokenVersion] = useState(0);
  const [showArchived, setShowArchived] = useState(false);
  /** 有几个 agent 的先天资产落后于模板 —— 首页 meta-agent 卡片上那个标记要的就是这个数字。 */
  const [upgradeStatus, setUpgradeStatus] = useState<UpgradeStatus | null>(null);
  /** 平台连接状态：发布/重启期间用来显示"正在重连"，并在恢复后自动补数据、换新构建。 */
  const [connection, setConnection] = useState<ConnectionStatus>(() => connectionStatus());
  const activeName = route.kind === "agent" ? route.agent : null;
  const activeView: View = route.kind === "agent" ? route.view : "overview";
  const routeSessionId = route.kind === "agent" ? route.sessionId : null;
  const activeTab = activeName ? tabs[activeName] : null;
  /**
   * 工作区读的是**当前**这个 Agent（来自列表），不是 tab 里存下打开时的那份快照。
   * 快照只在打开那一刻对：改了显示名后页头/侧栏会停在旧名字上，只有 tab 标题跟着变——
   * 那正是「同一个 Agent 同时叫两个名字」的另一半。
   */
  const activeAgent = useMemo(
    () => (activeTab ? titledAgents.find((item) => item.name === activeTab.agent.name) ?? activeTab.agent : null),
    [activeTab, titledAgents],
  );
  /**
   * 正在跑的 agent 名集合：tab 栏 / 首页卡片 / 工作区头部都用它显示「运行中」。
   */
  const runningAgents = new Set(Object.values(running));
  /**
   * 平台设置是**一整页**，渲染时侧栏与工作区都不在（`route.kind === "home"`），所以它必须自带回来的路
   * （issue #27：整窗替换 + 没有返回入口，只能靠点 tab 栏的页签逃出来）。
   * 只记住说过工作区的那一次路由：停在设置页时不再刷新它，连点两次齿轮回来还是同一个地方。
   */
  const lastWorkspaceRoute = useRef<Route | null>(null);
  useEffect(() => { if (route.kind === "agent") lastWorkspaceRoute.current = route; }, [route]);
  /**
   * 唯一的"移动"入口：改 URL，由 hashchange 回来更新 state。
   * 前进/后退和界面点击因此走同一条路；直接 setState 会让浏览器和界面对不上——那正是这次要修的毛病。
   */
  const navigate = (next: Route): void => {
    if (sameRoute(parseRoute(window.location.hash), next)) { setRoute(next); return; }
    window.location.hash = formatRoute(next);
  };
  /** 修正当前位置（例如"自动选中了最新会话"），不当作一次导航，不留历史。 */
  const replace = (next: Route): void => {
    const hash = formatRoute(next);
    if (window.location.hash === hash) return;
    window.history.replaceState(null, "", hash);
    setRoute(next);
  };
  const ensureTab = (agent: Agent): void => setTabs((existing) => existing[agent.name] ? existing : { ...existing, [agent.name]: { agent, view: "overview", sessionId: null, sessions: [], session: null, loaded: false } });
  /** 某个 tab 上次停的位置——切 tab 时回到那里，而不是重新挑一条会话。 */
  const routeOfTab = (name: string): Route => ({ kind: "agent", agent: name, view: tabs[name]?.view ?? "overview", sessionId: tabs[name]?.sessionId ?? null });
  // Errors must be visible, never console-only: they land in the chat.
  const show = (e: unknown): void => {
    console.error(e);
    // 平台正在重启时的连接失败不是业务错误，也不该冒出来：重启过程由对话本身交代（Agent 先报“正在重启”，
    // 起来后再报“重启成功”），这类瞬时失败不往错误横幅里灌噪音。
    if (isNetworkError(e)) return;
    // A 401 from the Agent lock is not an error to shout about — it is a prompt: ask for the
    // password, then the user's intent can be retried.
    if (e instanceof ApiError && e.code === "AGENT_LOCKED" && e.agent) {
      const target = agents.find((item) => item.name === e.agent);
      if (target) { setUnlockTarget({ agent: target, then: "open", view: "chat" }); return; }
    }
    setError(e instanceof Error ? e.message : String(e));
  };

  useEffect(() => {
    let disposed = false;
    // The Runtime catalog costs seconds (process health checks + model discovery), so the home
    // page renders as soon as the agents are known and the catalog fills in behind it.
    Promise.all([api.agents.list(), api.runtime.active(), api.agentUi.get().catch(() => null), api.platform().catch(() => null)])
      .then(([nextAgents, nextRuntime, nextUi, platformInfo]) => {
        if (disposed) return;
        setAgents(nextAgents); setRuntime(nextRuntime); if (nextUi) setAgentUi(nextUi);
        setLauncher(platformInfo?.launcher === true);
        setGitMissing(platformInfo?.gitAvailable === false);
        setPlatformOs(platformInfo?.os ?? null);
        // 工作区记忆：URL 只说"现在在哪"，这里补上"上次还开着哪些 tab"。
        // 锁定的 agent 不恢复——解锁 token 本来就是"一次访问"的事（关掉 tab 就丢），刷新不该静默续上。
        const saved = savedRef.current ?? [];
        if (!saved.length) return;
        setTabs((existing) => {
          const next = { ...existing };
          for (const item of saved) {
            const agent = nextAgents.find((candidate) => candidate.name === item.name);
            if (!agent || next[item.name]) continue;
            if (agent.locked && !hasAgentToken(item.name)) continue;
            next[item.name] = { agent, view: isView(item.view) ? item.view : "overview", sessionId: item.sessionId, sessions: [], session: null, loaded: false };
          }
          return next;
        });
      })
      .catch(show)
      .finally(() => { if (!disposed) { setMemoryReady(true); setLoading(false); } });
    void loadRuntimes();
    void api.modelConnections.list().then((nextConnections) => { if (!disposed) setConnections(nextConnections); }).catch(() => undefined);
    void api.agents.upgradeStatus().then((next) => { if (!disposed) setUpgradeStatus(next); }).catch(() => undefined);
    // 皮肤：服务端是真相，localStorage 已在首帧前贴过一份（见 skin.ts / main.tsx），这里再对齐一次。
    void api.appearance.get().then((next) => { applySkin(next.skin); cacheSkin(next.skin); }).catch(() => undefined);
    return () => { disposed = true; };
  }, []);
  const patchTab = (name: string, patch: Partial<TabState>) => setTabs((existing) => ({ ...existing, [name]: { ...existing[name]!, ...patch } }));

  // URL 是位置的真相：前进/后退也走这条。别处一律用 navigate() 改 URL，不直接 setRoute。
  useEffect(() => {
    const onHashChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  /**
   * 位置变了 → 记回该 tab（切走再切回来能回到原处，也是要写进 sessionStorage 的那份记忆）。
   * 单向：route → tab，永不反向，否则又变成两个真相源。
   */
  useEffect(() => {
    if (!activeName) return;
    const tab = tabs[activeName];
    if (!tab || (tab.view === activeView && tab.sessionId === routeSessionId)) return;
    patchTab(activeName, { view: activeView, sessionId: routeSessionId });
  }, [activeName, activeView, routeSessionId]);

  /**
   * 工作区记忆的写入端。`tabs` 的内容会被轮询频繁重写，所以用一份签名当依赖：
   * 只有"开着哪些 tab / 各自停在哪"真的变了才写。
   */
  const workspaceSignature = JSON.stringify(Object.values(tabs).map((tab) => [tab.agent.name, tab.view, tab.sessionId]));
  useEffect(() => {
    if (!memoryReady) return;
    writeWorkspace(sessionStorage, Object.values(tabs).map((tab) => ({ name: tab.agent.name, view: tab.view, sessionId: tab.sessionId })));
  }, [workspaceSignature, memoryReady]);

  /**
   * 重拉 Agent 列表。**别的会话也会造 Agent**——元智能体自己就会创建/继承——所以列表不能只在
   * 挂载时取一次：一轮对话结束时拉一次，窗口重新获得焦点时再拉一次，用户才会在「全部」里看到它。
   */
  /**
   * 市场开着吗。它是**入口的唯一开关**：关掉之后首页顶栏那个链接不渲染，设置页里再打开。
   * 读失败就当开着——一次接口抖动不该让功能凭空消失。
   */
  const [marketEnabled, setMarketEnabled] = useState(true);
  const loadMarketEnabled = async () => {
    try { setMarketEnabled((await api.market.config()).enabled); }
    catch { /* 保持上一次的值 */ }
  };
  useEffect(() => { void loadMarketEnabled(); }, []);

  /** 市场里「装完就打开」的落地时机：目录还没刷新到时先记住名字，刷新到位再开。 */
  const pendingOpenRef = useRef<string | null>(null);
  /** 别的 Agent 刚建好的那个：等服务端 SSE 推来后跳过去，目录没刷新到位就先挂着。 */
  const [focusRequest, setFocusRequest] = useState<{ agent: string; sessionId: string } | null>(null);
  useEffect(() => {
    const name = pendingOpenRef.current;
    if (!name) return;
    const agent = titledAgents.find((item) => item.name === name);
    if (!agent) return;
    pendingOpenRef.current = null;
    openTab(agent, "chat");
  }, [titledAgents]);

  const refreshAgents = async () => {
    const [nextAgents, nextUi] = await Promise.all([api.agents.list(), api.agentUi.get().catch(() => null)]);
    setAgents(nextAgents); if (nextUi) setAgentUi(nextUi);
  };
  useEffect(() => {
    const onFocus = () => { void refreshAgents().catch(() => undefined); void api.agents.upgradeStatus().then(setUpgradeStatus).catch(() => undefined); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  /**
   * 运行时目录自动刷新。
   *
   * 启动时只拉一次是不够的：用户可能在「设置 → 运行时」里点了「接入」，npm 在后台装几十秒；装完
   * 聊天头部的下拉与首页卡片要自己跟上，而不是等用户发现"设置里已经接了、下拉里还是没有"再去
   * 整页刷新。走缓存接口（服务端 30s SWR，安装状态变化时会主动清缓存），5 秒问一次只是本地请求；
   * 页面不可见时不问。窗口重新获得焦点时立刻补一次——桌面端常把窗口切走再切回来。
   */
  useEffect(() => {
    const tick = (): void => { if (document.visibilityState === "visible") void loadRuntimes(); };
    const timer = window.setInterval(tick, 5000);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
    // loadRuntimes 每次渲染都是新函数，但它只调用 setState；空依赖即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 订阅连接状态（重连提示、恢复后的补数据都靠它）。
  useEffect(() => subscribeConnection(setConnection), []);

  /**
   * 发布/重启后的自愈，三件事：
   *   ① 探活失败 → 顶部提示"正在重连"，界面保持原样（不清会话、不弹错误横幅）；
   *   ② 恢复后自拉一次数据（断连期间别的会话/定时任务可能改了列表）；
   *   ③ 构建号变了说明平台换了一版 → 刷新一次去拿新界面。刷新现在是无损的：
   *      URL 记得你在哪个 agent/会话，草稿在 sessionStorage，工作区记忆记得还开着哪些 tab。
   * 每 5s 探一次 `/api/health`：本地服务，一次不到 1ms；换来的是「重启窗口内几乎无感」。
   * 以前是 1.5s——30 分钟内发了 2097 次。重启与换版这两件事差 3.5 秒知道没有任何区别，而多出来的
   * 请求会把自己叠进那个「点一下发好几次」的噪声里。
   */
  useEffect(() => {
    let baseline: string | null = null;
    let stopped = false;
    const probe = async (): Promise<void> => {
      try {
        const health = await api.health();
        markOnline(health.buildId ?? null);
        if (baseline === null) baseline = health.buildId ?? null;
        else if (shouldReloadForBuild(baseline, health.buildId ?? null)) {
          stopped = true;
          window.location.reload();
        }
      } catch { /* 离线：保持现状，下一轮再试 */ }
    };
    const timer = window.setInterval(() => { if (!stopped) void probe(); }, 5000);
    void probe();
    return () => { stopped = true; window.clearInterval(timer); };
  }, []);

  /**
   * 离线→在线的第一次恢复，补拉一次 Agent 列表与运行时。
   * 首次打开就碰上平台不可用时，首屏也会在恢复后自己补齐，而不是留着一张空列表。
   */
  useEffect(() => {
    if (!connection.reconnects) return;
    void refreshAgents().catch(() => undefined);
    void loadRuntimes();
  }, [connection.reconnects]);

  // URL 可以直接进（刷新 / 黏一个链接 / 从定时任务跳过来），所以锁屏门禁必须补在"位置"这一层，
  // 而不是只在点击那一刻拦。解锁后 URL 不变，下面的加载会把那个 agent 正常打开。
  useEffect(() => {
    if (!activeName) return;
    const agent = agents.find((item) => item.name === activeName);
    if (!agent || !agent.locked || hasAgentToken(agent.name)) return;
    setUnlockTarget({ agent, then: "open", view: activeView });
  }, [activeName, agents]);

  // 深链/刷新进来的 agent 可能还没有 tab（工作区记忆里没它）—— URL 说要它，就给它开一个。
  useEffect(() => {
    if (!activeName || tabs[activeName]) return;
    const agent = agents.find((item) => item.name === activeName);
    if (agent) ensureTab(agent);
  }, [activeName, agents]);

  /**
   * 进入某个 agent 的页时，把界面和 URL 对上：这是位置状态的**唯一同步点**。
   *   - URL 指名了会话就用它（可能不在本 tab 的列表里：定时任务跳过来就是这种情况）；
   *     没指名就取最新一条（一条都没有且运行时可用则新建），并写回 URL（replace，不算一次导航）。
   *   - 列表项是摘要（无 messages），会话内容必须另外取一次完整详情。
   *   - 路由切得快时只认最后一个（disposed），否则旧请求会把新位置盖掉。
   */
  useEffect(() => {
    if (!activeName || !tabs[activeName] || tabs[activeName].loaded) return;
    let disposed = false;
    setError(null);
    const load = async () => {
      const [sessions, nextRuntime] = await Promise.all([api.sessions.list(activeName), api.runtime.active()]);
      if (disposed) return;
      setRuntime(nextRuntime);
      // URL 说的会话必须确实属于这个 agent，否则当没指（否则会把别人的会话挂到这个 tab 上）。
      const wanted = routeSessionId && sessions.some((item) => item.id === routeSessionId) ? routeSessionId : null;
      if (wanted) {
        const detail = await api.sessions.get(wanted);
        if (disposed) return;
        patchTab(activeName, { sessions, session: detail, sessionId: detail.id, loaded: true });
        return;
      }
      if (sessions.length) {
        const first = sessions[0]!;
        const detail = await api.sessions.get(first.id);
        if (disposed) return;
        patchTab(activeName, { sessions, session: detail, sessionId: detail.id, loaded: true });
        replace({ kind: "agent", agent: activeName, view: activeView, sessionId: detail.id });
        return;
      }
      if (!nextRuntime.healthy) { patchTab(activeName, { sessions, session: null, sessionId: null, loaded: true }); return; }
      const next = await api.sessions.create(activeName);
      if (disposed) return;
      patchTab(activeName, { sessions: [toSummary(next)], session: next, sessionId: next.id, loaded: true });
      replace({ kind: "agent", agent: activeName, view: activeView, sessionId: next.id });
    };
    load().catch((e) => { if (!disposed) show(e); });
    return () => { disposed = true; };
  }, [activeName, reloadTick, activeName ? tabs[activeName]?.loaded : undefined]);

  /**
   * URL 换到了另一个会话（点侧栏 / 从定时任务跳 / 后退前进 / 刷新）→ 把详情取回来。
   * 深链、点击、后退走的是同一条路，不会出现"某个入口忘了加载"。
   */
  useEffect(() => {
    if (!activeName || !routeSessionId) return;
    const tab = tabs[activeName];
    if (!tab || !tab.loaded || tab.session?.id === routeSessionId) return;
    let disposed = false;
    void api.sessions.get(routeSessionId).then((detail) => {
      if (disposed) return;
      setTabs((existing) => {
        const current = existing[activeName];
        if (!current) return existing;
        const summary = toSummary(detail);
        return { ...existing, [activeName]: { ...current, sessionId: detail.id, session: detail, sessions: current.sessions.some((item) => item.id === detail.id) ? current.sessions.map((item) => (item.id === detail.id ? summary : item)) : [summary, ...current.sessions] } };
      });
    }).catch((e) => { if (!disposed) show(e); });
    return () => { disposed = true; };
  }, [activeName, routeSessionId, activeName ? tabs[activeName]?.loaded : undefined, activeName ? tabs[activeName]?.session?.id : undefined]);

  /**
   * 重拉会话列表。**别的会话也会造 Session** —— 定时任务到点就是平台自己新建一个 —— 所以列表不能只在
   * 开标签时取一次（与 refreshAgents 同一个道理：那处修过，这处当初漏了）。
   *
   * 5 秒一次；签名没变就不动状态，免得白白重渲染。**选中的会话不在这里换** —— 它由 1s 轮询 / SSE 更新，
   * 这里换会把用户正在看的东西抖掉。
   *
   * 但「等下一轮轮询」不能是切过来时的体验：以前切 tab 最多要干等 5 秒才见到别的 Agent 发过来的
   * 那条新会话（peer 派活就是平台在对方那边新开一条）。所以切 tab / 窗口回到前台时**立即**补拉一次，
   * 5 秒那份只是兜底。
   */
  const syncSessions = useCallback(async (name: string): Promise<void> => {
    try {
      const sessions = await api.sessions.list(name);
      setTabs((existing) => {
        const tab = existing[name];
        if (!tab || sessionsSignature(tab.sessions) === sessionsSignature(sessions)) return existing;
        return { ...existing, [name]: { ...tab, sessions } };
      });
    } catch { /* 静默：下一次轮询 / 下一次切换再来 */ }
  }, []);
  /** 同一个 Agent 的补拉合并成一次（SSE 会对同一轮连发几条 running 状态）。 */
  const sessionsSyncTimers = useRef<Record<string, number>>({});
  const scheduleSessionsSync = useCallback((name: string): void => {
    if (sessionsSyncTimers.current[name]) return;
    sessionsSyncTimers.current[name] = window.setTimeout(() => {
      delete sessionsSyncTimers.current[name];
      void syncSessions(name);
    }, 300);
  }, [syncSessions]);
  useEffect(() => {
    if (!activeName || !tabs[activeName]?.loaded) return;
    const name = activeName; // 收窄后存下来：异步闭包里 activeName 会退回 string | null
    const tick = (): void => { if (document.visibilityState === "visible") void syncSessions(name); };
    void syncSessions(name);
    const timer = window.setInterval(tick, 5000);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
    // 依赖里 activeName 还没收窄（string | null），索引要自己兜一下。
  }, [activeName, activeName ? tabs[activeName]?.loaded : undefined, syncSessions]);

  const activeSession = activeTab?.session;
  const refreshSession = async (sessionId: string) => {
    const next = await api.sessions.get(sessionId);
    setTabs((existing) => {
      const entry = Object.entries(existing).find(([, tab]) => tab.session?.id === sessionId);
      if (!entry) return existing;
      const [name, tab] = entry;
      // 服务端快照可能比界面上已有的更旧（停止/轮询响应乱序）；消息只增不减。
      const merged = mergeSession(tab.session ?? undefined, next);
      return { ...existing, [name]: { ...tab, session: merged, sessions: tab.sessions.map((item) => (item.id === sessionId ? toSummary(merged) : item)) } };
    });
    return next;
  };
  const clearFinishedTurn = (sessionId: string): void => {
    setFinishedTurns((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  };
  /**
   * 终态之后把转录取回来，并确认这一轮的回复真的落进去了。
   *
   * 取不回来就重试；三轮都失败也**不清** finished 标记——界面继续用内存投影显示那一轮，
   * 总比「回复先消失、又永远不回来」好。转录里出现了该 executionId 的助手消息才把标记摘掉。
   */
  const settleFinishedTurn = async (sessionId: string, finishedExecutionId?: string): Promise<void> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const next = await refreshSession(sessionId);
        if (!finishedExecutionId) return;
        const landed = (next.messages ?? []).some((message) => message.role === "assistant" && message.executionId === finishedExecutionId);
        if (landed) { clearFinishedTurn(sessionId); return; }
      } catch (error) {
        if (attempt === 2) { show(error); return; }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  useEffect(() => {
    if (!activeName || !activeSession || activeSession.executionStatus !== "running") return;
    let stopped = false;
    let timer = 0;
    /**
     * 运行中的快照兼底。
     *
     * 这条以前是死板的 1s 一次、一次 182KB，而 SSE 同时还在推同一个会话的增量——同一份数据
     * 两路并行。现在：SSE 连着就只当兼底（5s），断了（或还没连上）才回到 1s，因为那时它是
     * 唯一还在更新的通道。窗口在后台不发：没人在看，切回来时 focus 会补。
     */
    const tick = async (): Promise<void> => {
      if (!stopped && document.visibilityState === "visible") {
        try {
          const next = await api.sessions.get(activeSession.id);
          setTabs((existing) => { const tab = existing[activeName]; if (!tab || tab.session?.id !== next.id) return existing; const merged = mergeSession(tab.session ?? undefined, next); return { ...existing, [activeName]: { ...tab, session: merged, sessions: tab.sessions.map((item) => (item.id === next.id ? toSummary(merged) : item)) } }; });
        } catch (e) { show(e); }
      }
      if (!stopped) timer = window.setTimeout(() => void tick(), sseAlive.current ? 5000 : 1000);
    };
    void tick();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [activeName, activeSession?.id, activeSession?.executionStatus]);

  useEffect(() => onAgentTokensChange(() => setTokenVersion((version) => version + 1)), []);
  /** 后台任务列表的重拉信号：SSE 说「变了」就 +1（声明必须在 SSE 处理之前）。 */
  const [jobsRevision, setJobsRevision] = useState(0);

  /**
   * 全局事件流：一条 SSE 覆盖所有 tab / 页面。
   *
   * 以前每个 tab 只在“被选中”时才开一条流，切走的 tab 拿不到任何实时更新 —— 后台 tab 里的
   * 回合看起来“停了”，切回去才重新开始。现在是一条进程级流：
   *   snapshot —— 连接时所有正在跑的会话，刷新后立刻能标出「运行中」；
   *   status   —— 执行状态迁移，后台 tab 的“执行中/已完成”靠它实时更新；
   *   agent    —— 任意会话的实时事件（带 sessionId），切 tab / 重连都不丢。
   * 服务端在建连时会把在途回合已产生的事件补发一遍（replay），所以刷新/重连也不丢思考过程。
   */
  /** 把攒下的流式增量一次落进 `live`：只新建一次对象，无关事件不触发渲染。 */
  const flushLiveQueue = (): void => {
    liveFlushTimer.current = 0;
    const batch = liveQueue.current.splice(0);
    if (!batch.length) return;
    setLive((prev) => {
      let next = prev;
      for (const item of batch) {
        if (!item.sessionId) continue;
        const current = next === prev ? prev[item.sessionId] : next[item.sessionId];
        const applied = applyLiveEventToTurn(current, item.executionId, item.event);
        if (applied === current) continue;
        // 没有状态又没有真正产生分段：不造新对象。
        if (!current && !Object.keys(applied.turns).length) continue;
        if (next === prev) next = { ...prev };
        next[item.sessionId] = applied;
      }
      return next;
    });
  };
  useEffect(() => {
    const tokens = allAgentTokens();
    const es = new EventSource(`/api/events${tokens ? `?token=${encodeURIComponent(tokens)}` : ""}`);
    es.onmessage = (ev) => {
      let data: { type?: string; sessions?: Array<{ sessionId: string; agent: string; executionId?: string | null; /** 这一轮是不是平台自己起的；重连快照必须带上，否则刷新后计时错回「上一轮发言到现在」。 */ systemTurn?: boolean }>; sessionId?: string; agent?: string; executionStatus?: Session["executionStatus"]; executionId?: string | null; /** 终态时刚刚结束的那一轮；界面靠它把内存投影继续画到转录刷新回来。 */ finishedExecutionId?: string; /** 这一轮是不是平台自己起的（后台汇报 / 重启续跑）。 */ systemTurn?: boolean; event?: LiveAgentEvent } | null = null;
      try { data = JSON.parse(ev.data as string); } catch { return; }
      // 服务端停机时主动发的"我要重启了"：立刻显示重连提示，不用等探活超时。
      if (data?.type === "restarting") { markRestarting(); return; }
      // 后台任务登记/完成/取消：只说「变了」，重拉一次列表。详情仍走 `/api/jobs`，
      // 权限口径不必在这条广播里重复一遍。
      if (data?.type === "jobs") { setJobsRevision((revision) => revision + 1); return; }
      // 别的 Agent 建好了一个新 Agent（它那边是后台 HTTP 调用，替用户切不了页面）：这里补上跳转。
      // 目录可能还没刷新到，先记下来，等它进列表再开（见 `focusRequest` 那个 effect）。
      if (data?.type === "agent-focus" && data.agent && data.sessionId) { setFocusRequest({ agent: data.agent, sessionId: data.sessionId }); void refreshAgents().catch(() => undefined); return; }
      if (data?.type === "snapshot") {
        const sessions = data.sessions ?? [];
        const next: Record<string, string> = {};
        const nextSystem: Record<string, boolean> = {};
        for (const session of sessions) {
          next[session.sessionId] = session.agent;
          // 平台自己起的轮也要一起记下来：少了它，刷新页面后这一轮会被当成用户那一轮，
          // 计时从「上一条 user 消息」开始算（闲置两小时后后台汇报 → “思考 2h”）。
          if (session.systemTurn) nextSystem[session.sessionId] = true;
        }
        setRunning(next);
        setSystemTurns(nextSystem);
        // 重连快照只覆盖「谁在跑」：不在跑的那些 finished 标记已经无从核对，清掉，交给转录。
        setFinishedTurns({});
        // 服务端紧接着会把这些在途回合的事件**从头**补发一遍。不先清空那一轮的桶，同一条思考/
        // 正文会在重连后叠一遍（replay 是重放，不是增量）。
        setLive((prev) => {
          let nextTurns = prev;
          for (const session of sessions) {
            nextTurns = { ...nextTurns, [session.sessionId]: resetLiveTurn(nextTurns[session.sessionId], session.executionId ?? undefined) };
          }
          return nextTurns;
        });
        return;
      }
      if (data?.type === "status" && data.sessionId && data.agent && data.executionStatus) {
        // 攒着的增量先在状态迁移之前落盘：否则一条迟到的 delta 会落在 `endLiveTurn` 之后，
        // 把已经收起来的这一轮又画出来。
        if (liveFlushTimer.current) { window.clearTimeout(liveFlushTimer.current); flushLiveQueue(); }
        const sessionId = data.sessionId;
        const agent = data.agent;
        const executionStatus = data.executionStatus;
        const executionId = data.executionId ?? undefined;
        const systemTurn = data.systemTurn === true && executionStatus === "running";
        setSystemTurns((prev) => {
          if (Boolean(prev[sessionId]) === systemTurn) return prev;
          const next = { ...prev };
          if (systemTurn) next[sessionId] = true; else delete next[sessionId];
          return next;
        });
        const finishedExecutionId = data.finishedExecutionId ?? undefined;
        setFinishedTurns((prev) => {
          if (executionStatus === "running") {
            if (!(sessionId in prev)) return prev;
            const next = { ...prev };
            delete next[sessionId];
            return next;
          }
          if (!finishedExecutionId || prev[sessionId] === finishedExecutionId) return prev;
          return { ...prev, [sessionId]: finishedExecutionId };
        });
        // 一轮开始（不论是用户发送、后台任务回调还是重启后的续跑）就开一个干净的桶；一轮结束
        // 只把「正在跑」的指针收起来，过程投影留着——它还要挂在那条回复上。
        // running 的 status 是增量的：同一轮中途平台还会再发几次（续跑、补发等），那时**不能**清桶
        // （清了就把这轮已经产生的思考和工具调用抹掉）。只有换了一轮才重开。
        setLive((prev) => ({ ...prev, [sessionId]: executionStatus === "running" ? startLiveTurn(prev[sessionId], executionId) : endLiveTurn(prev[sessionId], executionId) }));
        setRunning((prev) => {
          const isRunning = executionStatus === "running";
          if (isRunning === (prev[sessionId] === agent)) return prev;
          const next = { ...prev };
          if (isRunning) next[sessionId] = agent; else delete next[sessionId];
          return next;
        });
        // 后台 tab 的会话也按服务端状态更新，不必等它被切到前台。
        // `activeExecutionId` 一起落：只靠 status 判断「正在跑」时，底部过程块要靠它才知道该画哪一轮；
        // 少了它，新起的这一轮会有不到一秒的窗口被画成上一轮的过程（状态已到、会话快照还没回来）。
        setTabs((existing) => {
          const entry = Object.entries(existing).find(([, tab]) => tab.session?.id === sessionId || tab.sessions.some((item) => item.id === sessionId));
          if (!entry) return existing;
          const [name, tab] = entry;
          const active = executionStatus === "running" ? executionId : undefined;
          const session = tab.session?.id === sessionId
            ? { ...tab.session, executionStatus, activeExecutionId: active }
            : tab.session;
          const sessions = tab.sessions.map((item) => item.id === sessionId && item.executionStatus !== executionStatus ? { ...item, executionStatus } : item);
          return { ...existing, [name]: { ...tab, session, sessions } };
        });
        // 一轮刚开始却不见得在列表里：别的 Agent 派活、定时任务到点，平台都会**新开一条会话**，
        // 而那条会话只通过这条 status 进来（它没有客户端侧的 send）。不补拉，用户切过去要等 5 秒。
        if (executionStatus === "running") scheduleSessionsSync(agent);
        if (executionStatus !== "running") {
          void refreshAgents().catch(() => undefined);
          // 一轮结束后重拉 upgrade-status：元智能体在对话里把自己/共享池升完后，首页卡片上的
          // 「可升级」徽标必须当场褪掉，不能等到窗口重新获得焦点才刷。
          // 必须 `fresh=1`：不带它服务端会按 SWR 先回旧快照（升级前算的那份），徽标就留在原地。
          void api.agents.upgradeStatus(true).then(setUpgradeStatus).catch(() => undefined);
          if (agent === "meta-agent") void api.runtime.runtimes().then((next) => setRuntimes((previous) => (sameJson(previous, next) ? previous : next))).catch(() => undefined);
          // 终态之后才落成绩单：拉一次完整会话，把这一轮的回答与附件取回来；失败重试，
          // 成功且回复真的落进转录后才摘掉 finished 标记（见 settleFinishedTurn）。
          setTimeout(() => { void settleFinishedTurn(sessionId, finishedExecutionId); }, 120);
        }
        return;
      }
      if (data?.type === "agent" && data.sessionId && data.event) {
        const event = data.event;
        // Thinking, answer text and tool calls are one ordered stream: the Runtime decides the
        // interleaving and the display renders the segments in arrival order. The fold is a pure
        // function (see ./live), carrying no Runtime-specific knowledge.
        // 折进**这一轮**的桶（executionId 由服务端带上）：回调 / 续跑回合没有客户端侧的 send，按
        // 会话折会把它们混进上一轮的投影，于是旧过程块被画到新回复前面。
        if (event.type === "reasoning" || event.type === "message_delta" || event.type === "tool_started" || event.type === "tool_completed" || event.type === "run_retry") {
          liveQueue.current.push({ sessionId: data.sessionId, executionId: data.executionId ?? undefined, event });
          if (!liveFlushTimer.current) liveFlushTimer.current = window.setTimeout(flushLiveQueue, LIVE_FLUSH_MS);
        }
      }
    };
    es.onopen = () => { sseAlive.current = true; };
    es.onerror = () => { sseAlive.current = false; /* EventSource auto-reconnects; the server replays snapshot + events on reconnect */ };
    return () => { if (liveFlushTimer.current) { window.clearTimeout(liveFlushTimer.current); liveFlushTimer.current = 0; } liveQueue.current = []; es.close(); };
  }, [tokenVersion]);

  /**
   * 把「谁正在跑」的权威清单（连接时的 snapshot，以及之后的 status 迁移）落到各 tab 的会话上。
   *
   * status 事件只覆盖连接**之后**的迁移；平台自重启后自动续跑的那一轮若发生在断连期间，只有
   * snapshot 知道它在跑。不落这一步，被续跑的会话看起来是空闲的，用户一发消息就被服务端以
   * `Session is busy` 拒绝，而客户端也不会去轮询（见 ui-state.ts 的 markRunning）。只做
   * 「空闲 → 运行中」；终态仍由 status 分支与轮询负责。
   */
  useEffect(() => {
    const runningIds = new Set(Object.keys(running));
    if (!runningIds.size) return;
    setTabs((existing) => {
      let changed = false;
      const next = { ...existing };
      for (const [name, tab] of Object.entries(existing)) {
        const session = tab.session ? markRunning(tab.session, runningIds) : null;
        const sessions = tab.sessions.map((item) => markRunning(item, runningIds));
        if (session !== tab.session || sessions.some((item, index) => item !== tab.sessions[index])) {
          next[name] = { ...tab, session, sessions };
          changed = true;
        }
      }
      return changed ? next : existing;
    });
  }, [running]);

  const openTab = (agent: Agent, target: View = "overview") => {
    // A locked Agent cannot be opened until its password is entered in this browser session.
    if (agent.locked && !hasAgentToken(agent.name)) { setUnlockTarget({ agent, then: "open", view: target }); return; }
    // 重新进入某个 agent：回到上次停在的会话（那是 URL 之外唯一的记忆），会话列表强制重拉一次。
    // 若 URL 已经指着它（深链进来时），以 URL 里的会话为准；reloadTick 让加载 effect 重新跑一次
    // ——解锁后回到同一个位置必须真的重新加载，否则会停在空页上。
    const atRoute = route.kind === "agent" && route.agent === agent.name ? route.sessionId : null;
    const remembered = tabs[agent.name]?.sessionId ?? atRoute;
    setTabs((existing) => existing[agent.name] ? { ...existing, [agent.name]: { ...existing[agent.name]!, view: target, sessionId: remembered, loaded: false, session: null, sessions: [] } } : { ...existing, [agent.name]: { agent, view: target, sessionId: remembered, sessions: [], session: null, loaded: false } });
    setReloadTick((tick) => tick + 1);
    navigate({ kind: "agent", agent: agent.name, view: target, sessionId: remembered });
  };
  /** 打开密码管理弹窗；已锁定且本轮未解锁时，先要求输入密码。 */
  const managePassword = (agent: Agent) => {
    if (agent.locked && !hasAgentToken(agent.name)) { setUnlockTarget({ agent, then: "manage" }); return; }
    setPasswordTarget(agent);
  };
  // Closing an Agent's tab drops its unlock token: the tab is the unit the user sees as "one visit",
  // so reopening it must re-ask for the password instead of silently reusing an earlier unlock.
  const closeTab = (name: string) => {
    forgetAgentToken(name);
    const remaining = Object.keys(tabs).filter((key) => key !== name);
    setTabs((existing) => { const next = { ...existing }; delete next[name]; return next; });
    if (activeName === name) remaining[0] ? navigate(routeOfTab(remaining[0])) : navigate({ kind: "home", view: "agents" });
  };
  /**
   * 拖动 tab 调整顺序。tab 的顺序就是 `tabs` 的键序 —— 它同时是渲染顺序和写进工作区记忆的顺序，
   * 所以只按新顺序重建这个 Record 即可：刷新、下次打开都自动沿用新顺序。
   */
  const reorderTabs = (dragged: string, target: string, after: boolean) => {
    setTabs((existing) => Object.fromEntries(reorder(Object.keys(existing), dragged, target, after).map((key) => [key, existing[key]])));
  };
  const refresh = async () => {
    try {
      setRefreshing(true); setError(null); const fresh = await api.agents.list(); setAgents(fresh); setRuntime(await api.runtime.active()); void loadRuntimes();
      if (activeName && tabs[activeName]) {
        const sessions = await api.sessions.list(activeName);
        // 列表已不含 messages：保留当前已加载的详情，只有当它已被删除时才重新取首条详情，
        // 绝不能把摘要当成会话内容覆盖聊天区。
        const tab = tabs[activeName];
        const stillListed = tab.session && sessions.some((item) => item.id === tab.session!.id);
        const nextSession = stillListed ? tab.session : sessions[0] ? await api.sessions.get(sessions[0].id).catch(() => null) : null;
        setTabs((existing) => { const current = existing[activeName]; if (!current) return existing; return { ...existing, [activeName]: { ...current, sessions, session: nextSession, sessionId: nextSession?.id ?? null } }; });
        // 当前会话已被删除时，界面换了会话，URL 也跟着换（replace：不是用户的一次导航）。
        if ((nextSession?.id ?? null) !== routeSessionId) replace({ kind: "agent", agent: activeName, view: activeView, sessionId: nextSession?.id ?? null });
      }
    } catch (e) { show(e); } finally { setRefreshing(false); }
  };
  const refreshRuntimes = async () => { const [nextRuntimes, nextConnections] = await Promise.all([api.runtime.runtimes({ fresh: true }), api.modelConnections.list()]); setRuntimes(nextRuntimes); setRuntimesLoaded(true); setConnections(nextConnections); };
  /**
   * 拉运行时目录。慢（冷缓存十秒级：每个 runtime 起一次进程做健康检查，每条模型连接打一次
   * `/models`），所以调用方一律不等它——拿到之前就用“还不知道”渲染，而不是宣称“不可用”。
   *
   * **只有成功才算“问过了”**：失败时保持未知状态。把失败当成“没有可用运行时”会让每一次平台重启
   * 都先报一句假的“运行时不可用”；重连后（见 connection.reconnects）会再来一次。
   */
  const loadRuntimes = async (): Promise<void> => {
    try {
      const next = await api.runtime.runtimes();
      // 5 秒一次、一次 290KB 的目录：内容没变就保住旧引用。以前无条件 setState，等于每次把
      // 整个工作区（模型选择器、运行时下拉、连接列表）重算一遗，而屏幕上没有任何变化。
      setRuntimes((previous) => (sameJson(previous, next) ? previous : next));
      setRuntimesLoaded(true);
    } catch { /* 保持未知与上次的目录 */ }
  };
  // 点侧栏只改位置；详情由"URL 变了就取详情"那个 effect 统一取，深链/后退走的是同一条路。
  const selectSession = (session: SessionSummary) => { if (!activeName) return; navigate({ kind: "agent", agent: activeName, view: "chat", sessionId: session.id }); };
  // 打开定时任务的对话：同样只是"移到那个位置"，详情（含不在列表里的情况）由位置 effect 处理。
  const openScheduledSession = (sessionId: string) => { if (!activeName) return; navigate({ kind: "agent", agent: activeName, view: "chat", sessionId }); };
  /**
   * 把用户带到**另一个 Agent** 的某条会话上。设置页的「接入运行时」与运行时选择器上的「接入」都用它：
   * 平台把"探测一个外部 CLI 该用什么参数"这件事交给元智能体，交出去之后它就是一条普通会话——进度与
   * 结论都在对话里（见 `server/routes/runtime.ts` 的 activate），所以这里只负责把它开出来。
   */
  const openAgentSession = (agentName: string, sessionId: string) => {
    const agent = agents.find((item) => item.name === agentName);
    if (!agent) { show(new Error(t("app.agentMissing", { name: agentName }))); return; }
    openTab(agent, "chat");
    navigate({ kind: "agent", agent: agentName, view: "chat", sessionId });
  };
  /**
   * 「刚建好的 Agent 在等你」：SSE 的 `agent-focus` 落到这里。
   * 目录还没包含它时什么都不做——`titledAgents` 一变就会重跑，届时再跳；不轮询、不报错。
   */
  useEffect(() => {
    if (!focusRequest) return;
    const agent = titledAgents.find((item) => item.name === focusRequest.agent);
    if (!agent) return;
    setFocusRequest(null);
    openTab(agent, "chat");
    navigate({ kind: "agent", agent: agent.name, view: "chat", sessionId: focusRequest.sessionId });
  }, [focusRequest, titledAgents]);
  /** 接入期间按钮转「接入中…」：连点会开出第二条会话，所以状态放在这里、按钮只读它。 */
  const [activatingRuntime, setActivatingRuntime] = useState<string | null>(null);
  const activateRuntime = (runtimeId: string): void => {
    setActivatingRuntime(runtimeId);
    void api.runtime.activate(runtimeId)
      .then((result) => { void refreshRuntimes(); openAgentSession(result.agent, result.sessionId); })
      .catch(show)
      .finally(() => setActivatingRuntime(null));
  };
  const create = async (name: string, goal: string, runtime?: AgentRuntime, displayName?: string) => { const next = await api.agents.create(name, goal, goal, undefined, runtime, displayName); setAgents((items) => [items.find((item) => item.name === "meta-agent"), ...items.filter((item) => item.name !== "meta-agent"), next].filter((item): item is Agent => !!item)); openTab(next, "chat"); };
  // 导出：下载一个 .zip（资产快照 + 用户勾的会话/附件）。锁定的 Agent 先要密码 —— 解锁后按同一份勾选继续导。
  // 返回 Promise：弹窗靠它把按钮标成「打包中…」，直到 blob 落盘才算完。
  const exportAgentFile = async (agent: Agent, selection: AgentExportSelection) => {
    if (agent.locked && !hasAgentToken(agent.name)) { setUnlockTarget({ agent, then: "export", selection }); return; }
    try {
      const blob = await api.agents.export(agent.name, {
        includeAssets: selection.assets,
        includeSessions: selection.sessions,
        includeAttachments: selection.attachments,
        includeMemory: selection.memory,
        includeSystemAssets: selection.system,
      });
      downloadBlob(blob, `${agent.name}.zip`);
    } catch (e) { show(e); }
  };
  // 导入结果与「同名是否覆盖」都走壳内弹窗（见 `components/shared.tsx`）：原生 alert/confirm 的外观由浏览器定，
  // 标题栏写着 `127.0.0.1:8091 显示`，还叠在导入弹窗上面，看着像两套程序拼在一起。
  const [importResult, setImportResult] = useState<{ name: string; warnings: string[] } | null>(null);
  const [overwriteAsk, setOverwriteAsk] = useState<{ title: string; message: string; confirmLabel: string; resolve: (ok: boolean) => void } | null>(null);
  /** 把「等用户点一下」变成 Promise：导入是顺序流程，409 时停下来等回答再决定怎么处理。 */
  const askOverwrite = (ask: { title: string; message: string; confirmLabel: string }) =>
    new Promise<boolean>((resolve) => setOverwriteAsk({ ...ask, resolve }));
  const answerOverwrite = (ok: boolean) => { overwriteAsk?.resolve(ok); setOverwriteAsk(null); };
  // 导入：会话与记忆由用户选（`restoreState`）；同名时由用户决定是否覆盖（409 = 已存在），其余错误直接上报。
  const importAgentFile = async (file: File, restoreState = true) => {
    try {
      const result = await api.agents.import(file, { restoreState });
      await refreshAgents();
      setImportResult({ name: result.name, warnings: result.warnings });
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // 用户选「取消」就是放弃这次导入：剥简报一句都不要弹（以前会同时挂一条红色错误条）。
        if (!(await askOverwrite({ title: e.message, message: t("app.overwriteConfirm"), confirmLabel: t("app.overwrite") }))) return;
        // 覆盖有两种：整份换掉（旧目录挪进 `.replaced-*`，本机新增的会话与记忆界面上就看不见了）
        // 与合并更新（保留本机的会话与记忆）。同一份 transfer 代码里 merge 才是「更新」，市场更新
        // 走的就是它；手动导入以前只给 replace（2026-11-07 review P2）。
        const merge = await askOverwrite({
          title: t("app.importMergeTitle"),
          message: t("app.overwriteMergeConfirm"),
          confirmLabel: t("app.overwriteMerge"),
        });
        try {
          const replaced = await api.agents.import(file, { onConflict: merge ? "merge" : "replace", restoreState });
          await refreshAgents();
          setImportResult({ name: replaced.name, warnings: replaced.warnings });
        } catch (retryError) { show(retryError); }
        return;
      }
      show(e);
    }
  };
  // Same gate as opening / managing the password: a locked Agent cannot be deleted until its
  // password is entered in this browser session. Never let the click reach the server to fail.
  /** 打开「编辑信息」弹窗（名称/描述/背景图）；已锁定且本轮未解锁时，先要求输入密码。 */
  const editInfo = (agent: Agent) => {
    if (agent.locked && !hasAgentToken(agent.name)) { setUnlockTarget({ agent, then: "edit" }); return; }
    setEditTarget(agent);
  };
  const remove = (agent: Agent) => {
    if (agent.name === "meta-agent") return;
    if (agent.locked && !hasAgentToken(agent.name)) { setUnlockTarget({ agent, then: "delete" }); return; }
    setPendingDelete(agent.name);
  };
  const confirmRemove = async (options: { force?: boolean } = {}) => {
    const name = pendingDelete;
    if (!name) return;
    try {
      setDeleting(true);
      await api.agents.remove(name, { force: options.force });
      await refreshAgents();
      setTabs((existing) => { const next = { ...existing }; delete next[name]; return next; });
      if (activeName === name) { const other = Object.keys(tabs).find((key) => key !== name); other ? navigate(routeOfTab(other)) : navigate({ kind: "home", view: "agents" }); }
      setPendingDelete(null);
      setPendingForceDelete(null);
    } catch (e) {
      // 「还有任务在跑」不是失败，是需要人拍板：把服务端回的数量变成一次二次确认，
      // 别的错误照旧报（密码错、目录被占、网络）。
      if (e instanceof ApiError && e.code === "AGENT_RUNNING") {
        const running = typeof e.details?.running === "number" ? e.details.running : 1;
        setPendingForceDelete({ name, running });
        return;
      }
      show(e);
    } finally { setDeleting(false); }
  };
  const newSession = async () => {
    const name = activeName;
    if (!name || !runtime?.healthy) return;
    const next = await api.sessions.create(name);
    setTabs((existing) => { const tab = existing[name]; if (!tab) return existing; return { ...existing, [name]: { ...tab, sessions: [toSummary(next), ...tab.sessions], session: next, sessionId: next.id, view: "chat" } }; });
    navigate({ kind: "agent", agent: name, view: "chat", sessionId: next.id });
  };
  const deleteSession = async (sessionId: string) => {
    await api.sessions.deleteSession(sessionId);
    const name = activeName;
    const tab = name ? tabs[name] : undefined;
    if (!name || !tab) return;
    const remaining = tab.sessions.filter((s) => s.id !== sessionId);
    const needsFallback = !tab.session || tab.session.id === sessionId;
    setTabs((existing) => {
      const current = existing[name];
      if (!current) return existing;
      return { ...existing, [name]: { ...current, sessions: remaining, session: needsFallback ? null : current.session, sessionId: needsFallback ? null : current.sessionId } };
    });
    // 删掉的正好是当前会话 → 移到剩下最新的一条（详情由"URL 变了就取详情"那个 effect 取）。
    if (needsFallback) navigate({ kind: "agent", agent: name, view: activeView, sessionId: remaining[0]?.id ?? null });
  };
  const pinSession = async (sessionId: string, pinned: boolean) => {
    try { patchSession(await api.sessions.setPinned(sessionId, pinned)); }
    catch (e) { show(e); }
  };
  const archiveSession = async (sessionId: string) => {
    const updated = await api.sessions.setArchived(sessionId, true);
    setTabs((existing) => { const tab = existing[activeName!]; if (!tab) return existing; return { ...existing, [activeName!]: { ...tab, sessions: tab.sessions.map((s) => s.id === sessionId ? toSummary(updated) : s) } }; });
  };
  const unarchiveSession = async (sessionId: string) => {
    const updated = await api.sessions.setArchived(sessionId, false);
    setTabs((existing) => { const tab = existing[activeName!]; if (!tab) return existing; return { ...existing, [activeName!]: { ...tab, sessions: tab.sessions.map((s) => s.id === sessionId ? toSummary(updated) : s) } }; });
  };
  /** 手动把会话标成已完成：接口与客户端方法一直都有，只是界面上没有入口（2026-11-06 review）。 */
  const completeSession = async (sessionId: string) => {
    try {
      patchSession(await api.sessions.complete(sessionId));
      setTabs((existing) => { const tab = existing[activeName!]; if (!tab) return existing; return { ...existing, [activeName!]: { ...tab, sessions: tab.sessions.map((s) => s.id === sessionId ? { ...s, status: "completed" } : s) } }; });
    } catch (e) { show(e); }
  };
  const renameSession = async (sessionId: string, title: string) => {
    try { patchSession(await api.sessions.setTitle(sessionId, title)); }
    catch (e) { show(e); }
  };
  const send = async (text: string, attachments?: Array<{ id: string; name: string }>): Promise<boolean> => {
    const session = activeTab?.session;
    // 跑着的是平台自己的汇报轮时照样能发：服务端会让汇报让位，不让用户等一整轮。万一那一轮正好
    // 在收尾（抢占没赶上），这里返回 false，由 Chat 排进队列，不当成错误。
    if (!session || (session.executionStatus === "running" && !systemTurns[session.id])) return false;
    try {
      // 过程投影按执行分桶，新一轮天然落在自己的桶里，不需要在这里清空（上一轮的过程块还要挂在
      // 它自己的回复上，切 tab / 刷新都看得到）。
      patchSession(await api.sessions.startSend(session.id, text, attachments));
      return true;
    } catch (e) {
      // 服务端说这一轮已经有人占了：这不是错误，是「排队」。后台汇报刚开口的那一瞬（用户按回车
      // 比它晚了几十毫秒）就会撞上这个 —— 弹红字既没解释力，也让用户以为自己的消息发丢了。
      // 交给 Chat 排进队列，空闲了自动发（见 chat.tsx 的 flush effect）。
      // 服务端 409 `SESSION_BUSY`：这一轮还没收尾，是「排上队」不是失败。文案匹配留着兜住老服务端的 500。
      if (isSessionBusy(e)) return false;
      show(e);
      return false;
    }
  };
  const enqueueQueued = (sessionId: string, item: QueuedSend): void => {
    if (!(queues[sessionId] ?? []).length) {
      // 空队列重新入队：清掉上一批留下的退避/计数，新消息不该继承旧失败。
      queueRetryAt.current.delete(sessionId);
      queueAttempts.current.delete(sessionId);
    }
    setQueues((prev) => ({ ...prev, [sessionId]: [...(prev[sessionId] ?? []), item] }));
  };
  const dropQueued = (sessionId: string, itemId: string): void => {
    setQueues((prev) => {
      const items = (prev[sessionId] ?? []).filter((entry) => entry.id !== itemId);
      if (items.length) return { ...prev, [sessionId]: items };
      // 空队列把 sessionStorage 的键一起删掉（否则下次打开又读回来一条幽灵），并清掉退避状态。
      storeQueue(typeof sessionStorage === "undefined" ? undefined : sessionStorage, sessionId, []);
      queueRetryAt.current.delete(sessionId);
      queueAttempts.current.delete(sessionId);
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  };
  /**
   * 队列的全局发送器（不再挂在 Chat 上）。
   *
   * - 每个会话只看自己的队首；`canFlushQueue` 保证「平台汇报轮可以立即让位、用户轮必须等」。
   * - 失败退避由 `queueRetryAt` + 一个定时器控制，不依赖组件重新渲染；同一次失败不会因为
   *   一个 SSE delta 又被重试一遍。
   * - 非 busy 的失败重试 5 次后放弃这一条并报错：永久失败的（会话已删、附件失效）不能无限重试。
   */
  useEffect(() => {
    const waits: number[] = [];
    for (const [sessionId, items] of Object.entries(queues)) {
      if (!items.length || queueFlushing.current.has(sessionId)) continue;
      const readyAt = queueRetryAt.current.get(sessionId) ?? 0;
      if (readyAt > Date.now()) { waits.push(readyAt); continue; }
      const isRunning = running[sessionId] !== undefined;
      const systemTurn = Boolean(systemTurns[sessionId]);
      if (!canFlushQueue({ owner: sessionId, sessionId, running: isRunning, systemTurn, length: items.length, flushing: false })) continue;
      const item = items[0]!;
      queueFlushing.current.add(sessionId);
      void (async () => {
        try {
          const sent = await api.sessions.startSend(sessionId, item.text, item.attachments);
          queueRetryAt.current.delete(sessionId);
          queueAttempts.current.delete(sessionId);
          queueBusyStreak.current.delete(sessionId);
          dropQueued(sessionId, item.id);
          setTabs((existing) => {
            const entry = Object.entries(existing).find(([, tab]) => tab.session?.id === sessionId || tab.sessions.some((entry) => entry.id === sessionId));
            if (!entry) return existing;
            const [name, tab] = entry;
            const merged = tab.session?.id === sessionId ? mergeSession(tab.session ?? undefined, sent) : tab.session;
            return { ...existing, [name]: { ...tab, session: merged, sessions: tab.sessions.map((entry) => entry.id === sessionId ? toSummary(merged ?? sent) : entry) } };
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (isSessionBusy(error)) {
            // 等状态事件；再排一个短兜底，防止状态帧丢了。
            queueRetryAt.current.set(sessionId, Date.now() + 2_000);
            // 队首已经连续这么多次被服务端以「还在跑」顶回来：说明界面上的状态和真实状态不一致
            // （2026-11-29 那次：另一个实例把会话写成 failed，真实那一轮还在跑）。继续静默重试
            // 只会让用户看着消息永远发不出去，所以把事实说出来，并提示刷新。
            const stuck = (queueBusyStreak.current.get(sessionId) ?? 0) + 1;
            queueBusyStreak.current.set(sessionId, stuck);
            if (stuck === BUSY_STREAK_NOTICE) show(new Error(t("app.queueSessionBusy")));
          } else if (error instanceof ApiError && error.code === "AGENT_LOCKED") {
            // 智能体上了锁：不能丢这条消息，也不能反复撞 401；等他解锁后再发（用户下一次交互/渲染会重试）。
            queueRetryAt.current.set(sessionId, Date.now() + 30_000);
          } else {
            const tries = (queueAttempts.current.get(sessionId) ?? 0) + 1;
            queueAttempts.current.set(sessionId, tries);
            if (tries >= 5 || /not found/i.test(reason)) {
              queueAttempts.current.delete(sessionId);
              queueRetryAt.current.delete(sessionId);
              dropQueued(sessionId, item.id);
              show(new Error(t("app.queueSendFailed", { reason })));
            } else {
              queueRetryAt.current.set(sessionId, Date.now() + Math.min(4_000 * 2 ** (tries - 1), 30_000));
            }
          }
        } finally {
          queueFlushing.current.delete(sessionId);
          setQueueTick((tick) => tick + 1);
        }
      })();
    }
    if (!waits.length) return;
    const timer = window.setTimeout(() => setQueueTick((tick) => tick + 1), Math.max(0, Math.min(...waits) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [queues, running, systemTurns, queueTick]);
  const patchSession = (next: Session) => { if (!activeName) return; setTabs((existing) => { const tab = existing[activeName]; if (!tab) return existing; const merged = mergeSession(tab.session ?? undefined, next); const summary = toSummary(merged); return { ...existing, [activeName]: { ...tab, session: merged, sessions: tab.sessions.map((item) => (item.id === merged.id ? summary : item)) } }; }); };
  const setSessionModel = async (sessionId: string, model: string): Promise<void> => { try { patchSession(await api.sessions.setModel(sessionId, model)); } catch (e) { show(e); } };
  const setSessionRuntime = async (sessionId: string, nextRuntime: string, model?: string): Promise<void> => { try { patchSession(await api.sessions.setRuntime(sessionId, nextRuntime, model)); setError(null); } catch (e) { show(e); setError(e instanceof Error ? e.message : String(e)); } };
  const setSessionPermissions = async (sessionId: string, preset: PermissionPreset): Promise<void> => { try { patchSession(await api.sessions.setPermissions(sessionId, preset)); setError(null); } catch (e) { show(e); setError(e instanceof Error ? e.message : String(e)); } };
  const setSessionThinking = async (sessionId: string, effort: ThinkingEffort): Promise<void> => { try { patchSession(await api.sessions.setThinking(sessionId, effort)); setError(null); } catch (e) { show(e); setError(e instanceof Error ? e.message : String(e)); } };
  const abort = async () => { if (!activeTab?.session) return; try { patchSession(await api.sessions.abort(activeTab.session.id)); } catch (e) { show(e); } };

  /**
   * 把「本机升级」交给元智能体。
   *
   * 元智能体的范围只有两块：**它自己** + **共享池**（`shared-pool/`）；下游 Agent 不再逐个推更新——
   * 共享资产靠 `pool adopt` 收成引用，一次迁移就够，明细写在随版本分发的升级指南里。
   * 平台只给一个**数字**（卡片上那个标记）、打开元智能体的会话、发一句意图；
   * **做什么、怎么做、进度**全在它那边 —— 判据已经做进 `agents.js guide`。
   */
  const upgradeAgents = async (): Promise<void> => {
    const meta = agents.find((agent) => agent.name === "meta-agent");
    if (!meta) { show(new Error(t("app.metaMissing"))); return; }
    try {
      const created = await api.sessions.create(meta.name);
      await api.sessions.setPermissions(created.id, "danger-full-access");
      const session = await api.sessions.get(created.id);
      setTabs((existing) => ({ ...existing, [meta.name]: { agent: meta, view: "chat", sessionId: session.id, sessions: [toSummary(session), ...(existing[meta.name]?.sessions ?? [])], session, loaded: true } }));
      navigate({ kind: "agent", agent: meta.name, view: "chat", sessionId: session.id });
      const sent = await api.sessions.startSend(session.id, t("app.upgradePrompt"));
      const sentSummary = toSummary(sent);
      setTabs((existing) => { const tab = existing[meta.name]; if (!tab) return existing; return { ...existing, [meta.name]: { ...tab, session: sent, sessions: tab.sessions.map((item) => (item.id === sent.id ? sentSummary : item)) } }; });
    } catch (e) { show(e); }
  };

  // 首启（或条款改版后第一次打开）：先让用户看一眼条款并点「我同意」。
  // 注意它排在 loading 之前：后端还没就绪时也要看得到（条款文本随包，不需要任何网络）。
  if (gate.pending.length) return <LegalGate pending={gate.pending} onAccept={gate.accept} launcher={launcher} />;
  if (loading) return <div className="loading-screen">{t("app.loading")}</div>;
  // 提示条内容由状态推出来（见 notices.ts），再滤掉用户关过的那些。
  //
  // 升级：查到新版本（或已经下好）才说一句，且只有一个动作——「查看」，跳到设置里的升级段。
  // 提示条上不放安装/重启按钮：那个按钮一按就退出程序，不能摆在一个一行高的提示里。
  const updateNotice = updater.state?.supported && updater.state.availableVersion
    && (updater.state.status === "available" || updater.state.status === "ready")
    ? { version: updater.state.availableVersion, ready: updater.state.status === "ready" }
    : null;
  /**
   * 跳到设置页并把「升级」段滚到眼前。
   *
   * 为什么轮询而不是直接 scrollIntoView：设置页是刚掛上的另一棵树，它自己还要拉 `/api/platform`
   * 才决定这一段的展开；这里只负责等那个 `#updates` 节点出现（最多 3 秒）就滚，不猜它什么时候算完。
   */
  const openUpgradeSettings = (): void => {
    navigate({ kind: "home", view: "settings" });
    const startedAt = Date.now();
    const scrollWhenReady = (): void => {
      const section = document.getElementById("updates");
      if (section) { section.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
      if (Date.now() - startedAt < 3000) requestAnimationFrame(scrollWhenReady);
    };
    requestAnimationFrame(scrollWhenReady);
  };
  const notices = buildNotices({ gitMissing, os: platformOs, update: updateNotice, onViewUpdate: openUpgradeSettings, online: connection.online, restarting: connection.restarting })
    .filter((notice) => !dismissedNotices.has(notice.id));
  const closeNotice = (id: string): void => {
    dismissNotice(id);
    setDismissedNotices((previous) => new Set(previous).add(id));
  };
  /**
   * 没有 git 的机器上，「创建 / 继承」这类**要用 git 的功能**统一用这句话解释（后端这些接口返回同义的
   * 409，文案同源：`gitRequiredMessage`）。
   *
   * 为什么要前置到界面：提示条可以被用户关掉，而「创建智能体」按钮还在那儿等着——点下去才报错，
   * 用户只会以为是平台坏了。这里禁用按钮并把鼠标停在上面就能看到原因。
   */
  const gitHint = gitMissing
    ? t("app.gitMissing", { tool: platformOs === "win32" ? "Git for Windows" : "git" })
    : null;
  // 运行时这一层在界面上**默认不出现**：执行引擎固定为 Pi SDK，不是用户可以换的东西。
  // 万一排障要看这一层，发行物仍可用 URL 上的 `?runtime=show` 临时打开（留它是为了对照后端语义，
  // 不是给用户的开关）；它不再是「装了几个运行时」的推断结果，也不再随包不同而不同。
  const wantedLite = new URLSearchParams(location.search).get("runtime");
  const effectiveLite = wantedLite !== "show";
  return (
    <LiteProvider value={effectiveLite}>
    <UpdaterProvider value={updater}>
    <div className="app-shell" style={{ "--notice-h": `${notices.length * NOTICE_HEIGHT}px` } as CSSProperties}>
      <ErrorBoundary key="tabbar"><TabBar tabNames={Object.keys(tabs)} titles={agentTitles} activeName={activeName} runningAgents={runningAgents} settingsActive={route.kind === "home" && route.view === "settings"} onSelectHome={() => navigate({ kind: "home", view: "agents" })} onOpenSettings={() => navigate({ kind: "home", view: "settings" })} onOpenFeedback={() => setFeedbackOpen(true)} onSelect={(name) => navigate(routeOfTab(name))} onClose={closeTab} onReorder={reorderTabs} /></ErrorBoundary>
      <ErrorBoundary key="notices"><NoticeBar notices={notices} onDismiss={closeNotice} /></ErrorBoundary>
      {/* 每个分支各带一道边界（key 区分）：**哪一页崩了只崩那一页**，tab 栏与外壳始终还在。
          以前只有工作区被包住，首页 / 设置 / 帮助崩了就是整个窗口一片空白，连「复制错误」都点不到。 */}
      {!activeTab
        ? route.kind === "home" && route.view === "market"
          // 市场是平台级页面（市场里的 Agent 还不属于本机），与设置/帮助同级：不跟首页顶栏过来，
          // 装好一个再回目录看新卡片。
          // 装完立刻点「打开」时目录可能还没刷新回来：找不到就先记下名字，等 `titledAgents` 到位再开。
          ? <ErrorBoundary key="market"><MarketPage agents={titledAgents} onInstalled={() => void refreshAgents().catch(() => undefined)} onMarketChanged={loadMarketEnabled} onOpenAgent={(name) => { const agent = titledAgents.find((item) => item.name === name); if (agent) { openTab(agent, "chat"); return; } pendingOpenRef.current = name; void refreshAgents().catch(() => undefined); }} /></ErrorBoundary>
          : route.kind === "home" && route.view === "settings"
          // 平台设置是**一页**（tab 栏右侧那枚「设置」打开的），不是首页的子页：
          // 所以它占的就是 tab 内容区（同一个 `.home-shell`，左右边缘与目录页对齐），
          // 而首页顶栏（品牌 + 导入/创建）属于「全部」那一页，不跟过来。
          ? <ErrorBoundary key="settings"><div className="shell home-shell"><main className="home-content"><div className="home-content-inner"><Settings onProvidersChanged={refreshRuntimes} onOpenSession={openAgentSession} onMarketChanged={loadMarketEnabled} onBack={() => navigate(lastWorkspaceRoute.current ?? { kind: "home", view: "agents" })} /></div></main></div></ErrorBoundary>
          // 帮助 / 关于 / 法务：平台级页面，与设置页同级（不属于任何智能体，也不跟首页顶栏过来）。
          : route.kind === "home" && route.view === "about"
            ? <ErrorBoundary key="about"><AboutPage /></ErrorBoundary>
            : route.kind === "home" && route.view === "help"
              ? <ErrorBoundary key="help"><HelpPage /></ErrorBoundary>
              : route.kind === "home" && route.view === "legal"
                ? <ErrorBoundary key={`legal:${route.doc}`}><LegalPage doc={route.doc} /></ErrorBoundary>
                : <ErrorBoundary key="home"><Home agents={titledAgents} runtimes={runtimes} connections={connections} agentUi={agentUi} runningAgents={runningAgents} gitHint={gitHint} marketEnabled={marketEnabled} onCreate={create} onOpen={(agent) => openTab(agent, "chat")} onDelete={remove} onManagePassword={managePassword} onEditInfo={editInfo} onAgentUiChanged={() => void refreshAgents().catch(() => undefined)} upgradeAvailable={(upgradeStatus?.count ?? 0) > 0} onUpgrade={() => void upgradeAgents()} onImport={importAgentFile} onExport={exportAgentFile} error={error} onDismissError={() => setError(null)} /></ErrorBoundary>
        : <ErrorBoundary key={activeTab.agent.name}>
            <WorkspaceState tab={activeAgent ? { ...activeTab, agent: activeAgent } : activeTab} view={activeView} appearance={agentUi.agents[activeTab.agent.name]} runtime={runtime} runtimes={runtimes} runtimesLoaded={runtimesLoaded} refreshing={refreshing} error={error} onDismissError={() => setError(null)} live={live} showArchived={showArchived} onRefresh={refresh} onNewSession={newSession} onDeleteSession={deleteSession} onArchiveSession={archiveSession} onUnarchiveSession={unarchiveSession} onCompleteSession={completeSession} onPinSession={pinSession} onRenameSession={renameSession} onToggleArchived={() => setShowArchived((prev) => !prev)} onSend={send} onAbort={abort} connections={connections} onSessionModelChange={setSessionModel} onSessionRuntimeChange={setSessionRuntime} onSessionPermissionChange={setSessionPermissions} onSessionThinkingChange={setSessionThinking} onSelectSession={selectSession} onOpenSession={openScheduledSession} onActivateRuntime={activateRuntime} activatingRuntime={activatingRuntime} onRefreshRuntimes={refreshRuntimes} onSetView={(view) => navigate({ kind: "agent", agent: activeTab.agent.name, view, sessionId: routeSessionId })} onOpenHelp={() => navigate({ kind: "home", view: "help" })} onAgentsChanged={refreshAgents} systemTurns={systemTurns} finishedTurns={finishedTurns} queues={queues} onEnqueueQueued={enqueueQueued} onDropQueued={dropQueued} jobsRevision={jobsRevision} />
          </ErrorBoundary>}
      {/* 反馈弹窗在 App 顶层渲染：入口是 tab 栏右端那枚图标，任何一页（包括「全部」与设置）都点得到；
          `page` 取当前 hash，方便按页面归类问题。 */}
      {feedbackOpen && <ContentModal title={t("app.feedback")} onClose={() => setFeedbackOpen(false)}><FeedbackPanel runtime={runtime?.runtime ?? null} page={window.location.hash || "#/"} /></ContentModal>}
      {/* 「正在跑」那一句盖在删除确认之上：两个弹窗不同时出现，否则「取消」到底取消哪个说不清。 */}
      {pendingForceDelete
        ? <ConfirmDialog
            title={t("app.deleteAgent.running.title", { name: agentTitles[pendingForceDelete.name] ?? pendingForceDelete.name })}
            message={t("app.deleteAgent.running.message", { count: pendingForceDelete.running })}
            confirmLabel={t("app.deleteAgent.running.confirm")}
            busy={deleting}
            onCancel={() => setPendingForceDelete(null)}
            onConfirm={() => void confirmRemove({ force: true })}
          />
        : pendingDelete && <ConfirmDialog title={t("app.deleteAgent.title", { name: agentTitles[pendingDelete] ?? pendingDelete })} message={t("app.deleteAgent.message")} confirmLabel={t("app.deleteAgent.confirm")} busy={deleting} onCancel={() => setPendingDelete(null)} onConfirm={() => void confirmRemove()} />}
      {importResult && <MessageDialog title={t("app.imported", { name: importResult.name })} warnings={importResult.warnings} onClose={() => setImportResult(null)} />}
      {overwriteAsk && <ConfirmDialog title={overwriteAsk.title} message={overwriteAsk.message} confirmLabel={overwriteAsk.confirmLabel} onCancel={() => answerOverwrite(false)} onConfirm={() => answerOverwrite(true)} />}
      {unlockTarget && <UnlockDialog agentName={unlockTarget.agent.name} displayName={unlockTarget.agent.displayName} onClose={() => setUnlockTarget(null)} onUnlocked={() => {
        const target = unlockTarget; setUnlockTarget(null);
        void refreshAgents().catch(() => undefined);
        if (target.then === "open") openTab(target.agent, target.view ?? "chat");
        else if (target.then === "delete") setPendingDelete(target.agent.name);
        else if (target.then === "export" && target.selection) void exportAgentFile(target.agent, target.selection);
        else if (target.then === "edit") setEditTarget(target.agent);
        else setPasswordTarget(target.agent);
      }} />}
      {editTarget && <AgentEditDialog agent={editTarget} entry={agentUi.agents[editTarget.name]} onClose={() => setEditTarget(null)} onSaved={() => { void refreshAgents().catch(() => undefined); }} />}
      {passwordTarget && <PasswordDialog agentName={passwordTarget.name} displayName={passwordTarget.displayName} locked={!!passwordTarget.locked} onClose={() => setPasswordTarget(null)} onChanged={() => { void refreshAgents().catch(() => undefined); }} />}
    </div>
    </UpdaterProvider>
    </LiteProvider>
  );
}

/**
 * Keeps one broken view from blanking the whole window. React unmounts the entire tree on an
 * uncaught render error, so a single bad render reads as "the app went white" with nothing on
 * screen to diagnose; this keeps the shell and the session list alive, puts the error where it can
 * be read, and logs it where the dev server forwards it.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; attempt: number }> {
  state: { error: Error | null; attempt: number } = { error: null, attempt: 0 };
  static getDerivedStateFromError(error: Error): { error: Error } { return { error }; }
  componentDidCatch(error: Error, info: unknown): void { console.error("workspace view crashed:", error, info); }
  render(): ReactNode {
    const { error, attempt } = this.state;
    if (!error) {
      // `attempt` 当 key：重试是**重新挂载**这棵子树，不是清掉错误再让它拿着同一份坏 state 立刻再崩一次。
      // 挂卡后各页自己的 `useEffect` 会重新取数，于是「重试」真的能自救，而不是反复闪同一块面板。
      return <Fragment key={attempt}>{this.props.children}</Fragment>;
    }
    // 具体面板在 `components/crash-panel.tsx`：它要平台信息（日志路径）与壳的桥（开发者工具），
    // 那些是函数组件 + hooks 的世界；这里只负责「捕异常 + 重试」。
    return <CrashPanel error={error} onRetry={() => this.setState(({ attempt: tried }) => ({ error: null, attempt: tried + 1 }))} />;
  }
}

interface WorkspaceProps { tab: TabState; view: View; /** 这个 Agent 在卡片上的外观（图标/颜色）；侧栏与头部据此显示同一个身份。 */ appearance?: AgentUiEntry; runtime: ActiveRuntime | null; runtimes: RuntimeInfo[]; runtimesLoaded: boolean; connections: ModelConnection[]; refreshing: boolean; error: string | null; /** 关掉工作区顶部的红色错误条：报错属于“上一次操作失败了”，用户知道之后该能自己关。 */ onDismissError: () => void; live: Record<string, LiveTurns>; showArchived: boolean; onRefresh: () => Promise<void>; onNewSession: () => void; onDeleteSession: (sessionId: string) => Promise<void>; onArchiveSession: (sessionId: string) => Promise<void>; onUnarchiveSession: (sessionId: string) => Promise<void>; onCompleteSession: (sessionId: string) => Promise<void>; onRenameSession: (sessionId: string, title: string) => Promise<void>; onPinSession: (sessionId: string, pinned: boolean) => Promise<void>; onToggleArchived: () => void; onSend: (text: string, attachments?: Array<{ id: string; name: string }>) => Promise<boolean>; onAbort: () => void; onSessionModelChange: (sessionId: string, model: string) => Promise<void>; onSessionRuntimeChange: (sessionId: string, runtime: string, model?: string) => Promise<void>; onSessionPermissionChange: (sessionId: string, preset: PermissionPreset) => Promise<void>; onSessionThinkingChange: (sessionId: string, effort: ThinkingEffort) => Promise<void>; onSelectSession: (session: SessionSummary) => void; onOpenSession: (sessionId: string) => void; /** 接入一个「装好了但还没接入」的运行时（见 runtime-picker 的说明）；接入中传它的 id，按钮转「接入中…」。 */ onActivateRuntime: (runtimeId: string) => void; activatingRuntime: string | null; /** 用户打开运行时选择器时**强制**重拉目录（丢弃服务端缓存）：设置里刚接入的运行时必须立刻出现在下拉里。 */ onRefreshRuntimes: () => Promise<void>; onSetView: (view: View) => void; /** 打开平台的「帮助」页（`#/help`）—— 侧栏左下那一条。 */ onOpenHelp: () => void; /** Agent 的运行配置改完后重拉列表：设置页顶部的「当前」与首页卡片要跟着变。 */ onAgentsChanged: () => Promise<void>; /** sessionId → 正在跑的这一轮是平台自己起的（后台汇报 / 重启续跑）。 */ systemTurns: Record<string, boolean>; /** sessionId → 刚刚结束、但转录可能还没刷回来的一轮 executionId。 */ finishedTurns: Record<string, string>; /** sessionId → 本地排队消息（App 级：切走页面也会继续发）。 */ queues: Record<string, QueuedSend[]>; onEnqueueQueued: (sessionId: string, item: QueuedSend) => void; onDropQueued: (sessionId: string, itemId: string) => void; /** 后台任务变化的计数：App 收到 SSE 的 `jobs` 事件就 +1，工作区据此立刻重拉列表（不必等轮询）。 */ jobsRevision: number; }
function WorkspaceState({ tab, view, appearance, runtime, runtimes, runtimesLoaded, connections, refreshing, error, onDismissError, live, showArchived, onRefresh, onNewSession, onDeleteSession, onArchiveSession, onUnarchiveSession, onCompleteSession, onRenameSession, onPinSession, onToggleArchived, onSend, onAbort, onSessionModelChange, onSessionRuntimeChange, onSessionPermissionChange, onSessionThinkingChange, onSelectSession, onOpenSession, onActivateRuntime, activatingRuntime, onRefreshRuntimes, onSetView, onOpenHelp, onAgentsChanged, systemTurns, finishedTurns, queues, onEnqueueQueued, onDropQueued, jobsRevision }: WorkspaceProps) {
  // 精简包没有「运行时」这一层：会话头部的选择器 / 不可用告警 / 切换按钮全部不渲染（见 lite.tsx）。
  const lite = useLite();
  /** 外壳文案（侧栏 / 会话列表 / 顶栏）统一从这里取词，见 `i18n/`。 */
  const t = useT();
  // `view` 来自 URL（位置）；`tab.view` 只是"上次在这个 tab 上停的子页"的记忆，离开时才用。
  // `sessions` 这里再收一道：它是服务端列表，一旦哪天拿到非数组，下面的 `.filter()` 会把整个工作区
  // （包括左侧会话列表）一起崩掉——Windows 上出现过「Cannot read properties of null (reading 'filter')」。
  const { agent, session } = tab;
  const sessions = Array.isArray(tab.sessions) ? tab.sessions : [];
  const activeSessions = sessions.filter((s) => !s.archived); /** 置顶排最前、组内保持原序：排序只发生在这里（渲染），服务端与其它消费方仍按 updatedAt。 */ const orderedActive = pinnedFirst(activeSessions); const archivedSessions = sessions.filter((s) => !!s.archived); const [sidebarOpen, setSidebarOpen] = useState(true);
  /**
   * 预览抽屉打开时把左侧栏收起来：抽屉要占右边 40% 左右，侧栏再固定占 264px，正文就只剩一条缝。
   * 关掉抽屉时恢复**打开前**的值——用户自己收起的侧栏，不该因为看了一次文件就被撑开。
   * `sidebarBeforeRef` 只在没有预览时跟随用户操作，这样预览期间的点按不会污染"打开前"。
   */
  const previewOpen = usePreviewTarget(agent.name) !== null;
  const sidebarBeforeRef = useRef(true);
  if (!previewOpen) sidebarBeforeRef.current = sidebarOpen;
  useEffect(() => {
    setSidebarOpen(previewOpen ? false : sidebarBeforeRef.current);
  }, [previewOpen]);
  /** 这个 Agent 有没有一轮在执行（含后台会话）：决定左上角图标动不动。 */
  const agentRunning = sessions.some((item) => item.executionStatus === "running");
  const [pendingRuntime, setPendingRuntime] = useState<string | null>(null);
  const [switchingRuntime, setSwitchingRuntime] = useState(false);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [pendingSessionDelete, setPendingSessionDelete] = useState<string | null>(null);
  const [pendingRename, setPendingRename] = useState<{ id: string; title: string } | null>(null);
  const [pendingExport, setPendingExport] = useState<SessionSummary | null>(null);
  const [renaming, setRenaming] = useState(false);
  /** 侧栏「搜索对话」的查询词；空串 = 不筛选。 */
  const [sessionQuery, setSessionQuery] = useState("");
  /** 「更多」是否展开：最近对话默认只列 8 条，展开后列出全部活动会话。 */
  const [showAllSessions, setShowAllSessions] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  /**
   * 后台任务角标：Agent 说的「任务在后台跑着」需要有地方被看见，否则用户只能盯着一句承诺。
   * 主路是 SSE 推送后的即时重拉；轮询只是兜底，有任务 10s、没有 30s，别为空气轮询。
   * 数量来自 `GET /api/jobs?agent=`（定义 + 运行状态合并视图），只数非终态、未关闭的。
   * **接口按 Agent 拉（省一次往返），显示按会话过滤**：任务跑完的回执只回发起它的会话，
   * 别的会话不该看到这条角标（见 `jobsForSession`）。
   */
  const [backgroundJobs, setBackgroundJobs] = useState<JobTaskView[]>([]);
  // 切换智能体时先清空：否则在新列表回来之前，角标会拿上一个 agent 的任务数与标题冒充这一个
  // （fetch 失败时还会一直错下去——catch 有意保留上一次显示，那是给「平台重启」用的）。
  useEffect(() => { setBackgroundJobs([]); }, [agent.name]);
  /**
   * 主路是订阅：服务端状态一变就顺着 `/api/events` 推一条 `jobs`（见 server/job-events.ts），
   * 收到就把 `jobsRevision` +1 触发重拉——登记完徽标立刻出现，不必等下一拍。
   * 轮询只是兜底（推送断了 / SSE 重连中），所以频率可以放宽：有任务 10s、没有 30s。
   */
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const tick = async () => {
      let active = false;
      try {
        const list = await api.jobs.list(agent.name);
        if (stopped) return;
        setBackgroundJobs(list);
        active = jobCounts(list).total > 0;
      } catch {
        /* 平台重启 / 离线：保持上一次的显示，不把角标变成错误提示 */
      }
      if (!stopped) timer = window.setTimeout(tick, active ? 10000 : 30000);
    };
    void tick();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [agent.name, jobsRevision]);
  const jobSummary = jobCounts(jobsForSession(backgroundJobs, session?.id));
  useEffect(() => { if (!menuOpenId) return; const handler = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpenId(null); }; document.addEventListener("mousedown", handler); return () => document.removeEventListener("mousedown", handler); }, [menuOpenId]);
  // 模型选择器的分组以前每次渲染都重算（1.35ms，实测），连流式回答的每个 delta 都算一遍。
  // 它的输入只有三个：会话钉住的运行时、运行时目录、模型连接。这三者不变就不该重算。
  const providerGroups = useMemo(() => buildProviderGroups(session?.runtime, runtimes, connections), [session?.runtime, runtimes, connections]);
  const allChoices = providerGroups.flatMap((group) => group.choices);
  // No explicit model: the Runtime auto-discovers from the first usable connection at send
  // time, so show that same first model instead of a vague "auto" label.
  const firstChoice = allChoices[0];
  const selectedModelId = session?.model ?? runtime?.model ?? firstChoice?.id ?? "";
  // Claude runtime 不把连接里的第三方模型名交给 CLI（等价于默认模型），显示按实际生效的那个走。
  const effectiveModel = effectiveModelId(session?.runtime, selectedModelId) ?? "";
  const currentChoice = allChoices.find((choice) => choice.id === effectiveModel);
  // A session pins its model id. When that id is no longer among the Runtime's current choices —
  // the provider was removed, or discovery came back empty this time — say so, rather than
  // humanizing the raw id into something that reads like a perfectly valid model.
  //
  // Claude 的连接模型本就**不列**在列表里（连接只供地址），引擎照样解析它，所以不能因此报「当前不可用」。
  const resolvedOutsideList = session?.runtime === "claude" && !!session.model?.startsWith("connection:");
  const pinnedUnavailable = !!session?.model && !resolvedOutsideList && !allChoices.some((choice) => choice.id === session.model);
  const currentModelText = pinnedUnavailable ? t("app.modelUnavailable", { model: modelLabel(session!.model) }) : currentChoice ? `${currentChoice.provider} · ${currentChoice.label}` : effectiveModel ? modelLabel(effectiveModel) : t("app.noModel");
  // A session pins the Runtime it was created with; after a profile change that Runtime may be gone.
  // While the catalog has not come back yet, "not in the list" means "not known yet", not "gone" —
  // otherwise every restart opens with a red 「运行时不可用」 that clears itself seconds later.
  //
  // 「在目录里」还不够：需要接入的运行时（自行 `contract`，见 types.ts 的 RuntimeContractInfo）在契约
  // 生成之前发消息会直接报错，所以它不算"能用"——界面不该在它还没接入时说这条会话一切正常。
  const contractReady = (item: RuntimeInfo): boolean => !item.contract || item.contract.state === "ready";
  /** 会话绑定的运行时**真的不在目录里**了（与"在、但还没接入"分开：两者的处置完全不同）。 */
  const runtimeGone = Boolean(runtimesLoaded && session && !runtimes.some((item) => runtimeCovers(item, session.runtime)));
  const runtimeAvailable = !session || !runtimesLoaded || !runtimeGone && runtimes.some((item) => runtimeCovers(item, session.runtime) && contractReady(item));
  const rebindTarget = session && !runtimeAvailable
    ? (runtimes.find((item) => runtimeCovers(item, agent.runtime?.provider) && item.healthy && contractReady(item))?.runtime
      ?? runtimes.find((item) => runtimeCovers(item, runtime?.runtime) && item.healthy && contractReady(item))?.runtime
      ?? runtimes.find((item) => item.healthy && contractReady(item))?.runtime)
    : undefined;
  const showModelPicker = view === "chat" && !!session && runtimeAvailable && runtimesLoaded;
  // 搜索按自定义标题或首条消息匹配（大小写不敏感）。一旦搜索，就不受「最近 8 条」限制，
  // 并会带出已归档里的匹配项——否则用户会以为归档的对话「搜不到」。
  const query = sessionQuery.trim().toLowerCase();
  const searching = query.length > 0;
  const matchesQuery = (item: SessionSummary): boolean => sessionMatchesQuery(item, query);
  const matchedActive = orderedActive.filter(matchesQuery);
  const matchedArchived = archivedSessions.filter(matchesQuery);
  const visibleActive = searching || showAllSessions ? matchedActive : matchedActive.slice(0, 8);
  const nothingToShow = matchedActive.length === 0 && matchedArchived.length === 0;
  const showArchivedList = showArchived || (searching && matchedArchived.length > 0);
  /** 一行会话；活动与已归档只在菜单项（归档 / 取消归档）上不同，其余共用一套渲染。 */
  const renderSessionRow = (item: SessionSummary) => (
    <div className={`session-row ${item.pinned ? "pinned" : ""}`} key={item.id} ref={menuOpenId === item.id ? menuRef : undefined}>
      {/* 图钉常驻在行首：悬停才出现的按钮在触屏上等于不存在，置顶状态必须一眼可见。 */}
      {item.pinned && <Pin size={11} className="session-pin" aria-label={t("sessions.pinned")} />}
      <button className={`session-item ${session?.id === item.id ? "active" : ""}`} onClick={() => onSelectSession(item)}><SessionTitle text={item.preview} title={item.title} /><span className={`session-status ${item.executionStatus}`}>{executionLabel(item.executionStatus)}</span></button>
      <button className="session-menu-btn" aria-label={t("sessions.actions")} onClick={(e) => { e.stopPropagation(); setMenuOpenId(menuOpenId === item.id ? null : item.id); }}><MoreVertical size={14} /></button>
      {menuOpenId === item.id && <div className="session-menu" role="menu">{!item.archived && <button className="session-menu-item" role="menuitem" onClick={() => { setMenuOpenId(null); void onCompleteSession(item.id); }}><CircleCheck size={14} /> {t("sessions.complete")}</button>}<button className="session-menu-item" role="menuitem" onClick={() => { setMenuOpenId(null); void onPinSession(item.id, !item.pinned); }}><Pin size={14} /> {item.pinned ? t("sessions.unpin") : t("sessions.pin")}</button><button className="session-menu-item" role="menuitem" onClick={() => { setMenuOpenId(null); setPendingRename({ id: item.id, title: item.title ?? sessionTitle(item.preview) }); }}><Pencil size={14} /> {t("sessions.rename")}</button><button className="session-menu-item" role="menuitem" onClick={() => { setMenuOpenId(null); setPendingExport(item); }}><Download size={14} /> {t("sessions.export")}</button>{item.archived ? <button className="session-menu-item" role="menuitem" onClick={() => { setMenuOpenId(null); void onUnarchiveSession(item.id); }}><ArchiveRestore size={14} /> {t("sessions.unarchive")}</button> : <button className="session-menu-item" role="menuitem" onClick={() => { setMenuOpenId(null); void onArchiveSession(item.id); }}><Archive size={14} /> {t("sessions.archive")}</button>}<button className="session-menu-item danger" role="menuitem" onClick={() => { setMenuOpenId(null); setPendingSessionDelete(item.id); }}><Trash2 size={14} /> {t("sessions.delete")}</button></div>}
    </div>
  );
  const applyRuntime = async () => {
    const target = pendingRuntime;
    if (!target || !session) return;
    try { setSwitchingRuntime(true); await onSessionRuntimeChange(session.id, target, "default"); setPendingRuntime(null); }
    finally { setSwitchingRuntime(false); }
  };
  return (
    <div className={`shell workspace-shell ${sidebarOpen ? "" : "sb-collapsed"}`}>
      <aside className="sidebar">
        <div className="sidebar-toggle"><button className="icon-button" title={sidebarOpen ? t("sidebar.collapse") : t("sidebar.expand")} aria-label={sidebarOpen ? t("sidebar.collapse") : t("sidebar.expand")} onClick={() => setSidebarOpen(!sidebarOpen)}>{sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}</button></div>
        {sidebarOpen && <><div className="side-agent"><AgentGlyph name={agent.name} mascot={appearance?.mascot ?? appearance?.icon} color={appearance?.color} size={36} highlight iconClassName={agentRunning ? "mascot-busy" : ""} /><div><strong>{agentTitle(agent.name, agent.displayName)}</strong></div></div><button className="new-chat" onClick={onNewSession} disabled={!runtime?.healthy} title={t("sidebar.newChatHint")}><MessageSquarePlus size={17} /> {t("sidebar.newChat")}</button><nav className="nav-list">{visibleNav.filter((item) => !item.footer).map((item) => <button className={`nav-item ${view === item.id ? "active" : ""}`} key={item.id} onClick={() => onSetView(item.id)}>{item.icon}<span>{t(item.labelKey)}</span></button>)}</nav><div className="session-section">
          <div className="session-label">{t("sessions.recent")}{activeSessions.length > 0 ? ` (${activeSessions.length})` : ""}</div>
          <div className="session-search">
            <Search size={13} />
            <input value={sessionQuery} onChange={(event) => setSessionQuery(event.target.value)} placeholder={t("sessions.search")} aria-label={t("sessions.search")} />
            {searching && <button className="session-search-clear" type="button" aria-label={t("sessions.clearSearch")} onClick={() => setSessionQuery("")}><X size={13} /></button>}
          </div>
          {/* 还没读出会话列表时不说“还没有对话”——那是等一下就会变的事实。 */}
          {nothingToShow && tab.loaded && <div className="session-empty">{searching ? t("sessions.noMatch") : t("sessions.empty")}</div>}
          {visibleActive.map(renderSessionRow)}
          {!searching && activeSessions.length > 8 && <button className="session-more" type="button" onClick={() => setShowAllSessions((value) => !value)}>{showAllSessions ? t("sessions.less") : t("sessions.more", { n: activeSessions.length - 8 })}</button>}
          {archivedSessions.length > 0 && <><div className="archived-toggle" onClick={onToggleArchived}><Archive size={13} /> {t("sessions.archived")} ({archivedSessions.length})</div>{showArchivedList && <div className="archived-list">{matchedArchived.map(renderSessionRow)}</div>}</>}
        </div></>}
        {sidebarOpen && <div className="sidebar-footer">{footerNav.map((item) => <button className={`nav-item ${view === item.id ? "active" : ""}`} key={item.id} onClick={() => onSetView(item.id)}>{item.icon}<span>{t(item.labelKey)}</span></button>)}{footerLinks.map((item) => <button className="nav-item" key={item.id} title={item.title} onClick={onOpenHelp}>{item.icon}<span>{item.label}</span></button>)}</div>}
      </aside>
      <main className="workspace-main">
        {/* 页头只回答「这一页是什么」（对话 / 资产 / 定时任务 / 设置），**不再写 agent 名字**：
            名字已经有两个不会消失的家——上方 tab（切哪个 agent 就是哪一条）和侧栏顶部的身份行（含图标）。
            页头多写一遍时，那个 34px 图标跟旁边侧栏身份行的图标在同一水平线上并排，看着像重复渲染；
            而且「小字面包屑 + 大字名字」两行把页头顶到 76px，首屏白占掉一截。 */}
        <header className="workspace-header"><div className="workspace-heading"><h2>{t(nav.find((item) => item.id === view)?.labelKey ?? "nav.assets")}</h2>{session?.executionStatus === "running" && <span className="run-badge" title={t("header.running")}><span className="run-dot" />{t("header.running")}</span>}</div><div className="header-actions">{!lite && view === "chat" && session && runtimesLoaded && !runtimeAvailable && <span className="header-runtime-alert" title={runtimeGone ? t("chat.runtimeDetached") : t("chat.runtimeNotActivated")}>{t("chat.runtimeUnavailable", { runtime: session.runtime })}</span>}{!lite && view === "chat" && session && runtimesLoaded && !runtimeAvailable && rebindTarget && <button className="secondary" disabled={session.executionStatus === "running" || switchingRuntime} onClick={() => setPendingRuntime(rebindTarget)}>{t("chat.switchTo", { runtime: runtimeLabel(rebindTarget) })}</button>}{!lite && view === "chat" && session && <RuntimePicker value={session.runtime} runtimes={runtimes} loaded={runtimesLoaded} detached={runtimeGone} disabled={session.executionStatus === "running" || switchingRuntime} onSwitch={setPendingRuntime} onActivate={onActivateRuntime} activating={activatingRuntime} onRefresh={onRefreshRuntimes} />}{showModelPicker && session && <ModelPicker groups={providerGroups} value={effectiveModel} currentLabel={currentModelText} disabled={session.executionStatus === "running"} probe={(connectionId) => api.modelConnections.models(connectionId)} onSelect={(id) => void onSessionModelChange(session.id, id)} />}<span className="header-divider" aria-hidden="true" />{!lite && view === "chat" && session && <PanelMenu agent={session.agent} />}<button className="icon-button" onClick={onRefresh} disabled={refreshing} title={t("header.refresh")}><RotateCcw size={15} /></button></div></header>
        {error && <ErrorBanner text={error} onClose={onDismissError} />}
        <div className={`page-content ${view === "chat" ? "chat-content" : ""}`}>
          {view === "overview" && <Overview agent={agent} runtime={runtime} connections={connections} onChat={onNewSession} />}
          {view === "chat" && <Chat jobs={jobSummary} session={session} loading={!tab.loaded} turns={session ? live[session.id] : undefined} onSend={onSend} onAbort={onAbort} onNew={onNewSession} permission={session?.permissions?.preset ?? "danger-full-access"} onPermissionChange={(preset) => { if (session) void onSessionPermissionChange(session.id, preset); }} modelInput={runtimes.find((item) => runtimeCovers(item, session?.runtime))?.models.find((model) => model.id === session?.model)?.input} systemTurn={session ? Boolean(systemTurns[session.id]) : false} finishedExecutionId={session ? finishedTurns[session.id] : undefined} queued={session ? queues[session.id] ?? [] : []} onEnqueue={(item) => { if (session) onEnqueueQueued(session.id, item); }} onDropQueued={(itemId) => { if (session) onDropQueued(session.id, itemId); }} thinkingEffort={session?.thinkingEffort ?? "medium"} onThinkingChange={(effort) => { if (session) void onSessionThinkingChange(session.id, effort); }} root={agent.root} agentLocked={Boolean(agent.locked)} />}
          {view === "schedules" && <Schedules agent={agent} runtimes={runtimes} connections={connections} onOpenSession={onOpenSession} />}
          {view === "settings" && <AgentSettings agent={agent} runtimes={runtimes} runtimesLoaded={runtimesLoaded} connections={connections} onChanged={onAgentsChanged} />}
        </div>
      </main>
      {pendingSessionDelete && <ConfirmDialog title={t("app.deleteSession.title")} message={t("app.deleteSession.message")} confirmLabel={t("app.deleteSession.confirm")} onCancel={() => setPendingSessionDelete(null)} onConfirm={() => { const id = pendingSessionDelete; setPendingSessionDelete(null); void onDeleteSession(id); }} />}
      {pendingRename && <RenameDialog initial={pendingRename.title} busy={renaming} onCancel={() => setPendingRename(null)} onConfirm={(value) => { const id = pendingRename.id; setRenaming(true); void onRenameSession(id, value).finally(() => { setRenaming(false); setPendingRename(null); }); }} />}
      {pendingExport && <ExportDialog session={pendingExport} onClose={() => setPendingExport(null)} />}

      {pendingRuntime && session && <ConfirmDialog title={t("app.switchRuntime.title", { runtime: runtimeLabel(pendingRuntime) })} message={t("app.switchRuntime.message")} confirmLabel={t("app.switchRuntime.confirm")} busy={switchingRuntime} onCancel={() => setPendingRuntime(null)} onConfirm={() => void applyRuntime()} />}
    </div>
  );
}


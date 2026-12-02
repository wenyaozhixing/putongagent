import type {
  ActiveRuntime,
  AttachmentMeta,
  Agent,
  AgentAssetGroup,
  AgentExportEstimate,
  AgentMemory,
  AgentRuntime,
  AgentSettingsPayload,
  AgentAppearance,
  AgentSummary,
  AgentUiData,
  AgentUiEntry,
  AgentUiGroup,
  Appearance,
  Channel,
  ChannelInput,
  ChannelKind,
  ConnectionToolKind,
  Knowledge,
  LocalFileMeta,
  JobTask,
  McpListing,
  GlobalSettingsPayload,
  ModelConnection,
  NetworkSettings,
  PanelSummary,
  PermissionPreset,
  PlatformDefaults,
  RuntimeDiagnosis,
  PlatformInfo,
  QrSession,
  RuntimeCommands,
  RuntimeInfo,
  RuntimeInstallBlocker,
  MarketAccount,
  MarketAuthorAgent,
  MarketCategory,
  MarketConfig,
  MarketDetail,
  MarketInstallResult,
  MarketInstalledRow,
  MarketItem,
  MarketPublishInput,
  MarketPublishResult,
  ScheduleTask,
  Session,
  SessionAttachment,
  SessionMessage,
  SessionSummary,
  SettingsPatch,
  Skin,
  SkillRunResult,
  SkillSummary,
  ThinkingEffort,
  UpgradeStatus,
  WorkflowInfo,
  WorkflowRun,
} from "./types";
import type { PeerAction, PeerBatchView } from "./peer/types";
import { isNetworkError, markOffline, markOnline, NetworkError } from "./connection";
import { currentLocale, translate } from "./i18n";
import { productErrorMessage } from "./error-text";

/**
 * Error thrown by `request`, carrying the machine-readable fields the server attached.
 *
 * 消息在构造时过一次 `productErrorMessage`：服务端给的英文 / 技术原文换成一句人话（带下一步），
 * 原文接在后面（去掉本机路径与「照做这些命令」的行）。这里是全界面错误文案的**收口点**——
 * 各处的 `e instanceof Error ? e.message : String(e)` 自然就拿到成品文案，不必逐个视图改。
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly agent?: string, readonly details?: Record<string, unknown>) {
    super(productErrorMessage(message));
    this.name = "ApiError";
  }
}

/**
 * Unlock tokens, keyed by Agent. Held in memory only: a page reload forgets them and the password
 * must be entered again, which is the right default for a local convenience lock. Every request
 * carries whatever tokens are held — the server picks the one that matches the Agent it touches.
 */
const unlockTokens = new Map<string, string>();

export function hasAgentToken(name: string): boolean { return unlockTokens.has(name); }
export function agentToken(name: string): string | undefined { return unlockTokens.get(name); }
/** 所有已持有的 token，逗号连接。EventSource 不能设请求头，全局事件流只能用 `?token=` 带上它们。 */
export function allAgentTokens(): string { return [...unlockTokens.values()].join(","); }
/** token 变化时通知：全局 SSE 连接要重建，才能把新解锁的 Agent 也带上。 */
const tokenWatchers = new Set<() => void>();
export function onAgentTokensChange(listener: () => void): () => void { tokenWatchers.add(listener); return () => { tokenWatchers.delete(listener); }; }
export function rememberAgentToken(name: string, token: string): void { unlockTokens.set(name, token); for (const listener of tokenWatchers) listener(); }
export function forgetAgentToken(name: string): void { unlockTokens.delete(name); for (const listener of tokenWatchers) listener(); }

/** 请求超时。本地服务正常时远低于它；真的超时基本等于「进程正在重启」。 */
const REQUEST_TIMEOUT_MS = 8000;

/**
 * 创建 / 继承 Agent 的超时：**60s**。
 *
 * 这两条不是普通写请求：一次要把整个源工作区导出、`git init`、逐文件过资产白名单、提交首个 commit
 * （见 `engine/agent/repository.ts` 的 `forkFromRoot`）。机械盘 / Windows / 杀软扫描下是十几秒的量级，
 * 通用于所有请求的 8s 一到就会被当成「平台在重启」——而工作区其实已经在写了。
 *
 * 慢超时只能减少误判，不能消除：请求真在路上断掉时，前端仍会拿到网络错误。所以这两条还带
 * 「回查结果」的补偿（见 `withCreateRecovery`），两者缺一不可。
 */
export const CREATE_AGENT_TIMEOUT_MS = 60_000;

/**
 * 已知“服务端自己就要十几秒”的接口用这个。
 *
 * 运行时目录要逐个 runtime 起进程做健康检查、逐条模型连接打 `/models`；其中任一条连接不可达时，
 * 服务端要等到那次探测自己的超时（10s）才有结果。拿通用的 8s 去等它会**必然**超时，而超时会被
 * 当成“平台在重启”——于是自动重试一次、再等十秒：用户看到的是一段长的空白，外加一次假告警。
 * 目录是一次慢请求，不是重启信号。
 */
const SLOW_REQUEST_TIMEOUT_MS = 30_000;
export { SLOW_REQUEST_TIMEOUT_MS };
/** 听写的超时与服务端等对方的上限一致（2 分钟），且只发一次：重试等于再听一遍，白花钱。 */
const ASR_REQUEST_TIMEOUT_MS = 120_000;
/** 安装超时：十个 300MB 包的最坏情况也要等完，服务端在写盘与校验。 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * 上架 / 发新版本：服务端要**导出 → 上传 → 临时装一遍自检**，300MB 的包几分钟起步。
 * 用 8 秒的默认超时会把一次正常的提交报成失败，而服务端其实已经收到了。
 */
const PUBLISH_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * 给一次 fetch 装上超时。
 *
 * **不要直接调 `AbortSignal.timeout()`**：它是 Chrome 103 才有的静态方法，而精简版 Windows 包
 * 用的就是机器上的**系统 Edge**（见 `common/desktop/lite/launcher.js`）。老机器（长期没联网更新、
 * LTSC 镜像）上 Edge 可能还停在 9x，那里 `AbortSignal.timeout` 是 `undefined` —— 调用当场抛
 * `TypeError`，又被 `fetchOnce` 当成网络失败，于是**每个请求都变成「无法连接平台服务」**：
 * 首屏空白、Agent 列表永远出不来，而服务端其实好着。
 *
 * 所以缺这个静态方法时自己用 `AbortController` 兜底（Chrome 66+ 就有）。
 * 导出只为测试：编译产物里它只被 `fetchOnce` 用。
 */
export function fetchWithTimeout(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const timeout = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout;
  if (typeof timeout === "function") return fetch(path, { ...init, signal: timeout(timeoutMs) });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(path, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
}

/** fetch 的网络级失败（连接被拒、超时）→ `NetworkError`；HTTP 非 2xx 不走这里。 */
async function fetchOnce(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetchWithTimeout(path, init, timeoutMs);
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (error instanceof TypeError || name === "TimeoutError" || name === "AbortError") {
      const detail = typeof name === "string" ? name : "TypeError";
      const reason = (error as { message?: string } | null)?.message;
      throw new NetworkError(undefined, reason ? `${detail}: ${reason}` : detail);
    }
    throw error;
  }
}

/**
 * 带一次快速重试的取数。重启窗口里最先失败的那次请求不该把界面推进错误态 —— 重试一次多半就
 * 落回刚起来的进程上。两次都失败才标记离线（由顶部那条提示接管）。
 */
async function fetchResilient(path: string, init: RequestInit, timeoutMs: number = REQUEST_TIMEOUT_MS, attempts: number = 2): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchOnce(path, init, timeoutMs);
      markOnline();
      return response;
    } catch (error) {
      lastError = error;
      if (!(error instanceof NetworkError)) throw error;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  markOffline();
  throw lastError;
}

/**
 * 读一次响应体里的 `{ data }` 信封；读不成信封就返回 `undefined`。
 *
 * **解析失败不是「没有数据」**：body 被截断、被中间层改写、或读到一半进程正在重启，`json()` 都会抛。
 * 以前这里回落成 `{ data: null }` 并当成成功返回——调用方把 `null` 写进 state，之后第一处
 * `.filter()` 就把整个视图崩掉（Windows 上出现过「Cannot read properties of null (reading 'filter')」，
 * 见 `components/crash-panel.tsx`）。现在只有真读到信封才算成功，其余一律抛错：界面走自己的
 * 错误/重试分支，state 停在上一份好数据上。
 *
 * 204 单独认：删除类接口本来就没有 body，那里「没有数据」是正常的。
 */
async function readEnvelope(response: Response): Promise<{ data: unknown } | undefined> {
  if (response.status === 204) return { data: null };
  const payload: unknown = await response.json().catch(() => undefined);
  if (!payload || typeof payload !== "object" || !("data" in payload)) return undefined;
  return payload as { data: unknown };
}

/** 信封里那层错误详情（`{ error, code, agent }`）；不是对象就当没有。 */
function detailOf(envelope: { data: unknown } | undefined): { error?: string; code?: string; agent?: string } | null {
  const data = envelope?.data;
  return data && typeof data === "object" ? (data as { error?: string; code?: string; agent?: string }) : null;
}

/** 完整的错误数据（含 `conflict` 这类结构化载荷）；`detailOf` 只挑三个字段，别拿它取载荷。 */
function detailsOf(envelope: { data: unknown } | undefined): Record<string, unknown> | undefined {
  const data = envelope?.data;
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
}

async function send<T>(path: string, init?: RequestInit, timeoutMs?: number, attempts?: number): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) };
  if (unlockTokens.size) headers["x-agent-token"] = [...unlockTokens.values()].join(",");
  const response = await fetchResilient(path, { ...init, headers }, timeoutMs, attempts);
  const envelope = await readEnvelope(response);
  if (!response.ok) {
    const detail = detailOf(envelope);
    throw new ApiError(detail?.error ?? `Request failed: ${response.status}`, response.status, detail?.code, detail?.agent, detailsOf(envelope));
  }
  if (!envelope) throw new ApiError(translate(currentLocale(), "api.invalidResponse", { status: response.status }), response.status);
  return envelope.data as T;
}

/**
 * 同一时刻只发一次相同的 GET。
 *
 * 一个动作会同时惊动好几处数据源（挂载、窗口重新聚焦、SSE 事件、用户点了个按钮），它们各自去拿同一份
 * 列表：服务端算一遍、客户端等一遍、界面重渲染一遍。日志里 1 秒内 3 次 `/api/agents` 就是这么来的。
 *
 * 去重必须发生在请求层：后来的调用方拿到**同一个 promise**，一起等同一份结果。只在「还在飞」的那个
 * 毫秒级窗口内合并，所以 5 秒轮询的实时性不受影响；写请求一律不合并（两次点击就是两次意图）。
 * 换了解锁令牌不合并：那是另一个调用方的身份。
 */
const inflight = new Map<string, Promise<unknown>>();

async function request<T>(path: string, init?: RequestInit, timeoutMs?: number, attempts?: number): Promise<T> {
  if ((init?.method ?? "GET").toUpperCase() !== "GET") return send<T>(path, init, timeoutMs, attempts);
  const key = `${unlockTokens.size ? [...unlockTokens.values()].join(",") : ""}\u0000${path}`;
  const running = inflight.get(key);
  if (running) return running as Promise<T>;
  const started = send<T>(path, init, timeoutMs, attempts);
  inflight.set(key, started);
  // 失败也要把表清掉：否则一次网络错误会把「重试」也钉在同一个失败的 promise 上。
  void started.catch(() => undefined).finally(() => { if (inflight.get(key) === started) inflight.delete(key); });
  return started;
}

/**
 * 列表接口用这个：**返回值永远是数组**。
 *
 * 服务端约定回数组，但「HTTP 200 + 形状不对」（旧版服务端、被改写的响应、字段缺失）一旦漏到界面上，
 * 就是一次整屏崩溃。这里把非数组收成空数组：用户看到的是「这一格暂时是空的」，而不是「这个视图出错了」。
 * 消费方因此可以放心 `.filter()` / `.map()`。
 */
function asList<T>(value: unknown): T[] { return Array.isArray(value) ? (value as T[]) : []; }
function list<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T[]> {
  // `asList` 的泛参只出现在返回值上，显式传 `T`——否则 `.then(asList)` 会推成 `unknown[]`。
  return request<T[]>(path, init, timeoutMs).then((value) => asList<T>(value));
}

/**
 * 「已经建好了，只是结果没送回来」——创建 / 继承的回查补偿。
 *
 * 这两条是**不幂等**的重操作，而浏览器把「请求在路上断了」「等太久」「平台在重启」归成同一句
 * 「无法连接平台服务」，界面拿到的是一个网络错误。2026-11-06 实测：服务端
 * `POST /api/agents 201 584ms`，工作区与首个提交都已落地，界面却报断连、不跳转，用户以为没建成。
 *
 * 所以网络错误不再当成结论：按名字回查一次，存在就算成功。也不是盲重试——重试一个非幂等 POST
 * 只会在服务端撞一句 `Agent already exists`，把假错误换成另一种假错误。
 */
async function withCreateRecovery<T extends Agent>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isNetworkError(error)) throw error;
    // 只查几次、且每次都短：真的没建成时用户要很快拿到一个真错误，而不是等三份超时叠在一起。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 800));
      try {
        const existing = await request<Agent>(`/api/agents/${enc(name)}`, undefined, undefined, 1);
        // 日志用英文：界面源码里不许新增硬编码中文（`i18n-guard` 闸门），这句只给开发者看。
        console.warn(`[api] create "${name}" failed on the wire, but the workspace exists: treating it as success`);
        return existing as T;
      } catch (probe) {
        // 404 = 还没上架（或压根没到服务端），再等一轮；其它失败说明回查这条路也不通，别再拖。
        if (probe instanceof ApiError && probe.status === 404) continue;
        throw error;
      }
    }
    throw error;
  }
}

/** `RuntimeInfo[]`：`models` / `channels` 永远当数组用（设置页数模型数、下拉列兄弟通道）。 */
function asRuntimeList(value: unknown): RuntimeInfo[] {
  return asList<RuntimeInfo>(value).map((item) => (item && typeof item === "object"
    ? { ...item, models: asList(item.models), ...(item.channels ? { channels: asList(item.channels) } : {}) }
    : item));
}

/** `McpListing`：两个数组字段都收一道，界面只认 `servers.length` / `errors.length`。 */
function asMcpListing(value: unknown): McpListing {
  const listing = value && typeof value === "object" ? (value as Partial<McpListing>) : {};
  return { servers: asList(listing.servers), errors: asList(listing.errors), ...(listing.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: listing.autoEnableCodemode }) };
}

/** `AgentMemory`：`entries` 与 `count` 一致，缺哪个补哪个（徽标与条目列表不能各说各话）。 */
function asMemory(value: unknown): AgentMemory {
  const memory = value && typeof value === "object" ? (value as Partial<AgentMemory>) : {};
  const entries = asList<string>(memory.entries);
  return { ...memory, hot: memory.hot ?? null, index: memory.index ?? null, entries, count: typeof memory.count === "number" ? memory.count : entries.length };
}

/**
 * 成员关系归一成「名字 → 组 id 数组」。老服务端（或旧缓存）存的是单个字符串，也认——
 * 界面按数组用，少一个形状分支就少一类 `includes of undefined`。
 */
function asMembership(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, string[]> = {};
  for (const [agent, raw] of Object.entries(value as Record<string, unknown>)) {
    const ids = (Array.isArray(raw) ? raw : [raw]).filter((id): id is string => typeof id === "string" && !!id);
    if (ids.length) out[agent] = [...new Set(ids)];
  }
  return out;
}

/** `AgentUiData`：`groups` / `agents` / `membership` 缺一不可，缺了就补空（首页分组与名字都读它）。 */
function asAgentUi(value: unknown): AgentUiData {
  const ui = value && typeof value === "object" ? (value as Partial<AgentUiData>) : {};
  return { groups: asList(ui.groups), membership: asMembership(ui.membership), agents: ui.agents ?? {}, ...(ui.createdAt ? { createdAt: ui.createdAt } : {}), ...(ui.activity ? { activity: ui.activity } : {}) };
}

/** `Knowledge` 列表项：`evidence` 永远当数组用（概览页数它的条数）。 */
function asKnowledgeList(value: unknown): Knowledge[] {
  return asList<Knowledge>(value).map((item) => (item && typeof item === "object" ? { ...item, evidence: asList<string>(item.evidence) } : item));
}

/**
 * `Session`：`messages` 永远当数组用。
 *
 * 转录是整页 `.map()` 的对象：一条缺字段的会话（旧版服务端、写到一半的 JSON）就够整屏崩。
 * 所有返回会话的接口都过这一道，而不是在每个调用点上各写一次 `?? []`。
 */
function asSession(value: Session): Session {
  if (!value || typeof value !== "object") throw new Error(translate(currentLocale(), "api.invalidResponse", { status: 200 }));
  return { ...value, messages: asList<SessionMessage>(value.messages) };
}

/** Raw-body upload: the file's bytes are the request body, so nothing is inflated to base64. */
async function upload<T>(path: string, body: Blob): Promise<T> {
  const headers: Record<string, string> = {};
  if (unlockTokens.size) headers["x-agent-token"] = [...unlockTokens.values()].join(",");
  const response = await fetchResilient(path, { method: "POST", body, headers });
  const envelope = await readEnvelope(response);
  if (!response.ok) {
    const detail = detailOf(envelope);
    throw new ApiError(detail?.error ?? `Upload failed: ${response.status}`, response.status, detail?.code, detail?.agent);
  }
  if (!envelope) throw new ApiError(translate(currentLocale(), "api.invalidResponse", { status: response.status }), response.status);
  return envelope.data as T;
}

const enc = encodeURIComponent;

/** Where an attachment's bytes are served from. The server returns metadata, not this url. */
export function attachmentUrl(sessionId: string, id: string): string {
  return `/api/sessions/${enc(sessionId)}/attachments/${enc(id)}`;
}

/**
 * 面板文件的地址（设计 32）。`file` 为空 = 入口页。
 *
 * 为什么不走 `api.*`：这是 iframe 的 `src`，不是要解信封的接口。走 `request()` 的只有
 * {@link api.panels.list} 这类读列表的调用。
 */
export function panelFileUrl(agent: string, panel: string, file?: string): string {
  const base = `/api/agents/${enc(agent)}/panels/${enc(panel)}`;
  return file ? `${base}/${enc(file)}` : base;
}

/**
 * 本机任意文件的地址（设计 31 §6.1b）：`GET /api/local-file?path=…`。
 *
 * 与附件/面板一样是 iframe 的 `src` 或 `<img>` 的 `src`，不是要解信封的接口；服务端只接受回环请求。
 */
export function localFileUrl(path: string, version?: number): string {
  return `/api/local-file?path=${enc(path)}${version ? `&v=${version}` : ""}`;
}

export const api = {
  /**
   * 代码块预览：把一段 HTML 换成服务端的一次性地址（内存态、10 分钟、不落盘）。
   * 为什么需要它见 `preview-store.ts`：沙箱 iframe 要跑脚本就得有一条带响应头的通道，`srcdoc` 做不到。
   */
  previews: {
    create: (html: string, name?: string) =>
      request<{ id: string; url: string; expiresIn: number }>("/api/previews", { method: "POST", body: JSON.stringify({ html, ...(name ? { name } : {}) }) }),
    /**
     * 这个网址能不能进抽屉（服务端看响应头判 `X-Frame-Options` / CSP `frame-ancestors`）。
     * 被拒框时浏览器不给任何信号，只能由服务端先探一次（见 `server/embed.ts`）。
     */
    embed: (url: string) =>
      request<{ embeddable: boolean; reason: string; cached: boolean }>(`/api/previews/embed?url=${enc(url)}`),
  },
  /**
   * 本机文件的元数据：抽屉拿 `mime` 决定怎么画（界面**不**再按扩展名自己判一次）。
   * 403 = 这条路由只给本机浏览器用（局域网 / Tailscale 打开时）。
   */
  localFile: {
    meta: (path: string) => request<LocalFileMeta>(`/api/local-file/meta?path=${enc(path)}`),
    /**
     * 交给本机系统打开：**文件夹 → 文件管理器**，文件 → 默认程序。
     *
     * 回答里的 `file:///…` 链接点了先问一次 meta（服务端是唯一的"这是不是目录"判定点），
     * 是目录就走这里（用户 2026-11-21：「点击直接打开本地文件夹目录」），是文件才进抽屉。
     * 403 / `opened: false` = 不是本机请求（局域网打开）或本机没有关联程序，由调用方如实说一句。
     */
    open: (path: string) =>
      request<{ opened: boolean; path?: string; reason?: string }>("/api/local-file/open", { method: "POST", body: JSON.stringify({ path }) }),
  },
  /**
   * 面板（`panels/<id>/`，设计 32）：Agent 写在它自己工作区里的网页，抽屉只读地摆出来。
   *
   * 只有读：写盘是 Agent 自己的文件工具，平台不提供任何写通道——否则界面就成了「能改服务器」的一条面。
   */
  panels: {
    /** 列表。抽屉打开期间 2s 轮一次（服务端只 stat），`updatedAt` 变了就重挂 iframe。 */
    list: (agent: string) => request<{ panels: PanelSummary[]; truncated: boolean }>(`/api/agents/${enc(agent)}/panels`),
  },
  /**
   * 语音输入：把一段录音交给本机的听写转发通道（`POST /api/asr`，body 就是音频字节）。
   *
   * 浏览器不直连听写端点：Key 只在服务端，出站代理与超时也都在服务端调好了（见 engine/asr）。
   * 超时给到 2 分钟——它等于服务端等对方的上限，短的会把一次还正常的听写判成失败。
   */
  asr: {
    availability: (sessionId?: string) =>
      request<{ available: boolean; via?: string; reason?: string; code?: string; maxSeconds: number; maxBytes: number }>(`/api/asr${sessionId ? `?sessionId=${enc(sessionId)}` : ""}`),
    transcribe: async (audio: Blob, sessionId?: string): Promise<{ text: string; durationMs?: number; via: string }> => {
      const headers: Record<string, string> = { "content-type": audio.type || "audio/wav" };
      if (unlockTokens.size) headers["x-agent-token"] = [...unlockTokens.values()].join(",");
      const response = await fetchResilient(`/api/asr${sessionId ? `?sessionId=${enc(sessionId)}` : ""}`, { method: "POST", body: audio, headers }, ASR_REQUEST_TIMEOUT_MS);
      const envelope = await readEnvelope(response);
      if (!response.ok) {
        const detail = detailOf(envelope);
        throw new ApiError(detail?.error ?? `Transcription failed: ${response.status}`, response.status, detail?.code, detail?.agent);
      }
      if (!envelope) throw new ApiError(translate(currentLocale(), "api.invalidResponse", { status: response.status }), response.status);
      return envelope.data as { text: string; durationMs?: number; via: string };
    },
  },
  /** 平台自身的只读信息，供「设置」页展示。 */
  platform: () => request<PlatformInfo>("/api/platform"),
  /**
   * 在文件管理器里打开**本机数据目录**。
   *
   * 只接受一个固定目标（服务端只认 `target: "data"`），不接受任意路径：一个能打开任意路径的
   * 本机接口，等于给网页开了一个「在用户桌面上弹东西」的口子，没必要。
   */
  openDataDir: () => request<{ ok: boolean; path: string }>("/api/platform/open-data-dir", { method: "POST", body: JSON.stringify({ target: "data" }) }),
  /** 随包 NOTICE（第三方许可全文）。没有随包的构建（源码检出）会如实回 `available: false`。 */
  notice: () => request<{ available: boolean; text: string | null; path: string | null }>("/api/legal/notice"),
  /**
   * 「同意过哪一版条款」——**服务端记录才是真相**（`<dataRoot>/legal-acceptance.json`），
   * `localStorage` 只当缓存：它的 origin 带端口，换端口 / 清缓存就会让同意记录凭空消失。
   */
  legalAcceptance: () => request<{ acceptance: { versions: Record<string, string>; acceptedAt: string; platform?: string } | null; path: string | null }>("/api/legal/acceptance"),
  saveLegalAcceptance: (record: { versions: Record<string, string>; acceptedAt: string }) =>
    request<{ acceptance: { versions: Record<string, string>; acceptedAt: string }; path: string | null }>("/api/legal/acceptance", { method: "PUT", body: JSON.stringify(record) }),
  /** 出站代理设置：读当前值 / 保存（保存后服务端立即重装 dispatcher，不用重启）。 */
  network: {
    get: () => request<NetworkSettings>("/api/network"),
    save: (settings: { proxy: string; noProxy: string }) => request<NetworkSettings>("/api/network", { method: "POST", body: JSON.stringify(settings) }),
  },
  /** 全平台默认运行时/模型：读当前生效值 / 保存（保存后立刻对新建的智能体与会话生效，不用重启）。 */
  defaults: {
    get: () => request<PlatformDefaults>("/api/defaults"),
    save: (next: { runtime: string; model: string }) => request<PlatformDefaults>("/api/defaults", { method: "POST", body: JSON.stringify(next) }),
  },
  /**
   * 设置（`engine/settings/`）：**解析后的视图**，不是"三层原始值"。
   *
   * 智能体页只发一个请求就拿到「生效值 + 来自哪一层 + 用量」，界面不做任何合并 —— 合并只发生在
   * 后端一处（`resolve.ts`），否则"界面显示 2400、注入用 1600"这类不一致没人查得出来。
   * `null` 是**回到继承**（删掉这一层的键），不是写 0/空串。
   */
  settings: {
    agent: (name: string) => request<AgentSettingsPayload>(`/api/agents/${enc(name)}/settings`),
    patchAgent: (name: string, patch: SettingsPatch) => request<AgentSettingsPayload>(`/api/agents/${enc(name)}/settings`, { method: "PATCH", body: JSON.stringify(patch) }),
    global: () => request<GlobalSettingsPayload>("/api/settings"),
    saveGlobal: (patch: SettingsPatch) => request<GlobalSettingsPayload>("/api/settings", { method: "POST", body: JSON.stringify(patch) }),
  },
  /** 运行时二进制路径（只有真去 spawn 二进制的运行时才有这一项）；保存后需重启平台生效。 */
  runtimeCommands: {
    get: () => request<RuntimeCommands>("/api/runtime-commands"),
    save: (commands: Record<string, string>) => request<RuntimeCommands>("/api/runtime-commands", { method: "POST", body: JSON.stringify({ commands }) }),
  },
  /** 全平台皮肤：读当前值 + 可选清单 / 保存。纯前端配色，服务端不渲染任何东西。 */
  appearance: {
    get: () => request<Appearance>("/api/appearance"),
    save: (skin: Skin) => request<Appearance>("/api/appearance", { method: "POST", body: JSON.stringify({ skin }) }),
  },
  /**
   * 探活。连接状态机与「换构建就刷新」都靠它 —— 心跳里带上 `buildId`，重连后才知道平台
   * 是不是换了一版。走的就是普通 request，所以失败同样会落到统一的连接状态上。
   */
  health: () => request<{ ok: boolean; buildId: string | null }>("/api/health"),
  runtime: {
    active: () => request<ActiveRuntime>("/api/runtime"),
    /**
     * 运行时目录。`fresh: true` 会丢弃服务端缓存并当场重建（健康检查要几秒）——用于用户主动
     * 打开运行时选择器 / 接入完成之后：那两种时候"现在有哪些运行时"必须是最新事实，不能是
     * SWR 的上一份缓存（0.1.45 在 Windows 上踩过：设置里接入了 Claude，聊天头部的下拉还是旧列表）。
     */
    runtimes: (options?: { fresh?: boolean }) => request<RuntimeInfo[]>(`/api/runtime/runtimes${options?.fresh ? "?fresh=1" : ""}`, undefined, SLOW_REQUEST_TIMEOUT_MS).then(asRuntimeList),
    /**
     * 接入一个外部 CLI 运行时。平台自己做不了这件事——"这个 CLI 的参数怎么拼"要现场探才知道，所以
     * 它开一条**元智能体**的会话去探测并把契约写下来，这里拿到的就是那条会话的 id（界面据此把用户
     * 带过去；进度与结论都在对话里，平台不复述）。
     *
     * 注意 `previous`：`stale` / `invalid` 时说明这是**重新**接入，界面据此换个措辞。
     */
    activate: (name: string) => request<{ runtime: string; agent: string; sessionId: string; previous: string }>(`/api/runtime/${enc(name)}/activate`, { method: "POST" }),
    /**
     * 让平台**按需安装**一个运行时（目前只有 `claude-acp`）。立即返回 `installing`，真正的进度看
     * `runtimes()` 里的 `install.state` 与 `healthy`（安装是后台任务，npm 可能要几十秒）。
     *
     * 前置条件不齐时返回 `blocked`（本机没有 npm，或没装它驱动的 `claude`）：那不是失败，而是
     * "现在点也一定失败"，界面在点之前就已经把按钮换成原因了。
     */
    install: (name: string) => request<{ runtime: string; state: "available" | "installing" | "failed" | "blocked"; error?: string; blockedBy?: RuntimeInstallBlocker }>(`/api/runtime/${enc(name)}/install`, { method: "POST" }),
    /**
     * 逐环节诊断（目前只有 `claude-acp`）。起不来时先看这个，别猜网络。
     *
     * 六项：`driver`（驱动在不在）/ `claude`（认到哪个文件、来源）/ `shim`（启动形态）/
     * `version`（真跑 `--version`）/ `env`（交给 SDK 的 `CLAUDE_CODE_EXECUTABLE`，为空就是现象本身）/
     * `sdkDefault`（只解释现象，不影响结论）。
     */
    diagnose: (name: string) => request<RuntimeDiagnosis>(`/api/runtime/${enc(name)}/diagnose`),
    /**
     * 把「起不来」交给**元智能体**去修（`claude-acp` 专用）：平台开一条会话，让它摸环境、写
     * `runtime-commands.json`，并以诊断全绿为硬门槛。
     *
     * 诊断各项都通时返回 409——那不是故障，是"没有可修的东西"。
     */
    repair: (name: string) => request<{ runtime: string; agent: string; sessionId: string; diagnosis: RuntimeDiagnosis }>(`/api/runtime/${enc(name)}/repair`, { method: "POST" }),
  },
  modelConnections: {
    list: () => list<ModelConnection>("/api/model-connections"),
    save: (connection: { id?: string; name: string; baseUrl: string; anthropicBaseUrl?: string; websiteUrl?: string; models?: string[]; tools?: Partial<Record<ConnectionToolKind, { baseUrl?: string; apiKey?: string; model?: string; voiceId?: string; format?: string }>>; apiKey: string }) =>
      request<ModelConnection>("/api/model-connections", { method: "POST", body: JSON.stringify(connection) }),
    remove: (id: string) => request<{ ok: boolean }>(`/api/model-connections/${enc(id)}`, { method: "DELETE" }),
    // 诊断探测同样要等服务端那条连接的 10s 探测超时，所以也用慢超时；否则用户点「测试」等到的
    // 是一句“无法连接平台服务”，而真相是那条连接自己不回 /models。
    models: (id: string) => request<{ models: Array<{ id: string; name: string }>; error?: string }>(`/api/model-connections/${enc(id)}/models`, undefined, SLOW_REQUEST_TIMEOUT_MS).then((result) => ({ ...result, models: asList<{ id: string; name: string }>(result?.models) })),
  },
  agents: {
    list: () => list<Agent>("/api/agents"),
    summary: () => list<AgentSummary>("/api/agents/summary"),
    create: (name: string, description = "", goal?: string, successCriteria?: string[], runtime?: AgentRuntime, displayName?: string) =>
      // 60s 慢超时 + 不盲重试 + 失败后回查：见 `CREATE_AGENT_TIMEOUT_MS` 与 `withCreateRecovery`。
      withCreateRecovery<Agent & { sessionId?: string }>(name, () => request<Agent & { sessionId?: string }>(
        "/api/agents",
        // `displayName` 只在给了的时候才发：空值等于「显示名 = 身份名」，不要用一个空串把它显式覆盖掉。
        { method: "POST", body: JSON.stringify({ name, description, goal, successCriteria, runtime, ...(displayName ? { displayName } : {}) }) },
        CREATE_AGENT_TIMEOUT_MS,
        1,
      )),
    // `assets` 省略 = 全部继承（老客户端行为）；空数组 = 只带 agent.md 与自进化入口。
    fork: (source: string, name: string, description = "", assets?: AgentAssetGroup[]) =>
      withCreateRecovery<Agent>(name, () => request<Agent>(
        `/api/agents/${enc(source)}/fork`,
        { method: "POST", body: JSON.stringify({ name, description, ...(assets ? { assets } : {}) }) },
        CREATE_AGENT_TIMEOUT_MS,
        1,
      )),
    /**
     * 删除一个 Agent。`force: false`（默认）时，服务端发现还有任务在跑会回 409 `AGENT_RUNNING`——
     * 界面据此弹一句「还有 N 个任务在跑」，用户确认后再带 `force: true` 真删（会先中断那些任务）。
     */
    remove: (name: string, options: { force?: boolean } = {}) =>
      request<{ deleted: string }>(`/api/agents/${enc(name)}${options.force ? "?force=1" : ""}`, { method: "DELETE" }),
    /** Prove the password; the caller stores the returned token via `rememberAgentToken`. */
    unlock: (name: string, password: string) => request<{ locked: boolean; token: string | null; expiresAt?: number }>(`/api/agents/${enc(name)}/unlock`, { method: "POST", body: JSON.stringify({ password }) }),
    /** Set a password, or clear it with `null`. Changing a set password needs the Agent unlocked. */
    setPassword: (name: string, password: string | null) => request<{ locked: boolean }>(`/api/agents/${enc(name)}/password`, { method: "POST", body: JSON.stringify({ password }) }),
    setRuntime: (name: string, runtime?: AgentRuntime) => request<Agent>(`/api/agents/${enc(name)}/runtime`, { method: "POST", body: JSON.stringify({ runtime: runtime ?? null }) }),
    /** 更新描述：服务端写 `manifest.yaml` 并单独提交，随 fork/导出走。 */
    setDescription: (name: string, description: string) => request<Agent>(`/api/agents/${enc(name)}/description`, { method: "POST", body: JSON.stringify({ description }) }),
    /**
     * 各勾选项的体积（资产 / 会话 / 附件 / 记忆），给导出弹窗当场显示 —— 附件可能是几百 MB，勾之前得先看见数。
     */
    exportEstimate: (name: string) => request<AgentExportEstimate>(`/api/agents/${enc(name)}/export-estimate`),
    /**
     * 下载一个 Agent 的 `.zip`：资产是**单提交快照**（不含 git 历史；`artifacts/` 等产物不进包），
     * 会话 / 附件 / 记忆按用户勾选单独带（省略 = 全带，与老行为一致）。
     * `assets: false` 只备份数据（这种包导入不回来）；`withHistory: true` 才带全部历史。
     * 工作区脏不报错：未提交/未跟踪的文件随包走（导成快照）。
     */
    export: async (name: string, options?: { includeAssets?: boolean; includeSystemAssets?: boolean; includeSessions?: boolean; includeAttachments?: boolean; includeMemory?: boolean; includeState?: boolean; withHistory?: boolean }): Promise<Blob> => {
      const headers: Record<string, string> = {};
      if (unlockTokens.size) headers["x-agent-token"] = [...unlockTokens.values()].join(",");
      const query = new URLSearchParams();
      if (options?.includeAssets === false) query.set("assets", "0");
      if (options?.includeSessions === false) query.set("sessions", "0");
      if (options?.includeAttachments === false) query.set("attachments", "0");
      if (options?.includeMemory === false) query.set("memory", "0");
      if (options?.includeState === false) query.set("includeState", "0");
      if (options?.withHistory) query.set("withHistory", "1");
      // 系统（共享池）资产默认不带：只有勾上才显式要，服务端默认就是不装。
      if (options?.includeSystemAssets) query.set("system", "1");
      const suffix = query.size ? `?${query.toString()}` : "";
      const response = await fetchResilient(`/api/agents/${enc(name)}/export${suffix}`, { headers });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({ data: null }));
        const detail = payload?.data as { error?: string; code?: string; agent?: string } | null;
        throw new ApiError(detail?.error ?? translate(currentLocale(), "api.exportFailed", { status: response.status }), response.status, detail?.code, detail?.agent);
      }
      return response.blob();
    },
    /**
     * Import a `.zip`（旧的裸 bundle `.agentpack` 也认）(raw body). `onConflict` defaults to `abort` on
     * the server; `restoreState: false` restores assets only (keeps the pack's sessions/memory out).
     */
    import: (file: Blob, options?: { name?: string; onConflict?: "replace" | "rename" | "merge"; restoreState?: boolean }) => {
      const query = new URLSearchParams();
      if (options?.name) query.set("name", options.name);
      if (options?.onConflict) query.set("onConflict", options.onConflict);
      if (options?.restoreState === false) query.set("restoreState", "0");
      const suffix = query.size ? `?${query.toString()}` : "";
      return upload<{ name: string; revision: string; renamed: boolean; replaced?: string; warnings: string[] }>(`/api/agents/import${suffix}`, file);
    },
    prompt: (name: string) => request<string>(`/api/agents/${enc(name)}/prompt`),
    skills: (name: string) => list<SkillSummary>(`/api/agents/${enc(name)}/skills`),
    skillContent: (name: string, skill: string) => request<string>(`/api/agents/${enc(name)}/skills/${enc(skill)}`),
    // fresh=1：丢掉服务端那 10s 的短缓存，现在就重算。一轮升级结束后必须用它，否则拿回的是
    // 升级**之前**算好的快照，徽标会留在首页上（服务端是 SWR：过期先给旧值、后台再刷）。
    upgradeStatus: (fresh = false) => request<UpgradeStatus>(`/api/agents/upgrade-status${fresh ? "?fresh=1" : ""}`),
    workflows: (name: string) => list<WorkflowInfo>(`/api/agents/${enc(name)}/workflows`),
    workflowContent: (name: string, id: string) => request<string>(`/api/agents/${enc(name)}/workflows/${enc(id)}`),
    knowledge: (name: string) => request<Knowledge[]>(`/api/agents/${enc(name)}/knowledge`).then(asKnowledgeList),
    memory: (name: string) => request<AgentMemory>(`/api/agents/${enc(name)}/memory`).then(asMemory),
    mcp: (name: string) => request<McpListing>(`/api/agents/${enc(name)}/mcp`).then(asMcpListing),
    memoryEntry: (name: string, entry: string) => request<string>(`/api/agents/${enc(name)}/memory/${enc(entry)}`),
    runSkill: (name: string, skill: string, goal: string) => request<SkillRunResult>(`/api/agents/${enc(name)}/skills/${enc(skill)}/run`, { method: "POST", body: JSON.stringify({ goal }) }),
    addKnowledge: (name: string, title: string, statement: string) => request<Knowledge>(`/api/agents/${enc(name)}/knowledge`, { method: "POST", body: JSON.stringify({ title, statement }) }),
  },
  /** 展示层元数据（分组 / 展示名 / 背景图）。平台所有，不进 Agent 工作区。 */
  agentUi: {
    get: () => request<AgentUiData>("/api/agent-ui").then(asAgentUi),
    setDisplayName: (name: string, displayName: string | null) => request<AgentUiEntry>(`/api/agent-ui/agents/${enc(name)}`, { method: "POST", body: JSON.stringify({ displayName }) }),
    /** 卡片外观（左上角图标 / 颜色），两者都可为 null = 回退默认。 */
    /** 形象 / 落点 / 颜色：三项一起发（`undefined` = 不动，`null` = 清掉回退默认）。 */
    setAppearance: (name: string, appearance: AgentAppearance) => request<AgentUiEntry>(`/api/agent-ui/agents/${enc(name)}/appearance`, { method: "POST", body: JSON.stringify(appearance) }),
    setBackground: (name: string, file: Blob) => upload<AgentUiEntry>(`/api/agent-ui/agents/${enc(name)}/background`, file),
    removeBackground: (name: string) => request<AgentUiEntry>(`/api/agent-ui/agents/${enc(name)}/background`, { method: "DELETE" }),
    createGroup: (name: string) => request<AgentUiGroup>("/api/agent-ui/groups", { method: "POST", body: JSON.stringify({ name }) }),
    renameGroup: (id: string, name: string) => request<AgentUiGroup>(`/api/agent-ui/groups/${enc(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
    /** 隐藏 / 显示一个分组：只影响页签条，组与成员关系都留着。 */
    setGroupHidden: (id: string, hidden: boolean) => request<AgentUiGroup>(`/api/agent-ui/groups/${enc(id)}`, { method: "PATCH", body: JSON.stringify({ hidden }) }),
    removeGroup: (id: string) => request<{ deleted: string }>(`/api/agent-ui/groups/${enc(id)}`, { method: "DELETE" }),
    /** 加入一个组（一个 Agent 可以同时在多个组）。 */
    addToGroup: (agent: string, groupId: string) => request<AgentUiData>("/api/agent-ui/membership", { method: "POST", body: JSON.stringify({ agent, groupId, action: "add" }) }).then(asAgentUi),
    /** 从某个组退出（其它组不受影响）。 */
    removeFromGroup: (agent: string, groupId: string) => request<AgentUiData>("/api/agent-ui/membership", { method: "POST", body: JSON.stringify({ agent, groupId, action: "remove" }) }).then(asAgentUi),
    /** 退出所有组（`groupId: null` 的老语义）。 */
    clearGroups: (agent: string) => request<AgentUiData>("/api/agent-ui/membership", { method: "POST", body: JSON.stringify({ agent, groupId: null }) }).then(asAgentUi),
  },
  sessions: {
    list: (agent: string) => list<SessionSummary>(`/api/sessions?agent=${enc(agent)}`),
    get: (id: string) => request<Session>(`/api/sessions/${enc(id)}`).then(asSession),
    create: (agent: string) => request<Session>("/api/sessions", { method: "POST", body: JSON.stringify({ agent }) }).then(asSession),
    startSend: (id: string, prompt: string, attachments?: Array<{ id: string; name: string }>) => request<Session>(`/api/sessions/${enc(id)}/messages`, { method: "POST", body: JSON.stringify({ prompt, attachments }) }).then(asSession),
    /** Uploads before sending: the send request only carries attachment metadata. */
    uploadAttachment: (id: string, name: string, file: Blob) => upload<SessionAttachment>(`/api/sessions/${enc(id)}/attachments/${enc(name)}`, file),
    /**
     * 让本机系统默认程序打开这个附件。`opened: false` 时界面回退成下载——服务端没说打不开就不说话，
     * 否则用户只会看到「点了没反应」（浏览器渲染不了 docx/xlsx/zip，本来就只会下载）。
     */
    /**
     * 抽屉的变更探测：只要 size/mtime/etag，不读文件内容。
     * 走 `request()`（而不是裸 fetch）——JSON 信封、`x-agent-token`、超时与同 URL GET 去重都在里面。
     */
    attachmentMeta: (id: string, file: string) =>
      request<AttachmentMeta>(`/api/sessions/${enc(id)}/attachments/${enc(file)}/meta`),
    openAttachment: (id: string, name: string) =>
      request<{ opened: boolean; reason?: string }>(`/api/sessions/${enc(id)}/attachments/${enc(name)}/open`, { method: "POST" }),
    complete: (id: string) => request<Session>(`/api/sessions/${enc(id)}/complete`, { method: "POST" }).then(asSession),
    abort: (id: string) => request<Session>(`/api/sessions/${enc(id)}/abort`, { method: "POST" }).then(asSession),
    /**
     * 请求平台重启（`RestartController`）：**不打断本轮**，等它收尾再拉起新进程，并在同一会话里续跑。
     * 只在设置页给用户一个自救出口——设置里那些"需重启平台"的项改完，否则人类手上只有离婚式的
     * `/api/desktop/quit`（只退出、不重启、还得靠 launcher 再开）。
     */
    restart: (id: string, body: { reason?: string; instruction?: string } = {}) =>
      request<{ ok: boolean; restartId: string }>(`/api/sessions/${enc(id)}/restart`, { method: "POST", body: JSON.stringify(body) }),
    setModel: (id: string, model: string) => request<Session>(`/api/sessions/${enc(id)}/model`, { method: "POST", body: JSON.stringify({ model }) }).then(asSession),
    setRuntime: (id: string, runtime: string, model?: string) => request<Session>(`/api/sessions/${enc(id)}/runtime`, { method: "POST", body: JSON.stringify({ runtime, model }) }).then(asSession),
    // 只发 never：平台还没有"逐次询问"的通道，API 也只接受 never（见 routes/sessions.ts）。
    setPermissions: (id: string, preset: PermissionPreset) => request<Session>(`/api/sessions/${enc(id)}/permissions`, { method: "POST", body: JSON.stringify({ preset, approval: "never" }) }).then(asSession),
    setThinking: (id: string, effort: ThinkingEffort) => request<Session>(`/api/sessions/${enc(id)}/thinking`, { method: "POST", body: JSON.stringify({ effort }) }).then(asSession),
    /** 置顶 / 取消置顶；PATCH 同一个会话资源。 */
    setPinned: (id: string, pinned: boolean) => request<Session>(`/api/sessions/${enc(id)}`, { method: "PATCH", body: JSON.stringify({ pinned }) }).then(asSession),
    setArchived: (id: string, archived: boolean) => request<Session>(`/api/sessions/${enc(id)}`, { method: "PATCH", body: JSON.stringify({ archived }) }).then(asSession),
    /** 重命名会话；空字符串表示恢复默认标题（由首条消息推导）。 */
    setTitle: (id: string, title: string) => request<Session>(`/api/sessions/${enc(id)}`, { method: "PATCH", body: JSON.stringify({ title }) }).then(asSession),
    deleteSession: (id: string) => request<{ deleted: string }>(`/api/sessions/${enc(id)}`, { method: "DELETE" }),
    /**
     * 导出一条会话：正文（md / html / json）；`attachments` 时服务端改为 zip（正文 + 附件原件）。
     * 文件名从 `content-disposition` 解析——中文标题只有那里有，客户端无法自行还原。
     */
    export: async (id: string, options: { format: "md" | "html" | "json"; from?: string; to?: string; attachments?: boolean }): Promise<{ blob: Blob; filename: string }> => {
      const query = new URLSearchParams({ format: options.format });
      if (options.from) query.set("from", options.from);
      if (options.to) query.set("to", options.to);
      if (options.attachments) query.set("attachments", "1");
      const headers: Record<string, string> = {};
      if (unlockTokens.size) headers["x-agent-token"] = [...unlockTokens.values()].join(",");
      const response = await fetchResilient(`/api/sessions/${enc(id)}/export?${query.toString()}`, { headers }, SLOW_REQUEST_TIMEOUT_MS);
      if (!response.ok) {
        const payload = await response.json().catch(() => ({ data: null }));
        const detail = payload?.data as { error?: string; code?: string; agent?: string } | null;
        throw new ApiError(detail?.error ?? translate(currentLocale(), "api.exportFailed", { status: response.status }), response.status, detail?.code, detail?.agent);
      }
      // `filename*` 是 RFC 5987 的 UTF-8 形式；浏览器与 Node 都认，兜底的 `filename=` 只给不认它的工具。
      const disposition = response.headers.get("content-disposition") ?? "";
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      const filename = encoded ? decodeURIComponent(encoded) : `export.${options.attachments ? "zip" : options.format}`;
      return { blob: await response.blob(), filename };
    },
  },
  schedules: {
    list: (agent: string) => list<ScheduleTask>(`/api/schedules?agent=${enc(agent)}`),
    create: (task: { agent: string; schedule: string; prompt: string; timezone?: string; runtime?: string; model?: string; sessionMode?: "new" | "reuse"; maxRuns?: number; enabled?: boolean }) =>
      request<ScheduleTask>("/api/schedules", { method: "POST", body: JSON.stringify(task) }),
    update: (id: string, patch: Partial<Pick<ScheduleTask, "schedule" | "prompt" | "enabled" | "timezone" | "runtime" | "model" | "sessionMode" | "maxRuns">>) =>
      request<ScheduleTask>(`/api/schedules/${enc(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    remove: (id: string) => request<{ deleted: string }>(`/api/schedules/${enc(id)}`, { method: "DELETE" }),
    run: (id: string) => request<ScheduleTask>(`/api/schedules/${enc(id)}/run`, { method: "POST" }),
    resetCount: (id: string) => request<ScheduleTask>(`/api/schedules/${enc(id)}/reset-count`, { method: "POST" }),
  },
  jobs: {
    /** 后台任务（Agent 登记的「跑完叫醒我」）：只读，用来算「后台 N 条在跑」。 */
    list: (agent: string) => list<JobTask>(`/api/jobs?agent=${enc(agent)}`),
  },
  /**
   * 派活批次：一个入口 Agent 把活分给多个子 Agent 时，用户看到的进展。
   * 状态一律由服务端派生（`engine/peer/derive.ts`），界面只负责翻译与按钮。
   */
  peer: {
    batches: async (ownerSessionId: string) =>
      (await request<{ batches: PeerBatchView[] }>(`/api/peer/batches?ownerSessionId=${enc(ownerSessionId)}`)).batches,
    act: (batchId: string, taskId: string, action: PeerAction, note?: string) =>
      request<unknown>(`/api/peer/batches/${enc(batchId)}/tasks/${enc(taskId)}/${action}`, {
        method: "POST",
        body: JSON.stringify(note ? { note } : {}),
      }),
    /** 关掉这一批：记忆落在服务端（批次文件），不只在这个浏览器里。 */
    dismiss: (batchId: string) =>
      request<PeerBatchView>(`/api/peer/batches/${enc(batchId)}/dismiss`, { method: "POST" }),
  },
  channels: {
    list: () => list<Channel>("/api/channels"),
    create: (input: ChannelInput) => request<Channel>("/api/channels", { method: "POST", body: JSON.stringify(input) }),
    update: (id: string, patch: ChannelInput) => request<Channel>(`/api/channels/${enc(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    remove: (id: string) => request<{ deleted: string }>(`/api/channels/${enc(id)}`, { method: "DELETE" }),
    start: (id: string) => request<Channel>(`/api/channels/${enc(id)}/start`, { method: "POST" }),
    stop: (id: string) => request<Channel>(`/api/channels/${enc(id)}/stop`, { method: "POST" }),
    conversations: (id: string) => request<Record<string, string>>(`/api/channels/${enc(id)}/conversations`),
    forget: (id: string, key?: string) => request<{ conversations: Record<string, string> }>(`/api/channels/${enc(id)}/conversations${key ? `?key=${enc(key)}` : ""}`, { method: "DELETE" }),
    // 扫码绑定：start 拿二维码（kind 决定扫哪家），poll 看进度，取消就 cancel。密钥不经过这两个接口。
    qrStart: (kind?: ChannelKind) => request<QrSession>("/api/channels/qr", { method: "POST", body: JSON.stringify({ kind }) }),
    qrStatus: (id: string) => request<QrSession>(`/api/channels/qr/${enc(id)}`),
    qrCancel: (id: string) => request<{ cancelled: string }>(`/api/channels/qr/${enc(id)}`, { method: "DELETE" }),
  },
  /**
   * 智能体市场。**所有请求都经服务端代理**：浏览器不直连市场（那里没有 CORS 头，
   * 也拿不到用户配置的出站代理）；安装也在服务端完成（浏览器 8s 超时扛不住下包）。
   */
  market: {
    config: () => request<MarketConfig>("/api/market/config"),
    setEnabled: (enabled: boolean) => request<MarketConfig>("/api/market/config", { method: "PUT", body: JSON.stringify({ enabled }) }),
    /** 列表。`category`/`tag` 是筛选条件，与 `q`/`sort`/`cursor` 可叠加（服务端各自 AND）。 */
    list: (options: { q?: string; sort?: "new" | "hot"; cursor?: string; category?: string; tag?: string } = {}) => {
      const query = new URLSearchParams();
      if (options.q) query.set("q", options.q);
      if (options.sort) query.set("sort", options.sort);
      if (options.cursor) query.set("cursor", options.cursor);
      if (options.category) query.set("category", options.category);
      if (options.tag) query.set("tag", options.tag);
      const suffix = query.toString();
      // `stale: true` = 连不上市场，这是上次的快照（服务端回落）。界面要如实说出来，
      // 否则「60 条变成 0 条」与「缓存不是最新的」两件事都会被当成市场的真实状态。
      return request<{ items: MarketItem[]; nextCursor: string | null; stale?: boolean; fetchedAt?: string }>(`/api/market/agents${suffix ? `?${suffix}` : ""}`, undefined, SLOW_REQUEST_TIMEOUT_MS);
    },
    /** 分类导航（key + 中文名 + 该类商品数）。失败时页面照样能用，只是不显示导航。 */
    categories: () => request<{ items: MarketCategory[]; uncategorized: number }>("/api/market/categories"),
    /** 登录态：服务端会顺路问一次上游，token 被吊销时这里就回到未登录（01#2）。 */
    account: () => request<MarketAccount>("/api/market/account"),
    /** 只要一个验证码：账号验证只有邮箱这一条路，没有密码、没有第三方登录。 */
    requestCode: (email: string) =>
      request<{ sent: boolean; expiresInSeconds: number; resendAfterSeconds: number }>("/api/market/account/request-code", {
        method: "POST",
        body: JSON.stringify({ email }),
      }),
    verifyCode: (email: string, code: string) =>
      request<MarketAccount & { signedIn: true }>("/api/market/account/verify-code", {
        method: "POST",
        body: JSON.stringify({ email, code }),
      }),
    logout: () => request<{ signedIn: false }>("/api/market/account/logout", { method: "POST" }),
    /** 本机装了什么、有没有新版（04#1）：不必靠翻列表自己记。 */
    installed: () => request<{ items: MarketInstalledRow[]; total: number; updatable: number }>("/api/market/installed"),
    /** 放弃那次撞名安装：包里下到一半的那份立刻删掉，不养着占盘（03#1）。 */
    cancelPending: (pending: string) => request<{ cancelled: boolean }>(`/api/market/pending/${enc(pending)}`, { method: "DELETE" }),
    detail: (slug: string) => request<MarketDetail>(`/api/market/agents/${enc(slug)}`, undefined, SLOW_REQUEST_TIMEOUT_MS),
    /*
     * 这些账号请求**不受市场开关影响**：作者要上架、要退出，不该因为关掉了市场页就做不了。
     * 首次登录即注册（上游语义），所以 verifyCode 成功就等于「注册 + 登录」都完成了。
     */
    /** 作者：我的商品、上架、发新版本、提交、下架、收益口径。全部要登录。 */
    author: {
      agents: () =>
        request<{ items: MarketAuthorAgent[]; nextCursor: string | null }>("/api/market/author/agents", undefined, SLOW_REQUEST_TIMEOUT_MS),
      publish: (input: MarketPublishInput) =>
        request<MarketPublishResult>("/api/market/author/agents", { method: "POST", body: JSON.stringify(input) }, PUBLISH_TIMEOUT_MS),
      newVersion: (slug: string, input: { agent: string; version: string; changelog: string }) =>
        request<{ version: { version: string; status: string; createdAt: string }; upload: { sha256: string; size: number }; warnings: string[] }>(
          `/api/market/author/agents/${enc(slug)}/versions`,
          { method: "POST", body: JSON.stringify(input) },
          PUBLISH_TIMEOUT_MS,
        ),
      submit: (slug: string) =>
        request<{ slug: string; status: string }>(`/api/market/author/agents/${enc(slug)}/submit`, { method: "POST" }),
      unpublish: (slug: string) =>
        request<{ slug: string; status: string }>(`/api/market/author/agents/${enc(slug)}/unpublish`, { method: "POST" }),
    },
    /**
     * 安装。**不自动重试**：重试会撞上服务端的「正在安装」（409 busy），把一次成功报成失败；
     * 超时给 10 分钟，下大包时服务端还在写盘。
     *
     * `pending` 是撞名后服务端回给界面的一次性句柄：带上它重放，包不再下载第二遍。
     */
    install: async (slug: string, onConflict?: "replace" | "rename" | "abort" | "merge", pending?: string, confirmScripts?: boolean): Promise<MarketInstallResult> => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (unlockTokens.size) headers["x-agent-token"] = [...unlockTokens.values()].join(",");
      const response = await fetchOnce(
        `/api/market/agents/${enc(slug)}/install`,
        {
          method: "POST",
          headers,
          // `confirmScripts` 只在用户点过「会在你机器上跑这些脚本，继续」后为 true（03#3）。
          body: JSON.stringify({
            ...(onConflict ? { onConflict } : {}),
            ...(pending ? { pending } : {}),
            ...(confirmScripts ? { confirmScripts: true } : {}),
          }),
        },
        INSTALL_TIMEOUT_MS,
      );
      markOnline();
      const envelope = await readEnvelope(response);
      if (!response.ok) {
        const detail = detailOf(envelope);
        throw new ApiError(detail?.error ?? `Request failed: ${response.status}`, response.status, detail?.code, detail?.agent, detailsOf(envelope));
      }
      if (!envelope) throw new ApiError(translate(currentLocale(), "api.invalidResponse", { status: response.status }), response.status);
      return envelope.data as MarketInstallResult;
    },
  },
  workflows: {
    runs: (agent: string) => list<WorkflowRun>(`/api/workflows/runs?agent=${enc(agent)}`),
    approve: (sessionId: string, decision: { unitId: string; decision: "approve" | "reject"; reason?: string; paths?: string[] }) =>
      request<WorkflowRun>(`/api/workflows/runs/${enc(sessionId)}/approve`, { method: "POST", body: JSON.stringify(decision) }),
  },
};

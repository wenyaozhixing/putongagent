import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { AgentPasswordStore } from "../engine/agent/passwords.js";
import type { AgentUiStore } from "../engine/agent/ui-store.js";
import type { RuntimeProfile, RuntimeRegistry } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";
import type { ModelConnectionStore } from "../engine/model-connections/store.js";
import type { NetworkStore } from "../engine/network/store.js";
import type { MarketClient } from "../engine/market/client.js";
import type { MarketAccount } from "../engine/market/auth.js";
import type { MarketStore } from "../engine/market/store.js";
import type { PlatformDefaults, PlatformDefaultsStore } from "../engine/defaults/store.js";
import type { GlobalSettingsStore } from "../engine/settings/global.js";
import type { AgentSettingsService } from "../engine/settings/service.js";
import type { AppearanceStore } from "../engine/appearance/store.js";
import type { RuntimeCommandStore } from "../engine/runtime/commands.js";
import type { LegalAcceptanceStore } from "../engine/legal/store.js";
import type { Scheduler } from "../engine/schedule/scheduler.js";
import type { ScheduleStateStore, ScheduleStore } from "../engine/schedule/types.js";
import type { JobWaiter } from "../engine/job/waiter.js";
import type { PeerService } from "../engine/peer/service.js";
import type { JobStateStore, JobStore } from "../engine/job/types.js";
import type { ChannelManager } from "../engine/channel/manager.js";
import type { QrBindService } from "../engine/channel/types.js";
import type { ChannelStore } from "../engine/channel/types.js";
import type { WorkflowRunService } from "./workflow/service.js";
import type { AgentLockManager } from "./agent-lock.js";
import type { RestartController } from "./restart.js";
import type { DesktopUpdater } from "./desktop-update.js";

export interface ApiDependencies {
  agents: AgentRepository;
  runtimes: RuntimeRegistry;
  runtimeProfile: RuntimeProfile;
  sessions: SessionService;
  modelConnections: ModelConnectionStore;
  /** 出站网络设置（代理）存储；给了才注册 `/api/network`，缺省则网络接口不存在。 */
  network?: NetworkStore;
  /** 全平台默认运行时/模型（`runtime/defaults.json`）；给了才注册 `/api/defaults`。 */
  defaults?: PlatformDefaultsStore;
  /** 启动期 profile 里那组默认值：设置页据此区分"改过"与"还跟着启动配置"。 */
  startupDefaults?: PlatformDefaults;
  /**
   * 智能体设置的解析器（`engine/settings/service.ts`）：设置页、概览页的记忆用量、
   * 每轮注入的预算都走它。与 {@link globalSettings} **成对**给出才注册 `/api/settings*`。
   */
  settings?: AgentSettingsService;
  /** 全平台设置（`runtime/settings.json`，目前是记忆上限）。 */
  globalSettings?: GlobalSettingsStore;
  /** 全平台皮肤（`runtime/appearance.json`）；给了才注册 `/api/appearance`。 */
  appearance?: AppearanceStore;
  /** 运行时二进制路径设置（`runtime/runtime-commands.json`）；给了才注册 `/api/runtime-commands`。 */
  runtimeCommands?: RuntimeCommandStore;
  /** 条款接受记录（`<dataRoot>/legal-acceptance.json`）；给了才注册 `/api/legal/acceptance`。 */
  legalAcceptance?: LegalAcceptanceStore;
  scheduler: Scheduler;
  scheduleStore: ScheduleStore;
  scheduleState: ScheduleStateStore;
  /**
   * 后台任务（「等条件满足 → 叫醒会话」）。三件成对给出才注册 `/api/jobs` 与
   * `POST /api/sessions/:id/system-turn`；缺省则这些接口不存在（测试不必构造它们）。
   */
  jobWaiter?: JobWaiter;
  jobStore?: JobStore;
  jobState?: JobStateStore;
  /**
   * 派活批次（「一个入口 Agent 把活分给多个子 Agent」）。与三件套分开给：
   * 它复用 job 做执行载体，但自己的判定与存储都在 `engine/peer/`，没给它就只有 `/api/jobs`。
   */
  peer?: PeerService;
  /**
   * 工作流运行注册表。给了则复用（渠道层要把 QQ 里的一句话交给同一个 Gate 判定），
   * 缺省则本 server 自己造一个——测试不必构造它。
   */
  workflowRuns?: WorkflowRunService;
  /**
   * 平台数据根（`runtime/`）。工作流的批准签名密钥存在这里，所以它**不能在 Agent 写得到的目录里**。
   * 缺省时用进程内密钥：单测与临时引擎够用，跨重启就验不过（宁可重批，也不要能自签）。
   */
  runtimeRoot?: string;
  /** 渠道管理器与定义存储；成对给出才注册 `/api/channels`，缺省则渠道接口不存在。 */
  channelManager?: ChannelManager;
  channelStore?: ChannelStore;
  /** 扫码绑定会话表。缺省时由渠道路由自己造一个（生产路径与测试都走得通）。 */
  channelQr?: QrBindService;
  /** 编译好的前端目录（ui/dist）。给了就在同端口提供静态服务；缺省则不提供。 */
  uiDir?: string;
  /** 监听端口，供 /api/health 回传。函数形式用于 `API_PORT=0`（实际端口要 listen 后才知道）。 */
  port?: number | (() => number);
  /** 允许跨源的来源白名单；缺省按 UI_PORT 推出 Vite dev 的两个来源。 */
  corsOrigins?: string[];
  /**
   * 平台只读信息，供「设置」页展示（版本与用户资产所在的目录）。
   * 这些路径来自启动期（`PROTO_AGENT_HOME` / 平台数据目录），运行期改不了，所以只读。
   * 缺省则 `/api/platform` 里对应字段为 null——测试不必构造它。
   */
  platformInfo?: { version: string; repoRoot: string; dataRoot: string; agentsRoot: string; runtimeRoot: string; /** UI 构建指纹；缺省时接口回 null（测试与无 UI 构建的场景）。 */ buildId?: string | null; /** 机器上 git 能不能用；false 时界面挂降级提示条。 */ gitAvailable?: boolean };
  /**
   * 这一份后端是被**精简版启动器**拉起来的（`PROTO_AGENT_LAUNCHER=1`，见 `common/desktop/lite/launcher.js`）。
   * 它决定了要不要注册 `POST /api/desktop/quit`：启动器会看 `<dataRoot>/quit.requested` 那张纸条。
   * 源码检出 / 浏览器里没有启动器可叫，注册了就是给界面一个按下去没反应的按钮。
   */
  launcher?: boolean;
  /** 每 Agent 密码（平台所有）。给了才启用「Agent 锁」；缺省则所有 Agent 直通。 */
  agentPasswords?: AgentPasswordStore;
  /** 展示层元数据（分组/展示名/背景图，平台所有）。给了才注册 `/api/agent-ui`。 */
  agentUi?: AgentUiStore;
  /** 解锁令牌注册表；与 `agentPasswords` 成对给出。 */
  agentLocks?: AgentLockManager;
  /** 重启协调器；给了才注册 `POST /api/sessions/:id/restart`，缺省则重启接口不存在。 */
  restart?: RestartController;
  /**
   * 桌面安装版的自升级；给了才注册 `/api/desktop/update*`，缺省则接口不存在。
   * 只有安装态桌面壳会传（源码检出 / Linux 上没有"安装目录"可换）。
   */
  desktopUpdate?: DesktopUpdater;
  /** 市场（`engine/market/`）：客户端与本地派生数据成对给出才注册 `/api/market/*`。 */
  market?: MarketClient;
  marketStore?: MarketStore;
  /** 市场账号（登录态 + 作者接口）；给了才注册 `/api/market/account*` 与作者路由。 */
  marketAccount?: MarketAccount;
  /**
   * 市场支付层（订单 / 已购 / 作者销量）。剥掉付费即不传：`/api/market/orders|capabilities|entitlements`
   * 与作者销量接口整组消失，安装里的付费门一律按「没买」算。
   */
  /**
   * 把附件交给系统默认程序打开（`POST /api/sessions/:id/attachments/:file/open`）。
   * 缺省用真实的 spawn；测试注入假实现，就不必真去弹桌面程序。
   */
  openExternal?: (target: string) => Promise<{ opened: boolean; reason?: string }>;
}

/**
 * 路由错误。`code` 给界面分支用（`market_conflict` / `AGENT_LOCKED` / …），`extra` 是随错误一起
 * 回给调用方的结构化数据（例如市场冲突里撞到的是哪个本机 Agent）。两者都可省。
 */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly extra?: Record<string, unknown>) {
    super(message);
  }
}

/** Below this size, compressing costs more CPU than the bytes it saves. */
const GZIP_MIN_BYTES = 1024;

/** Whether the client's `Accept-Encoding` allows gzip. An explicit `q=0` counts as refusal. */
function acceptsGzip(header?: string): boolean {
  if (!header) return false;
  for (const part of header.split(",")) {
    const [token, ...params] = part.trim().split(";").map((value) => value.trim());
    if (!token || (token.toLowerCase() !== "gzip" && token !== "*")) continue;
    const q = params.find((param) => param.toLowerCase().startsWith("q="));
    return q ? Number(q.slice(2)) > 0 : true;
  }
  return false;
}

/**
 * JSON envelope writer. Compression is driven by the client's own `Accept-Encoding`: sending a gzip
 * body nobody asked for would be opaque to that client. Small bodies skip it (not worth the CPU).
 */
export function send(response: ServerResponse, status: number, data: unknown, acceptEncoding?: string): void {
  const body = Buffer.from(JSON.stringify({ data }), "utf8");
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  if (body.length >= GZIP_MIN_BYTES && acceptsGzip(acceptEncoding)) {
    const compressed = gzipSync(body);
    response.setHeader("content-encoding", "gzip");
    response.setHeader("content-length", compressed.length);
    response.end(compressed);
    return;
  }
  response.end(body);
}

/** 允许跨源的来源：显式 `API_CORS_ORIGINS`，否则只放开发期的 Vite（127.0.0.1 / localhost : UI_PORT）。 */
export function corsOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.API_CORS_ORIGINS?.trim();
  if (raw) return raw.split(",").map((value) => value.trim()).filter(Boolean);
  const uiPort = env.UI_PORT?.trim() || "8092";
  return [`http://127.0.0.1:${uiPort}`, `http://localhost:${uiPort}`];
}

/** 只对白名单里的 Origin 回跨源头——不再回 `*`。同源的生产形态本就不需要这个头。 */
export function applyCors(request: IncomingMessage, response: ServerResponse, allowed: string[]): void {
  const origin = request.headers.origin;
  if (!origin || !allowed.includes(origin)) return;
  response.setHeader("access-control-allow-origin", origin);
  response.setHeader("vary", "origin");
  response.setHeader("access-control-allow-methods", "GET,POST,DELETE,PATCH,OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type");
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

const hostName = (value: string): string => value.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();

/**
 * `Host` 必须是本机回环。
 *
 * 只把服务绑在 `127.0.0.1` 拦不住 DNS rebinding：攻击者用自己的域名解析到 127.0.0.1，浏览器就会把
 * 请求发到本机，而 `Host` 头写的是他的域名。校验 Host 是唯一能认出这种情况的地方。
 */
export function isTrustedHost(host: string | undefined): boolean {
  return !!host && LOOPBACK.has(hostName(host));
}

/**
 * `Origin` 必须是本机回环（任意端口）或显式白名单（开发期的 Vite）。
 *
 * 这是 CSRF 的防线，**必须有**：本机 API 面对的是"用户浏览器里的任意网页"，而 CORS 只挡跨源
 * **读**响应、不挡**写**请求——只靠不加 ACAO 头，恶意页面照样能驱动 Agent 建调度、发消息。
 * 没有 Origin 的请求（同源 GET、curl、测试）放行。
 */
export function isTrustedOrigin(origin: string | undefined, allowed: string[]): boolean {
  if (!origin) return true;
  if (allowed.includes(origin)) return true;
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && LOOPBACK.has(url.hostname.replace(/^\[|\]$/g, "").toLowerCase());
  } catch {
    return false;
  }
}

/** 单请求体上限。本机 API 不需要更大，超了直接 413，免得一个本机进程把内存撑爆。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Parsed JSON bodies, cached per request.
 *
 * The lock guard may need the body (an Agent name can travel in it) and it runs **before** the
 * route handler — a stream cannot be read twice, so whoever reads first leaves the value here and
 * the other `readJson` call is satisfied from the cache.
 */
const JSON_BODIES = new WeakMap<IncomingMessage, Record<string, unknown>>();

export async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const cached = JSON_BODIES.get(request);
  if (cached) return cached;
  const parsed = await parseJsonBody(request);
  JSON_BODIES.set(request, parsed);
  return parsed;
}

async function parseJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, `request body exceeds ${MAX_BODY_BYTES} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  // 带 body 的请求必须是 JSON。`text/plain` 属于"简单请求"，浏览器不会预检，任意网页因此能跨站
  // 把 JSON 送进本机 API；要求 JSON 就恢复了预检，恶意页面在预检那一步就被挡住。
  const type = String(request.headers["content-type"] ?? "").toLowerCase();
  if (!type.startsWith("application/json")) throw new ApiError(415, "content-type must be application/json");
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object") throw new Error("JSON body must be an object");
  return value as Record<string, unknown>;
}

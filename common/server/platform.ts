import { existsSync } from "node:fs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRepository } from "../engine/agent/repository.js";
import { AgentPasswordStore } from "../engine/agent/passwords.js";
import { AgentUiStore } from "../engine/agent/ui-store.js";
import { AgentLockManager } from "./agent-lock.js";
import { ModelConnectionStore } from "../engine/model-connections/store.js";
import { NetworkStore } from "../engine/network/store.js";
import { applyPlatformDefaults, PlatformDefaultsStore, type PlatformDefaults } from "../engine/defaults/store.js";
import { GlobalSettingsStore } from "../engine/settings/global.js";
import { AgentSettingsService } from "../engine/settings/service.js";
import { AppearanceStore } from "../engine/appearance/store.js";
import { RuntimeCommandStore } from "../engine/runtime/commands.js";
import { LegalAcceptanceStore } from "../engine/legal/store.js";
import { createRuntimeRegistry, loadProvidersFromEnv, loadProvidersFromFile, loadRuntimeProfile, type RuntimeProfile, type RuntimeRegistry } from "../engine/runtime/index.js";
import { FileSessionStore } from "../engine/session/store.js";
import { SessionService } from "../engine/session/service.js";
import { notifyJobsChanged } from "./job-events.js";
import { FileScheduleStateStore, FileScheduleStore, Scheduler } from "../engine/schedule/index.js";
import type { ScheduleStateStore, ScheduleStore } from "../engine/schedule/types.js";
import { FileJobStateStore, FileJobStore, JobWaiter } from "../engine/job/index.js";
import type { JobStateStore, JobStore } from "../engine/job/types.js";
import { ChannelManager, FileChannelSessionStore, FileChannelStateStore, FileChannelStore } from "../engine/channel/index.js";
import { FilePeerStore } from "../engine/peer/store.js";
import { PeerService } from "../engine/peer/service.js";
import type { ChannelSessionStore, ChannelStateStore, ChannelStore } from "../engine/channel/types.js";
import { resolveDataLayout, type DataLayout } from "./data-home.js";
import { storeDownloadedFile } from "./attachments.js";
import { MarketAccount } from "../engine/market/auth.js";
import { MarketClient } from "../engine/market/client.js";
import { MarketStore } from "../engine/market/store.js";
import { platform as platformLayer } from "../../platforms/index.js";

/**
 * Dependency wiring shared by every platform entry point (the API server and the workflow CLI),
 * so a run started from either path uses the same Agents, Runtimes and Sessions.
 */
export interface Platform {
  repoRoot: string;
  /** 用户级数据根（agents / runtime / meta-agent 挂它下面）。 */
  dataRoot: string;
  dataLayout: DataLayout;
  agentsRoot: string;
  runtimeRoot: string;
  runtimeProfile: RuntimeProfile;
  runtimes: RuntimeRegistry;
  agents: AgentRepository;
  /** 每 Agent 密码存储（平台所有，位于 agentsRoot/.platform/）。 */
  agentPasswords: AgentPasswordStore;
  /** 展示层元数据（分组/展示名/背景图，平台所有，位于 runtimeRoot/agent-ui.json）。 */
  agentUi: AgentUiStore;
  /** 解锁令牌注册表（进程内存；重启即失效）。 */
  agentLocks: AgentLockManager;
  modelConnections: ModelConnectionStore;
  /** 出站网络设置（代理），全平台共享、运行期可改。 */
  network: NetworkStore;
  /** 智能体市场客户端（浏览器永不直连上游，全部经这里）。 */
  market: MarketClient;
  /** 市场本地派生数据：`runtime/market/`（列表快照、安装记录、下载临时目录）。 */
  marketStore: MarketStore;
  /** 市场账号：登录态存 `runtime/market/session.json`（0600），作者接口用它带 token。 */
  marketAccount: MarketAccount;
  /** 全平台默认运行时/模型，运行期可改（「全部 → 设置」）。 */
  defaults: PlatformDefaultsStore;
  /** 启动期 profile 里的默认值，只读；用来区分"用户改过默认"与"还跟着启动配置"。 */
  startupDefaults: PlatformDefaults;
  /** 智能体设置解析器（三层：智能体 > 全平台 > 内置）；设置页与每轮注入共用。 */
  settings: AgentSettingsService;
  /** 全平台设置（`runtime/settings.json`，目前只有记忆上限）。 */
  globalSettings: GlobalSettingsStore;
  /** 全平台皮肤（`runtime/appearance.json`），运行期可改。 */
  appearance: AppearanceStore;
  /** 运行时二进制路径设置（`runtime/runtime-commands.json`）；**下一次启动生效**。 */
  runtimeCommands: RuntimeCommandStore;
  /** 「同意过哪一版条款」（`<dataRoot>/legal-acceptance.json`）；跟着数据目录走，换端口/换浏览器不丢。 */
  legalAcceptance: LegalAcceptanceStore;
  sessions: SessionService;
  scheduleStore: ScheduleStore;
  scheduleState: ScheduleStateStore;
  scheduler: Scheduler;
  /** 后台任务：定义 `runtime/jobs.json`、状态 `runtime/job-state.json`、等待器负责到点唤醒会话。 */
  jobStore: JobStore;
  jobState: JobStateStore;
  jobWaiter: JobWaiter;
  /** 派活批次（`engine/peer`）：一个入口 Agent 把活分给多个子 Agent。 */
  peer: PeerService;
  channelStore: ChannelStore;
  channelSessionStore: ChannelSessionStore;
  channelStateStore: ChannelStateStore;
  channelManager: ChannelManager;
  port: number;
}

export function createPlatform(env: NodeJS.ProcessEnv = process.env): Platform {
  const repoRoot = resolveRepoRoot(fileURLToPath(import.meta.url));
  const dataLayout = resolveDataLayout(env, repoRoot);
  const agentsRoot = dataLayout.agentsRoot;
  const runtimeRoot = dataLayout.runtimeRoot;
  const modelConnectionRoot = env.MODEL_CONNECTION_ROOT ?? runtimeRoot;
  const port = Number(env.API_PORT ?? 8091);
  // 用户自定义运行时（`runtime/providers.json` 或环境变量 `RUNTIME_CUSTOM_PROVIDERS`）必须在装配
  // profile **之前**注册：`loadRuntimeProfile` 只读一次自定义 provider 表，晚一步注册等于没注册——
  // 那正是它以前的状态（文档里写着流程，实际没人调用）。坏配置只影响它自己，不拖垮启动。
  loadProvidersFromEnv();
  loadProvidersFromFile(path.join(runtimeRoot, "providers.json"));
  const baseProfile = injectAgentShell(loadRuntimeProfile(env), repoRoot);
  // 不碰 `DSH_HOME`：`dsh` 运行时 spawn 的是**用户自己装的那个 dsh**，就用它自己的 home
  // （用户的 `~/.dsh`，或用户自己设的 `DSH_HOME`）——平台不往那里面写东西，也不替它指定目录。
  // 以前这里把它指到 `<dataRoot>/dsh`：那是「平台自带 dsh + 往里面装扩展 profile」时代的做法，
  // 隔离的代价是用户自己的 dsh 凭证 / 插件（`.credentials.yaml`、`llm-deepseek/` 等）全看不见。
  const profile: RuntimeProfile = baseProfile;
  // The injected shell environment (bundled node on PATH, $ROOT) must also live in **this** process's
  // env: `pi-sdk` runs in-process, so unlike the CLI adapters it cannot hand `environment` to a child.
  // pi's bash tool reads `process.env` (pi's getShellEnv), so without this the bundled node is invisible
  // to the Agent's shell — on Windows (no system node) `node ...` then fails outright.
  for (const [key, value] of Object.entries(profile.environment ?? {})) if (value !== undefined) process.env[key] = value;
  const runtimeCommands = new RuntimeCommandStore(runtimeRoot);
  const legalAcceptance = new LegalAcceptanceStore(dataLayout.dataRoot);
  const runtimes = createRuntimeRegistry(profile, runtimeRoot, runtimeCommands.read());
  // 用户改过的全局默认（runtime/defaults.json）在**构造任何消费者之前**写回 profile：Session 路由、
  // Scheduler、ChannelManager、Workflow runner 都持有这个对象，改它一次就全局生效（见 defaults/store.ts）。
  const startupDefaults: PlatformDefaults = { runtime: profile.provider, ...(profile.model ? { model: profile.model } : {}) };
  const defaults = new PlatformDefaultsStore(runtimeRoot);
  console.log(`[defaults] platform default runtime: ${applyPlatformDefaults(profile, runtimes, defaults.read())}`);
  const agents = new AgentRepository(agentsRoot);
  // 密码是平台所有：放在 agentsRoot 下的点目录，Agent 工作区看不到、fork 不继承、自进化改不到。
  const agentPasswords = new AgentPasswordStore(env.AGENT_PASSWORD_FILE ?? path.join(agentsRoot, ".platform", "passwords.json"));
  const agentLocks = new AgentLockManager();
  const agentUi = new AgentUiStore(runtimeRoot);
  // 生产路径**唯一**的构造点：把平台的凭据保护器传进去（Windows 走 DPAPI，POSIX 现状是没有）。
  const modelConnections = new ModelConnectionStore(modelConnectionRoot, platformLayer.secretProtector);
  const network = new NetworkStore(runtimeRoot);
  // 智能体市场：一个客户端实例（出站走全局 dispatcher，代理设置自动生效）+ 一份派生数据。
  const market = new MarketClient({
    baseUrl: process.env.MARKET_BASE_URL?.trim() || undefined,
    version: repoVersion(repoRoot),
    platform: platformLayer.id,
  });
  const marketStore = new MarketStore(runtimeRoot);
  const marketAccount = new MarketAccount(market, runtimeRoot, { clientName: repoVersion(repoRoot) });
  const appearance = new AppearanceStore(runtimeRoot);
  // 智能体设置（`common/engine/settings/`）：三层解析（会话 > 智能体 > 全平台 > 内置）。
  // 全平台层**复用** `defaults.json` + 已经套好默认值的 `profile` —— 不另建一份"全局默认运行时"，
  // 否则"设置页显示 pi-sdk、新会话却起在 dsh"这种分歧迟早出现。记忆上限是新增的一份小文件
  // （`runtime/settings.json`）：它不属于"默认运行配置"，塞进 defaults 会误导下一个读它的人。
  const globalSettings = new GlobalSettingsStore(runtimeRoot);
  const settings = new AgentSettingsService({
    global: globalSettings,
    globalRuntime: () => ({ provider: profile.provider, ...(profile.model ? { model: profile.model } : {}) }),
  });
  // 记忆上限交给 SessionService：**每个回合**重新解析，改完设置下一轮就生效，不必重启。
  const sessions = new SessionService({ store: new FileSessionStore(agents), runtimes, modelConnections, fallbackRuntime: () => profile.provider, fallbackModel: () => profile.model, agentRevision: (name) => agents.currentRevision(name).catch(() => undefined), settings });
  const scheduleStore = new FileScheduleStore(runtimeRoot);
  const scheduleState = new FileScheduleStateStore(runtimeRoot);
  const scheduler = new Scheduler({ store: scheduleStore, state: scheduleState, sessions, agents, runtimes, runtimeProfile: profile });
  // 后台任务（Job）：Scheduler 管「何时开始」，Job 管「何时结束、结束叫谁」。
  // 与 Scheduler 同一骨架：定义/状态分家 + reconcile 对账；但字典里没有 cron。
  const jobStore = new FileJobStore(runtimeRoot);
  const jobState = new FileJobStateStore(runtimeRoot);
  // onChange：状态一变就广播给 SSE，界面不必等下一次轮询才看见「后台 N 条」。
  // 保留期：默认 7 天。`PROTO_AGENT_JOB_RETENTION_DAYS=0` 关掉自动清理（运维怀疑误删时用）。
  const retentionDays = Number((env.PROTO_AGENT_JOB_RETENTION_DAYS ?? "").trim() || "7");
  const jobWaiter = new JobWaiter({
    store: jobStore,
    state: jobState,
    sessions,
    jobsDir: path.join(runtimeRoot, "jobs"),
    retentionMs: (Number.isFinite(retentionDays) ? Math.max(0, retentionDays) : 7) * 24 * 60 * 60 * 1000,
    onChange: notifyJobsChanged,
  });
  // 派活批次：复用 job 做执行载体（`silent` 任务），自己的批次/任务/产物落 runtime/peer-batches/。
  // dispatch.mjs 随平台仓库走：派活只经它（它管轮询、超时与中止），平台不自己发消息。
  const peer = new PeerService({
    store: new FilePeerStore(runtimeRoot),
    runtimeRoot,
    agents,
    sessions,
    runtimes,
    runtimeProfile: profile,
    jobStore,
    jobState,
    jobWaiter,
    dispatchPath: env.PEER_DISPATCH_SCRIPT ?? path.join(repoRoot, "meta-agent", "skills", "dispatch-agent", "scripts", "dispatch.mjs"),
  });
  // 渠道：定义存 runtime/channels.json，会话映射存 runtime/channel-sessions.json，适配器状态存 runtime/channel-state.json。
  // 凭据走平台保护器（Windows=DPAPI；POSIX 现状无保护器，与模型连接同一口径）。
  const channelStore = new FileChannelStore(runtimeRoot, platformLayer.secretProtector);
  const channelSessionStore = new FileChannelSessionStore(runtimeRoot);
  const channelStateStore = new FileChannelStateStore(runtimeRoot);
  const channelManager = new ChannelManager({
    store: channelStore,
    sessionStore: channelSessionStore,
    stateStore: channelStateStore,
    sessions,
    agents,
    runtimes,
    runtimeProfile: profile,
    // 渠道收到的文件与网页上传走同一套落盘 + 文本抽取，模型看到的东西不能因为入口不同而不同。
    storeInboundFile: (session, file) => storeDownloadedFile(session.agentRoot, session.id, file.name, file.data),
  });
  return { repoRoot, dataRoot: dataLayout.dataRoot, dataLayout, agentsRoot, runtimeRoot, runtimeProfile: profile, runtimes, defaults, startupDefaults, settings, globalSettings, appearance, runtimeCommands, legalAcceptance, agents, agentPasswords, agentUi, agentLocks, modelConnections, network, market, marketStore, marketAccount, sessions, scheduleStore, scheduleState, scheduler, jobStore, jobState, jobWaiter, peer, channelStore, channelSessionStore, channelStateStore, channelManager, port };
}

/**
 * Agent 的 shell 入口（16 §12.10）：把当前 node 的目录放进子进程 PATH，并把 `$ROOT` 指向 payload。
 * 自进化链路靠 `node "$ROOT/dist/common/server/cli/workflow.js"` 触发 Workflow——少一个都调不动。
 */
function injectAgentShell(profile: RuntimeProfile, root: string): RuntimeProfile {
  const base = profile.environment ?? {};
  const nodeDir = path.dirname(process.execPath);
  const pathValue = [nodeDir, base.PATH, process.env.PATH].filter((value): value is string => Boolean(value)).join(path.delimiter);
  return { ...profile, environment: { ...base, ROOT: root, PATH: pathValue } };
}

export function resolveRepoRoot(fromFile: string): string {
  let dir = path.dirname(fromFile);
  while (true) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("Could not locate repository root (package.json)");
    dir = parent;
  }
}

/** 产品版本（`package.json` 的 `version`），报给市场当 UA；读不到就给 `dev`，不影响功能。 */
function repoVersion(root: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version ? parsed.version : "dev";
  } catch {
    return "dev";
  }
}

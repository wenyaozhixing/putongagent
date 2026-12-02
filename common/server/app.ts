import { createServer } from "node:http";
import { applyCors, ApiError, corsOrigins, isTrustedHost, isTrustedOrigin, send, type ApiDependencies } from "./http.js";
import { createRouter } from "./router.js";
import { notifyJobsChanged } from "./job-events.js";
import { serveStatic } from "./static.js";
import { createAgentRoutes } from "./routes/agents.js";
import { createAgentUiRoutes } from "./routes/agent-ui.js";
import { createRuntimeRoutes } from "./routes/runtime.js";
import { createSessionRoutes } from "./routes/sessions.js";
import { createPreviewRoutes } from "./routes/previews.js";
import { createLocalFileRoutes } from "./routes/local-file.js";
import { createAssetRoutes } from "./routes/assets.js";
import { createModelConnectionRoutes } from "./routes/model-connections.js";
import { createAsrRoutes } from "./routes/asr.js";
import { createScheduleRoutes } from "./routes/schedules.js";
import { createJobRoutes } from "./routes/jobs.js";
import { createPeerRoutes } from "./routes/peer.js";
import { createChannelRoutes } from "./routes/channels.js";
import { createPlatformRoutes } from "./routes/platform.js";
import { desktopRoutesFor } from "./routes/desktop.js";
import { createA2aRoutes } from "./routes/a2a.js";
import { createFeedbackRoutes } from "./routes/feedback.js";
import { createSettingsRoutes } from "./routes/settings.js";
import { createMarketRoutes } from "./routes/market.js";
import { WorkflowRunService } from "./workflow/service.js";
import { lockedAgentForRequest } from "./agent-lock.js";
import { TimedCache } from "./runtime-cache.js";
import type { RuntimeSummary } from "./routes/runtime.js";

export function createApiServer(deps: ApiDependencies) {
  // Health checks + model discovery cost seconds of network time; cache them briefly
  // and drop the cache whenever the user's model connections change.
  const runtimeSummaryCache = new TimedCache<RuntimeSummary>(30_000);
  const allowedOrigins = deps.corsOrigins ?? corsOrigins();
  const listenPort = (): number | null => (typeof deps.port === "function" ? deps.port() : deps.port ?? null);
  // One registry per server, shared by the routes that start runs and the routes that decide them,
  // so a run shown in the UI is the same one the chat-approval route can decide. A caller (the
  // platform entry point) may pass its own so the channel layer decides the same runs.
  const workflowRuns = deps.workflowRuns ?? new WorkflowRunService(deps);
  const handler = createRouter([
    { method: "GET", path: "/api/health", handler: () => ({ ok: true, pid: process.pid, port: listenPort(), uptime: Math.round(process.uptime()), buildId: deps.platformInfo?.buildId ?? null }) },
    ...createPlatformRoutes(deps),
    // 桌面安装版的自升级：只在安装态桌面壳里存在（见 routes/desktop.ts）。
    ...desktopRoutesFor(deps),
    // A2A 出站（发现 + 调用外部 Agent）。只出不进，无入站暴露面。
    ...createA2aRoutes(deps),
    ...createModelConnectionRoutes(deps.modelConnections, () => runtimeSummaryCache.clear()),
    // 语音输入：把一段录音转成文字（端点来自「模型连接 → 工具能力 → 语音识别」，Key 不出服务端）。
    ...createAsrRoutes({ modelConnections: deps.modelConnections, sessions: deps.sessions }),
    ...createRuntimeRoutes(deps, runtimeSummaryCache),
    ...createAgentRoutes(deps),
    // 设置页：解析后的视图 + 写入口（运行时/模型转调 agents，记忆上限落 .agent/local.json）。
    ...createSettingsRoutes(deps),
    ...createAgentUiRoutes(deps),
    ...createAssetRoutes(deps, workflowRuns),
    // 应用内反馈的本地兜底（远程接收端在产品方服务器）。无数据目录时为 503。
    ...createFeedbackRoutes(deps),
    ...createSessionRoutes(deps, workflowRuns),
    // 代码块预览：把一段 HTML 变成一次真实响应，好让抽屉里的 iframe 拿到和附件预览一致的 CSP。
    ...createPreviewRoutes(),
    // 本机任意文件的预览通道（只接受回环请求）：用户说「本机上随便一个文本文件，我要预览」。
    ...createLocalFileRoutes(deps),
    ...createScheduleRoutes({ scheduler: deps.scheduler, scheduleStore: deps.scheduleStore, scheduleState: deps.scheduleState, agents: deps.agents, runtimes: deps.runtimes, agentPasswords: deps.agentPasswords, agentLocks: deps.agentLocks }),
    // 后台任务："等条件满足 → 叫醒原会话"。三件套都给了才注册（同渠道接口的写法）。
    ...(deps.jobWaiter && deps.jobStore && deps.jobState
      ? createJobRoutes({ jobWaiter: deps.jobWaiter, jobStore: deps.jobStore, jobState: deps.jobState, sessions: deps.sessions })
      : []),
    // 派活批次：一个入口 Agent 把活分给多个子 Agent，用户能看到每一步（见 engine/peer）。
    ...(deps.peer ? createPeerRoutes({ peer: deps.peer, onChange: notifyJobsChanged }) : []),
    // 渠道接口只在平台真的装了渠道子系统时存在；测试构造的 deps 没给就走不到这里。
    ...(deps.channelManager && deps.channelStore
      ? createChannelRoutes({ channelManager: deps.channelManager, channelStore: deps.channelStore, agents: deps.agents, ...(deps.channelQr ? { qrLogin: deps.channelQr } : {}) })
      : []),
    // 智能体市场：只读代理 + 安装编排。客户端与本地 store 成对给了才注册（同渠道写法）。
    ...(deps.market && deps.marketStore
      ? createMarketRoutes({
          market: deps.market,
          marketStore: deps.marketStore,
          ...(deps.marketAccount ? { marketAccount: deps.marketAccount } : {}),
          agents: deps.agents,
          modelConnections: deps.modelConnections,
          ...(deps.globalSettings ? { globalSettings: deps.globalSettings } : {}),
          ...(deps.runtimeRoot ? { runtimeRoot: deps.runtimeRoot } : {}),
        })
      : []),
  ]);
  // 同源：/api/* 与静态资源走同一端口。静态层先试（它对 /api/ 一律放行），未命中再交 router。
  return createServer((request, response) => {
    // 本地服务也要认来源。绑 127.0.0.1 只挡住了别人连进来，挡不住"用户浏览器里的任意网页"：
    // Host 校验防 DNS rebinding，Origin 校验防跨站写（CORS 只挡读、不挡写）。
    if (!isTrustedHost(request.headers.host)) return send(response, 403, { error: "untrusted host" }, request.headers["accept-encoding"]);
    if (!isTrustedOrigin(request.headers.origin, allowedOrigins)) return send(response, 403, { error: "untrusted origin" }, request.headers["accept-encoding"]);
    // 安全响应头：本机 UI 不需要被内嵌、不需要 referrer、也不许浏览器猜内容类型（CSP 只加在 HTML 上，见 static.ts）。
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("x-frame-options", "DENY");
    response.setHeader("referrer-policy", "no-referrer");
    applyCors(request, response, allowedOrigins);
    void (async () => {
      if (deps.uiDir && (await serveStatic(request, response, { dir: deps.uiDir }))) return;
      // 「Agent 锁」的唯一咽喉：所有 /api 下的 Agent 相关路由都经过这里。放在静态层之后、路由
      // 之前——静态资源与平台级路由（health / platform / runtime / model-connections）不受影响。
      try {
        const locked = await lockedAgentForRequest(request, new URL(request.url ?? "/", "http://localhost"), deps);
        if (locked) return send(response, 401, { error: `智能体「${locked}」已设置密码，请输入密码后再操作。`, code: "AGENT_LOCKED", agent: locked }, request.headers["accept-encoding"]);
      } catch (error) {
        return send(response, error instanceof ApiError ? error.status : 400, { error: error instanceof Error ? error.message : String(error) }, request.headers["accept-encoding"]);
      }
      await handler(request, response);
    })();
  });
}

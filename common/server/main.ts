import { mkdir, readFile, writeFile } from "node:fs/promises";
import { watchJobState } from "./job-watch.js";
import path from "node:path";
import { computeBuildId } from "./build-id.js";
import { migrateLegacySessions } from "../engine/session/store.js";
import { migrateLegacyDisplayNames } from "../engine/agent/legacy-names.js";
import { applyNetworkDefaults, applyOutboundNetwork } from "../engine/runtime/network.js";
import { installLlmCapture } from "../engine/runtime/llm-capture.js";
import { warmModelInputDiscovery } from "../engine/runtime/model-catalog.js";
import { createPlatform } from "./platform.js";
import { platformApiDeps } from "./api-deps.js";
import { createApiServer } from "./app.js";
import { notifyServerRestarting, decideWorkflowFromText } from "./routes/sessions.js";
import { RestartController, resumeRestartIntent } from "./restart.js";
import { DesktopUpdater, readBuiltinApi, readBuiltinFeed } from "./desktop-update.js";
import { WorkflowRunService } from "./workflow/service.js";
import { judgePrompt, parseJudgeAnswer } from "../engine/channel/rotation.js";
import type { ApiDependencies } from "./http.js";
import { prepareDataDir, resolveDataLayout } from "./data-home.js";
import { acquireInstanceLock, InstanceLockedError, liveInstanceElsewhere, type InstanceLock } from "./instance-lock.js";
import { prependBundledGit } from "../engine/storage/bundled-git.js";
import { logApiRequests, stampLogLines } from "./log.js";
import { notifyJobsChanged } from "./job-events.js";

async function main(): Promise<void> {
  // 启动分段计时。为什么要有它：Windows 上「平台启动要十秒」这类反馈只能靠猜——`launcher.log` 里
  // 只有时间戳，得一条一条相减，而壳（WebView2）那边根本没有日志。这里把每段记成一行汇总，
  // 出问题时看一眼就知道秒数花在哪（见 listen 回调里的 `[boot]`）。
  const bootStart = performance.now();
  let bootMark = bootStart;
  const bootStages: string[] = [];
  const mark = (label: string): void => {
    const now = performance.now();
    bootStages.push(`${label} ${Math.round(now - bootMark)}ms`);
    bootMark = now;
  };
  // 必须在任何出站请求之前：IPv4 优先 + 地址回退（每次尝试只有几百毫秒），否则 DNS 首个地址
  // 不可达（AAAA 无路由，或 Cloudflare 边缘被墙）时，模型发现与运行时请求会整体超时（见 network.ts）。
  applyNetworkDefaults();
  // 先给 stdout/stderr 装上时间戳，后面所有输出（含 adapter 与第三方库）才带得上时间。
  stampLogLines(process.stdout);
  stampLogLines(process.stderr);
  const platform = createPlatform();
  // UI 产物目录算出来就能开始算构建指纹：它要读 `dist/` + UI 产物（几百个文件、数 MB），
  // 串行摆在 listen 之前，Windows 上冷读盘就是白白往后推「窗口可用」。所以与下面所有初始化并行。
  const uiDir = process.env.UI_DIST_DIR ?? path.join(platform.repoRoot, "common", "ui", "dist");
  const buildIdPromise = computeBuildId({ repoRoot: platform.repoRoot, uiDir }).catch(() => null);
  // 包里自带 git 就先挂进 PATH（Windows 精简包装的是 MinGit）：必须早于下面那次 git 探测，
  // 也早于任何 git 子进程与 Agent 自己跑的 `git commit`。启动器也做同一件事（它得先自己预检），
  // 这里保证不经启动器启动时同样成立（`node server.mjs`、测试机、将来的其它外壳）。
  const bundledGit = prependBundledGit(platform.repoRoot);
  if (bundledGit) console.log(`[git] 使用安装包自带的 git：${bundledGit}`);
  // 出站代理 + 流式空闲超时：必须在任何 provider / 模型发现请求之前装好（见 network.ts）。
  // 代理只来自平台配置（runtime/network.json），不读 HTTPS_PROXY 等环境变量。
  console.log(`[net] outbound: ${applyOutboundNetwork(await platform.network.get())}`);
  // 诊断补丁：默认什么都不做，只有 `<runtimeRoot>/llm-capture.json` 说 enabled 才落盘。
  // 必须在任何模型请求之前装（与上面同一个理由），且挂在 fetch 层——那里才看得见 Runtime 系统提示
  // 与平台注入前缀拼完之后的完整请求体。
  installLlmCapture({ runtimeRoot: platform.runtimeRoot });
  /**
   * 一个数据根只允许一个平台进程——**必须在动任何 store 之前**拿到。
   *
   * 晚一步的代价是 2026-11-29 那次事故：第二个实例在 `recoverStaleExecutions` 里把另一个实例
   * 正在跑的回合收口成 failed，之后谁发消息都是 `Session is busy`。判据放在这里（而不是只在
   * `server.mjs` 的 pid 文件里），`node dist/common/server/main.js`、Electron 启动器、临时冒烟
   * 实例走的是同一条。锁跟着**数据根**走，换 XDG_RUNTIME_DIR 绕不过去。
   */
  await mkdir(platform.runtimeRoot, { recursive: true });
  /**
   * 兜住「锁之前就在跑」的那个实例：它手上没有锁文件，但同样会被第二个实例的启动恢复收口。
   * 按它自己写的 `runtime/listen.json` 去 `/api/health` 对一次 pid，是死的就照常启动。
   */
  const elsewhere = await liveInstanceElsewhere(platform.runtimeRoot);
  if (elsewhere) {
    console.error(`[api] 拒绝启动：这份数据根上已经有平台在跑（pid ${elsewhere.pid}，:${elsewhere.port}）。`
      + `先停掉它（node common/scripts/server.mjs stop），或给冒烟实例独立的 PROTO_AGENT_HOME。`);
    process.exit(1);
  }
  let instanceLock: InstanceLock | undefined;
  try {
    instanceLock = acquireInstanceLock({ runtimeRoot: platform.runtimeRoot, port: platform.port, repoRoot: platform.repoRoot });
  } catch (error) {
    if (!(error instanceof InstanceLockedError)) throw error;
    console.error(`[api] 拒绝启动：${error.message}`);
    console.error(`[api] 这份数据根已经被别的实例在用；要另起一个做冒烟测试，请给它独立的 PROTO_AGENT_HOME。`);
    process.exit(1);
  }
  const releaseInstanceLock = (): void => { try { instanceLock?.release(); } catch { /* 释放失败不该掩盖真正的退出原因 */ } };
  process.on("exit", releaseInstanceLock);
  // 先把数据目录准备好（meta-agent 种子 + 数据根仓库），再动任何 store。
  // 返回值带着"这台机器有没有 git"——降级启动时界面要把它说清楚（`/api/platform` 透出给 UI）。
  const prepared = await prepareDataDir(resolveDataLayout(process.env, platform.repoRoot), platform.repoRoot, (message) => console.log(message));
  mark("prepareDataDir");
  const legacyDir = path.join(platform.runtimeRoot, platform.runtimeProfile.provider, "sessions");
  const migrated = await migrateLegacySessions(legacyDir, platform.agents);
  mark("sessionMigration");
  if (migrated) console.log(`Migrated ${migrated} session(s) into their owning Agent workspaces`);
  // 老版本的显示名存在平台侧（agent-ui.json），而查重只读 manifest：不搬进资产就会留下
  // 「界面叫一个名、命名空间里查不到」的双源漏洞。搬迁幂等，失败不阻塞启动。
  try {
    const names = await migrateLegacyDisplayNames(platform.agents, platform.agentUi);
    if (names.migrated.length || names.dropped.length) console.log(`[migrate] 显示名迁移：${names.migrated.length} 条进资产，${names.dropped.length} 条丢弃`);
  } catch (error) {
    console.warn(`[warn] 显示名迁移失败（不影响启动）：${error instanceof Error ? error.message : error}`);
  }
  mark("nameMigration");
  // 启动恢复要看会话全集两次（收口未完成的回合、重建失效的 Runtime 绑定）。以前两处各扫一遍
  // 全库，冷启动 ~200ms 全花在同一批文件上；现在只扫一份快照，两次共用（中间没有写入）。
  const bootSessions = await platform.sessions.list();
  const recovered = await platform.sessions.recoverStaleExecutions(bootSessions);
  if (recovered) console.log(`Recovered ${recovered} session(s) interrupted by a server restart`);
  const rebound = await platform.sessions.recoverStaleRuntimeBindings(bootSessions);
  if (rebound) console.log(`Rebound ${rebound} session(s) pinned to a Runtime that no longer exists -> ${platform.runtimeProfile.provider}`);
  mark(`sessions(${bootSessions.length})`);
  try {
    await platform.scheduler.start();
  } catch (error) {
    // 载入绝不致命：定时任务坏掉不该拖垮平台启动（见 docs/详细设计/14 §5.6）。
    console.warn(`[warn] Scheduler 启动失败（定时任务暂不可用）：${error instanceof Error ? error.message : error}`);
  }
  console.log("Scheduler started");
  mark("scheduler");
  try {
    await platform.jobWaiter.start();
  } catch (error) {
    // 同 Scheduler：后台任务的坏数据不该拖垮平台启动。
    console.warn(`[warn] 后台任务等待器启动失败：${error instanceof Error ? error.message : error}`);
  }
  mark("jobWaiter");
  try {
    await platform.channelManager.start();
    console.log("Channels started");
  } catch (error) {
    // 与 Scheduler 同口径：渠道起不来只是"某个 IM 渠道不可用"，不该让平台整体启动失败。
    console.warn(`[warn] 渠道启动失败（对应的 IM 渠道暂不可用）：${error instanceof Error ? error.message : error}`);
  }
  mark("channels");
  // 对账轮询：schedules.json 是定义的唯一事实来源，谁写都在一个周期内生效（同上 §四）。
  const reconcileTimer = setInterval(() => {
    void platform.scheduler.reconcile().catch((error: unknown) => console.warn(`[warn] 定时任务对账失败：${error instanceof Error ? error.message : error}`));
  }, 5000);
  reconcileTimer.unref();
  // 后台任务对账：jobs.json 是定义的事实来源，谁写都在一个周期内生效；到点由这里叫醒会话。
  const jobReconcileTimer = setInterval(() => {
    void platform.jobWaiter.reconcile().catch((error: unknown) => console.warn(`[warn] 后台任务对账失败：${error instanceof Error ? error.message : error}`));
  }, 5000);
  jobReconcileTimer.unref();
  /**
   * `jobs.json` / `job-state.json` 一被改写就立刻对账 + 广播。
   *
   * 5s 定时器对「托管命令结束」够用（那时等待器自己盯着进程，事件驱动、零延迟），但对
   * **`job.js` CLI 直接写文件**这条路径就是最长 5s 的空窗：Agent 刚说完「任务在后台跑着」，
   * 界面上「后台 N 条」要等好几秒才出现，看起来像没登记上。文件监听把这段压到毫秒级；
   * 定时器留着兜底（文件被删除/监听器失效时行为不变）。
   */
  let jobsWatchTimer: NodeJS.Timeout | undefined;
  // 建立失败（inotify 上限 / 网络盘）只会让徽标慢 5 秒，绝不能拖垮启动；helper 内部已兜住。
  watchJobState(platform.runtimeRoot, () => {
    // 原子写（临时文件 + rename）会连发几个事件，合并成一次：对账本身幂等，但没必要排队跑。
    if (jobsWatchTimer) return;
    jobsWatchTimer = setTimeout(() => {
      jobsWatchTimer = undefined;
      // 先对账再喊人：界面重拉一次就该看到归位后的状态，而不是「文件刚写完、还没对账」的中间态。
      void platform.jobWaiter.reconcile()
        .catch((error: unknown) => console.warn(`[warn] 后台任务对账失败：${error instanceof Error ? error.message : error}`))
        .finally(notifyJobsChanged);
    }, 100);
    jobsWatchTimer.unref();
  });
  // 渠道对账：channels.json 是定义的唯一事实来源，手改文件也能在一个周期内生效。
  const channelReconcileTimer = setInterval(() => {
    void platform.channelManager.reconcile().catch((error: unknown) => console.warn(`[warn] 渠道对账失败：${error instanceof Error ? error.message : error}`));
  }, 5000);
  channelReconcileTimer.unref();
  // 把历史明文 Key 一次性封存掉（有保护器的平台）。老用户不去编辑连接就永远不会重写，所以这里主动做。
  if (await platform.modelConnections.sealStoredKeys().catch(() => false)) {
    console.log("Sealed plaintext model-connection API keys at rest");
  }
  mark("sealKeys");

  // 同源单端口：API 与前端静态资源一起提供。UI 未构建时静态层自动缺席，只服务 API。
  const host = process.env.API_HOST ?? "127.0.0.1";
  let actualPort = platform.port;
  // 设置页的只读信息：版本取自检出的 package.json；目录就是本次启动实际用的那几个。
  const version = await readFile(path.join(platform.repoRoot, "package.json"), "utf8")
    .then((raw) => (JSON.parse(raw) as { version?: string }).version ?? "unknown")
    .catch(() => "unknown");
  // 构建指纹：后端 `dist/` + UI 产物的内容摘要。换了任意一版构建它都会变，所以既能让界面
  // 重连后决定要不要刷新，也能让部署复核一眼看出「新代码到底生效没有」（旧实现只算 UI，
  // 后端改动部署上去指纹不变，等于没法自证）。见 `build-id.ts`。
  const buildId = await buildIdPromise;
  mark("buildId");
  // 平台的依赖装配放在一处：HTTP 层与渠道层必须看到同一批对象。尤其是 workflowRuns——
  // 渠道层要把 IM 里的一句话交给同一个 Gate 判定，否则在那个 IM 里发「批准」会无效。
  const apiDeps: ApiDependencies = {
    ...platformApiDeps(platform),
    runtimeRoot: platform.runtimeRoot,
    uiDir,
    port: () => actualPort,
    platformInfo: { version, repoRoot: platform.repoRoot, dataRoot: platform.dataRoot, agentsRoot: platform.agentsRoot, runtimeRoot: platform.runtimeRoot, buildId, gitAvailable: prepared.gitAvailable },
    // 重启协调器：`POST /api/sessions/:id/restart` 会在此排队，等本轮收尾后重启。
    restart: new RestartController({ runtimeRoot: platform.runtimeRoot, sessions: platform.sessions, onRestarting: notifyServerRestarting }),
    // 精简版启动器在跑（它设了 `PROTO_AGENT_LAUNCHER=1`）：界面里的「不同意，退出」才有地方可去
    // ——后端写 `<dataRoot>/quit.requested`，启动器读到那张纸条就关窗、停后端、退出。
    launcher: isEnabled(process.env.PROTO_AGENT_LAUNCHER),
  };
  const workflowRuns = new WorkflowRunService(apiDeps);
  apiDeps.workflowRuns = workflowRuns;
  // 重启前停在人工门的 run 要在开服前认回来：否则界面上那条 run 消失、聊天里回「批准」被当成
  // 普通提问、QQ 渠道静默忽略，而磁盘上的 state.json/approvals 全在（2026-11-07 review P1）。
  await workflowRuns.hydrate();
  // 桌面安装版（Windows 精简包）的自升级：启动器设了 `PROTO_AGENT_DESKTOP=1`。
  // 源从安装根自带的 update-feed.json 读（与 Electron 壳同一份文件），没源时也**注册接口**——
  // 界面要能直说"这个包没带更新源"，而不是让「升级」段整段消失、用户以为没有升级功能。
  if (isEnabled(process.env.PROTO_AGENT_DESKTOP)) {
    const updater = new DesktopUpdater({
      currentVersion: version,
      feedUrl: await readBuiltinFeed(platform.repoRoot),
      // 更新接口（统计与灰度都靠它）：没配就是 null，那时只走 OSS 清单，与从前一模一样。
      apiUrl: await readBuiltinApi(platform.repoRoot),
      dir: platform.dataRoot,
      // 安装目录：启动时从这里的 package.json 读回"现在装的是哪一版"，用它给升级结果对账。
      installRoot: platform.repoRoot,
    });
    await updater.load();
    const state = updater.snapshot();
    console.log(state.supported
      ? `[update] 在线升级已就绪（当前 ${state.currentVersion}，源 ${state.feedUrl}）`
      : `[update] 在线升级不可用：${state.reason}`);
    updater.startScheduler();
    apiDeps.desktopUpdate = updater;
  }
  platform.channelManager.setGateDecider(async (sessionId: string, text: string) => Boolean(await decideWorkflowFromText(apiDeps, workflowRuns, sessionId, text)));
  // 有活没干完的会话不轮换：blocked 工作流与托管任务的回调都按 sessionId 认人，换掉就接不上了。
  platform.channelManager.setBusyProbe(async (sessionId: string) => {
    const run = workflowRuns.get(sessionId);
    if (run && !run.done && run.status === "blocked") return `工作流「${run.workflow}」在等你批准`;
    const tasks = await platform.jobWaiter.list();
    const active = tasks.find((task) => task.sessionId === sessionId && (task.phase === "pending" || task.phase === "running" || task.phase === "firing"));
    return active ? `后台任务「${active.title}」还在跑` : undefined;
  });
  // 换会话意图的模型兜底：规则没把握时才调（见 engine/channel/rotation.ts）。失败一律按"不换"处理。
  platform.channelManager.setIntentJudge(async ({ sessionId, text, previousText }) => {
    const raw = await platform.sessions.oneShotText(sessionId, judgePrompt({ text, previousText }));
    return raw ? parseJudgeAnswer(raw) : undefined;
  });
  const server = createApiServer(apiDeps);
  // 访问日志：只给进程入口挂（测试里造 server 不会吵），一行一个 /api 响应（方法/路径/状态/耗时）。
  logApiRequests(server);
  server.listen(platform.port, host, () => {
    const address = server.address();
    if (address && typeof address === "object") actualPort = address.port;
    // 端口回传：stdout 一行给父进程（Electron），listen.json 更稳——两个都写，取先到的。
    console.log(`PROTO_AGENT_LISTENING ${host}:${actualPort}`);
    // 一行汇总，给出「窗口为什么这么久才可用」的第一个证据：后端自己花了多少、花在哪。
    console.log(`[boot] 后端启动 ${Math.round(performance.now() - bootStart)}ms | ${bootStages.join(" · ")}`);
    // The every-turn control contract tells the Agent how to call back into this server (restart).
    // Published here because `API_PORT=0` means the real port is only known after listen().
    process.env.PROTO_AGENT_API_BASE = `http://${host}:${actualPort}`;
    void writeFile(path.join(platform.runtimeRoot, "listen.json"), `${JSON.stringify({ host, port: actualPort, pid: process.pid }, null, 2)}\n`, "utf8").catch(() => undefined);
    // 重启后续跑：若上一次启动是 Agent 主动重启，则读意图并在本会话续跑一轮（检测部署并汇报）。
    void resumeRestartIntent(platform.runtimeRoot, platform.sessions, { currentVersion: version });
    console.log(`Data dir: ${platform.dataRoot}`);
    console.log(`Web UI served from ${uiDir}`);
    console.log(`Active runtime: ${platform.runtimeProfile.provider}`);
    console.log(`Agents root: ${platform.agentsRoot}`);
    // 预热模型模态：会话只能读 discovery 已经收集到的申报，而渠道消息可能早于 UI 加载到达。
    // 失败无妨——没有申报时按"先试一次"处理（见 UNKNOWN_MODEL_INPUT），不阻塞启动。
    void platform.modelConnections.listForRuntime()
      .then((connections) => warmModelInputDiscovery(connections))
      .catch((error: unknown) => console.warn(`[warn] 模型模态预热失败（首个会话按"先试一次"处理）: ${error instanceof Error ? error.message : error}`));
  });

  /**
   * 优雅停机。发布到 dev 时 `stop` 会对这个进程发 SIGTERM：默认行为是立刻死掉，正在进行的
   * 轮次、SSE 流都被硬切（靠下次启动 recover）。这里改成有序收尾：
   *   1. 停止接受新连接（`server.close()`）—— 客户端马上能感知到"平台在重启"，而不是等超时；
   *   2. 通知所有 SSE 客户端；
   *   3. 关掉 keep-alive 空闲连接；给在途请求一个很短的宽限，之后强制销毁并退出。
   * 时间盒刻意短（1.5s）：停机窗口越短，用户越无感；落盘的完整性由启动时的 recover 兑底。
   */
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal}: stopping (graceful)`);
    notifyServerRestarting();
    // **不**在这里提前放锁：停机宽限 1.5s 里这一轮可能还在收尾，新实例这时进来就会把它当成
    // 「上次进程遗留」收口——正是这次要修的那个 bug。放锁只在进程真正退出时（`process.on("exit")`），
    // 而 `server.mjs restart` / 装包脚本本来就等旧 pid 消失才起新的。
    // 先断外网长连再关 HTTP：IM 侧看到的是一个干净的"机器人下线"，而不是一个半死的连接。
    void platform.channelManager.stop().catch(() => undefined);
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    const force = setTimeout(() => { server.closeAllConnections?.(); process.exit(0); }, 1500);
    force.unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

void main().catch((error) => {
  console.error("Failed to start API server:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});

/** 读一个布尔式环境开关：只认几种常见的「开」写法，其余（包括未设）都是关。 */
function isEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

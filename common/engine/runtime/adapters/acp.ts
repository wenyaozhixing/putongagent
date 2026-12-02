import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { platform } from "../../../../platforms/index.js";
import type { AgentEvent, AgentEventUnsubscribe, AgentInput, RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeModel, RuntimePermissionConfig, RuntimeSession, ThinkingEffort } from "../types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../types.js";
import type { PermissionPreset } from "../types.js";
import { DEFAULT_PERMISSION_PRESET } from "../permissions.js";
import type { ModelConnection, ConnectionProtocol } from "../../model-connections/types.js";
import { describeCommandStart, findExecutableOnPath } from "../commands.js";
import { isRuntimeDefaultModel, runtimeDefaultModel, anthropicBaseUrlOf, parseConnectionModelId } from "../model-catalog.js";
import { readAgentPrompt, withoutHostAnthropicEnv, withoutHostClaudeSessionEnv } from "./claude-cli.js";

/**
 * ACP（Agent Client Protocol）适配器：**任何实现了 ACP 的外部 Agent CLI 都能接**。
 *
 * ## 为什么有这条通道
 *
 * 契约（`contract.json`）那条路只解决「一次性文本 CLI」：平台按契约拼参数、把 stdout 当答案。
 * 一旦对方要**多轮连续对话、工具事件、权限询问**，靠猜 stdout 格式就不可靠了。ACP 就是为这件事
 * 存在的协议：agent 侧一个子进程，JSON-RPC over stdin/stdout，平台当 client。用户指定一个
 * 平台不认识的工具时，只要它支持 ACP，就不用写任何适配代码——填一句命令行即可。
 *
 * ## 平台遵守的四条不变量（与契约通道一致）
 *
 * 1. **平台不自带任何第三方 SDK**：ACP 的 JSON-RPC 编解码在这里手写（约 100 行），不引
 *    `@agentclientprotocol/sdk`。协议版本、方法名是公开稳定的，写进来不算「猜版本」。
 * 2. **不往用户环境写东西**：只 spawn 用户自己的可执行文件，工作目录是他的 agent 工作区。
 * 3. **不留版本知识**：平台不知道任何具体 agent 的参数；命令行完全由用户/设置提供。
 * 4. **用户密钥只进子进程环境**：`environment` 里的变量只出现在 spawn 的 env 上。
 *
 * ## 调用形状
 *
 *     命令行（用户给）        → spawn，stdio 即 ACP 通道
 *     initialize              → 拿 agentCapabilities
 *     session/new（或 load）  → 拿 acp sessionId；cwd = agent 工作区
 *     session/prompt          → 送这一轮的话
 *     session/update 通知     → 流式 text / thinking / tool_call → 平台事件
 *     session/request_permission 请求 → 平台按权限档位自动答复
 *     session/cancel          → 用户取消
 *
 * ## 能力边界（如实声明）
 *
 * - `streaming: true`（ACP 的 `agent_message_chunk` 就是增量）。
 * - `sessionResume: true`：进程内一直有效；进程重启后平台先试 `session/load`（协议方法），
 *   再试 `session/resume`（dsh 实现的扩展方法）；两者都不行或都失败时才开新会话——那一轮的
 *   上下文从零开始，不假装记得。（续会话时 agent 会重放历史，见 `onNotification`：重放帧不算输出。）
 * - `permissions: true`：平台扮演 client，按 session 权限档位在 agent 给的选项里挑一个，并且
 *   在 agent 的 `mode` 选项上把档位落下去（claude-agent-acp 就是这种）。
 * - `pathSandbox` **据实**：只有真的能把 agent 自己的沙箱档位改掉的运行时（`permissionEnv`，
 *   如 dsh 的 `DSH_PERMISSION_MODE`）才声明 `true`。纯 ACP 的 agent 只有 `mode` 与一次性的
 *   `fs` 代理，声称「工作区」而它仍能写沙箱外就是假话。
 * - 模型：ACP 没有 client 侧「选模型」的标准方法，但 agent 会在 `session/new` 里给出会话配置选项
 *   （`category: "model"` 的那个 select）。所以**要列模型就必须问一次 agent**：`discoverModels`
 *   打开后，平台起一条临时会话把选项读出来、读出后立刻 `session/close` + 杀掉进程，结果缓存
 *   （内存 10 分钟，同时落一份到 `<sessionsRoot>/<名字>/models.json`，重启不必再探）。
 *   不打开就是老行为：只有「运行时默认模型」，模型完全由 agent 自己的配置决定。
 */
/**
 * 「把平台连接接成 agent 自己的路由」的挂钩（目前只有 `dsh-acp` 用：见 `dsh-routes.ts`）。
 *
 * 适配器本身既不知道 dsh 的配置格式，也不知道连接该长成什么样——它只负责在**每次起进程前**
 * 问一次这份挂钩，拿到「要追加的参数 / 要并进子进程环境的变量 / 这些路由额外提供的平台模型」。
 * 这样 ACP 通道仍然对任何 agent 通用，特例只留在实现这一侧。
 */
export interface AcpModelRoutes {
  /**
   * 起进程之前调用：返回 `--patch` 要读的文件与子进程环境增量。
   *
   * `signature` 是本次挂上去的内容指纹：变了说明「agent 的模型集合可能变了」，
   * 适配器据此丢掉自己的模型探测缓存（否则新加的连接要等一个 TTL 才看得到）。
   */
  prepare(connections: readonly ModelConnection[]): Promise<{ patchFile?: string; env: Record<string, string>; signature?: string }>;
}

export class AcpRuntimeAdapter implements RuntimeAdapter {
  readonly name: string;
  private readonly command: string | undefined;
  /**
   * 命令的**现查**版本。按需安装的运行时（`claude-acp`）用它：包在平台运行期间才下载下来，
   * 构造时算一次会把"还没装"永久冻住，用户装完还得重启。
   */
  private readonly commandResolver: (() => string | undefined) | undefined;
  /**
   * 这个 ACP 入口背后还必须存在的东西（`claude-acp` 用它确认用户装了 Claude Code）。
   * ACP 包本身只是驱动层：驱动在、背后的 CLI 不在时不能报「可用」，否则用户一开聊就失败。
   */
  private readonly prerequisite: (() => boolean) | undefined;
  /**
   * 起会话失败时**现场生成一段诊断**，拼进抛出的错误里。
   *
   * 为什么失败要"响"：ACP 通道的失败终点常常是一句转述不清的 "Internal error"（驱动进程起来了、
   * 握手也过了，真正炸的是它背后的东西——比如 Claude Code 的可执行文件没传对）。用户看不出是哪一环，
   * 元智能体也得从零开始摸环境。这里给运行时一个机会，在**失败那一刻**把现场事实带出来。
   *
   * 必须是惰性的：成功路径一次也不调用（诊断要跑子进程，不能挂在每次建会话上）。
   */
  private readonly failureHint: (() => Promise<string | undefined>) | undefined;
  /**
   * 每次起进程时**现算**的环境增量（`claude-acp` 用它找用户可能刚装好的 `claude`）。
   *
   * 为什么不能像 `environment` 那样在构造时算一次：适配器是懒构造 + 长期缓存的，而用户完全可能
   * 在平台已经跑起来之后才装 `claude`（0.1.45 在 Windows 上的实际场景：窗口 19:42 打开，
   * Claude Code 19:57 才装好）。把可执行路径冻在构造那一刻，下一次会话就会拿不到它。
   * `environment`（用户显式配置）优先于这里算出来的值。
   */
  private readonly environmentResolver: (() => Record<string, string>) | undefined;
  private readonly args: readonly string[];
  private readonly sessionsRoot: string;
  private readonly environment: Record<string, string>;
  private readonly timeoutSeconds: number;
  private readonly idleSeconds: number;
  private readonly clientVersion: string;
  private readonly environmentMode: "inherit" | "clean-anthropic";
  /** 是否去问 agent「你有哪几个模型」（见类注释）。默认关闭：只有明确知道对方会给出模型选项的运行时才开。 */
  private readonly discoverModels: boolean;
  /** 连接路由挂钩（`dsh-acp`）：起进程前生成覆盖层，并把连接模型列进模型列表。 */
  private readonly modelRoutes: AcpModelRoutes | undefined;
  /**
   * 权限档 → 子进程环境变量（`dsh-acp` 的 `DSH_PERMISSION_MODE`）。
   *
   * 为什么非得靠环境变量：ACP 协议里只有 `session/request_permission`（单次批准），**没有"改沙箱"
   * 的方法**；而 agent 的路径沙箱是在**起进程那一刻**由配置决定的。所以"完全访问"要真的生效，
   * 必须在 spawn 的 env 里把它的沙箱档位指过去，否则界面写着完全访问、agent 仍在 workspace 沙箱里坐牢。
   */
  private readonly permissionEnv: ((preset: PermissionPreset) => Record<string, string>) | undefined;
  /** 最近一次 `prepare()` 的结果：探测会话与真实会话都靠它挂上同一个覆盖层。 */
  private routes: { patchFile?: string; env: Record<string, string>; signature?: string } | undefined;
  /** 覆盖层内容变过、还没重探模型。 */
  private probeStale = false;
  /** 这个运行时能否吃平台的模型连接（默认不能：Claude Code 只认自己的目录）。 */
  private readonly connectionModels: boolean;
  private readonly handles = new Map<string, AcpHandle>();
  /** 轮次令牌的自增源（见 `send()`）。 */
  private turnSeq = 0;
  /** 上一次探测的结果与时间（成功缓存 10 分钟，失败缓存 2 分钟，见 `agentModels`）。 */
  private modelProbe?: { at: number; models: RuntimeModel[] };
  private modelProbePending?: Promise<RuntimeModel[]>;

  constructor(options: { name?: string; command?: string; commandResolver?: () => string | undefined; prerequisite?: () => boolean; failureHint?: () => Promise<string | undefined>; environmentResolver?: () => Record<string, string>; args?: readonly string[]; sessionsRoot: string; environment?: Record<string, string>; timeoutSeconds?: number; idleSeconds?: number; environmentMode?: "inherit" | "clean-anthropic"; discoverModels?: boolean; modelRoutes?: AcpModelRoutes; connectionModels?: boolean; permissionEnv?: (preset: PermissionPreset) => Record<string, string> } = { sessionsRoot: "." }) {
    this.name = options.name ?? "acp";
    this.command = options.command?.trim() || undefined;
    this.commandResolver = options.commandResolver;
    this.prerequisite = options.prerequisite;
    this.failureHint = options.failureHint;
    this.environmentResolver = options.environmentResolver;
    this.args = options.args ?? [];
    this.sessionsRoot = options.sessionsRoot;
    this.environment = { ...options.environment };
    this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_ACP_TURN_TIMEOUT_SECONDS;
    this.idleSeconds = options.idleSeconds ?? DEFAULT_ACP_IDLE_SECONDS;
    this.clientVersion = process.env.RUNTIME_ACP_CLIENT_VERSION?.trim() || "unknown";
    this.environmentMode = options.environmentMode ?? "inherit";
    this.discoverModels = options.discoverModels ?? false;
    this.modelRoutes = options.modelRoutes;
    this.permissionEnv = options.permissionEnv;
    this.connectionModels = options.connectionModels ?? false;
  }

  capabilities(): RuntimeCapabilities {
    // `connectionProtocols` 只在能吃连接时才有意义：不吃连接还报它，会让 UI 以为有模型。
    // 连接本来就分「OpenAI 兼容地址」与「Anthropic 兼容地址」两种，ACP agent 两种都能接（地址来自连接）。
    return { shell: true, filesystem: true, web: false, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: this.permissionEnv !== undefined, connectionModels: this.connectionModels, ...(this.connectionModels ? { connectionProtocols: ["openai", "anthropic"] as ConnectionProtocol[] } : {}) };
  }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    const model = isRuntimeDefaultModel(context.model) ? undefined : context.model;
    // 连接只用来给子进程定位地址与凭证（与 claude 运行时同一口径）；模型由 ACP agent 自己选。
    const connection = model ? connectionForModel(model, context.connections) : undefined;
    const session: RuntimeSession = {
      id: randomUUID(),
      runtime: this.name,
      agentPath: context.agentPath,
      agentRevision: context.agentRevision,
      createdAt: new Date().toISOString(),
      providerMetadata: { ...(model ? { model } : {}), ...(connection ? { connectionId: connection.id } : {}) },
      permissions: context.permissions,
      thinkingEffort: context.thinkingEffort,
    };
    const dir = this.sessionDir(session.id);
    await mkdir(dir, { recursive: true });
    await this.persist(session);
    this.handles.set(session.id, {
      session,
      connection,
      connections: [...(context.connections ?? [])],
      listeners: new Set(),
      turnActive: false,
      turn: 0,
      aborting: false,
      content: "",
      pendingBreak: false,
      toolNames: new Map(),
      startedToolCalls: new Set(),
      completedToolCalls: new Set(),
      systemPromptApplied: false,
      model,
    });
    return session;
  }

  async resumeSession(id: string, context?: RuntimeContext): Promise<RuntimeSession> {
    const existing = this.handles.get(id);
    if (!existing) throw new Error(`ACP runtime session is not resumable across processes: ${id} (rebuild)`);
    // 平台是**每轮**用最新 context 调进来的（会话里换了模型 / 权限档 / 连接）：handle 上那份只是
    // 建会话时的快照，连接路由与沙箱档位都靠它重新生成，不刷新就等于整轮用旧值。
    if (context) {
      const model = isRuntimeDefaultModel(context.model) ? undefined : context.model;
      existing.session = {
        ...existing.session,
        permissions: context.permissions,
        thinkingEffort: context.thinkingEffort,
        providerMetadata: { ...existing.session.providerMetadata, ...(model ? { model } : {}) },
      };
      existing.connections = [...(context.connections ?? existing.connections ?? [])];
      existing.connection = model ? connectionForModel(model, existing.connections) : undefined;
    }
    return existing.session;
  }

  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe {
    const handle = this.handleFor(session);
    handle.listeners.add(listener);
    return () => handle.listeners.delete(listener);
  }

  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    const handle = this.handleFor(session);
    if (handle.turnActive) throw new Error(`ACP session is busy: ${session.id}`);
    // 会话对象可能被改过（换模型 / 改权限档）：follow 最新的那一份，
    // 否则权限答复与沙箱档位都还在用建会话时的旧值。
    handle.session = session;
    // 每轮一个令牌：`abort()` 是**立刻结算**的（不等 agent 回包），所以上一轮的迟到响应可能在下一轮
    // 已经开始之后才回来。没有令牌时它会把新一轮结算掉（串轮 / 中途结束）。
    const turn = ++this.turnSeq;
    handle.turn = turn;
    handle.lastUsedAt = Date.now();
    handle.turnActive = true;
    handle.aborting = false;
    handle.content = "";
    handle.pendingBreak = false;
    handle.toolNames.clear();
    handle.startedToolCalls.clear();
    handle.completedToolCalls.clear();
    this.clearIdle(handle);
    // 看门狗先上：agent 卡在 initialize / session/new 时也要能超时，不能只盖住 session/prompt。
    handle.watchdog = setTimeout(() => {
      if (handle.turn !== turn) return;
      // 超时不是用户取消：杀掉这一轮（进程重建），按错误结算。
      if (handle.peer?.child.pid) platform.killTree(handle.peer.child, "SIGTERM");
      this.settleTurn(handle, turn, { type: "agent_error", message: `ACP turn timed out after ${this.timeoutSeconds}s` });
    }, Math.max(1, this.timeoutSeconds * 1000));

    try {
      // 通道在「这一轮还没产出任何东西」时断掉时，不是这句话失败，而是上一条进程已经没了
      // （空闲回收 / 崩溃 / 上一轮里 agent 自己退出）：换一条进程重试一次。
      for (let attempt = 0; ; attempt += 1) {
        try {
          await this.driveTurn(handle, session, input, turn);
          return;
        } catch (error) {
          if (handle.turn !== turn) return;
          if (attempt === 0 && error instanceof AcpChannelClosedError && handle.content === "" && handle.toolNames.size === 0) continue;
          throw error;
        }
      }
    } catch (error) {
      if (handle.turn !== turn) return;
      this.settleTurn(handle, turn, { type: "agent_error", message: describeError(error) });
    } finally {
      if (handle.turn === turn) handle.aborting = false;
      if (!handle.turnActive) this.armIdle(handle);
    }
  }

  /** 一轮的实际动作：起进程（或续上）→ 对齐会话配置 → 发 prompt → 结算。失败就抛，由 `send()` 决定重试还是报错。 */
  private async driveTurn(handle: AcpHandle, session: RuntimeSession, input: AgentInput, turn: number): Promise<void> {
    await this.ensureReady(handle);
    // 让出一拍再确认通道还活着：`exit` 事件是异步送达的，进程刚被杀掉时 `alive` 这一刻还可能为真——
    // 往那种通道上发 prompt，结果就是「下一句直接报 ACP agent 退出」（真机上出现过）。
    await new Promise((resolve) => setImmediate(resolve));
    if (!handle.peer?.alive) await this.ensureReady(handle);
    const peer = handle.peer;
    if (!peer?.alive || !handle.acpSessionId) throw new Error("ACP agent 没有可用会话");
    // 模型 / 思考强度**每轮都对齐一次**：会话中途在界面上换了模型，下一轮就该起作用。
    // 已经是目标值的不重设（agent 的 `currentValue` 说了算），所以这个调用平时是零开销的。
    const applied = await this.applySessionConfig(handle);
    if (JSON.stringify(applied) !== JSON.stringify(session.providerMetadata?.acpAppliedConfig)) {
      session.providerMetadata = { ...session.providerMetadata, model: handle.model, acpAppliedConfig: applied };
      await this.persist(session);
    }
    this.dispatch(handle, { type: "agent_started" });

    const prompt = await this.promptFor(handle, input.text);
    const response = (await peer.request("session/prompt", {
      sessionId: handle.acpSessionId,
      prompt: [{ type: "text", text: prompt }],
    })) as { stopReason?: string } | undefined;

    // 这一轮的响应回来了，但（被取消后）新一轮已经接管了这个 handle：丢掉它，别结算别人的轮次。
    if (handle.turn !== turn) return;
    const stopReason = typeof response?.stopReason === "string" ? response.stopReason : "end_turn";
    const content = handle.content.trim();
    if (stopReason === "cancelled") { this.settleTurn(handle, turn, { type: "run_cancelled" }); return; }
    if (stopReason === "refusal") { this.settleTurn(handle, turn, { type: "agent_error", message: content || "agent 拒绝了这个请求（refusal）" }); return; }
    this.settleTurn(handle, turn, { type: "agent_completed", content });
  }

  async abort(session: RuntimeSession): Promise<void> {
    const handle = this.handles.get(session.id);
    if (!handle) return;
    handle.aborting = true;
    if (handle.peer?.alive && handle.acpSessionId) {
      try { handle.peer.notify("session/cancel", { sessionId: handle.acpSessionId }); } catch { /* 进程没了就算了 */ }
    }
    // 立刻结算，不等 agent 回包：进程没起来或已经没了时，等下去就是一直挂着（同其它适配器）。
    if (handle.turnActive) this.settle(handle, { type: "run_cancelled" });
  }

  async disposeSession(id: string): Promise<void> {
    const handle = this.handles.get(id);
    if (!handle) return;
    this.handles.delete(id);
    this.clearIdle(handle);
    if (handle.watchdog) clearTimeout(handle.watchdog);
    handle.peer?.dispose();
    handle.peer = undefined;
  }

  /** 当下该用哪条命令：可安装的运行时装好之后立刻生效，不需要重启平台。 */
  private commandFor(): string | undefined {
    return (this.commandResolver ? this.commandResolver() : this.command)?.trim() || undefined;
  }

  async healthCheck(): Promise<boolean> {
    // 「扫到」= 本机有这个可执行文件；ACP 的子进程是长驻服务，多数不接受 `--version`，
    // 所以不去试探它的参数，只看它在不在。
    //
    // 有些 ACP 入口只是**驱动层**（`claude-acp` 背后必须有用户自己装的 Claude Code）。
    // 驱动在、背后的 CLI 不在时报「可用」是假话：会话一开就 spawn 失败。预装包让这种状态
    // 更常见（驱动随包来，CLI 仍要用户自己装），所以把前置条件也纳入健康判定。
    if (this.prerequisite && !this.prerequisite()) return false;
    const command = this.commandFor();
    if (!command) return false;
    if (path.isAbsolute(command)) return existsSync(command);
    return !!findExecutableOnPath(command);
  }

  /**
   * 「运行时默认模型」永远排第一（= 平台不指定模型，交给 agent 自己的配置）。
   *
   * `discoverModels` 打开时再把 agent 自己报出来的模型追加在后面：那些是**它真的接受的**值，
   * 选中后走 `session/set_config_option` 下发（见 `applySessionConfig`）。不打开就只有一条，
   * 说的也是实话：模型完全由 agent 自己的配置决定。
   */
  async listModels(connections: ModelConnection[] = []): Promise<RuntimeModel[]> {
    const models: RuntimeModel[] = [runtimeDefaultModel(this.name)];
    if (this.discoverModels) {
      // 覆盖层要先摆好：连接路由是 agent「自己的」配置，探测会话带上 `--patch` 才问得到它们。
      if (this.modelRoutes) await this.prepareRoutes(connections);
      for (const model of await this.agentModels()) {
        if (!models.some((item) => item.id === model.id)) models.push(model);
      }
    }
    return models;
  }

  /** 生成（或删掉）覆盖层并记下结果；失败不阻塞：没接上连接只是少几个模型选项。 */
  private async prepareRoutes(connections: readonly ModelConnection[]): Promise<{ patchFile?: string; env: Record<string, string>; signature?: string } | undefined> {
    if (!this.modelRoutes) return undefined;
    const next = await this.modelRoutes.prepare(connections).catch((error: unknown) => {
      console.warn(`[acp:${this.name}] 连接路由生成失败，本轮只带 agent 自带模型：`, error instanceof Error ? error.message : error);
      return undefined;
    });
    if (next && next.signature !== this.routes?.signature) {
      this.probeStale = true;
      this.modelProbe = undefined;
    }
    this.routes = next;
    return next;
  }

  // ── 「agent 有哪些模型」 ──────────────────────────────────────────────────────

  /**
   * 探测结果：内存缓存 → 落盘的缓存 → 真去问 agent（失败也缓存，避免一个坏掉的 agent 每刷一次页面
   * 就 spawn 一次）。三条都是「尽力而为」：问不到就只列「运行时默认模型」，绝不让列表接口报错。
   */
  private async agentModels(): Promise<RuntimeModel[]> {
    const cached = this.modelProbe;
    const ttl = cached?.models.length ? ACP_MODEL_PROBE_TTL_MS : ACP_MODEL_PROBE_FAILURE_TTL_MS;
    if (cached && Date.now() - cached.at < ttl) return cached.models;
    const stored = this.probeStale ? [] : await this.readModelCache();
    if (stored.length) {
      this.modelProbe = { at: Date.now(), models: stored };
      return stored;
    }
    const models = await this.probeModels();
    this.modelProbe = { at: Date.now(), models };
    this.probeStale = false;
    await this.writeModelCache(models);
    return models;
  }

  /** 同一次探测只跑一份（界面会在同一时刻给多个页面各要一次列表）。 */
  private probeModels(): Promise<RuntimeModel[]> {
    if (!this.modelProbePending) {
      this.modelProbePending = this.runModelProbe()
        .catch(() => [] as RuntimeModel[])
        .finally(() => { this.modelProbePending = undefined; });
    }
    return this.modelProbePending;
  }

  /** 起一条临时 ACP 会话读 `configOptions`，读完立刻关会话、杀进程——不在用户数据里留垃圾。 */
  private async runModelProbe(): Promise<RuntimeModel[]> {
    const command = this.commandFor();
    if (!command) return [];
    const invocation = platform.cliInvocation(command);
    const cwd = tmpdir();
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...this.args, ...this.patchArgs()], {
      cwd,
      env: platform.childEnv({ ...this.baseEnv(), ...this.routes?.env }),
      stdio: ["pipe", "pipe", "pipe"],
      ...platform.childSpawnOptions(),
    });
    const peer = new AcpPeer(child, {
      onNotification: () => undefined,
      // 探测期不跑任何工具，agent 真来要权限就拒掉（不替用户批东西）。
      onRequest: async () => ({ outcome: "cancelled" }),
      onExit: () => undefined,
    });
    try {
      return modelsFromConfigOptions(await withTimeout(this.probeSessionConfig(peer, cwd), ACP_MODEL_PROBE_TIMEOUT_MS), this.name);
    } finally {
      peer.dispose();
    }
  }

  private async probeSessionConfig(peer: AcpPeer, cwd: string): Promise<AcpConfigOption[] | undefined> {
    const init = (await peer.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "proto-agent", title: "Proto Agent", version: this.clientVersion },
    })) as AcpInitializeResponse | undefined;
    const created = (await peer.request("session/new", { cwd: path.resolve(cwd), mcpServers: [] })) as AcpSessionConfig | undefined;
    // agent 支持 `session/close` 就把这条探测会话关掉：它是平台为了读选项临时开的。
    if (created?.sessionId && init?.agentCapabilities?.sessionCapabilities?.close) {
      await withTimeout(peer.request("session/close", { sessionId: created.sessionId }), ACP_MODEL_PROBE_CLOSE_TIMEOUT_MS).catch(() => undefined);
    }
    return created?.configOptions;
  }

  /** 覆盖层文件参数；没有路由（或用户自己声明过 provider）时为空。 */
  private patchArgs(): string[] {
    return this.routes?.patchFile ? ["--patch", this.routes.patchFile] : [];
  }

  private modelCacheFile(): string {
    return path.join(this.sessionsRoot, this.name, "models.json");
  }

  private async readModelCache(): Promise<RuntimeModel[]> {
    try {
      const parsed = JSON.parse(await readFile(this.modelCacheFile(), "utf8")) as { at?: unknown; models?: unknown };
      if (typeof parsed?.at !== "number" || !Array.isArray(parsed.models)) return [];
      if (Date.now() - parsed.at > ACP_MODEL_PROBE_TTL_MS) return [];
      return parsed.models.filter((model): model is RuntimeModel => !!model && typeof (model as RuntimeModel).id === "string");
    } catch {
      return [];
    }
  }

  /** 只有问到东西才落盘：空结果写下去会让下次启动白等一个 TTL。 */
  private async writeModelCache(models: readonly RuntimeModel[]): Promise<void> {
    if (!models.length) return;
    try {
      await mkdir(path.dirname(this.modelCacheFile()), { recursive: true });
      await writeFile(this.modelCacheFile(), `${JSON.stringify({ at: Date.now(), models }, null, 2)}\n`, "utf8");
    } catch { /* 缓存写不进去只是下次再探一遍，不影响功能 */ }
  }

  // ── 会话就绪 ────────────────────────────────────────────────────────────────

  /** 起进程并完成 initialize + session/new（或 load）。同一个 handle 只会跑一次。 */
  private async ensureReady(handle: AcpHandle): Promise<void> {
    // 权限档位在 spawn 那一刻固定（沙箱档位没有 ACP 方法可以中途改）：档位变了就换进程，
    // 否则用户把「工作区」改成「完全访问」后，agent 还在旧沙箱里被拒。
    if (handle.peer?.alive && handle.spawnedPreset !== permissionPreset(handle.session.permissions)) {
      // 先把 handle 与 peer 切开再 dispose：否则旧进程的 exit 回调会当成「本轮被关闭」，
      // 把接下来要起的那个新进程误报成失败。
      const stale = handle.peer;
      handle.peer = undefined;
      stale.dispose();
    }
    if (handle.peer?.alive && handle.acpSessionId) return;
    if (handle.ready) return handle.ready;
    // 进程刚被杀掉、但退出事件还没送达时 `handle.peer` 还在：它已经不可能有响应了，
    // 继续往它上面发请求只会等到超时（见 `AcpPeer.alive` 的 exitCode 判断）。
    if (handle.peer) {
      const dead = handle.peer;
      handle.peer = undefined;
      dead.dispose();
    }
    const started = this.start(handle).finally(() => { handle.ready = undefined; });
    handle.ready = started;
    return started;
  }

  /**
   * 起会话；失败时把现场诊断拼进错误（见 {@link failureHint}）。
   *
   * 诊断只**追加**，不替换：原错误的信息（找不到可执行文件 / 握手超时 / agent 退出）必须留着，
   * 因为调用方与用户对它的判读已经形成习惯，换掉只会让人以为出了新问题。
   */
  private async start(handle: AcpHandle): Promise<void> {
    try {
      await this.startProcess(handle);
    } catch (error) {
      const hint = await this.failureHint?.().catch(() => undefined);
      if (!hint) throw error;
      throw new Error(`${describeError(error)}\n\n${hint}`);
    }
  }

  private async startProcess(handle: AcpHandle): Promise<void> {
    const command = this.commandFor();
    if (!command) throw new Error(`找不到 ${this.name} 的 ACP 可执行文件：请先安装，或在「设置 → 运行时」填绝对路径，或设 ${commandEnvName(this.name)}。`);
    const session = handle.session;
    const cwd = existsSync(session.agentPath) ? session.agentPath : process.cwd();
    handle.spawnedPreset = permissionPreset(session.permissions);
    const invocation = platform.cliInvocation(command);
    // 连接路由：覆盖层文件 + 密钥环境变量都在起进程这一刻生成（连接改了下一轮就生效）。
    // 失败不阻塞这一轮："没接上连接"只是少几个模型选项，不应该让整个会话起不来。
    const routes = await this.prepareRoutes(handle.connections ?? []);
    const patchArgs = routes?.patchFile ? ["--patch", routes.patchFile] : [];
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...this.args, ...patchArgs], {
      cwd,
      env: platform.childEnv({ ...this.childEnv(handle), ...routes?.env, ...this.permissionEnv?.(permissionPreset(session.permissions)) }),
      stdio: ["pipe", "pipe", "pipe"],
      ...platform.childSpawnOptions(),
    });
    const peer = new AcpPeer(child, {
      onNotification: (method, params) => this.onNotification(handle, method, params),
      onRequest: (method, params) => this.onRequest(handle, method, params),
      onExit: () => this.onExit(handle, peer),
      describeTarget: () => describeCommandStart(command),
    });
    handle.peer = peer;
    // 上一轮/上一次进程退出后留下的 acp sessionId 只有在 agent 支持 loadSession 时才能续。
    const resumeTarget = handle.acpSessionId;

    const init = (await peer.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      clientInfo: { name: "proto-agent", title: "Proto Agent", version: this.clientVersion },
    })) as AcpInitializeResponse | undefined;
    const capabilities = init?.agentCapabilities ?? {};
    handle.agentCapabilities = capabilities;

    const cwdValue = path.resolve(cwd);
    const base = { cwd: cwdValue, mcpServers: [] as unknown[] };
    // 进程重建后先把 agent 侧那条会话接回来（load → resume），接不上才开新的。
    // 续会话期间把重放帧挡掉：只在这段窗口内，之后的输出照常流。
    let resumed: AcpSessionConfig | undefined;
    if (resumeTarget) {
      handle.resuming = true;
      try {
        resumed = await this.resumeInto(peer, capabilities, base, resumeTarget);
      } finally {
        handle.resuming = false;
      }
    }
    if (resumed) {
      handle.acpSessionId = resumeTarget;
      if (Array.isArray(resumed.configOptions)) handle.configOptions = resumed.configOptions;
    } else {
      // 新会话里没有既往对话：身份标记必须复位，否则 agent 从零开始、还不知道自己是哪个 agent。
      handle.systemPromptApplied = false;
      const systemPrompt = await this.systemPromptFor(handle);
      const created = (await peer.request("session/new", { ...base, ...(systemPrompt ? { systemPrompt } : {}) })) as AcpSessionConfig | undefined;
      if (!created?.sessionId) throw new Error("ACP agent 的 session/new 没有返回 sessionId");
      handle.acpSessionId = created.sessionId;
      if (Array.isArray(created.configOptions)) handle.configOptions = created.configOptions;
    }
    // agent 把「选哪个模型 / 多高的思考强度」放在会话配置选项里：平台给的值能对上就设，对不上
    // （它不认这个模型）就保持它自己的默认值——这不是失败，不该把会话作废。
    const applied = await this.applySessionConfig(handle);
    session.providerMetadata = { ...session.providerMetadata, model: handle.model, acpSessionId: handle.acpSessionId, acpClient: init?.agentInfo ?? undefined, acpCapabilities: handle.agentCapabilities, acpConfigOptions: handle.configOptions, acpAppliedConfig: applied };
    await this.persist(session);
    handle.lastUsedAt = Date.now();
    this.reapPeers(handle);
  }

  /**
   * 让 agent 把上一个进程里那条会话接回来。
   *
   * 两套方法都要试：协议里的是 `session/load`（`loadSession` 能力），dsh 实现的是扩展方法
   * `session/resume`（`sessionCapabilities.resume`，参数 `{sessionId, cwd, mcpServers}`）。
   * 都不支持、或调用失败，就返回 `undefined`——由调用方开新会话，如实从零开始。
   */
  private async resumeInto(peer: AcpPeer, capabilities: AcpAgentCapabilities, request: { cwd: string; mcpServers: unknown[] }, sessionId: string): Promise<AcpSessionConfig | undefined> {
    const method = capabilities.loadSession ? "session/load" : capabilities.sessionCapabilities?.resume ? "session/resume" : undefined;
    if (!method) return undefined;
    try {
      const resumed = (await peer.request(method, { ...request, sessionId })) as AcpSessionConfig | undefined;
      return resumed ?? {};
    } catch (error) {
      console.warn(`[acp:${this.name}] ${method} 失败，改用新会话（历史接不上）：`, describeError(error));
      return undefined;
    }
  }

  /**
   * 常驻进程超过上限就把最久没说话的那几条收掉。
   *
   * ACP 的 agent 是长驻服务，`claude-acp` 还会再拉起用户自己的 `claude`（一条会话两个 node 进程）；
   * 几十条会话同时开着就能把机器吃干净。收掉是安全的：下次说话会重新起进程，并靠 `session/resume`
   * 把历史接回来（见 {@link resumeInto}）。
   */
  private reapPeers(current: AcpHandle): void {
    const alive = [...this.handles.values()].filter((handle) => handle.peer?.alive);
    const excess = alive.length - MAX_ACP_LIVE_PEERS;
    if (excess <= 0) return;
    const victims = alive
      .filter((handle) => handle !== current && !handle.turnActive)
      .sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
    for (const victim of victims.slice(0, excess)) {
      victim.peer?.dispose();
      victim.peer = undefined;
    }
  }

  /**
   * 子进程环境：**宿主会话的管线变量永远剥掉**（否则 agent 会以为它属于拉起平台的那条 Claude
   * Code 会话）；`clean-anthropic` 的运行时再剥掉宿主的 Anthropic 凭证与端点，让 agent 用它自己的
   * 配置/登录（Claude Code ACP 的常规形态）。会话若选了平台连接，则用那条连接的地址与密钥覆盖。
   */
  private childEnv(handle: AcpHandle): NodeJS.ProcessEnv {
    let env = this.baseEnv();
    const connection = handle.connection;
    if (connection?.anthropicBaseUrl) {
      env = { ...env, ANTHROPIC_BASE_URL: anthropicBaseUrlOf(connection.anthropicBaseUrl) };
      if (connection.apiKey) env.ANTHROPIC_API_KEY = connection.apiKey;
    }
    return env;
  }

  /** 不带任何会话连接的那份环境（探测模型时用：探测不属于任何会话）。 */
  private baseEnv(): NodeJS.ProcessEnv {
    // 先剥**宿主**的值（clean-anthropic 时连 Anthropic 凭证/端点一起剥），再套显式配置的环境：
    // `RUNTIME_ENVIRONMENT` 是用户明说的，优先级高于继承来的宿主值（与 claude 适配器同序）。
    // `environmentResolver` 是自动探测的可执行路径（可能随用户后来安装 CLI 而变化），
    // 放在显式配置**之前**：用户写死的值仍然最大。
    const host = this.environmentMode === "clean-anthropic" ? withoutHostAnthropicEnv(process.env) : process.env;
    return { ...withoutHostClaudeSessionEnv(host), ...this.environmentResolver?.(), ...this.environment };
  }

  /**
   * 把平台会话里的模型 / 思考强度落到 agent 的 `session/set_config_option` 上。返回**这一轮生效的**那几项。
   *
   * 两项原则：
   * - **已经是目标值就不重设**（读 agent 返回的 `currentValue`）——“设不上”不是错误，只是没生效；
   * - **agent 不认这个值时不能把会话作废**：吞掉错误、继续开跑，让它用自己的默认值
   *   （比硬塞一个“最接近的”强，也比因为一个档位对不上就整轮失败强）。
   */
  private async applySessionConfig(handle: AcpHandle): Promise<Array<{ configId: string; value: string }>> {
    const peer = handle.peer;
    // 读**当下**的会话字段：模型的真源是 `providerMetadata.model`（同 claude / codex / 契约适配器），
    // 心跳那份 `handle.model` 只是创建时的快照，会话中途换模型时不能算数。
    const declared = handle.session.providerMetadata?.model;
    const model = (typeof declared === "string" ? declared : undefined) ?? handle.model;
    const wanted = desiredConfigOptions({ model, thinkingEffort: handle.session.thinkingEffort, preset: permissionPreset(handle.session.permissions) }, handle.configOptions ?? []);
    handle.model = model;
    if (!peer?.alive || !handle.acpSessionId) return wanted;
    // `currentValue` 在协议里不是字符串（select 可能是对象 / 数组）：只拿它跟字符串目标值比，比不了就当“不知道”。
    const currentOf = (configId: string): string | undefined => {
      const value = handle.configOptions?.find((option) => option.id === configId)?.currentValue;
      return typeof value === "string" ? value : undefined;
    };
    const applied: Array<{ configId: string; value: string }> = [];
    for (const item of wanted) {
      if (currentOf(item.configId) === item.value) { applied.push(item); continue; }
      try {
        const response = (await peer.request("session/set_config_option", { sessionId: handle.acpSessionId, configId: item.configId, value: item.value })) as { configOptions?: AcpConfigOption[] } | undefined;
        if (Array.isArray(response?.configOptions) && response.configOptions.length) handle.configOptions = response.configOptions;
        applied.push(item);
      } catch { /* 「不认这个模型/档位」不是错误：保持它的默认值继续开跑 */ }
    }
    return applied;
  }

  /**
   * 把 agent 的 `agent.md` 作为 `systemPrompt` 追加给 ACP agent——**只在它声明支持时**。
   *
   * ACP 里身份是 client 的责任（agent 侧没有平台约定的 `agent.md`），所以每个运行时都要自己注入。
   * 不声明支持的 agent 就走 {@link promptFor} 的首轮前缀——用户的 agent 工作区里是什么就是什么，
   * 平台不替它决定、也不往它目录里塞文件。
   */
  private async systemPromptFor(handle: AcpHandle): Promise<{ mode: string; content: Array<{ type: "text"; text: string }> } | undefined> {
    if (handle.systemPromptApplied) return undefined;
    if (!handle.agentCapabilities?.sessionCapabilities?.systemPrompt) return undefined;
    const text = await readAgentPrompt(handle.session.agentPath);
    if (!text.trim()) return undefined;
    handle.systemPromptApplied = true;
    return { mode: "append", content: [{ type: "text", text }] };
  }

  /**
   * 这一轮真正发出去的正文。
   *
   * agent 没声明 `systemPrompt` 能力时（多数 agent，包括 dsh 的 ACP 入口），身份就搭在**首轮提示**
   * 前面发一次。这是 ACP 里唯一到处都通的注入点：不依赖 agent 认某个文件名、不往它目录写东西，
   * 也不会每轮重发把上下文撑爆。
   */
  private async promptFor(handle: AcpHandle, text: string): Promise<string> {
    if (handle.systemPromptApplied) return text;
    const identity = (await readAgentPrompt(handle.session.agentPath)).trim();
    handle.systemPromptApplied = true;
    if (!identity) return text;
    return `${identity}\n\n---\n\n${text}`;
  }

  // ── 事件 ────────────────────────────────────────────────────────────────────

  private onNotification(handle: AcpHandle, method: string, params: unknown): void {
    if (method !== "session/update") return;
    // `session/load` 会把**整段历史**重放成 `session/update`（claude-agent-acp 0.93 会：先
    // `user_message_chunk` → `agent_message_chunk`，再回 load 的响应）。那是「接回上一次的对话」，
    // 不是这一轮的输出：当成增量收下，用户会看到上一轮的回答被当成本轮答案重新吐一遍。
    if (handle.resuming) return;
    const notification = params as { sessionId?: string; update?: Record<string, unknown> };
    if (!notification?.update) return;
    // agent 可能多路复用多个 session：只认自己这一条。
    if (notification.sessionId && handle.acpSessionId && notification.sessionId !== handle.acpSessionId) return;
    const update = notification.update;
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const text = textOfContent(update.content);
      if (!text) return;
      // 块边界补分隔：只有「这一轮已经出过字」时才补，所以开头的标题块、以及重试后的第一块都不会顶着
      // 两个空行进来。
      if (handle.pendingBreak && handle.content) this.appendChunk(handle, "\n\n");
      handle.pendingBreak = false;
      this.appendChunk(handle, text);
      return;
    }
    if (kind === "agent_thought_chunk") {
      const text = textOfContent(update.content);
      // 先说后想再说：那是两段话，中间必须断开。
      if (handle.content) handle.pendingBreak = true;
      if (text) this.dispatch(handle, { type: "reasoning", text });
      return;
    }
    if (kind === "tool_call") { this.onToolCall(handle, update); return; }
    if (kind === "tool_call_update") { this.onToolCallUpdate(handle, update); return; }
    // usage_update / available_commands_update / notice / plan / current_mode_update 等：
    // 平台没有对应事件，静默忽略（不是错误）。
  }

  private onToolCall(handle: AcpHandle, update: Record<string, unknown>): void {
    const callId = String(update.toolCallId ?? randomUUID());
    const tool = toolName(update);
    handle.toolNames.set(callId, tool);
    // 工具往返就是块边界：它后面的话是新的一段。
    if (handle.content) handle.pendingBreak = true;
    if (handle.startedToolCalls.has(callId)) return;
    handle.startedToolCalls.add(callId);
    this.dispatch(handle, { type: "tool_started", tool, callId, input: update.rawInput ?? update.input });
  }

  private onToolCallUpdate(handle: AcpHandle, update: Record<string, unknown>): void {
    const callId = String(update.toolCallId ?? randomUUID());
    const tool = handle.toolNames.get(callId) ?? toolName(update);
    if (handle.content) handle.pendingBreak = true;
    // 有些 agent 不发 `tool_call` 只发 update：补一个 started，别让 UI 收到孤立的 completed。
    if (!handle.startedToolCalls.has(callId)) {
      handle.startedToolCalls.add(callId);
      this.dispatch(handle, { type: "tool_started", tool, callId, input: update.rawInput });
    }
    if (handle.completedToolCalls.has(callId)) return;
    const status = update.status;
    if (status !== "completed" && status !== "failed") return;
    handle.completedToolCalls.add(callId);
    this.dispatch(handle, { type: "tool_completed", tool, callId, output: toolOutput(update), isError: status === "failed" });
  }

  private onRequest(handle: AcpHandle, method: string, params: unknown): Promise<unknown> {
    if (method === "session/request_permission") return Promise.resolve(permissionOutcome(params, permissionPreset(handle.session.permissions)));
    if (method === "fs/read_text_file") {
      const request = params as { path?: string; line?: number; limit?: number };
      return readTextFile(request);
    }
    if (method === "fs/write_text_file") {
      const request = params as { path?: string; content?: string };
      // 这条链路上平台是**文件代理**：agent 让平台写，平台就得替权限档把关，否则 read-only /
      // workspace-write 只是个界面标签（写工作区外照样成功）。
      return writeTextFile(request, permissionPreset(handle.session.permissions), handle.session.agentPath);
    }
    return Promise.reject(new JsonRpcError(-32601, `method not supported by this client: ${method}`));
  }

  private onExit(handle: AcpHandle, peer: AcpPeer): void {
    if (handle.peer !== peer) return;
    handle.peer = undefined;
    // 这一轮怎么结束不在这里定：通道关闭时 `close()` 已经把在等它的请求全部 reject 了，
    // 结算由那次请求的调用方（`send()`）做——这样「进程在开局前就死了」还有换进程重试的机会。
  }

  // ── 工具 ────────────────────────────────────────────────────────────────────

  private sessionDir(id: string): string {
    return path.join(this.sessionsRoot, this.name, "sessions", id);
  }

  private async persist(session: RuntimeSession): Promise<void> {
    const dir = this.sessionDir(session.id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "runtime-session.json"), `${JSON.stringify(session, null, 2)}\n`, "utf8");
    await writeFile(path.join(dir, "context.json"), `${JSON.stringify({ sessionId: session.id, agentPath: session.agentPath, agentRevision: session.agentRevision, acpSessionId: session.providerMetadata?.acpSessionId }, null, 2)}\n`, "utf8");
  }

  private handleFor(session: RuntimeSession): AcpHandle {
    const handle = this.handles.get(session.id);
    if (!handle) throw new Error(`ACP session not found: ${session.id}`);
    return handle;
  }

  /** 正文增量的唯一出口：同时写进这一轮的存档文本与事件流（两者必须一致，否则落库的和看到的又会不一样）。 */
  private appendChunk(handle: AcpHandle, text: string): void { handle.content += text; this.dispatch(handle, { type: "message_delta", text }); }

  private dispatch(handle: AcpHandle, event: AgentEvent): void {
    for (const listener of handle.listeners) { try { listener(event); } catch { handle.listeners.delete(listener); } }
  }

  /** 只结算**属于这一轮**的终态：令牌对不上说明它已经被取消、新一轮又开始了。 */
  private settleTurn(handle: AcpHandle, turn: number, terminal: AgentEvent): void {
    if (handle.turn !== turn) return;
    this.settle(handle, terminal);
  }

  private settle(handle: AcpHandle, terminal: AgentEvent): void {
    if (!handle.turnActive) return;
    handle.turnActive = false;
    if (handle.watchdog) { clearTimeout(handle.watchdog); handle.watchdog = undefined; }
    this.dispatch(handle, terminal);
    this.armIdle(handle);
  }

  private armIdle(handle: AcpHandle): void {
    this.clearIdle(handle);
    if (this.idleSeconds <= 0) return;
    handle.idleTimer = setTimeout(() => {
      // 空闲太久就把长驻进程收掉；下次说话会重新起（支持 load/resume 的 agent 还能续上会话）。
      handle.peer?.dispose();
      handle.peer = undefined;
    }, this.idleSeconds * 1000);
  }

  private clearIdle(handle: AcpHandle): void {
    if (handle.idleTimer) { clearTimeout(handle.idleTimer); handle.idleTimer = undefined; }
  }
}

interface AcpHandle {
  session: RuntimeSession;
  /** 会话选的平台连接（只用于子进程的地址/凭证；模型仍由 agent 自己选）。 */
  connection?: ModelConnection;
  /** 会话创建时的全部平台连接：连接路由（覆盖层）按它生成。 */
  connections?: ModelConnection[];
  listeners: Set<(event: AgentEvent) => void>;
  turnActive: boolean;
  /** 当前轮次的令牌（见 `send()`）：迟到的响应靠它认出「这一轮已经结束了」。 */
  turn: number;
  /** 最近一次被用到的时间（进程回收按它排 LRU）。 */
  lastUsedAt?: number;
  aborting: boolean;
  content: string;
  /**
   * 下一个正文块开始前要先补一个 `\n\n`（块边界已经过了一个工具往返或一次思考）。
   *
   * ACP 没有 pi 的 `text_start`、也没有 claude 的 `content_block_start`：块边界只能从「中途插进来过一个
   * 非正文更新」推出来。以前这些块被裸拼，结果是存档里 `text` 一个换行都没有、界面渲染成一整块
   * （2026-11-13 实盘）。
   */
  pendingBreak: boolean;
  toolNames: Map<string, string>;
  startedToolCalls: Set<string>;
  completedToolCalls: Set<string>;
  peer?: AcpPeer;
  ready?: Promise<void>;
  /** agent 侧的会话 id（`session/new` 或 `session/load` 得到）。 */
  acpSessionId?: string;
  agentCapabilities?: AcpAgentCapabilities;
  /** agent 在 `session/new` 里给的会话配置选项（模型 / 思考强度…）。 */
  configOptions?: AcpConfigOption[];
  /** 平台这一会话想要的模型（`RuntimeContext.model`）。 */
  model?: string;
  watchdog?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  /** 起这条进程时用的权限档位（权限档改了必须重起进程才算数）。 */
  spawnedPreset?: PermissionPreset;
  systemPromptApplied: boolean;
  /** 正在 `session/load` 续会话：这段时间 agent 会重放历史，重放的帧不算输出（见 `onNotification`）。 */
  resuming?: boolean;
}

/** `session/new` / `session/load` 的返回里平台用得上的部分。 */
interface AcpSessionConfig {
  sessionId?: string;
  configOptions?: AcpConfigOption[];
}

/**
 * ACP 的会话配置选项：agent 说「你能选什么」，平台只在能对上时去设。
 *
 * 形状照 schema 写（`select` 可以是扁平的，也可以按 `group` 分组），但**不写任何 agent 专有字段**：
 * 哪个是模型看 `category`（协议给的语义），哪个是思考强度看 id/名字里的词。
 */
export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string | null;
  type?: string;
  currentValue?: unknown;
  options?: Array<{ value?: string; name?: string; group?: string; options?: Array<{ value?: string; name?: string }> }>;
}

interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: Record<string, unknown>;
  /** `resume` 是 dsh 实现的扩展（`session/resume`），`systemPrompt` 是平台自己的注入点。 */
  sessionCapabilities?: { systemPrompt?: unknown; close?: unknown; resume?: unknown; list?: unknown } | null;
}

interface AcpInitializeResponse {
  protocolVersion?: number;
  agentCapabilities?: AcpAgentCapabilities;
  agentInfo?: { name?: string; version?: string };
}

// ── JSON-RPC over stdio ───────────────────────────────────────────────────────

interface AcpPeerHandlers {
  onNotification(method: string, params: unknown): void;
  onRequest(method: string, params: unknown): Promise<unknown>;
  onExit(): void;
  /**
   * 「平台是怎么起这条命令的」，只在 spawn 失败那一刻取一次。
   *
   * `spawn EFTYPE` / `spawn EINVAL` 这类错误只说了 `CreateProcess` 不开心，一个字也不提是哪个文件、
   * 起法对不对（真实 issue：设置里填的是 `bin\dsh` 那个无扩展名的 node 脚本）。把现场事实苩在
   * 同一句报错后面，用户才能自己看出该换成垫片还是换成 `lib\bin.js`。
   */
  describeTarget?(): string;
}

class JsonRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

/**
 * 通道断了（进程退出 / 被平台关掉）。
 *
 * 和「这一句本身失败」区分开：通道断掉时，如果这一轮还没产出任何东西，平台可以换一条进程重试
 * （典型场景：上一条进程被空闲回收了，用户紧接着又发了一句）。
 */
export class AcpChannelClosedError extends Error {}

/**
 * 一条 ACP 通道：换行分隔的 JSON-RPC 2.0 消息，请求/响应按 id 配对。
 *
 * 手写而不是引 SDK：这是唯一的协议依赖，几十行就能覆盖（协议本身是公开稳定的）；平台接入
 * 外部 CLI 的原则是「不往用户环境里塞东西」，那也包括不为了 100 行编解码多带一个包。
 */
export class AcpPeer {
  private buffer = "";
  private readonly stderr: string[] = [];
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  private closed = false;

  constructor(readonly child: ChildProcess, private readonly handlers: AcpPeerHandlers) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { this.stderr.push(chunk); if (this.stderr.length > 200) this.stderr.shift(); });
    child.once("error", (error) => this.close(new AcpChannelClosedError(`ACP agent 启动失败: ${error.message}${this.handlers.describeTarget ? `\n${this.handlers.describeTarget()}` : ""}`)));
    // 用 `exit` 而不是 `close`：`close` 要等 stdio 全部排空，进程已经被杀掉时可能晚到几十毫秒，
    // 而这段时间里平台会以为它还能用（把请求写进一个已经死掉的管道）。
    child.once("exit", (code, signal) => this.close(new AcpChannelClosedError(`ACP agent 退出（code ${code ?? signal ?? "?"}）${this.stderrTail()}`)));
    child.once("close", (code) => this.close(new AcpChannelClosedError(`ACP agent 退出（code ${code ?? "?"}）${this.stderrTail()}`)));
    // agent 已经退出时再写 stdin 会抛 EPIPE（异步的 `error` 事件，try/catch 拦不住）：通道本来就断了，
    // 真正的失败由 `close` 结算，这里吞掉即可——否则探测一个哑巴 agent 会把整个进程带崩。
    child.stdin?.on("error", () => undefined);
  }

  /** 通道还能用：没被平台关掉，且子进程**确实还活着**（`exitCode`/`signalCode` 一旦有值就再也发不出响应）。 */
  get alive(): boolean { return !this.closed && this.child.exitCode === null && this.child.signalCode === null; }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new AcpChannelClosedError("ACP 通道已关闭"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  dispose(): void {
    this.close(new AcpChannelClosedError("ACP 通道被平台关闭"));
    if (this.child.pid) platform.killTree(this.child, "SIGTERM");
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) this.onLine(line);
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    const id = typeof message.id === "number" ? message.id : undefined;
    const method = typeof message.method === "string" ? message.method : undefined;
    if (method && id === undefined) { this.handlers.onNotification(method, message.params); return; }
    if (method && id !== undefined) { void this.onRequest(id, method, message.params); return; }
    if (id === undefined) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    const error = message.error as { code?: number; message?: string } | undefined;
    if (error) pending.reject(new JsonRpcError(error.code ?? -32603, error.message ?? "ACP 调用失败", message.error));
    else pending.resolve(message.result);
  }

  private async onRequest(id: number, method: string, params: unknown): Promise<void> {
    try {
      this.write({ jsonrpc: "2.0", id, result: await this.handlers.onRequest(method, params) });
    } catch (error) {
      this.write({ jsonrpc: "2.0", id, error: error instanceof JsonRpcError ? { code: error.code, message: error.message, data: error.data } : { code: -32603, message: describeError(error) } });
    }
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) return;
    try { this.child.stdin?.write(`${JSON.stringify(message)}\n`); } catch { /* 进程没了由 close 兜底 */ }
  }

  private close(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.handlers.onExit();
  }

  private stderrTail(): string {
    const tail = this.stderr.join("").trim().split("\n").slice(-4).join("\n");
    return tail ? `\n--- ACP agent stderr ---\n${tail}` : "";
  }
}

// ── 字段解读 ──────────────────────────────────────────────────────────────────

export function permissionPreset(config: RuntimePermissionConfig | undefined): PermissionPreset {
  return config?.preset ?? DEFAULT_PERMISSION_PRESET;
}

/** `connection:<id>:<modelId>` → 那条连接；裸模型 id / `default` 都返回 `undefined`（用 agent 自己的配置）。 */
export function connectionForModel(model: string | undefined, connections: readonly ModelConnection[]): ModelConnection | undefined {
  const parsed = model ? parseConnectionModelId(model) : undefined;
  return parsed ? connections.find((connection) => connection.id === parsed.connectionId) : undefined;
}

/**
 * agent 请求授权时，平台按 session 权限档位在它给的选项里挑一个。
 *
 * 挑法按档位：`danger-full-access` 优先 `allow_always`，`workspace-write` 优先 `allow_once`
 * （只批这一次，agent 每次都问），`read-only` 优先 `reject_once`。挑不到合适的就 `cancelled`，
 * 让 agent 自己知道这条路走不通——比替它猜一个「最接近的」更安全。
 */
export function permissionOutcome(params: unknown, preset: PermissionPreset): { outcome: string; optionId?: string } {
  const request = params as { options?: Array<{ optionId?: string; kind?: string }> } | undefined;
  const options = Array.isArray(request?.options) ? request.options.filter((option) => !!option?.optionId) : [];
  const preference = preset === "read-only" ? ["reject_once", "reject_always"] : preset === "workspace-write" ? ["allow_once", "allow_always"] : ["allow_always", "allow_once"];
  for (const kind of preference) {
    const match = options.find((option) => option.kind === kind);
    if (match?.optionId) return { outcome: "selected", optionId: match.optionId };
  }
  // agent 只给了没标 kind 的选项（协议允许）：按档位的方向挑第一个。
  if (preset !== "read-only" && options[0]?.optionId) return { outcome: "selected", optionId: options[0].optionId };
  return { outcome: "cancelled" };
}

/**
 * 平台想要的模型 / 思考强度 → 应该去调的 `session/set_config_option`。
 *
 * agent 自己说它有什么选项，平台只负责把用户的意图翻成选项里的一个 `value`：
 *
 * - 模型：找 `category === "model"` 的那项（协议给的语义），在扁平/分组的选项里按 value 或名字对；
 * - 思考强度：找 id / 名字 / `category` 里有 `effort`/`reasoning`/`thinking`/`thought` 的那项，value 或名字对得上才设
 *   （真机的 `reasoning_effort` 选项 `category` 就是 `thought_level`；平台是 `low/medium/high/max`，
 *   agent 可能只有 `off/low/high/max`——`medium` 对不上就**不设**，让它用默认值，比硬塞一个最接近的强）。
 *
 * 对不上、找不到、名字歧义都返回空——那不是错误，是「这个 agent 不支持」或者「就按它的默认来」。
 */
export function desiredConfigOptions(wanted: { model?: string; thinkingEffort?: ThinkingEffort; preset?: PermissionPreset }, options: readonly AcpConfigOption[]): Array<{ configId: string; value: string }> {
  const result: Array<{ configId: string; value: string }> = [];
  const modelOption = options.find((option) => option.category === "model") ?? options.find((option) => option.id.toLowerCase() === "model");
  // 「运行时默认模型」= 平台不指定：不发 `set_config_option`，让 agent 用自己配置里的那个
  // （它恰好也有个叫 `default` 的值时，发过去只是多此一举，还可能撞上另一层含义）。
  // 其它模型名原样拿去匹配：agent 侧的值可能是结构化 JSON（dsh 的 `["路由","模型"]`），
  // `matchConfigValue` 会先归一成 `路由/模型` 再对，命中后发回去的仍是它自己的原值。
  const modelWanted = wanted.model && !isRuntimeDefaultModel(wanted.model) ? wanted.model : undefined;
  const modelValue = modelWanted && modelOption ? matchConfigValue(modelOption, modelWanted) : undefined;
  if (modelOption && modelValue) result.push({ configId: modelOption.id, value: modelValue });
  const effortOption = options.find((option) => /effort|reasoning|thinking|thought/i.test(`${option.id} ${option.name ?? ""} ${option.category ?? ""}`));
  const effortValue = wanted.thinkingEffort && effortOption ? matchConfigValue(effortOption, wanted.thinkingEffort) : undefined;
  if (effortOption && effortValue) result.push({ configId: effortOption.id, value: effortValue });
  // 权限档：`mode` 选项（`category: "mode"`，claude-agent-acp 报的就是这一组）是 ACP 里唯一
  // 能让「工作区 / 完全访问」真的差起来的杠杆——不设它，两档在行为上没有区别。
  const modeOption = options.find((option) => option.category === "mode") ?? options.find((option) => option.id.toLowerCase() === "mode");
  const modeValue = wanted.preset ? matchPermissionMode(wanted.preset, modeOption) : undefined;
  if (modeOption && modeValue) result.push({ configId: modeOption.id, value: modeValue });
  return result;
}

/**
 * 权限档 → agent 的 `mode` 选项值。
 *
 * 候选值来自协议里常见的那几档（claude-agent-acp：`default / acceptEdits / plan / auto /
 * bypassPermissions`）：只在这个 agent **真的报了这个值**时才设，找不到就返回 `undefined`
 * （保持 agent 自己的默认档，不硬塞一个语义不一样的值）。
 */
export function matchPermissionMode(preset: PermissionPreset, option: AcpConfigOption | undefined): string | undefined {
  if (!option) return undefined;
  const preference = preset === "read-only" ? ["plan", "default"] : preset === "workspace-write" ? ["acceptEdits", "auto", "default"] : ["bypassPermissions", "auto"];
  for (const candidate of preference) {
    const matched = matchConfigValue(option, candidate);
    if (matched) return matched;
  }
  return undefined;
}

/** 在（可能是分组的）选项里找一个能代表 `token` 的值：先全等，再唯一包含，含得很杂就放弃。 */
function matchConfigValue(option: AcpConfigOption, token: string): string | undefined {
  const flat: Array<{ value: string; name: string; path?: string }> = [];
  for (const entry of option.options ?? []) {
    if (Array.isArray(entry.options)) {
      for (const nested of entry.options) if (nested.value) flat.push({ value: nested.value, name: nested.name ?? "", path: modelIdOfValue(nested.value) });
    } else if (entry.value) {
      flat.push({ value: entry.value, name: entry.name ?? "", path: modelIdOfValue(entry.value) });
    }
  }
  if (!flat.length) return undefined;
  // 平台侧的模型 id 可能带命名空间（`deepseek-official/deepseek-v4-flash`）：整串和末段都试。
  const tokens = [token, token.split("/").pop() ?? token].map((item) => item.trim().toLowerCase()).filter(Boolean);
  for (const candidate of tokens) {
    // 结构化值（dsh 的 `["路由","模型"]`）要先归一成 `路由/模型` 再比：否则同名模型分属两条
    // 路由时，只能靠末段或显示名去猜，猜错就是把请求发到另一个连接上。
    const exact = flat.find((entry) => entry.value.toLowerCase() === candidate || entry.path?.toLowerCase() === candidate || entry.name.toLowerCase() === candidate);
    if (exact) return exact.value;
  }
  for (const candidate of tokens) {
    const partial = flat.filter((entry) => entry.value.toLowerCase().includes(candidate) || entry.name.toLowerCase().includes(candidate));
    if (partial.length === 1) return partial[0].value;
  }
  return undefined;
}

function toolName(update: Record<string, unknown>): string {
  for (const value of [update.name, update.title, update.kind]) if (typeof value === "string" && value.trim()) return value.trim();
  return "tool";
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOfContent).join("");
  if (!content || typeof content !== "object") return "";
  const block = content as { type?: string; text?: string };
  return block.type === "text" && typeof block.text === "string" ? block.text : "";
}

function toolOutput(update: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      const content = item as { type?: string; content?: unknown; newText?: string };
      if (content?.type === "content") parts.push(textOfContent(content.content));
      else if (content?.type === "diff" && typeof content.newText === "string") parts.push(content.newText);
    }
  }
  const text = parts.join("").trim();
  if (text) return text;
  if (update.rawOutput !== undefined) { try { return JSON.stringify(update.rawOutput); } catch { return undefined; } }
  return undefined;
}

async function readTextFile(params: unknown): Promise<{ content: string }> {
  const request = params as { path?: string; line?: number; limit?: number };
  if (!request?.path) throw new JsonRpcError(-32602, "fs/read_text_file 缺少 path");
  const raw = await readFile(request.path, "utf8").catch((error) => { throw new JsonRpcError(-32603, `读不到文件 ${request.path}: ${describeError(error)}`); });
  if (request.line === undefined && request.limit === undefined) return { content: raw };
  const lines = raw.split("\n");
  const start = Math.max(0, (request.line ?? 1) - 1);
  return { content: lines.slice(start, request.limit === undefined ? undefined : start + request.limit).join("\n") };
}

async function writeTextFile(params: unknown, preset: PermissionPreset, agentPath: string): Promise<Record<string, never>> {
  const request = params as { path?: string; content?: string };
  if (!request?.path) throw new JsonRpcError(-32602, "fs/write_text_file 缺少 path");
  // 平台不是「转发文件」而是**替 agent 写文件**（用的还是平台自己的权限）：档位必须在这里生效。
  if (preset === "read-only") throw new JsonRpcError(-32601, "read-only 会话不提供 fs/write_text_file");
  if (preset === "workspace-write" && !(await withinRoot(request.path, agentPath))) {
    throw new JsonRpcError(-32603, `workspace-write 会话只能写工作区内的文件：${request.path}`);
  }
  await mkdir(path.dirname(request.path), { recursive: true }).catch(() => undefined);
  await writeFile(request.path, request.content ?? "", "utf8").catch((error) => { throw new JsonRpcError(-32603, `写不进文件 ${request.path}: ${describeError(error)}`); });
  return {};
}

/**
 * `target` 是否落在 `root` 里。
 *
 * 用真实路径比：`..` 与符号链接都不能把结论带出工作区；目标文件还没建出来时，取它最近的已存在
 * 祖先比（`a/b/new.txt` 去比 `a/b` 的真实路径）。比的是路径边界，不是字符串前缀（`/x/agent2`
 * 不能被 `/x/agent` 放过）。
 */
async function withinRoot(target: string, root: string): Promise<boolean> {
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  let current = path.resolve(target);
  const missing: string[] = [];
  for (let depth = 0; depth < 32; depth += 1) {
    const real = await realpath(current).catch(() => undefined);
    if (real) {
      const candidate = path.join(real, ...[...missing].reverse());
      return candidate === realRoot || candidate.startsWith(`${realRoot}${path.sep}`);
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    missing.push(path.basename(current));
    current = parent;
  }
  return false;
}

function describeError(error: unknown): string {
  if (error instanceof JsonRpcError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * 「到哪找这个运行时的可执行文件」的标准环境变量名：`RUNTIME_<名字>_COMMAND`（与设置页文案同源）。
 * 名字里带连字符（`claude-acp` / `dsh-acp`）时换成下划线：环境变量名不允许 `-`。
 */
function commandEnvName(name: string): string {
  return `RUNTIME_${name.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_COMMAND`;
}

/** ACP 协议版本：平台实现的是 v1（`initialize` 里声明，agent 不接受会报错）。 */
export const ACP_PROTOCOL_VERSION = 1;
/** 单轮上限：给到一天，让长任务跑；真正的取消权在用户手里。 */
export const DEFAULT_ACP_TURN_TIMEOUT_SECONDS = DEFAULT_TIMEOUT_SECONDS;
/**
 * 空闲多久把长驻 agent 进程收掉（秒）。
 *
 * 15 分钟而不是 1 小时：ACP 的 agent 是常驻 node 服务（`claude-acp` 还会再拉起用户自己的
 * `claude`），每条挂着的会话就是两份内存；而回收已经很便宜——下次说话会重新起进程并把历史
 * 接回来（见 `resumeInto`）。
 */
export const DEFAULT_ACP_IDLE_SECONDS = 900;
/** 同时存活的 agent 进程上限：超出就把最久没说话的会话进程收掉（见 `reapPeers`）。 */
export const MAX_ACP_LIVE_PEERS = 8;
/** 探测出来之后算「还新鲜」多久：模型列表很少变，不值得反复 spawn agent。 */
export const ACP_MODEL_PROBE_TTL_MS = 10 * 60_000;
/** 探不到（agent 不认这个协议 / 没装好）时缓多久：让用户修好之后能在两分钟内看到结果。 */
export const ACP_MODEL_PROBE_FAILURE_TTL_MS = 2 * 60_000;
/** 探测一次的上限：起进程 + initialize + session/new，真 agent 是秒级。 */
export const ACP_MODEL_PROBE_TIMEOUT_MS = 8_000;
/** 关探测会话的上限：close 只是礼貌性清理，卡住不值得等。 */
export const ACP_MODEL_PROBE_CLOSE_TIMEOUT_MS = 1_000;

/**
 * agent 在 `session/new` 里报的会话配置选项 → 平台模型列表。
 *
 * 只认**协议说是模型**的那一项（`category: "model"`，退而取 id 为 `model` 的），不去猜别的名字。
 * 值的形状两种都支持：裸字符串（`"m2"`）和结构化 id（dsh 报的是 `["deepseek-official","deepseek-v4-flash"]`
 * 这种 JSON 串）——后者读成 `deepseek-official/deepseek-v4-flash`，既是人能认的 id，也能反查回原值
 * （见 `matchConfigValue`：整串对不上就按末段对，命中就发**原始**那个值）。
 */
export function modelsFromConfigOptions(options: readonly AcpConfigOption[] | undefined, detail: string): RuntimeModel[] {
  const modelOption = options?.find((option) => option.category === "model") ?? options?.find((option) => option.id.toLowerCase() === "model");
  if (!modelOption) return [];
  const entries: Array<{ value: string; name: string }> = [];
  for (const entry of modelOption.options ?? []) {
    if (Array.isArray(entry.options)) {
      for (const nested of entry.options) if (nested?.value) entries.push({ value: nested.value, name: nested.name ?? "" });
    } else if (entry.value) {
      entries.push({ value: entry.value, name: entry.name ?? "" });
    }
  }
  const seen = new Set<string>();
  const models: RuntimeModel[] = [];
  for (const entry of entries) {
    const id = modelIdOfValue(entry.value);
    // 「默认」是平台的保留 id（它的意思是「不指定」），agent 自己也有一个叫 default 的值时不能再列一遍。
    if (!id || isRuntimeDefaultModel(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, detail });
  }
  return models;
}

/** 配置选项的值 → 平台模型 id：裸值原样用，`[provider, model]` 这种结构化值读成 `provider/model`。 */
function modelIdOfValue(value: string): string | undefined {
  const raw = value.trim();
  if (!raw) return undefined;
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const parts = parsed.filter((part): part is string => typeof part === "string" && !!part.trim());
        if (parts.length) return parts.join("/");
      } else if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const parts = [record.provider, record.model ?? record.id].filter((part): part is string => typeof part === "string" && !!part.trim());
        if (parts.length) return parts.join("/");
      }
    } catch { /* 不是 JSON：当裸值用 */ }
  }
  return raw;
}

/** 只在协议往返上加个上限：agent 卡住时探测要能收场，不能把列表接口一起拖死。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ACP 调用超时（${ms}ms）`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

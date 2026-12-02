import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { platform } from "../../../../platforms/index.js";
import type { AgentEvent, AgentEventUnsubscribe, AgentInput, RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimePermissionConfig, RuntimeModel, RuntimeSession } from "../types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../types.js";
import type { ModelConnection } from "../../model-connections/types.js";
import { DEFAULT_CONTEXT_WINDOW, defaultMaxOutputTokens, discoverOpenAICompatibleModels, isRuntimeDefaultModel, knownModelInput, resolveModelLimits, parseConnectionModelId, runtimeDefaultModel, toConnectionModel } from "../model-catalog.js";
import { describeCommandStart, findExecutableOnPath } from "../commands.js";
import { contractInvocation, contractMissingMessage, contractStatusFor, contractTask, contractVersionNote, loadContract, renderContractConfig, type RuntimeContractStatus } from "../contract.js";

/**
 * DSH 适配器：**spawn `dsh` CLI**（用户自己装的那份优先，没有就用随包那份）。
 *
 * ## 为什么不是 SDK
 *
 * 以前这里是 `DshSdkRuntimeAdapter`：平台自带 `@deepseek-ai/dsh-sdk-client`，并且**把平台自己的插件
 * 装进用户的 dsh 目录**（`common/dsh-extension` + `provision-dsh.mjs` 写 `profiles/proto-agent/`）。
 * 两条都违反了接入一条外部 CLI 的原则：平台只应该「扫到 → 会调 → 调用」，不该往用户环境里塞任何东西。
 * 换成 CLI 之后，平台**没有一个 `@deepseek-ai/*` 的 import**，也不往 `$DSH_HOME` 写 profile/插件
 * （profile 由 dsh 自己在首次启动时生成，见 `vendor-dsh.mjs` 头注释里实测过的那一条）——
 * 用户 `dsh --version` 能跑，平台就能用它。
 *
 * ## 随包 dsh（`vendor/dsh`）
 *
 * 「没装 dsh 就用不了」这件事本身是个产品缺陷，不是特性：`vendor-dsh.mjs` 把 dsh 剪成约 27MB 随包带走，
 * 于是开箱即用。它只是 `resolveDshBin` 的**第四个落点**：用户自己装了 dsh 的机器仍然用他那份，
 * 平台不顶掉用户的选择（也就不用替他的 `$DSH_HOME` 操心）。
 *
 * ## 调用形状
 *
 *     每轮：<契约的 invoke.args> [--patch <本session 的配置文档>] [--session-id <id>] -
 *
 * **参数不在这个文件里**：基础开关、`--patch` 那份文档长什么样、三档权限各对应什么、四档思考强度
 * 映射到什么，全部来自**运行时契约**（`<runtimeRoot>/dsh/contract.json`，接入时由元智能体探一次、
 * 冻结下来——见 `contract.ts`）。这里只负责两件平台侧的事：
 *
 * 1. **事件流解读**：`--json` 的按行事件怎么变成平台统一事件（`onEvent`）。它的语义（比如
 *    `turn_end.reason` 是唯一的失败信号）写在平台代码里、有测试守着，所以不要求元智能体重写一份
 *    （`ProviderFactory.outputMappingInAdapter`）。
 * 2. **模型目录**：dsh 自带的模型 + 平台连接里能走的模型（`listModels`）。
 *
 * 会话相关的取值（模型 / 思考强度 / 权限档 / 连接地址与密钥）按契约的 `config` 片段渲染成一份
 * 每轮的配置文档——dsh 的 CLI 只接受 `--profile/--patch/--json/--session-id`，没有 `--model` 这类
 * 口子，模型与权限都在插件配置层，所以它们的“参数形状”只能靠契约的 `config` 那一层表达。
 *
 * - 任务走 **stdin**（契约里的 `invoke.taskArg` 就是末尾那个 `-`），不进 argv：命令行是用户可见的
 *   进程表，长提示词不该出现在那里。
 * - `--json` 是**按行 JSON 事件流**：`session` 开头、`final` 结尾，中间 `status`/`text`/`thinking`/
 *   `tool_call`/`tool_result`/`error`（见 `onEvent`）。
 * - 跨轮连续性靠 dsh 自己的 Session：首轮 `session` 事件给出 `session-<uuid>`，之后每轮
 *   `--session-id <id>` 沿用，平台只发新增那一句——与 pi-sdk / claude 对外行为一致。
 *   沿用要求**同一个 cwd**（dsh 记录并比对），所以每轮都以 `agentPath` 为 cwd 起进程。
 *
 * ## 能力边界（如实声明，别多也别少）
 *
 * - `streaming: true` 但粒度是**步骤级**：`text`/`thinking` 来自已提交的 assistant 消息，
 *   dsh 文档明确「在步骤提交时到达，而不是逐 token」。实时逐字只有 stderr 上的推理增量
 *   （`dsh: reasoning:`），平台不解析——那是给人看的诊断通道，不是协议。
 * - 工具事件是真的：`tool_call` → `tool_started`，`tool_result` → `tool_completed`。
 * - `cancel: true`：每轮一个进程，kill 进程树即取消。
 * - `pathSandbox: true`：permission preset 真的映射到 dsh 的 sandbox 档位。
 */
export class DshCliRuntimeAdapter implements RuntimeAdapter {
  readonly name: string;
  /** 这一轮真正要起的 dsh。外接那份坏了的时候会被换成随包那份（见 `healthCheck`），所以不是 readonly。 */
  private binary: string | undefined;
  /** 随包那份的入口（`vendor/dsh/…/lib/bin.js`）；与外接不同且存在时只当**兜底**用。 */
  private readonly bundledBinary: string | undefined;
  private readonly sessionsRoot: string;
  private readonly environment: Record<string, string>;
  private readonly timeoutSeconds: number;
  private readonly modelList: string[];
  private readonly fallbackModel: string | undefined;
  private readonly handles = new Map<string, DshHandle>();
  /** 诊断用的版本缓存（见 `liveVersion`）；可用性/契约状态不走它。 */
  private versionCache?: { at: number; value: string | undefined };

  constructor(options: { name?: string; command?: string; sessionsRoot: string; environment?: Record<string, string>; timeoutSeconds?: number; models?: string[]; model?: string; bundledFrom?: string; env?: NodeJS.ProcessEnv } = { sessionsRoot: "." }) {
    this.name = options.name ?? "dsh";
    this.binary = resolveDshBin(options.command, options.env ?? process.env);
    // 兜底只在「自动扫到的那份不可用」时出场（见 `healthCheck`）：用户自己装的 dsh 还能跑就继续用他的。
    // **显式填的路径不算**：那是用户在设置里指定的，跑不起来要如实报错，不能被随包那份静默顶掉。
    // `bundledFrom` / `env` 只给测试用（默认从本文件往上找，源码与发行包的深度不同，见 `bundledDshBin`）。
    const bundled = options.command?.trim() ? undefined : bundledDshBin(options.bundledFrom);
    this.bundledBinary = bundled && bundled !== this.binary ? bundled : undefined;
    this.sessionsRoot = options.sessionsRoot;
    this.environment = { ...options.environment };
    // dsh 的 bash 工具靠**PATH 上真有 `bash`**（它直接跑 `bash -c`）。Windows 上 Git for Windows 只把
    // `Git\cmd`（里面只有 git.exe）放进 PATH，于是会话里就变成「模型说：我没有命令执行工具」——
    // 文件/网页工具都在，单缺最常用的那个，用户根本看不出是环境问题。平台已经能把 bash 找出来
    // （`piShell.bashPath`，pi-sdk 走的是同一条），这里把它的目录补到 PATH 最前面，两个运行时用同一份。
    const bashPath = platform.piShell.bashPath;
    if (bashPath) {
      const dir = path.dirname(bashPath);
      // Windows 上 `process.env` 的键名大小写不敏感（`Path`/`PATH` 是同一个），所以统一写 "PATH" 就够。
      const key = Object.keys(this.environment).find((name) => name.toLowerCase() === "path") ?? "PATH";
      const current = this.environment[key] ?? process.env[key] ?? "";
      if (!current.split(path.delimiter).includes(dir)) this.environment[key] = current ? `${dir}${path.delimiter}${current}` : dir;
    }
    this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_DSH_TURN_TIMEOUT_SECONDS;
    this.modelList = options.models ?? [];
    this.fallbackModel = options.model;
  }

  capabilities(): RuntimeCapabilities {
    return { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: true };
  }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    // 「运行时默认模型」：dsh 自己的路由（用户 `dsh` 配置里的 `agent-default-model`）说了算，平台
    // 这一轮不写模型、也不挑任何平台连接（见 `send` 里 `runtimeDefault` 对 config 片段的影响）。
    const runtimeDefault = isRuntimeDefaultModel(context.model);
    const resolved = runtimeDefault ? undefined : await this.resolveModel(context.model, context.connections ?? []);
    const session: RuntimeSession = {
      id: randomUUID(),
      runtime: this.name,
      agentPath: context.agentPath,
      agentRevision: context.agentRevision,
      createdAt: new Date().toISOString(),
      providerMetadata: resolved ? { model: resolved.model, ...(resolved.provider ? { provider: resolved.provider } : {}) } : {},
      permissions: context.permissions,
      thinkingEffort: context.thinkingEffort,
    };
    const dir = path.join(this.sessionsRoot, this.name, "sessions", session.id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "runtime-session.json"), `${JSON.stringify(session, null, 2)}\n`, "utf8");
    await writeFile(path.join(dir, "context.json"), `${JSON.stringify({ sessionId: session.id, agentPath: session.agentPath, agentRevision: session.agentRevision, thinkingEffort: session.thinkingEffort }, null, 2)}\n`, "utf8");
    this.handles.set(session.id, { session, connection: resolved?.connection, runtimeDefault, listeners: new Set(), expecting: false, aborting: false, content: "", toolNames: new Map(), stderr: [] });
    return session;
  }

  async resumeSession(id: string): Promise<RuntimeSession> {
    const existing = this.handles.get(id);
    if (!existing) throw new Error(`DSH runtime session is not resumable across processes: ${id} (rebuild)`);
    return existing.session;
  }

  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe {
    const handle = this.handleFor(session);
    handle.listeners.add(listener);
    return () => handle.listeners.delete(listener);
  }

  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    const handle = this.handleFor(session);
    if (handle.expecting) throw new Error(`DSH session is busy: ${session.id}`);
    handle.expecting = true;
    handle.aborting = false;
    handle.content = "";
    handle.stderr = [];
    handle.turnEndReason = undefined;
    if (!this.binary) {
      this.settle(handle, { type: "agent_error", message: "找不到 dsh 可执行文件：请在本机安装 DSH（npm i -g @deepseek-ai/dsh）" });
      return;
    }

    // 参数形状来自**契约**：这个文件不知道 dsh 的命令行长什么样（基础开关、`--patch` 文档、权限档、
    // 四档思考强度全在契约里）。每次发送都重读（几十字节），所以“刚接入完、不用重启平台”是真的。
    const { contract, problems } = loadContract(this.sessionsRoot, this.name);
    if (!contract) {
      this.settle(handle, { type: "agent_error", message: contractMissingMessage({ runtime: this.name, command: this.binary, runtimeRoot: this.sessionsRoot, problems }) });
      return;
    }

    const permission: RuntimePermissionConfig = session.permissions ?? { preset: "workspace-write", approval: "never" };
    const resolved = resolveHandleModel(session);
    // “运行时默认模型”（dsh 自己配置里的路由）下，平台一个模型字段都不写——不是特判掉的，
    // 而是 `config` 里那两组片段（`connection` / `cli`）本来就不会命中。
    const hasModel = !handle.runtimeDefault && !!resolved.model;
    const modelInput = hasModel && handle.connection ? await knownModelInput(handle.connection, resolved.model) : undefined;
    // The endpoint's own limits, when discovery reported them: writing the platform fallback over a
    // reported 1M-token window makes dsh compact and cap output as if it were a 128k model.
    const limits = hasModel && handle.connection ? resolveModelLimits(handle.connection, resolved.model) : { contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: defaultMaxOutputTokens(DEFAULT_CONTEXT_WINDOW) };
    const rendered = renderContractConfig(contract, {
      model: hasModel ? resolved.model : undefined,
      provider: hasModel && !handle.connection ? resolved.provider : undefined,
      connectionId: hasModel ? handle.connection?.id : undefined,
      baseUrl: hasModel ? handle.connection?.baseUrl : undefined,
      apiKey: hasModel ? handle.connection?.apiKey : undefined,
      permission: permission.preset,
      effort: handle.effortRejected ? undefined : session.thinkingEffort,
      contextWindow: limits.contextWindow,
      maxOutputTokens: limits.maxTokens,
      modelInput,
    });
    const extraEnv: Record<string, string> = { ...(rendered?.secrets ?? {}) };
    let configPath: string | undefined;
    if (rendered) {
      if (rendered.env) extraEnv[rendered.env] = rendered.text;
      else if (rendered.fileName) {
        const dir = path.join(this.sessionsRoot, this.name, "sessions", session.id);
        configPath = path.join(dir, rendered.fileName);
        try {
          await mkdir(dir, { recursive: true });
          await writeFile(configPath, rendered.text, "utf8");
        } catch (error) {
          this.settle(handle, { type: "agent_error", message: `DSH 配置文档写不进去: ${error instanceof Error ? error.message : String(error)}` });
          return;
        }
      }
    }

    const args = contractInvocation(contract, {
      model: hasModel ? resolved.model : undefined,
      effort: handle.effortRejected ? undefined : session.thinkingEffort,
      permission: permission.preset,
      configPath,
    });
    // 会话 id 与任务标记的顺序由平台定（id 在前、标记最后），具体开关名由契约给。
    if (contract.session?.flag && handle.conversationId) args.push(contract.session.flag, handle.conversationId);
    const task = contractTask(contract);
    if (task === "stdin" && contract.invoke.taskArg) args.push(contract.invoke.taskArg);
    if (task === "argv") args.push(input.text);

    const invocation = platform.cliInvocation(this.binary);
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd: existsSync(session.agentPath) ? session.agentPath : undefined,
      env: { ...process.env, ...this.environment, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
      ...platform.childSpawnOptions(),
    });
    handle.child = child;
    const watchdog = setTimeout(() => {
      if (!handle.expecting) return;
      // 超时不是用户取消：kill 进程树后按错误结算（取消走 abort()，报 run_cancelled）。
      if (handle.child?.pid) platform.killTree(handle.child, "SIGTERM");
      this.settle(handle, { type: "agent_error", message: `DSH turn timed out after ${this.timeoutSeconds}s` });
    }, Math.max(1, this.timeoutSeconds * 1000));
    handle.watchdog = watchdog;

    let buffered = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffered += chunk;
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) this.onEvent(handle, line);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { handle.stderr.push(chunk); if (handle.stderr.length > 200) handle.stderr.shift(); });
    child.once("error", (error) => { if (handle.child !== child) return; this.settle(handle, { type: "agent_error", message: `dsh 启动失败: ${error.message}\n${describeCommandStart(this.binary ?? "dsh")}` }); });
    child.once("close", (code) => {
      // 只有**当前这一轮**的进程能结算这一轮：上一轮的进程可能在下一轮开始后才退出。
      if (handle.child !== child) return;
      if (buffered.trim()) this.onEvent(handle, buffered);
      if (!handle.expecting) return;
      if (handle.aborting) { this.settle(handle, { type: "run_cancelled" }); return; }
      const tail = handle.stderr.join("").trim().split("\n").slice(-4).join("\n");
      const detail = tail ? `\n--- dsh stderr ---\n${tail}` : "";
      const message = `dsh 退出（code ${code ?? "?"}）${detail}${this.effortHint(handle, tail)}`;
      // 失败时附一句“契约是按哪一版冻结的”：平台不猜参数（报错原样给出），但能说清什么时候该重新接入。
      void this.liveVersion().then((live) => this.settle(handle, { type: "agent_error", message: `${message}${contractVersionNote(contract.cliVersion, live)}` })).catch(() => this.settle(handle, { type: "agent_error", message }));
    });

    if (task === "stdin") child.stdin?.write(input.text);
    child.stdin?.end();
  }

  async abort(session: RuntimeSession): Promise<void> {
    const handle = this.handles.get(session.id);
    if (!handle) return;
    handle.aborting = true;
    if (handle.child?.pid) platform.killTree(handle.child, "SIGTERM");
    // 立刻结算，不等进程 close（同 codex/claude 适配器）：进程没起来或已经没了时，等下去就是一直挂着。
    if (handle.expecting) this.settle(handle, { type: "run_cancelled" });
  }

  async disposeSession(id: string): Promise<void> {
    const handle = this.handles.get(id);
    if (!handle) return;
    this.handles.delete(id);
    if (handle.watchdog) clearTimeout(handle.watchdog);
    if (handle.child?.pid) platform.killTree(handle.child, "SIGTERM");
  }

  async healthCheck(): Promise<boolean> {
    // 「扫描」：本机装没装 dsh。没装就如实不可用（平台不带它，也不假装有）。**每次都现探**：
    // 用户刚把它卸了，界面不该还显示可用。
    if (this.binary && await this.probe(this.binary)) return true;
    // 外接那份在 PATH 上、但已经跑不起来了（卸了一半、npm 垫片指向已删的入口、PATH 上留了个空壳…）：
    // 这不是「平台没有 dsh」，随包里还有一份。换过去再探一次，成功就之后都用它——
    // 否则一台机器上 dsh 装坏了就整条通道陪葬，而这恰好是随包最该顶上来的场景。
    const fallback = this.bundledBinary;
    if (!fallback) return false;
    if (!await this.probe(fallback)) return false;
    console.warn(`[dsh] 外接 dsh 不可用（${this.binary ?? "未找到"}），改用随包版本：${fallback}`);
    this.binary = fallback;
    return true;
  }

  /** 拿某个入口跑一次 `--version`：跑得起来（退出码 0）就算可用。 */
  private probe(binary: string): Promise<boolean> {
    return new Promise((resolve) => {
      const invocation = platform.cliInvocation(binary);
      const child = spawn(invocation.command, [...invocation.prefixArgs, "--version"], { stdio: "ignore", env: { ...process.env, ...this.environment }, ...platform.childSpawnOptions() });
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
  }

  /**
   * 契约状态：**没接入** / **坏了** / **要重做**（用户换了 dsh 版本）/ **就绪**。
   *
   * 算法在 `contract.ts` 的 `contractStatusFor`，与 `claude` 共用一份——这个适配器只提供
   * “实况版本是多少”（`probeVersion`，与 `healthCheck` 同一条探法）。
   */
  async contractStatus(): Promise<RuntimeContractStatus> {
    return contractStatusFor(this.sessionsRoot, this.name, await this.probeVersion());
  }

  /**
   * dsh 自带的模型（runtime.yaml 里写的 `provider/model`）+ 每条平台连接里能走 OpenAI 兼容协议的模型。
   * 连接选中的模型经契约的 `config` 里 `connection` 那组片段注册成 dsh 的一条 provider 路由。
   */
  async listModels(connections: ModelConnection[]): Promise<RuntimeModel[]> {
    const result: RuntimeModel[] = [runtimeDefaultModel("DSH")];
    result.push(...this.modelList.map((id) => ({ id, name: id.split("/").slice(1).join("/") || id, detail: "DSH" })));
    result.push(...(await Promise.all(connections.map(async (connection) => {
      try { return await Promise.all((await discoverOpenAICompatibleModels(connection)).map((model) => toConnectionModel(connection, model, "DSH"))); }
      catch { return [] as RuntimeModel[]; }
    }))).flat());
    return [...new Map(result.map((model) => [model.id, model])).values()];
  }

  /**
   * 跑一次 `--version`，拿到它的原样输出；跑不起来（没装、路径错、卡住、非零退出）就是 `undefined`。
   *
   * 它同时是两个问题的答案：**这个运行时能不能用**（`healthCheck`）与**契约是不是还对着这一版**
   * （`contractStatus`）。所以只留这一条探法，两处都从它走，不会出现“能跑但版本对不上”的第三种状态。
   */
  private probeVersion(): Promise<string | undefined> {
    const binary = this.binary;
    if (!binary) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: string | undefined): void => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      const invocation = platform.cliInvocation(binary);
      const child = spawn(invocation.command, [...invocation.prefixArgs, "--version"], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...this.environment }, ...platform.childSpawnOptions() });
      let output = "";
      const timer = setTimeout(() => { if (child.pid) platform.killTree(child, "SIGTERM"); done(undefined); }, VERSION_TIMEOUT_MS);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => { output += chunk; });
      child.once("error", () => done(undefined));
      child.once("close", (code) => done(code === 0 ? output.trim() || undefined : undefined));
    });
  }

  /**
   * 现装版本，带 5 分钟缓存：**只给诊断用**（把“契约是按哪一版冻的”附在失败信息后面），不在每轮
   * 的关键路径上。可用性/契约状态那两处**不**走缓存——用户刚卸掉 dsh 时，界面不该还在说可用。
   */
  private async liveVersion(): Promise<string | undefined> {
    if (this.versionCache && Date.now() - this.versionCache.at < VERSION_CACHE_MS) return this.versionCache.value;
    const value = await this.probeVersion();
    this.versionCache = { at: Date.now(), value };
    return value;
  }

  private handleFor(session: RuntimeSession): DshHandle {
    const handle = this.handles.get(session.id);
    if (!handle) throw new Error(`DSH session not found: ${session.id}`);
    return handle;
  }

  /** 一行 JSON 事件 → 平台统一事件（字段名照 `dsh --profile headless --help` 与实测输出）。 */
  private onEvent(handle: DshHandle, line: string): void {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    if (!handle.expecting || handle.aborting) return;
    const type = event.type;
    if (type === "session") {
      const id = typeof event.sessionId === "string" ? event.sessionId : undefined;
      if (id) handle.conversationId = id;
      this.dispatch(handle, { type: "agent_started" });
      return;
    }
    if (type === "text") {
      const text = typeof event.text === "string" ? event.text : "";
      if (text) { handle.content += (handle.content ? "\n\n" : "") + text; this.dispatch(handle, { type: "message_delta", text }); }
      return;
    }
    if (type === "thinking") {
      const text = typeof event.text === "string" ? event.text : "";
      if (text) this.dispatch(handle, { type: "reasoning", text });
      return;
    }
    if (type === "tool_call") {
      const callId = String(event.callId ?? randomUUID());
      const tool = String(event.tool ?? "tool");
      handle.toolNames.set(callId, tool);
      this.dispatch(handle, { type: "tool_started", tool, callId, input: event.input });
      return;
    }
    if (type === "tool_result") {
      const callId = String(event.callId ?? randomUUID());
      const failed = typeof event.status === "string" && event.status !== "completed";
      const tool = String(event.tool ?? handle.toolNames.get(callId) ?? "tool");
      handle.toolNames.delete(callId);
      this.dispatch(handle, { type: "tool_completed", tool, callId, output: describeToolResult(event), isError: failed });
      return;
    }
    if (type === "status") {
      // `turn_end` 的 reason 是**唯一的失败信号**：轮次内失败也会以（常常为空的）final 结束，
      // 没有 error 事件、退出码才给 1。先记下来，等 final 到达时按它决定结算成完成还是错误。
      if (event.phase === "turn_end") handle.turnEndReason = event.reason;
      return;
    }
    if (type === "final") {
      const reason = describeTurnEnd(handle.turnEndReason);
      const text = typeof event.text === "string" && event.text ? event.text : handle.content.trim();
      if (reason) { this.settle(handle, { type: "agent_error", message: `DSH 轮次未完成（${reason}）${text ? `\n${text}` : ""}` }); return; }
      this.settle(handle, { type: "agent_completed", content: typeof event.text === "string" ? event.text : text });
      return;
    }
    if (type === "error") {
      this.settle(handle, { type: "agent_error", message: typeof event.message === "string" ? event.message : "dsh error" });
      return;
    }
    // 未知事件类型（dsh 升级后新增的）只记一行，不当错误：协议是向前兼容的。
    console.warn(`[dsh] unknown event: ${line.slice(0, 300)}`);
  }

  /**
   * 思考强度不被接受时给用户一句可操作的话。
   *
   * dsh 的 `reasoningEffort` 是 **provider 自有**的字符串：平台连接是我们自己声明的（`reasoningEfforts`
   * 写了全部四档，一定通过校验），但 dsh 自带路由的模型可能只认一部分档位，拒绝就发生在请求时。
   * 这时平台已经把这个 session 的强度关掉（下一轮 patch 不再写 `reasoningEffort`），所以正确的动作是
   * 「重发」而不是「改设置后重发」——把这句话直接附在错误里。
   */
  private effortHint(handle: DshHandle, stderr: string): string {
    if (!handle.effortRejected && /reasoning effort|reasoning_effort|does not support/i.test(stderr)) {
      handle.effortRejected = true;
      return "\n（这个模型不接受所选的思考强度：已改为跟随模型默认，请重发这条消息。）";
    }
    return "";
  }

  private dispatch(handle: DshHandle, event: AgentEvent): void {
    for (const listener of handle.listeners) { try { listener(event); } catch { handle.listeners.delete(listener); } }
  }

  private settle(handle: DshHandle, terminal: AgentEvent): void {
    if (!handle.expecting) return;
    handle.expecting = false;
    handle.aborting = false;
    handle.child = undefined;
    if (handle.watchdog) { clearTimeout(handle.watchdog); handle.watchdog = undefined; }
    this.dispatch(handle, terminal);
  }

  /**
   * 会话模型 →（dsh provider 路由, model）。
   *
   * 两种输入：`connection:<连接id>:<模型>` 是平台连接的模型（注册成 `dsh-connection-*` 路由，
   * 见 patch），`<provider>/<model>` 是 dsh 自带路由（默认 `deepseek-official`）。没有显式模型时
   * 用第一条带 key 的平台连接发现一个——和别的运行时一样，优先用用户自己配的凭证。
   */
  private async resolveModel(value: string | undefined, connections: ModelConnection[]): Promise<{ provider?: string; model: string; connection?: ModelConnection }> {
    const candidate = value ?? this.fallbackModel;
    const parsed = candidate ? parseConnectionModelId(candidate) : undefined;
    if (parsed) {
      const connection = connections.find((item) => item.id === parsed.connectionId);
      if (!connection) throw new Error(`DSH model connection not found: ${parsed.connectionId}`);
      return { model: parsed.modelId, connection };
    }
    if (!candidate) {
      const usable = connections.find((connection) => !!connection.apiKey);
      if (!usable) throw new Error("No model connection configured with an API key. Add one in Model Connections before sending a message.");
      const models = await discoverOpenAICompatibleModels(usable);
      const modelId = models[0]?.id;
      if (!modelId) throw new Error(`Connection "${usable.name}" returned no models. Set an explicit model in runtime.yaml.`);
      return { model: modelId, connection: usable };
    }
    const slash = candidate.indexOf("/");
    const provider = slash > 0 ? candidate.slice(0, slash) : "deepseek-official";
    const model = slash > 0 ? candidate.slice(slash + 1) : candidate;
    if (!model) throw new Error("DSH requires an explicit model");
    return { provider, model };
  }
}

interface DshHandle {
  session: RuntimeSession;
  connection?: ModelConnection;
  /** 用户选了「运行时默认模型」：不写 `agent-default-model` patch，让 dsh 用自己配置里的路由。 */
  runtimeDefault: boolean;
  listeners: Set<(event: AgentEvent) => void>;
  expecting: boolean;
  aborting: boolean;
  content: string;
  /**
   * callId → 工具名。
   *
   * dsh 的 `tool_result` **只有 `callId`，不带工具名**（实测 0.2.0-rc.2），所以完成事件的名字
   * 只能从前面那条 `tool_call` 里找；找不到时退回 `tool`，不让 UI 拿到空名字。
   */
  toolNames: Map<string, string>;
  stderr: string[];
  child?: ChildProcess;
  watchdog?: NodeJS.Timeout;
  /** dsh 自己的 Session 标识（首轮 `session` 事件给出）；下一轮用它 `--session-id` 续上。 */
  conversationId?: string;
  /** `turn_end` 的 reason 对象：非 completed 就是失败原因。 */
  turnEndReason?: unknown;
  effortRejected?: boolean;
}

/**
 * `tool_result` 的文本：`result` 是 dsh 给的原始字符串（实测 `"HELLO-42\n"`），
 * 其它字段（`error`/`status` 文案）只在它不是字符串时兜底。
 */
function describeToolResult(event: Record<string, unknown>): string {
  if (typeof event.result === "string") return event.result;
  if (typeof event.error === "string") return event.error;
  return event.result === undefined ? "" : JSON.stringify(event.result);
}

/** `turn_end.reason` → 人读的失败描述；`completed`/缺失都算正常结束（返回 undefined）。 */
function describeTurnEnd(reason: unknown): string | undefined {
  if (!reason || typeof reason !== "object") return undefined;
  const value = reason as { kind?: unknown; code?: unknown; message?: unknown };
  if (value.kind === "completed" || value.kind === undefined) return undefined;
  return [value.kind, value.code, value.message].filter((part) => typeof part === "string" && part).join(": ");
}

/** 探一次 `--version` 的上限，毫秒；超时就当探不到（探不到 = 不可用）。 */
const VERSION_TIMEOUT_MS = 5000;

/** 诊断用的版本缓存时长：五分钟。它只影响那条“契约是按哪一版冻的”附带说明。 */
const VERSION_CACHE_MS = 5 * 60_000;

/**
 * 默认单轮上限，秒。DSH 只在 `status turn_end` 时结算一轮：轮次卡住（死代理、不动的网关）会让这一轮
 * 永远不结束，而共用默认值（24h）太宽；实测健康轮次 11–32s。超过这个上限就 kill 掉按超时结算，
 * 用户重发即可。`RUNTIME_DSH_TURN_TIMEOUT_SECONDS` 可覆盖。
 */
export const DEFAULT_DSH_TURN_TIMEOUT_SECONDS = 1800;

/** 会话里已经解析好的 (provider, model)：createSession 解析一次，每轮渲染配置文档时直接复用（连接在 handle 上）。 */
function resolveHandleModel(session: RuntimeSession): { provider: string; model: string } {
  const metadata = session.providerMetadata ?? {};
  return { provider: String(metadata.provider ?? "deepseek-official"), model: String(metadata.model ?? "") };
}

/**
 * 到哪里找 `dsh`（一个可被 `node` 直接执行的 **JS 入口**，或者一个能被 `cliInvocation` 起的壳）。
 *
 * 顺序：设置里填的路径 → PATH 上用户自己装的 → DSH 桌面版的落点 → **随包 dsh** → 本仓 node_modules
 * （开发态）。PATH 命中的通常是 `.../bin/dsh` 符号链接，`realpathSync` 之后才是那个 `#!node` 的
 * `lib/bin.js`；Windows 上 PATH 命中的是 npm 的 `dsh.cmd` 垫片，能从垫片里读出 `lib/bin.js` 就用它，
 * 读不出就**保留垫片本身**（`platform.cliInvocation` 会经 `cmd.exe /c` 起它）。
 *
 * **随包 dsh 排在用户自己装的后面**：用户装了 dsh 就继续用他那份（他的配置、他的会话、他熟悉的版本），
 * 平台不自作主张把它顶掉；只有「这台机器上根本没有 dsh」才是随包那份出场的时候——那正是以前
 * 「没装 dsh 就用不了」的那批用户。
 */
export function resolveDshBin(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env, options: { bundledFrom?: string } = {}): string | undefined {
  const configured = explicit?.trim();
  // 设置里填的那条**不再原样相信**：用户从 npm 目录里抄来的常常是 `.cmd` 垫片（在 Windows 上交给它
  // 只能经 `cmd.exe /c` 起，argv 要多过一遍引号规则），填成 `bin\dsh`（无扩展名的 node 脚本）则更糟。
  // 垫片这里能解出真正的 JS 入口就用它，与 PATH 命中那条走同一个解码器。
  if (configured) {
    const resolved = realpathOrSelf(path.resolve(configured));
    return /\.(cmd|bat)$/i.test(resolved) ? dshBinFromWindowsShim(resolved) ?? resolved : resolved;
  }
  const found = findExecutableOnPath("dsh", env);
  if (found && !/\.(cmd|bat)$/i.test(found)) return found;
  if (found) return dshBinFromWindowsShim(found) ?? found;
  return dshBinFromDesktopApp(env) ?? bundledDshBin(options.bundledFrom) ?? resolveInstalledDshBin();
}

/**
 * DSH 桌面版（DeepSeek Harness）自带的 CLI 落点。
 *
 * 那个安装器的 `.exe` 只装一个 Electron 壳，**不把 `dsh` 放进 PATH**，CLI 藏在应用自己的
 * `resources\runtime\cli\bin\dsh.cmd` 里（%LOCALAPPDATA% 下的用户级安装）。不从这条路找，用户
 * “明明装了 DSH、平台却一行都没有”——扫的是 PATH，而它不在 PATH 上。
 */
function dshBinFromDesktopApp(env: NodeJS.ProcessEnv): string | undefined {
  const local = env.LOCALAPPDATA;
  if (!local) return undefined;
  const shim = path.join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd");
  return existsSync(shim) ? shim : undefined;
}

function realpathOrSelf(file: string): string { try { return realpathSync(file); } catch { return file; } }

/**
 * 随包 dsh 的入口：`vendor/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`（由 `common/scripts/vendor-dsh.mjs` 产出）。
 *
 * 从**本文件所在目录往上最多 6 层**找，而不是写死相对路径：开发态（`common/engine/runtime/adapters/*.ts`）
 * 与发行包（`dist/common/engine/runtime/adapters/*.js`）的深度差一层，`vendor/` 都在仓库/包根上；
 * 往上找就不会因为多一层 `dist` 而失效。找不到就是 `undefined`（源码检出里没跑过 vendor-dsh 脚本）。
 */
export function bundledDshBin(from: string = path.dirname(fileURLToPath(import.meta.url))): string | undefined {
  let dir = from;
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, "vendor", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** npm 在 Windows 上的 `dsh.cmd` 垫片 → 它真正执行的 JS 入口。 */
export function dshBinFromWindowsShim(shim: string): string | undefined {
  try {
    const content = readFileSync(shim, "utf8");
    const match = content.match(/%~?dp0%\\([^"\r\n]+?\.(?:js|cjs|mjs))/i);
    if (match) {
      const candidate = path.join(path.dirname(shim), match[1]);
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* 读不了就退回约定落点 */ }
  const conventional = path.join(path.dirname(shim), "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  return existsSync(conventional) ? conventional : undefined;
}

function resolveInstalledDshBin(): string | undefined { try { const require = createRequire(import.meta.url); const pkgPath = require.resolve("@deepseek-ai/dsh/package.json"); const pkg = require(pkgPath) as { bin?: Record<string, string> | string }; const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.dsh; return bin ? path.resolve(path.dirname(pkgPath), bin) : undefined; } catch { return undefined; } }

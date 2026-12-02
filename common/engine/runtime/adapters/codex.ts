import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { platform } from "../../../../platforms/index.js";
import type { AgentEvent, AgentEventUnsubscribe, AgentInput, RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeSession, RuntimeModel } from "../types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../types.js";
import type { ModelConnection } from "../../model-connections/types.js";
import { connectionProviderId, discoverOpenAICompatibleModels, isRuntimeDefaultModel, parseConnectionModelId, runtimeDefaultModel, toConnectionModel, type DiscoveredModel } from "../model-catalog.js";

/**
 * Codex CLI 适配器（OpenAI Codex，本机的代码 Agent）。
 *
 * **自己 spawn，不用官方 `@openai/codex-sdk`。** 官方 SDK 是一层薄封装：内部 `spawn(codex, ["exec",
 * "--experimental-json", …])` 再从 stdout 读 JSONL——但它那个 spawn **没带 `windowsHide`、也没有 shell**，
 * 且没有口子能注入 spawn 选项（`new CodexExec(codexPathOverride, env, config, configOverrides)`）。
 * 后果：Windows 上后端本就没有控制台，每轮都会闪一个黑框（就是我们修过的那类问题），而且它要求
 * `codexPathOverride` 必须是真的 `.exe`（PATH 上的 `codex.cmd` 垫片直接 spawn 会 ENOENT）。
 * 所以这里复刻它的 argv 与事件映射，把 spawn 交回平台层（windowsHide / 进程树 / 垫片解析）。
 * argv 与事件字段照 SDK 的 `dist/index.js` 与 `dist/index.d.ts` 写（版本 0.156.1）。
 *
 * **能吃平台的模型连接，但只吃说 Responses API 的那些**：Codex 0.156 只剩 Responses 线协议
 * （`wire_api="chat"` 已被移除），而平台连接是 OpenAI 兼容的。其中一部分（DeepSeek、CommandCode 等）
 * 同时提供 `/responses` 端点——这类连接的模型按模型自报的 `supported_endpoints` 过滤出来（与 Claude
 * runtime 对 `/messages` 同构），选中后把 base_url/凭证经 `--config model_providers.*` 与**子进程 env**
 * 注入 Codex：**key 只在子进程环境里，不落盘、不进 argv**。连接里没有 `/responses` 的模型自然选不到；
 * 选「默认」不注入任何 provider，用用户自己的 Codex 登录与配置。
 *
 * **每轮一次 `codex exec`，跨轮连续性靠它自己的 thread**：codex CLI 是一次性的（没有常驻进程模式），
 * 首轮 `thread.started` 给出 `thread_id`，之后每轮 `codex exec … resume <thread_id>`，平台只发新增那一句
 * ——与 pi-sdk / dsh / claude 对外行为一致（`sessionResume: true`）。代价：thread 落在 `~/.codex/sessions`
 * （CLI 的默认位置；改 `CODEX_HOME` 会把用户的登录与配置一起隔离掉，所以不挪）。
 */
export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly name: string;
  private readonly binary: string | undefined;
  private readonly environment: Record<string, string>;
  private readonly timeoutSeconds: number;
  private readonly handles = new Map<string, CodexHandle>();

  constructor(options: { name?: string; command?: string; environment?: Record<string, string>; timeoutSeconds?: number } = {}) {
    this.name = options.name ?? "codex";
    this.binary = options.command ? path.resolve(options.command) : resolveCodexBinary();
    this.environment = { ...options.environment };
    this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  }

  capabilities(): RuntimeCapabilities {
    // pathSandbox：Codex 的 `--sandbox` 是真的路径沙箱 ✓。connectionProtocols：能吃说 Responses API 的
    // OpenAI 兼容连接（见类注释）。streaming：`--experimental-json` 逐事件到达（item 级，不是逐字）。
    // sessionResume：跨轮靠 codex 自己的 thread（`resume <thread_id>`），见类注释。
    return { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: true, connectionProtocols: ["openai"] };
  }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    const resolved = resolveModel(context.model, context.connections ?? []);
    const session: RuntimeSession = {
      id: randomUUID(),
      runtime: this.name,
      agentPath: context.agentPath,
      agentRevision: context.agentRevision,
      createdAt: new Date().toISOString(),
      providerMetadata: { model: resolved.model, ...(resolved.connection ? { connectionId: resolved.connection.id } : {}) },
      permissions: context.permissions,
      thinkingEffort: context.thinkingEffort,
    };
    this.handles.set(session.id, { session, connection: resolved.connection, listeners: new Set(), expecting: false, aborting: false, content: "", stderr: [] });
    return session;
  }

  async resumeSession(id: string): Promise<RuntimeSession> {
    const existing = this.handles.get(id);
    if (!existing) throw new Error(`Codex runtime session is not resumable across processes: ${id} (rebuild)`);
    return existing.session;
  }

  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe {
    const handle = this.handleFor(session);
    handle.listeners.add(listener);
    return () => handle.listeners.delete(listener);
  }

  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    const handle = this.handleFor(session);
    if (handle.expecting) throw new Error(`Codex session is busy: ${session.id}`);
    handle.expecting = true;
    handle.aborting = false;
    handle.content = "";
    handle.stderr = [];
    if (!this.binary) {
      this.settle(handle, { type: "agent_error", message: "找不到 codex 可执行文件：请在本机安装 Codex CLI（npm i -g @openai/codex）" });
      return;
    }

    const invocation = platform.cliInvocation(this.binary);
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...codexArgs(session, handle.connection, handle.threadId)], {
      env: { ...process.env, ...this.environment, ...(handle.connection?.apiKey ? { [CODEX_CONNECTION_ENV]: handle.connection.apiKey } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
      ...platform.childSpawnOptions(),
    });
    handle.child = child;
    const watchdog = setTimeout(() => {
      if (!handle.expecting) return;
      // Kill the tree, then settle as a timeout error. We do NOT route through abort() here: abort
      // reports the turn as `run_cancelled`, and a timeout is an error, not a user cancel.
      if (handle.child?.pid) platform.killTree(handle.child, "SIGTERM");
      this.settle(handle, { type: "agent_error", message: `Codex turn timed out after ${this.timeoutSeconds}s` });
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
    child.once("error", (error) => { if (handle.child !== child) return; this.settle(handle, { type: "agent_error", message: `codex 启动失败: ${error.message}` }); });
    child.once("close", (code) => {
      // Only the CURRENT turn's process may settle the turn: a previous turn's process can exit
      // (and fire `close`) after the next send has already started, which would otherwise settle
      // the new turn with a bogus "exited" error before it produced anything.
      if (handle.child !== child) return;
      if (buffered.trim()) this.onEvent(handle, buffered);
      if (!handle.expecting) return;
      // 没收到 turn.completed/turn.failed 就退出了：把退出码与 stderr 尾巴带出来（否则只剩"什么都没发生"）。
      const tail = handle.stderr.join("").trim().split("\n").slice(-4).join("\n");
      this.settle(handle, handle.aborting
        ? { type: "run_cancelled" }
        : { type: "agent_error", message: `codex 退出（code ${code ?? "?"}）${tail ? `\n--- codex stderr ---\n${tail}` : ""}` });
    });

    child.stdin?.write(input.text);
    child.stdin?.end();
  }

  async abort(session: RuntimeSession): Promise<void> {
    const handle = this.handles.get(session.id);
    if (!handle) return;
    handle.aborting = true;
    if (handle.child?.pid) platform.killTree(handle.child, "SIGTERM");
    // Settle right away rather than waiting for the process to close (same shape as the Claude
    // adapter): if the process never started or is already gone, waiting would leave the turn
    // hanging. The guarded `close` handler then ignores the process we just killed.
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
    // 「扫描」：本机装没装 Codex。没装就如实不可用（我们不带它，也不假装有）。
    const binary = this.binary;
    if (!binary) return false;
    return new Promise((resolve) => {
      const invocation = platform.cliInvocation(binary);
      const child = spawn(invocation.command, [...invocation.prefixArgs, "--version"], { stdio: "ignore", ...platform.childSpawnOptions() });
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
  }

  /**
   * 「默认」（不注入 provider，用用户自己的 Codex 登录/配置）+ 每条连接里**能走 `/responses`** 的模型。
   * 发现方式与别的 Runtime 一样（共享的 OpenAI 兼容 `/models`）；过滤规则与 Claude runtime 对
   * `/messages` 同构：模型声明了 `supported_endpoints` 就必须含 `/responses`，没声明的不猜、保留。
   */
  async listModels(connections: ModelConnection[]): Promise<RuntimeModel[]> {
    const discovered = (await Promise.all(connections.filter((connection) => connection.baseUrl).map(async (connection) => {
      try { const models = await discoverOpenAICompatibleModels(connection); return Promise.all(models.filter(servesResponsesEndpoint).map((model) => toConnectionModel(connection, model, "Codex"))); }
      catch { return [] as RuntimeModel[]; }
    }))).flat();
    return [runtimeDefaultModel("Codex"), ...new Map(discovered.map((model) => [model.id, model])).values()];
  }

  private handleFor(session: RuntimeSession): CodexHandle {
    const handle = this.handles.get(session.id);
    if (!handle) throw new Error(`Codex session not found: ${session.id}`);
    return handle;
  }

  /** 一行 JSONL 事件 → 平台统一事件（字段名照 SDK 的 `dist/index.d.ts`）。 */
  private onEvent(handle: CodexHandle, line: string): void {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    if (!handle.expecting || handle.aborting) return;
    const type = event.type;
    if (type === "thread.started") { if (typeof event.thread_id === "string") handle.threadId = event.thread_id; this.dispatch(handle, { type: "agent_started" }); return; }
    if (type === "turn.completed") { this.settle(handle, { type: "agent_completed", content: handle.content.trim() }); return; }
    if (type === "turn.failed") { this.settle(handle, { type: "agent_error", message: errorText(event.error) }); return; }
    if (type === "error") { this.settle(handle, { type: "agent_error", message: typeof event.message === "string" ? event.message : "codex error" }); return; }
    const item = event.item as Record<string, unknown> | undefined;
    if (!item || typeof item.type !== "string") return;
    const completed = type === "item.completed";
    const started = type === "item.started";
    if (!started && !completed) return; // item.updated：进度更新，终态在 completed 里给
    if (item.type === "reasoning" && completed) { if (typeof item.text === "string" && item.text) this.dispatch(handle, { type: "reasoning", text: item.text }); return; }
    if (item.type === "agent_message" && completed) {
      const text = typeof item.text === "string" ? item.text : "";
      if (text) { handle.content += (handle.content ? "\n\n" : "") + text; this.dispatch(handle, { type: "message_delta", text }); }
      return;
    }
    if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "web_search") {
      const tool = item.type === "mcp_tool_call" ? `${String(item.server ?? "mcp")}/${String(item.tool ?? "tool")}`
        : item.type === "web_search" ? "web_search"
          : typeof item.command === "string" ? item.command : "command";
      const callId = String(item.id ?? randomUUID());
      if (started) { this.dispatch(handle, { type: "tool_started", tool, callId, input: item.command ?? item.query ?? item.arguments }); return; }
      const failed = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0);
      const output = typeof item.aggregated_output === "string" ? item.aggregated_output : item.error ? errorText(item.error) : "";
      this.dispatch(handle, { type: "tool_completed", tool, callId, output, isError: failed });
      return;
    }
    // file_change / todo_list / error(item) 是过程性信息：不映射成对话内容，只记一行日志。
    if (completed) console.warn(`[codex] ${item.type}: ${JSON.stringify(item).slice(0, 300)}`);
  }

  private dispatch(handle: CodexHandle, event: AgentEvent): void {
    for (const listener of handle.listeners) { try { listener(event); } catch { handle.listeners.delete(listener); } }
  }

  private settle(handle: CodexHandle, terminal: AgentEvent): void {
    if (!handle.expecting) return;
    handle.expecting = false;
    handle.aborting = false;
    handle.child = undefined;
    if (handle.watchdog) { clearTimeout(handle.watchdog); handle.watchdog = undefined; }
    this.dispatch(handle, terminal);
  }
}

interface CodexHandle {
  session: RuntimeSession;
  connection?: ModelConnection;
  /** codex 自己的会话 id（`thread.started` 里给），用来在后续轮 `resume` 同一个 thread。 */
  threadId?: string;
  listeners: Set<(event: AgentEvent) => void>;
  child?: ChildProcess;
  watchdog?: NodeJS.Timeout;
  expecting: boolean;
  aborting: boolean;
  content: string;
  stderr: string[];
}

function errorText(error: unknown): string {
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" && message ? message : String(error ?? "codex error");
}

/**
 * argv 照官方 SDK 的构建顺序（`dist/index.js` 的 `run()`）：
 * `exec --experimental-json [--model] --sandbox --cd --skip-git-repo-check [--config …] [resume <id>]`，
 * prompt 走 **stdin**（SDK 也是 `child.stdin.write(input)`）。
 *
 * 与 SDK 的有意差异：
 * - `approval_policy="never"` —— 平台还没有"逐次询问"的通道（见保留问题 05）。
 * - `project_doc_fallback_filenames=["agent.md","AGENTS.md"]` —— Codex 只认 `AGENTS.md`，
 *   而平台 Agent 的身份写在 `agent.md`。不给这个回退，Codex 就完全看不到 Agent 的身份
 *   （每个 Runtime 都注入 `agent.md`：pi/claude 进系统提示词，dsh/opencode 进指令候选表；
 *   实测 `codex debug prompt-input` 不加此配置时 prompt 里没有 agent.md，加了才出现）。
 * - 选了平台连接时，整个 `model_providers.<id>` 从命令行给（见 `providerArgs`）——不写任何配置文件。
 *
 * 与 SDK 一致的一点很关键：**不传 `--ephemeral`**。传了就把 thread 丢了，后续轮无法 `resume`——
 * codex 会把 thread 落到 `~/.codex/sessions`，下一轮由 `resume <thread_id>` 续上（SDK 正是这么做的）。
 */
function codexArgs(session: RuntimeSession, connection: ModelConnection | undefined, threadId?: string): string[] {
  const model = typeof session.providerMetadata?.model === "string" ? session.providerMetadata.model : "";
  const preset = session.permissions?.preset ?? "workspace-write";
  const effort = session.thinkingEffort;
  return [
    "exec", "--experimental-json",
    ...providerArgs(connection, model),
    "--sandbox", preset,
    "--cd", session.agentPath,
    "--skip-git-repo-check",
    ...(effort ? ["--config", `model_reasoning_effort="${effort}"`] : []),
    "--config", 'approval_policy="never"',
    "--config", 'project_doc_fallback_filenames=["agent.md","AGENTS.md"]',
    // 续上一轮的 thread——SDK 也是把 `resume <id>` 追加在 argv 最后。
    ...(threadId ? ["resume", threadId] : []),
  ];
}

/** 选了平台连接时，Codex 的子进程从这个环境变量取 Key。adapter 自己往子进程 env 里塞，名字固定。 */
const CODEX_CONNECTION_ENV = "PROTO_AGENT_CODEX_API_KEY";

/**
 * 把一条平台连接翻译成 Codex 的 `model_providers` 配置，全部走 `--config`（不落任何配置文件）。
 * provider id 用 `connectionProviderId`（已净化成 TOML 裸键安全的形式）；Key 只给 env_key 的**名字**——
 * 真正的值在 spawn 时进子进程环境，既不进 argv（`ps` 可见），也不写盘。
 */
function providerArgs(connection: ModelConnection | undefined, model: string): string[] {
  if (!connection) return model && !isRuntimeDefaultModel(model) ? ["--model", model] : [];
  const provider = connectionProviderId(connection);
  const args = [
    "--config", `model_provider="${provider}"`,
    "--config", `model_providers.${provider}.name=${tomlString(connection.name)}`,
    "--config", `model_providers.${provider}.base_url=${tomlString(connection.baseUrl.replace(/\/$/, ""))}`,
    "--config", `model_providers.${provider}.env_key="${CODEX_CONNECTION_ENV}"`,
    // 凭证由我们用连接的 Key 提供，别让 Codex 再去找它自己的 ChatGPT 登录。
    "--config", `model_providers.${provider}.requires_openai_auth=false`,
  ];
  if (model) args.push("--model", model);
  return args;
}

/** 一个 TOML 字符串字面量：`--config` 的值按 TOML 解析，名字/URL 里带引号或反斜杠会解析失败。 */
function tomlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * 一个 opaque 模型 id 解析到平台连接；裸 id（如 Codex 自己的模型名）原样透传；「默认」/空 → 不注入。
 * 连接必须带 `baseUrl`：Codex 要有 base_url 才会往 `{base_url}/responses` 发请求。
 */
function resolveModel(value: string | undefined, connections: ModelConnection[]): { model?: string; connection?: ModelConnection } {
  const candidate = value?.trim();
  if (!candidate || isRuntimeDefaultModel(candidate)) return {};
  const parsed = parseConnectionModelId(candidate);
  if (!parsed) return { model: candidate };
  const connection = connections.find((entry) => entry.id === parsed.connectionId && entry.baseUrl);
  if (!connection) throw new Error(`Codex 需要一条带 baseUrl、且提供 Responses API 的连接来解析模型：${candidate}`);
  return { model: parsed.modelId, connection };
}

/**
 * 与 Claude runtime 的 `servesMessagesEndpoint` 同构：路由器（CommandCode 等）一份目录里混着各家模型，
 * 只在部分端点服务其中一部分。Codex 只走 `/responses`，声明了端点却不含它的模型不能摆给用户。
 * 没声明的（如 DeepSeek 的 `/models` 不带这个字段）保留，不猜。
 */
function servesResponsesEndpoint(model: DiscoveredModel): boolean {
  const endpoints = model.supportedEndpoints;
  if (!endpoints?.length) return true;
  return endpoints.some((endpoint) => /(^|\/)responses\/?$/i.test(endpoint.trim()));
}

/**
 * 找到用户本机装的 codex。
 *
 * POSIX：PATH 上的 `codex` 是可执行的 node 启动脚本，直接可 spawn。
 * Windows：PATH 上是 `codex.cmd`/`.ps1` 垫片，不能直接 spawn（没有 shell），要回到 npm 包里找原生
 * `codex.exe`——落在 `@openai/codex-<os>-<arch>/vendor/<triple>/bin/`（与官方 SDK 的 findCodexPath 同一落点）。
 */
function resolveCodexBinary(): string | undefined {
  const shim = platform.resolveExecutable("codex");
  if (shim && !/\.(cmd|ps1|bat)$/i.test(shim)) return shim;
  const pkg = { win32: "codex-win32", darwin: "codex-darwin", linux: "codex-linux" }[platform.id];
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const binaryName = platform.id === "win32" ? "codex.exe" : "codex";
  try {
    const require = createRequire(import.meta.url);
    const vendor = path.join(path.dirname(require.resolve(`@openai/${pkg}-${arch}/package.json`)), "vendor");
    for (const triple of readdirSync(vendor)) {
      const candidate = path.join(vendor, triple, "bin", binaryName);
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* 没装就交给上面的 shim 判断 */ }
  return shim;
}

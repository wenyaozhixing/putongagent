import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeSession, AgentEvent, AgentEventUnsubscribe, AgentInput, RuntimeModel } from "../types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../types.js";
import type { ModelConnection } from "../../model-connections/types.js";
import { anthropicBaseUrlOf, isRuntimeDefaultModel, parseConnectionModelId, runtimeDefaultModel } from "../model-catalog.js";
import { DEFAULT_PERMISSION_PRESET } from "../permissions.js";
import { contractInvocation, contractPath, loadContract, type RuntimeContractStatus } from "../contract.js";
import { platform } from "../../../../platforms/index.js";

/**
 * Claude Code，走**用户自己装的那个 `claude` 二进制**，不再经过 `@anthropic-ai/claude-agent-sdk`。
 *
 * 为什么值得自己接一遍子进程协议（而不是继续用 SDK）：
 *
 * 1. **不用装 250MB**。SDK 只在"接入"时按需 npm 装进数据目录，用户没装就整个运行时不可用；
 *    而 `claude` 二进制本来就装在他机器上，装完平台就能用。
 * 2. **不分发别人的二进制**。Claude Code 是 `© Anthropic, All rights reserved`，平台不能随包
 *    发它；"扫用户 PATH 上有没有"既合法也不需要许可证谈判。
 * 3. 平台从头到尾**只 spawn 一个子进程**，不 import 用户提供的任何代码。
 *
 * 一个进程服务整个会话：stdin 上每写一行 `{"type":"user","message":{...}}` 就是一"轮"，
 * stdout 上按行吐 NDJSON。多轮之间上下文由 Claude Code 自己保留（同一个 `session_id`），
 * 所以 `send()` 只是往 stdin 追一行。事件映射与其它适配器逐条一致（`system/stream_event/
 * assistant/user/result`），前端与平台侧的历史回放都无需知道底下是谁。
 *
 * **argv 不在这里写死**：这一版参数怎么拼（基础开关、模型、思考强度、权限各对应什么）来自**运行时
 * 契约**（`contract.ts`）——那是元智能体在接入时探 `--version` / `--help` 现取、冻结下来的。这个
 * 文件里一个 `--flag` 都不该出现，因为任何写在这里的写法都只是"我见过的那一版"，用户装的是哪一版
 * 平台并不知道。没有契约就**不能跑**：宁可报一句"要接入"，也不要拿猜出来的参数去启动。
 */
/**
 * How long a settled-but-unused Claude process is kept before it is dropped.
 *
 * 1 小时：**不是**沿用 SDK 适配器的 300 s。Claude Code 的 prompt 前缀缓存是按会话累积的，回收进程
 * 等于丢掉这份热缓存——下一轮重建会话时整段历史要按新输入全价重算，账单大头就在这里。闲置窗口
 * 越长，命中率越高；代价是每个活着但没用的会话占一份进程内存。想临时关掉回收可传 `idleSeconds: 0`。
 */
const DEFAULT_IDLE_SECONDS = 3600;

/** How much stderr is kept to explain an unexpected exit. Claude Code is chatty on stderr; only the tail matters. */
const STDERR_TAIL_BYTES = 8192;

/** 探 `--version` 的兜底时限：二进制卡住（比如等待输入）时不能让整张运行时列表跟着挂。 */
const VERSION_TIMEOUT_MS = 15_000;

/**
 * Claude Code 自己的"剩余额度"提示（`CLAUDE_CODE_TOTAL_TOKENS_REMINDER`）的档位：`fixed` = 保留提示、
 * 但值恒为预算常量。**为什么不跟随宿主、也不给 `off`**：见 `buildEnv` 里的说明——提示值每轮都变等于
 * 在 prompt 开头放了一个每轮都变的标记，上游的前缀缓存从它开始整段失效。
 */
const TOTAL_TOKENS_REMINDER = "fixed";

/**
 * Claude Code **自己的**模型别名（`claude --help` 的 `--model` 说明给的就是这种写法），由它本地解析成
 * "这个家族的最新一版"——所以平台原样交给 `--model` 即可，不需要知道任何具体模型名，CLI 换版本也不用改。
 *
 * 只列**家族**：`sonnet[1m]` 这类长上下文变体、`best` / `opusplan` 这类行为别名不列——它们要么依赖
 * 代理侧的模型映射，要么回答的不是"用哪个模型"这件事。`name` 用 Claude Code 自己的显示名。
 */
const CLAUDE_MODEL_ALIASES: ReadonlyArray<{ id: string; name: string }> = [
  { id: "sonnet", name: "Sonnet" },
  { id: "opus", name: "Opus" },
  { id: "haiku", name: "Haiku" },
  { id: "fable", name: "Fable" },
];

/**
 * 交给 Claude Code 的模型名**必须**是它自己目录里的写法，否则它会换一套减配装配。
 *
 * 实况：`--model deepseek/deepseek-v4.1-flash`（连接里的第三方 id）时，它把 system 提示从 27.5k 裁到
 * 6k 字符、工具描述缩水到 1/3，还把注入的上下文从末条 user 消息挪进 `messages` 里一条 `system` 角色消息
 * ——静态前缀整个小一个量级，上游前缀缓存从那一轮起永久塌到只剩静态头（实测 `cache_read` 由 24576 定值
 * 掉到 6144 且再没恢复，见 `knowledge/research/2026-10-19-claude-cli-cache-collapse.md`）。
 * 所以这类名字**绝不进 `--model`**：连接只用来定位地址，模型名交回 Claude Code 自己解析。
 */
function nativeModelArg(model: string | undefined): string | undefined {
  if (!model) return undefined;
  return model.startsWith("claude-") || CLAUDE_MODEL_ALIASES.some((alias) => alias.id === model) ? model : undefined;
}

interface ClaudeCliOptions { command: string; sessionsRoot: string; environment?: Record<string, string>; timeoutSeconds?: number; idleSeconds?: number; }

interface ClaudeHandle {
  session: RuntimeSession;
  connection?: ModelConnection;
  listeners: Set<(event: AgentEvent) => void>;
  child?: ChildProcess;
  ready: boolean;
  expectingTurn: boolean;
  aborting: boolean;
  turnContent: string;
  streamedReasoning: boolean;
  streamedText: boolean;
  emittedText: boolean;
  pendingBreak: boolean;
  stderrTail: string;
  watchdog?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
}

/**
 * 思考强度、模型、权限档三件事过去都在这个文件里写死（一张 `CLAUDE_PERMISSION_MODES` 表 + 一个
 * `toClaudeEffort` 映射），现在它们全在契约里。适配器只做一件与版本无关的事：把**平台词汇**（四档
 * 思考强度、三个权限档、模型 id）交给契约，契约给出 argv——见 `contractInvocation`。
 */

export class ClaudeCliRuntimeAdapter implements RuntimeAdapter {
  readonly name = "claude" as const;
  private readonly command: string;
  private readonly sessionsRoot: string;
  private readonly environment: Record<string, string>;
  private readonly timeoutSeconds: number;
  private readonly idleSeconds: number;
  private readonly handles = new Map<string, ClaudeHandle>();

  constructor(options: ClaudeCliOptions) {
    this.command = options.command;
    this.sessionsRoot = options.sessionsRoot;
    this.environment = { ...options.environment };
    this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    this.idleSeconds = options.idleSeconds ?? DEFAULT_IDLE_SECONDS;
  }

  capabilities(): RuntimeCapabilities { return { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, connectionProtocols: ["anthropic"], connectionModels: false }; }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    const resolved = this.resolveModel(context.model, context.connections ?? []);
    const id = randomUUID();
    const session: RuntimeSession = { id, runtime: this.name, agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString(), providerMetadata: { model: resolved.model, ...(resolved.connection ? { connectionId: resolved.connection.id } : {}) }, permissions: context.permissions, thinkingEffort: context.thinkingEffort };
    const dir = path.join(this.sessionsRoot, this.name, "sessions", id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "runtime-session.json"), `${JSON.stringify(session, null, 2)}\n`, "utf8");
    await writeFile(path.join(dir, "context.json"), `${JSON.stringify({ sessionId: id, agentPath: session.agentPath, agentRevision: session.agentRevision, thinkingEffort: session.thinkingEffort }, null, 2)}\n`, "utf8");
    this.handles.set(id, this.makeHandle(session, resolved.connection));
    return session;
  }

  /** 会话活在进程里，跨进程无法复活——与 SDK 适配器同一句错误、同一个平台回退路径。 */
  async resumeSession(id: string): Promise<RuntimeSession> { const existing = this.handles.get(id); if (!existing) throw new Error(`Claude runtime session is not resumable across processes: ${id} (rebuild)`); return existing.session; }

  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe { const handle = this.handleFor(session); handle.listeners.add(listener); return () => handle.listeners.delete(listener); }

  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    const handle = this.handleFor(session);
    if (handle.expectingTurn) throw new Error(`Claude session is busy: ${session.id}`);
    if (handle.idleTimer) { clearTimeout(handle.idleTimer); handle.idleTimer = undefined; }
    handle.expectingTurn = true; handle.aborting = false; handle.turnContent = ""; handle.streamedReasoning = false; handle.streamedText = false; handle.emittedText = false; handle.pendingBreak = false;
    try { await this.ensureReady(handle); } catch (error) {
      this.settleHandle(handle, { type: "agent_error", message: error instanceof Error ? error.message : String(error) });
      return;
    }
    this.dispatch(handle, { type: "agent_started" });
    handle.watchdog = setTimeout(() => { if (handle.expectingTurn) { this.settleHandle(handle, { type: "agent_error", message: `Claude turn timed out after ${this.timeoutSeconds}s` }); void this.abort(handle.session); } }, Math.max(1, this.timeoutSeconds * 1000));
    // 一"轮"就是 stdin 上的一行。`--input-format stream-json` 认的就是这个形状（实测 claude 2.1.263）。
    handle.child!.stdin!.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: input.text }] }, parent_tool_use_id: null })}\n`);
  }

  /**
   * 打断当前这一轮，但保留会话（和它的上下文）。
   *
   * Claude Code 在 `-p` 流式输入下没有"中断当前轮"的独立信号，所以这里用的是它自己的语义：
   * 关掉 stdin = 这一轮到此为止。进程随之退出，于是本次会话变成不可恢复（与 SDK 的 `interrupt()`
   * 不同），下一次 `send` 会重新起一个进程、由平台把历史重放进去。
   */
  async abort(session: RuntimeSession): Promise<void> {
    const handle = this.handles.get(session.id);
    if (!handle) return;
    handle.aborting = true;
    this.stopChild(handle);
    if (handle.expectingTurn) this.settleHandle(handle, { type: "run_cancelled" });
  }

  async disposeSession(id: string): Promise<void> {
    const handle = this.handles.get(id);
    if (!handle) return;
    this.handles.delete(id);
    if (handle.idleTimer) clearTimeout(handle.idleTimer);
    if (handle.watchdog) clearTimeout(handle.watchdog);
    this.stopChild(handle);
  }

  /** 用户没装 `claude`（或路径填错）就是 `false`：界面显示可用性，绝不编造也不抛错。 */
  async healthCheck(): Promise<boolean> {
    return (await this.probeVersion()) !== undefined;
  }

  /**
   * 契约状态：**没接入**（文件不在）/ **坏了**（形状不合）/ **要重做**（CLI 换了版本）/ **就绪**。
   *
   * 它说的是**契约**的状态，不是这个运行时能不能用——后者是 `healthCheck()`。所以契约在、二进制没了
   * 的时候这里照样如实回答"就绪"，界面按 `healthy` 先把「不可用」摆出来。
   *
   * 顺带探一次版本（复用 `healthCheck` 那次 `--version` 的同一条路径）。这是唯一会"花一次 spawn"
   * 的校验，值得：`--help` 变了平台看不出来，但版本变了几乎一定意味着参数可能变了。
   */
  async contractStatus(): Promise<RuntimeContractStatus> {
    const { contract, problems } = loadContract(this.sessionsRoot, this.name);
    const liveVersion = await this.probeVersion();
    const live = liveVersion ? { liveVersion } : {};
    if (!contract) return problems.length ? { state: "invalid", problems, ...live } : { state: "missing", ...live };
    return {
      state: liveVersion && liveVersion !== contract.cliVersion ? "stale" : "ready",
      cliVersion: contract.cliVersion, derivedBy: contract.derivedBy, derivedAt: contract.derivedAt, ...live,
    };
  }

  /**
   * 只列「运行时默认模型」**一条**。
   *
   * 连接模型为什么不列：平台判断不了一个连接模型名是不是 Claude Code 认得的原生名（那张表不公开），
   * 而 2026-10-19 用假 `/v1/messages` 抓包确认：非原生 id（`--model` / `--settings` / `ANTHROPIC_MODEL`
   * 三种传法请求体逐字节相同）会让 CLI 换一套减配装配——system 27.5k→6k 字符、工具描述缩水，上下文挪成
   * `messages` 里一条 `system` 角色消息，前缀缓存从 ~99% 掉到 ~9%。连接只提供地址与环境，模型名交给
   * 服务端网关映射；把连接模型摆进列表既选不中（`nativeModelArg` 会拦下），又只会让人以为它在生效。
   *
   * 原生别名（sonnet/opus/haiku/fable）为什么也收起来：它们本身是安全的（`nativeModelArg` 照旧放行，
   * 已保存的会话照旧能跑），但和「默认模型」并列时用户仍分不清哪个在生效。2026-10-19 明确把 Claude 的
   * 模型列表收敛为一条——要指定别名，去 Claude Code 自己的配置里指定。
   */
  async listModels(): Promise<RuntimeModel[]> {
    return [runtimeDefaultModel("Claude")];
  }

  /** 不透明的模型 id 落到有 Anthropic 地址的连接上；裸 id 直接交给 Claude Code 自己的登录。 */
  private resolveModel(value: string | undefined, connections: ModelConnection[]): { model?: string; connection?: ModelConnection } {
    const candidate = value ?? undefined;
    if (!candidate || isRuntimeDefaultModel(candidate)) return {};
    const parsed = parseConnectionModelId(candidate);
    if (!parsed) return { model: candidate };
    const connection = connections.find((entry) => entry.id === parsed.connectionId && entry.anthropicBaseUrl);
    if (!connection) throw new Error(`Claude runtime requires a connection with an Anthropic base URL for model: ${candidate}`);
    // 连接只用来定位地址（`baseUrl` 与那套环境变量）；模型名能不能交给 `--model` 另说，见 `nativeModelArg`。
    return { model: nativeModelArg(parsed.modelId), connection };
  }

  /**
   * 跑一次 `--version`，拿到它的原样输出；跑不起来（没装、路径错、卡住、非零退出）就是 `undefined`。
   *
   * 它同时是两个问题的答案：**这个运行时能不能用**（`healthCheck`）与**契约是不是还对着这一版**
   * （`contractStatus`）。所以只留这一条探法，两处都从它走，不会出现"能跑但版本对不上"的第三种状态。
   */
  private probeVersion(): Promise<string | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: string | undefined): void => { if (settled) return; settled = true; resolve(value); };
      const child = this.spawn(["--version"], process.cwd());
      let output = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => { output += chunk; });
      const timer = setTimeout(() => { done(undefined); child.kill(); }, VERSION_TIMEOUT_MS);
      child.once("error", () => { clearTimeout(timer); done(undefined); });
      child.once("close", (code) => { clearTimeout(timer); done(code === 0 ? output.trim() || undefined : undefined); });
    });
  }

  private async ensureReady(handle: ClaudeHandle): Promise<void> {
    if (handle.ready && handle.child) return;
    // 每次起进程都重读契约（几十字节）：这样"刚接入完、不用重启平台"是真的——适配器是懒构造的，
    // 但构造之后它不该把一份启动时的旧参数一直用下去。
    const { contract, problems } = loadContract(this.sessionsRoot, this.name);
    if (!contract) throw new Error(notActivatedMessage(this.name, this.command, this.sessionsRoot, problems));
    const model = nativeModelArg(typeof handle.session.providerMetadata?.model === "string" ? handle.session.providerMetadata.model : undefined);
    const prompt = await readAgentPrompt(handle.session.agentPath);
    // `kind: "file"`：身份写进会话目录、argv 里只留路径（``--append-system-prompt-file``）。
    // 默认的 text 形态会把整份 agent.md 塞进命令行，进程表里谁都能看见。
    const systemPrompt = contract.systemPrompt?.kind === "file" && prompt ? await this.writeSystemPromptFile(handle, prompt) : prompt;
    const args = contractInvocation(contract, {
      model,
      effort: handle.session.thinkingEffort,
      permission: handle.session.permissions?.preset ?? DEFAULT_PERMISSION_PRESET,
      // agent.md 是智能体的身份，契约决定**怎么**把它交进去（一般是追加在 CLI 自己的系统提示之后，
      // 不替换它——替换会抹掉 CLI 自带的那套工具用法说明）。
      systemPrompt,
    });
    const child = this.spawn(args, handle.session.agentPath, this.buildEnv(handle.connection));
    handle.child = child;
    handle.ready = true;
    handle.stderrTail = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    // 进程已经不在时往 stdin 写会 EPIPE；那是 onExit 已经处理的情形，这里只是不让它变成未捕获异常。
    child.stdin?.on("error", () => undefined);
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on("line", (line) => this.onLine(handle, line));
    child.stderr?.on("data", (chunk: string) => {
      handle.stderrTail = (handle.stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.once("error", (error) => this.onExit(handle, `Claude Code could not be started: ${error.message}`));
    child.once("close", (code, signal) => this.onExit(handle, `Claude Code exited (${signal ?? `code ${code}`})${handle.stderrTail.trim() ? `: ${handle.stderrTail.trim().split("\n").slice(-3).join(" ")}` : ""}`));
  }

  /** 进程真的走了：这一轮只能以错误结束；handle 置为未就绪，下一次 send 会重新起进程。 */
  private onExit(handle: ClaudeHandle, message: string): void {
    handle.ready = false;
    handle.child = undefined;
    if (handle.expectingTurn) this.settleHandle(handle, handle.aborting ? { type: "run_cancelled" } : { type: "agent_error", message });
  }

  private onLine(handle: ClaudeHandle, line: string): void {
    const text = line.trim();
    if (!text) return;
    let message: { type?: string };
    try { message = JSON.parse(text) as { type?: string }; } catch { return; }
    if (message.type === "system") { this.onSystem(handle, message as { subtype?: string; compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number } }); return; }
    if (!handle.expectingTurn) return;
    if (message.type === "stream_event") { this.onStreamEvent(handle, (message as { event?: unknown }).event); return; }
    if (message.type === "assistant") { this.onAssistant(handle, (message as { message?: { content?: unknown } }).message ?? {}); return; }
    if (message.type === "user") { this.onToolResults(handle, (message as { message?: { content?: unknown } }).message ?? {}); return; }
    if (message.type === "result") this.onResult(handle, message as { subtype?: string; result?: string; errors?: string[]; is_error?: boolean });
  }

  /**
   * `system` 帧：对平台有意义的只有一种——`compact_boundary`，即 Runtime 自己把上下文压成了摘要。
   *
   * 为什么必须读它：平台每轮注入的规则 / 记忆 / 能力清单是**提示词正文**，压缩之后极可能已经不在
   * 模型眼前，而这是静默的——它不会报错，只会开始凭印象干活。这一帧是唯一准确且零成本的信号
   * （2026-10-27 在 `@anthropic-ai/claude-code` 2.x 的二进制里核对过结构：
   * `{type:"system",subtype:"compact_boundary",compact_metadata:{trigger:"manual"|"auto",pre_tokens,post_tokens}}`）。
   *
   * `microcompact_boundary` 只清工具结果，带不走注入正文，所以不报——报了就变成无谓的重复注入。
   */
  private onSystem(handle: ClaudeHandle, message: { subtype?: string; compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number } }): void {
    if (message.subtype !== "compact_boundary") return;
    const meta = message.compact_metadata;
    const tokens = meta?.pre_tokens === undefined ? undefined : `${meta.pre_tokens}→${meta.post_tokens ?? "?"} tokens`;
    const detail = [meta?.trigger, tokens].filter(Boolean).join(" ");
    this.dispatch(handle, { type: "context_compacted", ...(detail ? { detail } : {}) });
  }

  /**
   * 逐 token 的正文与思考，来自 partial message 流。只映射内容：块边界开一个新段落
   * （一轮的回答是多个块，裸拼会粘在一起）。工具调用取自完整的 assistant 消息，参数才完整。
   */
  private onStreamEvent(handle: ClaudeHandle, event: unknown): void {
    if (handle.aborting) return;
    const chunk = event as { type?: string; content_block?: { type?: string }; delta?: { type?: string; text?: string; thinking?: string } };
    if (chunk.type === "content_block_start") { if (chunk.content_block?.type === "text" && handle.emittedText) handle.pendingBreak = true; return; }
    if (chunk.type !== "content_block_delta" || !chunk.delta) return;
    if (chunk.delta.type === "thinking_delta") { handle.streamedReasoning = true; if (chunk.delta.thinking) this.dispatch(handle, { type: "reasoning", text: chunk.delta.thinking }); return; }
    if (chunk.delta.type !== "text_delta" || !chunk.delta.text) return;
    handle.streamedText = true;
    if (handle.pendingBreak) { handle.pendingBreak = false; this.dispatchText(handle, "\n\n"); }
    handle.emittedText = true;
    this.dispatchText(handle, chunk.delta.text);
  }

  private onAssistant(handle: ClaudeHandle, message: { content?: unknown }): void {
    if (!Array.isArray(message.content)) return;
    let opened = false;
    for (const block of message.content as Array<{ type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown }>) {
      if (block.type === "thinking") { if (!handle.aborting && !handle.streamedReasoning && block.thinking) this.dispatch(handle, { type: "reasoning", text: block.thinking }); continue; }
      if (block.type === "tool_use") { this.dispatch(handle, { type: "tool_started", tool: block.name ?? "tool", callId: block.id ?? randomUUID(), input: block.input }); continue; }
      if (block.type !== "text" || typeof block.text !== "string" || handle.streamedText) continue;
      if (!opened) { opened = true; if (handle.emittedText) this.dispatchText(handle, "\n\n"); handle.emittedText = true; }
      this.dispatchText(handle, block.text);
    }
  }

  /** 带 tool_result 的 user 消息就是"工具跑完了"。 */
  private onToolResults(handle: ClaudeHandle, message: { content?: unknown }): void {
    if (!Array.isArray(message.content)) return;
    for (const block of message.content as Array<{ type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
      if (block.type !== "tool_result") continue;
      this.dispatch(handle, { type: "tool_completed", tool: "tool", callId: block.tool_use_id ?? randomUUID(), output: extractText(block.content), isError: block.is_error === true });
    }
  }

  private onResult(handle: ClaudeHandle, result: { subtype?: string; result?: string; errors?: string[]; is_error?: boolean }): void {
    if (result.is_error !== true && result.subtype === "success") this.settleHandle(handle, { type: "agent_completed", content: (result.result || handle.turnContent).trim() });
    else this.settleHandle(handle, { type: "agent_error", message: result.errors?.filter(Boolean).join("; ") || `Claude run ended with ${result.subtype ?? "an error"}` });
  }

  private dispatchText(handle: ClaudeHandle, text: string): void { handle.turnContent += text; this.dispatch(handle, { type: "message_delta", text }); }

  private settleHandle(handle: ClaudeHandle, terminal: AgentEvent): void {
    if (!handle.expectingTurn) return;
    handle.expectingTurn = false; handle.aborting = false; handle.turnContent = ""; handle.streamedReasoning = false; handle.streamedText = false; handle.pendingBreak = false;
    if (handle.watchdog) { clearTimeout(handle.watchdog); handle.watchdog = undefined; }
    this.dispatch(handle, terminal);
    this.scheduleIdleReap(handle);
  }

  /** 一轮结束后闲置够久就放掉进程：历史在平台手里，丢的只是一个热缓存。 */
  private scheduleIdleReap(handle: ClaudeHandle): void {
    if (this.idleSeconds <= 0 || handle.idleTimer) return;
    handle.idleTimer = setTimeout(() => { handle.idleTimer = undefined; if (!handle.expectingTurn) void this.disposeSession(handle.session.id); }, this.idleSeconds * 1000);
  }

  /**
   * 关 stdin（Claude Code 的"这一轮到此为止"），给它一点时间自己收尾，再 SIGKILL。
   * 只针对我们自己的这个子进程，绝不按名字杀——宿主桌面上可能还有别人的 `claude`。
   */
  private stopChild(handle: ClaudeHandle): void {
    const child = handle.child;
    handle.child = undefined;
    handle.ready = false;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const timer = setTimeout(() => { try { platform.killTree(child, "SIGKILL"); } catch { /* 已经走了 */ } }, 3000);
    child.once("close", () => clearTimeout(timer));
    try { child.stdin?.end(); } catch { /* 管道可能已经断了 */ }
    try { platform.killTree(child, "SIGTERM"); } catch { /* 已经走了 */ }
  }

  private buildEnv(connection?: ModelConnection): NodeJS.ProcessEnv {
    // 宿主自己可能就跑在 Claude Code 里，带着别人的 Anthropic 凭证与 base URL；继承过去会把本
    // 智能体的请求记到别人的账上，而 401 看起来像"模型不对"。先剥掉，再套上所选连接——
    // 没有连接就让 Claude Code 用它自己存的登录。
    const env: NodeJS.ProcessEnv = { ...withoutHostAnthropicEnv(process.env), ...this.environment };
    if (connection?.anthropicBaseUrl) {
      env.ANTHROPIC_BASE_URL = anthropicBaseUrlOf(connection.anthropicBaseUrl);
      if (connection.apiKey) env.ANTHROPIC_API_KEY = connection.apiKey;
    }
    // 把“剩余额度”提示钉成常量。它每轮都会往上下文里注入一条
    // `<total_tokens>N tokens left</total_tokens>`（默认 `padded-countdown`，值随累计用量递减），而这条
    // 字符串落在 prompt 靠前的固定位置——于是**每轮的 prompt 开头都不同**，上游的前缀缓存从它那里
    // 往后整段失效，账单上表现为“整段历史每轮按新输入全价重算”。实测：同一轮里两次请求内容只差这
    // 一个数字，缓存命中从 98% 掉到 0%，只剩它前面那 6k 稳定前缀；档位改成 `fixed` 后前缀立住。
    //
    // 写在**剥离宿主环境之后**：宿主（就是用户自己那份 Claude Code）常带着同一个变量，而它正是缓存
    // 被打断的来源。要换档位请用 `RUNTIME_ENVIRONMENT` 显式配置，不要靠宿主环境传进来。
    env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER = this.environment.CLAUDE_CODE_TOTAL_TOKENS_REMINDER ?? TOTAL_TOKENS_REMINDER;
    return platform.childEnv(env);
  }

  /**
   * 把身份写进这个会话自己的目录，交给 CLI 的是一个路径。
   *
   * 位置与 `runtime-session.json` / `context.json` 同级：平台的数据根本来就只有本用户能读，
   * 再显式 0600 一次。每次起进程都重写，agent.md 改了下一轮就生效（与重读契约同一时刻）。
   */
  private async writeSystemPromptFile(handle: ClaudeHandle, text: string): Promise<string> {
    const dir = path.join(this.sessionsRoot, this.name, "sessions", handle.session.id);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "system-prompt.md");
    await writeFile(file, text, { encoding: "utf8", mode: 0o600 });
    return file;
  }

  private spawn(args: string[], cwd: string, env?: NodeJS.ProcessEnv): ChildProcess {
    // Windows 上 npm 全局装出来的是 `claude.cmd`（Node ≥18 直接 spawn 会报 EINVAL）。平台层把垫片解成
    // 「node + CLI 入口」：既不用把 shell 开成 true（那会把 argv 交给 cmd.exe 重新解析），也不用在这里判平台。
    const invocation = platform.cliInvocation(this.command);
    return spawn(invocation.command, [...invocation.prefixArgs, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"], shell: false, ...platform.childSpawnOptions(), env: env ?? platform.childEnv({ ...process.env, ...this.environment }) });
  }

  private makeHandle(session: RuntimeSession, connection?: ModelConnection): ClaudeHandle {
    return { session, connection, listeners: new Set(), ready: false, expectingTurn: false, aborting: false, turnContent: "", streamedReasoning: false, streamedText: false, emittedText: false, pendingBreak: false, stderrTail: "" };
  }

  private handleFor(session: RuntimeSession): ClaudeHandle {
    const existing = this.handles.get(session.id);
    if (existing) return existing;
    const created = this.makeHandle(session);
    this.handles.set(session.id, created);
    return created;
  }

  private dispatch(handle: ClaudeHandle, event: AgentEvent): void {
    for (const listener of handle.listeners) { try { listener(event); } catch { handle.listeners.delete(listener); } }
  }
}

/**
 * 继承来的环境里删掉每一个 Anthropic 凭证/端点变量，好让 spawn 出来的 Claude Code 不可能被指到
 * ——也不可能认证到——宿主的账号上。无关的 `CLAUDE_CODE_*` 设置（流量开关等）保留。
 *
 * 同时删掉**宿主 Claude Code 会话自己的管线变量**（IPC socket / 会话 id / 父子标记）。平台很可能就是
 * 在用户自己的 Claude Code 里被拉起来的，这些值指向宿主那一侧：子进程拿到 `CLAUDE_CODE_MESSAGING_SOCKET`
 * 会以为自己该往宿主的 IPC 通道注册，`CLAUDE_CODE_SESSION_ID` 会让它以为属于宿主那条会话，宿主退出时
 * 它也跟着被拆。我们 spawn 的是一个**独立的** `-p` 打印机，只该有它自己的会话。
 *
 * 这里**只删这两族**，不删 `*_KEY` / `*_TOKEN` / `*_SECRET`：子进程就是用户自己的 CLI，
 * 用环境变量认证是它们的主流用法（`DEEPSEEK_API_KEY` 给 dsh、`OPENAI_API_KEY` 给 codex），
 * 一律删掉等于把“能跑”的机器改成“跑不起来”。真正该守的是平台自己的东西，而平台目前在环境里
 * 只放 `PROTO_AGENT_API_BASE` / `PROTO_AGENT_SUPERVISED` / `PROTO_AGENT_REINSTALL_DETACHED`
 * 三个无凭证的值——**如果哪天往里加了凭证，就得改成白名单**，别再往这个函数里堆例外。
 *
 * 保留不等于“宿主说了算”：`CLAUDE_CODE_TOTAL_TOKENS_REMINDER` 这类会被宿主设成“每轮都变”的变量，
 * 由 `buildEnv` 在剥离之后重新钉死。
 */
export function withoutHostAnthropicEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withoutHostClaudeSessionEnv(source, (key) => /^ANTHROPIC_/.test(key) || /^CLAUDE_CODE_(OAUTH_TOKEN|USE_BEDROCK|USE_VERTEX)$/.test(key));
}

/**
 * 去掉**宿主 Claude Code 会话自己**的管线变量（IPC socket / 会话 id / 父子标记），其余原样保留。
 *
 * ACP 通道也用它：那些值指向拉起平台的宿主会话，任何被 spawn 的 agent 拿到都会以为自己属于
 * 那条会话（注册到宿主的 IPC、宿主退出时被一起拆掉）。这是「谁的会话」问题，与用不用 Anthropic
 * 凭证无关，所以 ACP 无条件剥掉这一层。
 */
export function withoutHostClaudeSessionEnv(source: NodeJS.ProcessEnv, extra?: (key: string) => boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (HOST_CLAUDE_SESSION_VARS.has(key) || extra?.(key)) continue;
    env[key] = value;
  }
  return env;
}

/**
 * 宿主 Claude Code 会话自己的管线变量：属于**那一条**会话，不属于我们 spawn 出来的子进程。
 *
 * 只列这几种明确标识「契约中的宿主会话」的值；真正是用户偏好的 `CLAUDE_CODE_*`（流量开关、提醒档位等）
 * 不在其中，照常继承。
 */
const HOST_CLAUDE_SESSION_VARS = new Set([
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDECODE",
  "CLAUDE_PID",
]);

export async function readAgentPrompt(agentPath: string): Promise<string> {
  return readFile(path.join(agentPath, "agent.md"), "utf8").catch(() => "");
}

/**
 * "没接入"时给用户看的那句话。**要能照着做**：说出缺哪个文件、为什么缺、去哪儿点接入——
 * 一句 `Runtime contract missing` 只会让用户去翻日志。
 */
function notActivatedMessage(runtime: string, command: string, sessionsRoot: string, problems: string[]): string {
  const file = contractPath(sessionsRoot, runtime);
  if (problems.length) return `运行时「${runtime}」的契约不可用（${file}）：${problems.join("；")}。在「设置 → 运行时」里点「接入」，让元智能体按这台机器上的 \`${command}\` 重新生成一份。`;
  return `运行时「${runtime}」还没有接入：平台不知道该怎么调用 \`${command}\`（缺少契约 ${file}）。在「设置 → 运行时」里点「接入」，让元智能体探测一次这台机器上的 \`${command}\`。`;
}

function extractText(content: unknown): string | undefined {
  if (content == null) return undefined;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((block) => typeof block === "string" ? block : block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : "").join("").trim() || undefined;
  if (typeof content === "object" && typeof (content as { text?: unknown }).text === "string") return (content as { text: string }).text;
  return JSON.stringify(content);
}

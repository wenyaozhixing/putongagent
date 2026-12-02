import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { platform } from "../../../../platforms/index.js";
import type { AgentEvent, AgentEventUnsubscribe, AgentInput, RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeModel, RuntimeSession } from "../types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../types.js";
import { DEFAULT_PERMISSION_PRESET } from "../permissions.js";
import {
  contractInvocation, contractPath, contractTask, loadContract, matchStreamRule, streamText, streamValue,
  type RuntimeContract, type RuntimeContractStatus, type RuntimeContractStream,
} from "../contract.js";
import { isRuntimeDefaultModel, runtimeDefaultModel } from "../model-catalog.js";
import { readAgentPrompt } from "./claude-cli.js";

/**
 * **通用契约适配器**：名字在平台里没有对应适配器、但有一份契约的 CLI，走这里。
 *
 * 平台此前的缺口是「接入一个不认识的 CLI 必须往代码里加一个适配器」——而适配器里写的其实是**参数**
 * 和**输出字段名**这两件跟版本走的事实。契约（`contract.json`）就是为把它们搬出代码而存在的，这个
 * 类负责把它变成行为：
 *
 * | 契约字段        | 这里怎么用                                                     |
 * |-----------------|----------------------------------------------------------------|
 * | `invoke.args`   | 每轮的基础参数（进 argv）                                       |
 * | `invoke.task`   | 这一轮的话走 stdin 还是 argv                                     |
 * | `permissions`   | 三个权限档 → 参数                                               |
 * | `thinking`      | 四档思考强度 → 参数                                             |
 * | `model`         | 模型 id → 参数（没有就不传）                                     |
 * | `systemPrompt`  | `agent.md` 全文 → 参数                                          |
 * | `session.flag`  | 跨轮记忆：把 CLI 自己的会话 id 带回去                            |
 * | `stream`        | **怎么读 stdout**：按契约里的映射把每行落成平台事件             |
 *
 * 一条原则和别处一样：**契约以外的知识，平台一点都不要**。参数写错、字段名写错，后果都是「这一轮
 * 按契约跑出来不对」——由接入时那次真实试用 + 用户回报来发现，而不是平台替 CLI 猜。
 *
 * 每轮一个进程（同 dsh）：取消就是 kill 进程树，简单且不会留下半死状态。跨轮连续性完全靠
 * `session.flag`；契约没写它就是「每轮独立、平台不假装记得」。
 */
export class ContractCliRuntimeAdapter implements RuntimeAdapter {
  readonly name: string;
  private readonly command: string | undefined;
  private readonly sessionsRoot: string;
  private readonly environment: Record<string, string>;
  private readonly timeoutSeconds: number;
  private readonly declared: RuntimeCapabilities;
  private readonly handles = new Map<string, ContractHandle>();

  constructor(options: { name: string; command?: string; sessionsRoot: string; environment?: Record<string, string>; timeoutSeconds?: number; capabilities?: RuntimeCapabilities }) {
    this.name = options.name;
    this.command = options.command;
    this.sessionsRoot = options.sessionsRoot;
    this.environment = { ...options.environment };
    this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    this.declared = options.capabilities ?? { shell: true, filesystem: true, web: false, mcp: false, sessionResume: true, streaming: true, cancel: true, permissions: true };
  }

  capabilities(): RuntimeCapabilities {
    return this.declared;
  }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    const session: RuntimeSession = {
      id: randomUUID(),
      runtime: this.name,
      agentPath: context.agentPath,
      agentRevision: context.agentRevision,
      createdAt: new Date().toISOString(),
      providerMetadata: context.model && !isRuntimeDefaultModel(context.model) ? { model: context.model } : {},
      permissions: context.permissions,
      thinkingEffort: context.thinkingEffort,
    };
    const dir = this.sessionDir(session.id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "runtime-session.json"), `${JSON.stringify(session, null, 2)}\n`, "utf8");
    this.handles.set(session.id, { session, listeners: new Set(), expecting: false, aborting: false, content: "", finalText: "", stderrTail: "", buffer: "", toolNames: new Map() });
    return session;
  }

  async resumeSession(id: string): Promise<RuntimeSession> {
    const existing = this.handles.get(id);
    if (!existing) throw new Error(`${this.name} runtime session is not resumable across processes: ${id} (rebuild)`);
    return existing.session;
  }

  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe {
    const handle = this.handleFor(session);
    handle.listeners.add(listener);
    return () => handle.listeners.delete(listener);
  }

  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    const handle = this.handleFor(session);
    if (handle.expecting) throw new Error(`${this.name} session is busy: ${session.id}`);
    handle.expecting = true;
    handle.aborting = false;
    handle.content = "";
    handle.finalText = "";
    handle.stderrTail = "";
    handle.buffer = "";
    handle.toolNames.clear();

    // 每轮重读契约（几十字节）：刚接入完不必重启平台就能生效。
    const { contract, problems } = loadContract(this.sessionsRoot, this.name);
    if (!contract) { this.settle(handle, { type: "agent_error", message: notActivatedMessage(this.name, this.command, this.sessionsRoot, problems) }); return; }
    // 有契约但没命令：说清去哪配，不要拿 undefined 去 spawn 出一个看不懂的错。
    if (!this.command) { this.settle(handle, { type: "agent_error", message: `运行时「${this.name}」还没有配可执行文件：在「设置 → 运行时」填绝对路径，或设 RUNTIME_${this.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_COMMAND。` }); return; }

    const stream = contract.stream;
    const args = contractInvocation(contract, {
      model: typeof session.providerMetadata?.model === "string" ? session.providerMetadata.model : undefined,
      effort: session.thinkingEffort,
      permission: session.permissions?.preset ?? DEFAULT_PERMISSION_PRESET,
      systemPrompt: contract.systemPrompt ? await readAgentPrompt(session.agentPath) : undefined,
    });

    // 跨轮记忆：CLI 自己会吐会话 id 时首轮不带、之后带上它；不会吐时平台自己生成一个从首轮就带上。
    if (contract.session) {
      const emitsId = stream?.rules?.some((rule) => rule.event === "session") ?? false;
      if (!handle.conversationId && !emitsId) handle.conversationId = randomUUID();
      if (handle.conversationId) args.push(contract.session.flag, handle.conversationId);
    }
    const task = contractTask(contract);
    if (task === "argv") args.push(input.text);

    const invocation = platform.cliInvocation(this.command);
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd: existsSync(session.agentPath) ? session.agentPath : undefined,
      env: platform.childEnv({ ...process.env, ...this.environment }),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      ...platform.childSpawnOptions(),
    });
    handle.child = child;
    this.dispatch(handle, { type: "agent_started" });
    handle.watchdog = setTimeout(() => {
      if (!handle.expecting) return;
      // 超时不是用户取消：kill 进程树后按错误结算。
      if (handle.child?.pid) platform.killTree(handle.child, "SIGTERM");
      this.settle(handle, { type: "agent_error", message: `${this.name} turn timed out after ${this.timeoutSeconds}s` });
    }, Math.max(1, this.timeoutSeconds * 1000));

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(handle, contract, chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { handle.stderrTail = (handle.stderrTail + chunk).slice(-STDERR_TAIL_BYTES); });
    child.stdin?.on("error", () => undefined);
    child.once("error", (error) => { if (handle.child !== child) return; this.settle(handle, { type: "agent_error", message: `${this.name} 启动失败: ${error.message}` }); });
    child.once("close", (code) => {
      if (handle.child !== child) return;
      if (handle.buffer.trim()) this.onLine(handle, contract, handle.buffer);
      if (!handle.expecting) return;
      if (handle.aborting) { this.settle(handle, { type: "run_cancelled" }); return; }
      const tail = stream?.stderrOnFailure === false ? "" : handle.stderrTail.trim().split("\n").slice(-4).join("\n");
      const detail = tail ? `\n--- ${this.name} stderr ---\n${tail}` : "";
      if (code === 0 && (handle.finalText || handle.content)) { this.settle(handle, { type: "agent_completed", content: handle.finalText || handle.content }); return; }
      this.settle(handle, { type: "agent_error", message: `${this.name} 退出（code ${code ?? "?"}）${detail}` });
    });

    if (task === "stdin") child.stdin?.write(input.text);
    child.stdin?.end();
  }

  async abort(session: RuntimeSession): Promise<void> {
    const handle = this.handles.get(session.id);
    if (!handle) return;
    handle.aborting = true;
    if (handle.child?.pid) platform.killTree(handle.child, "SIGTERM");
    // 每轮一个进程：杀掉就是取消，不等它慢慢退（同 dsh/codex）。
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
    return (await this.probeVersion()) !== undefined;
  }

  async contractStatus(): Promise<RuntimeContractStatus> {
    const { contract, problems } = loadContract(this.sessionsRoot, this.name);
    const liveVersion = await this.probeVersion();
    const live = liveVersion ? { liveVersion } : {};
    if (!contract) return problems.length ? { state: "invalid", problems, ...live } : { state: "missing", ...live };
    return { state: liveVersion && liveVersion !== contract.cliVersion ? "stale" : "ready", cliVersion: contract.cliVersion, derivedBy: contract.derivedBy, derivedAt: contract.derivedAt, ...live };
  }

  /**
   * 未知 CLI 自带凭证与模型配置；平台不替它挑模型（没有对应契约项时也就无从传起）。所以这里只有
   * 「运行时默认模型」一条：它是唯一诚实的选项——选了它，平台不往契约调用里塞任何模型。
   */
  async listModels(): Promise<RuntimeModel[]> {
    return [runtimeDefaultModel(this.name)];
  }

  // ── stdout → 平台事件 ───────────────────────────────────────────────────────

  private onData(handle: ContractHandle, contract: RuntimeContract, chunk: string): void {
    handle.buffer += chunk;
    const lines = handle.buffer.split("\n");
    handle.buffer = lines.pop() ?? "";
    for (const line of lines) this.onLine(handle, contract, line);
  }

  private onLine(handle: ContractHandle, contract: RuntimeContract, line: string): void {
    if (!handle.expecting || handle.aborting) return;
    const stream: RuntimeContractStream = contract.stream ?? { framing: "text" };
    const raw = line.replace(/\r$/, "");
    if (!raw.trim()) return;
    let message: unknown = raw;
    if (stream.framing === "jsonl") {
      try { message = JSON.parse(raw); } catch { return; }
    }
    const rule = stream.rules?.length ? matchStreamRule(stream, message) : undefined;
    if (stream.rules?.length && !rule) return;
    const event = rule?.event ?? "text";
    const field = (name: string): string => streamText(streamValue(message, rule?.from?.[name] ?? name));

    if (event === "text" || event === "reasoning") {
      // 没有规则时整行就是正文（text framing 的默认语义）。
      const text = rule ? field("text") : streamText(message);
      if (!text) return;
      if (event === "text") { handle.content += (handle.content && stream.framing === "text" ? "\n" : "") + text; this.dispatch(handle, { type: "message_delta", text }); }
      else this.dispatch(handle, { type: "reasoning", text });
      return;
    }
    if (event === "tool_started") {
      const callId = field("callId") || randomUUID();
      const tool = field("tool") || "tool";
      handle.toolNames.set(callId, tool);
      this.dispatch(handle, { type: "tool_started", tool, callId, input: rule?.from?.input ? streamValue(message, rule.from.input) : undefined });
      return;
    }
    if (event === "tool_completed") {
      const callId = field("callId") || randomUUID();
      const tool = field("tool") || handle.toolNames.get(callId) || "tool";
      const status = field("status");
      const output = rule?.from?.output ? streamText(streamValue(message, rule.from.output)) : "";
      this.dispatch(handle, { type: "tool_completed", tool, callId, output: output || undefined, isError: rule?.failed === true || (!!status && status !== "completed") });
      return;
    }
    if (event === "session") {
      const id = field("sessionId");
      if (id) handle.conversationId = id;
      return;
    }
    if (event === "error") { this.settle(handle, { type: "agent_error", message: field("message") || streamText(message) }); return; }
    if (event === "final") { handle.finalText = field("text") || handle.content; return; }
  }

  // ── 工具 ────────────────────────────────────────────────────────────────────

  /** `--version` 的原样输出：既是「装没装」，也是「契约还对着这一版吗」。 */
  private probeVersion(): Promise<string | undefined> {
    const command = this.command;
    if (!command) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: string | undefined): void => { if (settled) return; settled = true; resolve(value); };
      const invocation = platform.cliInvocation(command);
      const child = spawn(invocation.command, [...invocation.prefixArgs, "--version"], { stdio: ["ignore", "pipe", "ignore"], env: platform.childEnv({ ...process.env, ...this.environment }), ...platform.childSpawnOptions() });
      let output = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => { output += chunk; });
      const timer = setTimeout(() => { done(undefined); child.kill(); }, VERSION_TIMEOUT_MS);
      child.once("error", () => { clearTimeout(timer); done(undefined); });
      child.once("close", (code) => { clearTimeout(timer); done(code === 0 ? output.trim() || undefined : undefined); });
    });
  }

  private sessionDir(id: string): string {
    return path.join(this.sessionsRoot, this.name, "sessions", id);
  }

  private handleFor(session: RuntimeSession): ContractHandle {
    const handle = this.handles.get(session.id);
    if (!handle) throw new Error(`${this.name} session not found: ${session.id}`);
    return handle;
  }

  private dispatch(handle: ContractHandle, event: AgentEvent): void {
    for (const listener of handle.listeners) { try { listener(event); } catch { handle.listeners.delete(listener); } }
  }

  private settle(handle: ContractHandle, terminal: AgentEvent): void {
    if (!handle.expecting) return;
    handle.expecting = false;
    handle.aborting = false;
    handle.child = undefined;
    if (handle.watchdog) { clearTimeout(handle.watchdog); handle.watchdog = undefined; }
    this.dispatch(handle, terminal);
  }
}

interface ContractHandle {
  session: RuntimeSession;
  listeners: Set<(event: AgentEvent) => void>;
  expecting: boolean;
  aborting: boolean;
  content: string;
  /** 契约里 `event: "final"` 给出的最终答案（比拼接的正文更权威）。 */
  finalText: string;
  stderrTail: string;
  buffer: string;
  /** CLI 自己的会话 id（`event: "session"` 或平台自己生成），下一轮带回去续上。 */
  conversationId?: string;
  toolNames: Map<string, string>;
  child?: ChildProcess;
  watchdog?: NodeJS.Timeout;
}

const VERSION_TIMEOUT_MS = 5_000;
const STDERR_TAIL_BYTES = 8_192;

function notActivatedMessage(runtime: string, command: string | undefined, sessionsRoot: string, problems: string[]): string {
  const file = contractPath(sessionsRoot, runtime);
  const bin = command ? `\`${command}\`` : "这个 CLI";
  if (problems.length) return `运行时「${runtime}」的契约不可用（${file}）：${problems.join("；")}。在「设置 → 运行时」里点「接入」，让元智能体按这台机器上的 ${bin} 重新生成一份。`;
  return `运行时「${runtime}」还没有接入：平台不知道该怎么调用 ${bin}（缺少契约 ${file}）。在「设置 → 运行时」里点「接入」，让元智能体探测一次这台机器上的 ${bin}。`;
}

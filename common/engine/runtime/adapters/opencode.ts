import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeSession, AgentEvent, AgentEventUnsubscribe, AgentInput, RuntimeModel, RuntimePermissionConfig, ThinkingEffort } from "../types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../types.js";
import type { ModelConnection } from "../../model-connections/types.js";
import { connectionModelId, connectionProviderId, DEFAULT_CONTEXT_WINDOW, defaultMaxOutputTokens, discoverOpenAICompatibleModels, isRuntimeDefaultModel, parseConnectionModelId, runtimeDefaultModel, toConnectionModel } from "../model-catalog.js";
import { toOpenCodeReasoningEffort } from "../thinking.js";
import { platform } from "../../../../platforms/index.js";

const execFileAsync = promisify(execFile);
interface OpenCodeOptions { command?: string; host?: string; sessionsRoot: string; environment?: Record<string, string>; timeoutSeconds?: number; }
type OpenCodeSession = RuntimeSession & { providerMetadata: { baseUrl: string; providerSessionId: string; model?: string } };
type OpenCodeServer = { project: string; port: number; process: ChildProcess; fingerprint: string; logTail: string[] };
type ActiveTurn = { session: OpenCodeSession; settled: boolean; userMessageIds: Set<string>; seenText: Map<string, number>; partKinds: Map<string, string>; toolStates: Map<string, "started" | "completed">; idleSeen: boolean; poller?: NodeJS.Timeout; watchdog?: NodeJS.Timeout };

export class OpenCodeRuntimeAdapter implements RuntimeAdapter {
  readonly name = "opencode" as const;
  private readonly command: string; private readonly host: string; private readonly sessionsRoot: string; private readonly environment: Record<string, string>; private readonly timeoutSeconds: number;
  private readonly servers = new Map<string, OpenCodeServer>(); private readonly sessions = new Map<string, OpenCodeSession>(); private readonly listeners = new Map<string, Set<(event: AgentEvent) => void>>(); private readonly sse = new Map<string, { reading: boolean; abort?: AbortController }>(); private readonly turns = new Map<string, ActiveTurn>();
  constructor(options: OpenCodeOptions) { this.command = options.command ?? "opencode"; this.host = options.host ?? "127.0.0.1"; this.sessionsRoot = options.sessionsRoot; this.environment = { ...options.environment }; this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS; }
  capabilities(): RuntimeCapabilities { return { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true }; }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    const server = await this.ensureServer(context.agentPath, context.connections, context.permissions, context.thinkingEffort);
    const created = await this.fetchJson(`${this.baseUrl(server)}/session`, { method: "POST", body: JSON.stringify({ title: context.workflow ?? "Agent Session" }) });
    const providerSessionId = String(created?.id ?? created?.data?.id ?? ""); if (!providerSessionId) throw new Error("OpenCode session.create returned no session id");
    const runtimeSession: OpenCodeSession = { id: randomUUID(), runtime: this.name, agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString(), providerMetadata: { baseUrl: this.baseUrl(server), providerSessionId, model: context.model }, thinkingEffort: context.thinkingEffort };
    this.sessions.set(runtimeSession.id, runtimeSession); await this.persist(runtimeSession); return runtimeSession;
  }

  async resumeSession(id: string, context: RuntimeContext): Promise<RuntimeSession> { const local = this.sessions.get(id); if (local) return local; const file = path.join(this.sessionsRoot, this.name, "sessions", id, "runtime-session.json"); const stored = JSON.parse(await readFile(file, "utf8")) as OpenCodeSession; const server = await this.ensureServer(context.agentPath, context.connections, context.permissions, context.thinkingEffort); stored.providerMetadata = { ...stored.providerMetadata, baseUrl: this.baseUrl(server) }; this.sessions.set(id, stored); return stored; }
  async send(session: RuntimeSession, input: AgentInput): Promise<void> { const open = this.requireSession(session.id); if (this.turns.has(open.id)) throw new Error(`OpenCode session is busy: ${open.id}`); const turn: ActiveTurn = { session: open, settled: false, userMessageIds: new Set(), seenText: new Map(), partKinds: new Map(), toolStates: new Map(), idleSeen: false }; this.turns.set(open.id, turn); const modelRef = toOpenCodeModelRef(open.providerMetadata.model); const pid = encodeURIComponent(open.providerMetadata.providerSessionId); const base = open.providerMetadata.baseUrl; const body = JSON.stringify({ parts: [{ type: "text", text: input.text }], ...(modelRef ? { model: modelRef } : {}) }); try { await this.assertModelResolvable(base, modelRef); const asyncResponse = await fetch(`${base}/session/${pid}/prompt_async`, { method: "POST", headers: { "content-type": "application/json" }, body }); if (asyncResponse.ok) { this.startCompletionWatch(turn); return; } const blocking = await this.fetchJson(`${base}/session/${pid}/message`, { method: "POST", body }); this.finalize(turn, { type: "agent_completed", content: extractText(blocking) }); } catch (error) { this.finalize(turn, { type: "agent_error", message: error instanceof Error ? error.message : String(error) }); } }
  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe { const open = this.requireSession(session.id); const set = this.listeners.get(open.id) ?? new Set<(event: AgentEvent) => void>(); set.add(listener); this.listeners.set(open.id, set); this.ensureSse(open); return () => { const current = this.listeners.get(open.id); if (!current) return; current.delete(listener); if (!current.size) this.listeners.delete(open.id); if (!this.hasSubscribersOnServer(open.providerMetadata.baseUrl)) this.stopSse(open.providerMetadata.baseUrl); }; }
  async abort(session: RuntimeSession): Promise<void> { const open = this.requireSession(session.id); const turn = this.turns.get(open.id); if (turn && !turn.settled) this.finalize(turn, { type: "run_cancelled" }); void fetch(`${open.providerMetadata.baseUrl}/session/${encodeURIComponent(open.providerMetadata.providerSessionId)}/abort`, { method: "POST" }).catch(() => undefined); }
  async setModel(session: RuntimeSession, model: string): Promise<void> { const open = this.requireSession(session.id); if (this.turns.has(open.id)) throw new Error(`OpenCode session is busy: ${open.id}`); if (!isRuntimeDefaultModel(model) && !toOpenCodeModelRef(model)) throw new Error(`Invalid OpenCode model id: ${model}`); open.providerMetadata = { ...open.providerMetadata, model }; await this.persist(open); }
  async disposeSession(id: string): Promise<void> { this.sessions.delete(id); this.turns.delete(id); this.listeners.delete(id); }
  async healthCheck(): Promise<boolean> { for (const server of this.servers.values()) if (await this.checkServer(server.port)) return true; try { const child = spawn(platform.cliInvocation(this.command).command, [...platform.cliInvocation(this.command).prefixArgs, "--version"], { stdio: "ignore", shell: false, ...platform.childSpawnOptions(), env: platform.childEnv({ ...process.env, ...this.environment }) }); return await new Promise<boolean>((resolve) => { child.once("error", () => resolve(false)); child.once("close", (code) => resolve(code === 0)); }); } catch { return false; } }

  async listModels(connections: ModelConnection[]): Promise<RuntimeModel[]> {
    const [cli, discovered] = await Promise.all([
      execFileAsync(platform.cliInvocation(this.command).command, [...platform.cliInvocation(this.command).prefixArgs, "models"], { env: { ...process.env, ...this.environment }, maxBuffer: 4 * 1024 * 1024, timeout: 20_000 }).then(({ stdout }) => stdout.split("\n").map((v) => v.trim()).filter((line) => line.includes("/"))).catch(() => [] as string[]),
      Promise.all(connections.map(async (connection) => { try { const models = await discoverOpenAICompatibleModels(connection); return Promise.all(models.map((model) => toConnectionModel(connection, model, "OpenCode"))); } catch { return [] as RuntimeModel[]; } })),
    ]);
    const result: RuntimeModel[] = [runtimeDefaultModel("OpenCode")];
    for (const line of cli) result.push({ id: line, name: line.split("/").slice(1).join("/"), detail: "OpenCode" });
    for (const models of discovered) result.push(...models);
    return [...new Map(result.map((m) => [m.id, m])).values()];
  }
  async dispose(): Promise<void> { for (const url of this.sse.keys()) this.stopSse(url); for (const turn of this.turns.values()) this.stopWatch(turn); for (const server of this.servers.values()) platform.killTree(server.process); this.servers.clear(); this.sessions.clear(); this.listeners.clear(); this.turns.clear(); }

  private startCompletionWatch(turn: ActiveTurn): void { turn.watchdog = setTimeout(() => this.finalize(turn, { type: "agent_error", message: `OpenCode turn timed out after ${this.timeoutSeconds}s` }), Math.max(1, this.timeoutSeconds * 1000)); turn.poller = setInterval(() => { void this.pollCompletion(turn); }, 700); void this.pollCompletion(turn); }
  private async pollCompletion(turn: ActiveTurn): Promise<void> {
    if (turn.settled) return;
    try {
      const messages = await this.fetchJson(`${turn.session.providerMetadata.baseUrl}/session/${encodeURIComponent(turn.session.providerMetadata.providerSessionId)}/message`);
      const assistant = latestAssistant(messages);
      if (assistant?.text) { this.finalize(turn, { type: "agent_completed", content: assistant.text }); return; }
      if (assistant?.error) { this.finalize(turn, { type: "agent_error", message: assistant.error }); return; }
      // The turn went idle without producing anything: report why instead of waiting forever.
      if (turn.idleSeen) this.finalize(turn, { type: "agent_error", message: await this.diagnose(turn) });
    } catch { /* server not reachable yet; the watchdog still bounds this turn */ }
  }
  private stopWatch(turn: ActiveTurn): void { if (turn.poller) clearInterval(turn.poller); if (turn.watchdog) clearTimeout(turn.watchdog); turn.poller = undefined; turn.watchdog = undefined; }
  private finalize(turn: ActiveTurn, event: AgentEvent): void { if (turn.settled) return; turn.settled = true; this.stopWatch(turn); this.turns.delete(turn.session.id); this.dispatch(turn.session.id, event); }

  private ensureSse(open: OpenCodeSession): void { const url = open.providerMetadata.baseUrl; if (this.sse.get(url)?.reading) return; void this.startSse(open); }
  private async startSse(open: OpenCodeSession): Promise<void> { const baseUrl = open.providerMetadata.baseUrl; if (this.sse.get(baseUrl)?.reading) return; const controller = new AbortController(); this.sse.set(baseUrl, { reading: true, abort: controller }); try { const response = await fetch(`${baseUrl}/event`, { signal: controller.signal }); if (!response.ok || !response.body) throw new Error(`OpenCode /event returned ${response.status}`); const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = ""; for (;;) { const { done, value } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true }); let boundary = buffer.indexOf("\n\n"); while (boundary >= 0) { const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2); boundary = buffer.indexOf("\n\n"); this.handleSseBlock(baseUrl, block); } } } catch {} finally { const current = this.sse.get(baseUrl); if (current?.abort === controller) { this.sse.delete(baseUrl); if (this.hasSubscribersOnServer(baseUrl)) setTimeout(() => { const anySession = [...this.sessions.values()].find((s) => s.providerMetadata.baseUrl === baseUrl); if (anySession) void this.startSse(anySession); }, 750); } } }
  private stopSse(baseUrl: string): void { const current = this.sse.get(baseUrl); if (!current) return; current.reading = false; current.abort?.abort(); this.sse.delete(baseUrl); }
  private hasSubscribersOnServer(baseUrl: string): boolean { for (const open of this.sessions.values()) if (open.providerMetadata.baseUrl === baseUrl && (this.listeners.get(open.id)?.size ?? 0) > 0) return true; return false; }
  private handleSseBlock(baseUrl: string, block: string): void { for (const line of block.split("\n")) { if (!line.startsWith("data:")) continue; const payload = line.slice(5).trim(); if (!payload) continue; try { this.routeOpenCodeEvent(baseUrl, JSON.parse(payload) as Record<string, unknown>); } catch {} } }
  /**
   * One OpenCode server event, routed to the turn it belongs to.
   *
   * Content arrives on two paths that share one counter. `message.part.delta` is the model's
   * token-by-token output — the field it names is always `text`, because a reasoning part's text
   * field is called `text` too, so the part's kind is what `message.part.updated` registered when it
   * created the part. `message.part.updated` carries the whole part. Deltas advance `seenText`, so the
   * part's own update emits only what the deltas did not: a build without deltas still streams at part
   * granularity, and a delta lost to a stream gap is recovered from the part's final text.
   */
  private routeOpenCodeEvent(baseUrl: string, event: Record<string, unknown>): void { const type = event.type; if (type === "message.updated") { const p = event.properties as Record<string, unknown> | undefined; const info = p?.info as Record<string, unknown> | undefined; const open = this.findSession(baseUrl, String(p?.sessionID ?? "")); const turn = open ? this.turns.get(open.id) : undefined; if (turn && info?.role === "user" && typeof info.id === "string") turn.userMessageIds.add(info.id); return; } if (type === "message.part.updated") { const p = event.properties as Record<string, unknown> | undefined; const part = p?.part as Record<string, unknown> | undefined; if (!part) return; const open = this.findSession(baseUrl, String(part.sessionID ?? "")); if (!open) return; const turn = this.turns.get(open.id); if (!turn || turn.settled) return; const messageId = String(part.messageID ?? ""); if (messageId && turn.userMessageIds.has(messageId)) return; const partId = String(part.id ?? ""); if (part.type === "reasoning" || part.type === "text") { turn.partKinds.set(partId, part.type); const text = String(part.text ?? ""); const known = turn.seenText.get(partId) ?? 0; if (text.length > known) { turn.seenText.set(partId, text.length); this.dispatch(open.id, { type: part.type === "reasoning" ? "reasoning" : "message_delta", text: text.slice(known) }); } return; } if (part.type === "tool") { const callId = String(part.callID ?? part.id ?? ""); const state = part.state as Record<string, unknown> | undefined; const status = String(state?.status ?? ""); if ((status === "pending" || status === "running") && turn.toolStates.get(callId) !== "started") { turn.toolStates.set(callId, "started"); this.dispatch(open.id, { type: "tool_started", tool: String(part.tool ?? "tool"), callId, input: state?.input }); } else if ((status === "completed" || status === "error") && turn.toolStates.get(callId) !== "completed") { turn.toolStates.set(callId, "completed"); this.dispatch(open.id, { type: "tool_completed", tool: String(part.tool ?? "tool"), callId, output: status === "error" ? stringifyPart(state?.error) : stringifyPart(state?.output), isError: status === "error" }); } } return; } if (type === "message.part.delta") { const p = event.properties as Record<string, unknown> | undefined; const open = p ? this.findSession(baseUrl, String(p.sessionID ?? "")) : undefined; const turn = open ? this.turns.get(open.id) : undefined; if (!turn || turn.settled) return; const delta = p?.delta; if (typeof delta !== "string" || delta === "") return; if (turn.userMessageIds.has(String(p?.messageID ?? ""))) return; const partId = String(p?.partID ?? ""); const kind = turn.partKinds.get(partId); if (kind !== "text" && kind !== "reasoning") return; turn.seenText.set(partId, (turn.seenText.get(partId) ?? 0) + delta.length); this.dispatch(turn.session.id, { type: kind === "reasoning" ? "reasoning" : "message_delta", text: delta }); return; } if (type === "session.idle") { const open = this.findSession(baseUrl, String(event.sessionID ?? "")); const turn = open ? this.turns.get(open.id) : undefined; if (turn) { turn.idleSeen = true; void this.pollCompletion(turn); } return; } if (type === "session.error") { const open = this.findSession(baseUrl, String(event.sessionID ?? "")); const turn = open ? this.turns.get(open.id) : undefined; if (turn) this.finalize(turn, { type: "agent_error", message: stringifyPart(event.error) || "OpenCode session error" }); } }
  /**
   * OpenCode accepts a prompt for an unresolvable model and then stays silent forever — no error
   * event, no assistant message. Resolving the model against the server's registry first turns that
   * silent hang into an explicit error the chat can show.
   */
  private async assertModelResolvable(baseUrl: string, ref: { providerID: string; modelID: string } | undefined): Promise<void> {
    if (!ref) return;
    let providers: Array<{ id?: string; models?: Record<string, unknown> }>;
    try {
      const payload = await this.fetchJson(`${baseUrl}/provider`);
      providers = Array.isArray((payload as { all?: unknown[] })?.all) ? (payload as { all: Array<{ id?: string; models?: Record<string, unknown> }> }).all : [];
    } catch {
      return; // Cannot verify; let the prompt run and the watchdog bound the turn.
    }
    const provider = providers.find((item) => item?.id === ref.providerID);
    if (!provider) throw new Error(`OpenCode 没有注册模型提供商「${ref.providerID}」：该模型来自用户配置的模型提供商，请检查它的 Base URL 与 API Key。`);
    const models = provider.models ?? {};
    if (Object.keys(models).length && !(ref.modelID in models) && !(`${ref.providerID}/${ref.modelID}` in models)) {
      throw new Error(`模型提供商「${ref.providerID}」里没有模型「${ref.modelID}」：请在对话页右上角重新选择模型。`);
    }
  }

  /** Explains an empty OpenCode turn: unknown provider, unreachable provider list, or a plain model error. */
  private async diagnose(turn: ActiveTurn): Promise<string> {
    const ref = toOpenCodeModelRef(turn.session.providerMetadata.model);
    const tail = [...this.servers.values()].find((server) => this.baseUrl(server) === turn.session.providerMetadata.baseUrl)?.logTail.slice(-3).join(" | ") ?? "";
    if (!ref) return `OpenCode 未返回任何内容：会话没有指定有效模型（${turn.session.providerMetadata.model ?? "未设置"}）`;
    try {
      const payload = await this.fetchJson(`${turn.session.providerMetadata.baseUrl}/provider`);
      const list = Array.isArray((payload as { all?: unknown[] })?.all) ? (payload as { all: Array<{ id?: string }> }).all : [];
      if (!list.some((provider) => provider?.id === ref.providerID)) {
        return `OpenCode 没有注册模型提供商「${ref.providerID}」，因此 ${ref.modelID} 无法解析。请在首页「模型提供商」检查它的 Base URL 与 API Key。`;
      }
    } catch (error) {
      return `OpenCode 未返回任何内容，且无法读取提供商列表（${ref.providerID}/${ref.modelID}）：${error instanceof Error ? error.message : String(error)}${tail ? `｜服务端日志：${tail}` : ""}`;
    }
    return `OpenCode 未返回任何内容：模型 ${ref.providerID}/${ref.modelID} 可能不可用（鉴权、额度或模型名）${tail ? `｜服务端日志：${tail}` : ""}`;
  }

  private findSession(baseUrl: string, providerSessionId: string): OpenCodeSession | undefined { for (const open of this.sessions.values()) if (open.providerMetadata.baseUrl === baseUrl && open.providerMetadata.providerSessionId === providerSessionId) return open; return undefined; }
  private requireSession(id: string): OpenCodeSession { const session = this.sessions.get(id); if (!session) throw new Error(`OpenCode session not found: ${id}`); return session; }
  private dispatch(id: string, event: AgentEvent): void { const set = this.listeners.get(id); if (!set) return; for (const listener of set) { try { listener(event); } catch { set.delete(listener); } } }

  private async ensureServer(project: string, connections: ModelConnection[], permissions?: RuntimePermissionConfig, thinkingEffort?: ThinkingEffort): Promise<OpenCodeServer> {
    const normalized = path.resolve(project); const permissionKey = permissions?.preset ?? "workspace-write"; const serverKey = `${normalized}::${permissionKey}`; const fingerprint = `${permissionKey}|${thinkingEffort ?? "default"}|${connections.map((c) => `${c.id}:${c.updatedAt}`).sort().join("|")}`; const existing = this.servers.get(serverKey);
    if (existing && existing.fingerprint === fingerprint && await this.checkServer(existing.port)) return existing;
    if (existing) { platform.killTree(existing.process); this.servers.delete(serverKey); }
    const connectionConfig = await buildOpenCodeConnectionConfig(connections, permissions, normalized, thinkingEffort); const port = await getFreePort();
    const env = { ...process.env, ...this.environment, ...connectionConfig.environment, OPENCODE_CONFIG_CONTENT: JSON.stringify(connectionConfig.config) };
    const child = spawn(platform.cliInvocation(this.command).command, [...platform.cliInvocation(this.command).prefixArgs, "serve", `--hostname=${this.host}`, `--port=${port}`], { cwd: normalized, stdio: ["ignore", "pipe", "pipe"], shell: false, ...platform.childSpawnOptions(), env: platform.childEnv(env) });
    const logTail: string[] = [];
    const record = (chunk: string): void => { for (const line of chunk.split("\n").map((value) => value.trim()).filter(Boolean)) { logTail.push(line); if (logTail.length > 20) logTail.shift(); } };
    // Drain both pipes: an unread pipe fills up and blocks the OpenCode server mid-turn.
    child.stdout.setEncoding("utf8"); child.stdout.on("data", record);
    child.stderr.setEncoding("utf8"); child.stderr.on("data", record);
    const server: OpenCodeServer = { project: normalized, port, process: child, fingerprint, logTail }; this.servers.set(serverKey, server);
    let spawnError: Error | undefined; child.once("error", (error) => { spawnError = error instanceof Error ? error : new Error(String(error)); });
    const deadline = Date.now() + 15_000; while (Date.now() < deadline) { if (await this.checkServer(port)) return server; if (spawnError) break; await new Promise((resolve) => setTimeout(resolve, 200)); }
    platform.killTree(child); this.servers.delete(serverKey); if (spawnError) throw new Error(`Failed to start OpenCode server: ${spawnError.message}`); throw new Error(`OpenCode server for ${normalized} did not become healthy within 15 seconds${logTail.length ? `: ${logTail.slice(-2).join(" | ")}` : ""}`);
  }
  private baseUrl(server: OpenCodeServer): string { return `http://${this.host}:${server.port}`; }
  private async checkServer(port: number): Promise<boolean> { try { return (await fetch(`http://${this.host}:${port}/global/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } }
  private async persist(session: OpenCodeSession): Promise<void> { const dir = path.join(this.sessionsRoot, this.name, "sessions", session.id); await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, "runtime-session.json"), `${JSON.stringify(session, null, 2)}\n`, "utf8"); await writeFile(path.join(dir, "context.json"), `${JSON.stringify({ sessionId: session.id, agentPath: session.agentPath, agentRevision: session.agentRevision, providerSessionId: session.providerMetadata.providerSessionId }, null, 2)}\n`, "utf8"); }
  private async fetchJson(url: string, init: RequestInit = {}): Promise<any> { const response = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } }); const text = await response.text(); let body: unknown = {}; try { body = text ? JSON.parse(text) : {}; } catch { body = text; } if (!response.ok) throw new Error(`OpenCode request failed (${response.status}): ${typeof body === "string" ? body : JSON.stringify(body)}`); return body; }
}

export async function buildOpenCodeConnectionConfig(connections: ModelConnection[], permissions: RuntimePermissionConfig | undefined, project: string, thinkingEffort?: ThinkingEffort): Promise<{ config: Record<string, unknown>; environment: Record<string, string> }> {
  const providers: Record<string, unknown> = {}; const environment: Record<string, string> = {};
  for (const connection of connections) {
    try {
      const models = await discoverOpenAICompatibleModels(connection); if (!models.length) continue;
      const providerId = connectionProviderId(connection); const envKey = `SELF_IMPROVE_CONNECTION_${connection.id.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}`; environment[envKey] = connection.apiKey;
      // `options` is the per-model bag OpenCode forwards to the provider SDK. Reasoning also has to be
      // declared on the model, otherwise OpenCode resolves it as a non-reasoning model and drops the
      // effort. (`reasoning_options` is catalog-only metadata — OpenCode strips it from user config.)
      const modelOptions = thinkingEffort ? { options: { reasoningEffort: toOpenCodeReasoningEffort(thinkingEffort) }, reasoning: true } : {};
      const modelsConfig: Record<string, unknown> = {}; for (const model of models) modelsConfig[model.id] = { name: model.name ?? model.id, limit: { context: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW, output: model.maxTokens ?? defaultMaxOutputTokens(model.contextWindow ?? DEFAULT_CONTEXT_WINDOW) }, ...modelOptions };
      // OpenCode resolves providers from the singular `provider` map: `npm` selects the adapter and
      // `options` carries baseURL/apiKey. Anything else is silently ignored and the model never resolves.
      providers[providerId] = { npm: "@ai-sdk/openai-compatible", name: connection.name, options: { baseURL: connection.baseUrl, ...(connection.apiKey ? { apiKey: `{env:${envKey}}` } : {}) }, models: modelsConfig };
    } catch {}
  }
  return { config: { $schema: "https://opencode.ai/config.json", provider: providers, instructions: ["agent.md"], permission: openCodePermission(permissions, project) }, environment };
}

function openCodePermission(permissions: RuntimePermissionConfig | undefined, project: string): Record<string, unknown> {
  // OpenCode scopes file access through `external_directory`; make the current Agent workspace explicit.
  const workspacePattern = `${path.resolve(project).replace(/\\/g, "/")}/**`;
  switch (permissions?.preset ?? "workspace-write") {
    case "read-only":
      return { "*": "deny", read: "allow", external_directory: { "*": "deny" } };
    case "danger-full-access":
      return { "*": "allow", external_directory: { "*": "allow" } };
    default:
      return {
        "*": "ask",
        read: "allow",
        bash: "allow",
        edit: { [workspacePattern]: "allow" },
        external_directory: { "*": "ask", [workspacePattern]: "allow" },
      };
  }
}

function toOpenCodeModelRef(model: string | undefined): { providerID: string; modelID: string } | undefined { if (!model || isRuntimeDefaultModel(model)) return undefined; const parsed = parseConnectionModelId(model); if (parsed) return { providerID: connectionProviderId({ id: parsed.connectionId } as ModelConnection), modelID: parsed.modelId }; return splitModel(model); }
function splitModel(model: string | undefined): { providerID: string; modelID: string } | undefined { if (!model) return undefined; const slash = model.indexOf("/"); if (slash <= 0) return undefined; return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) }; }
function latestAssistant(value: unknown): { text: string; error?: string } | undefined { if (!Array.isArray(value)) return undefined; for (let i = value.length - 1; i >= 0; i--) { const entry = value[i] as { info?: Record<string, unknown>; parts?: Array<Record<string, unknown>> } | undefined; if (entry?.info?.role !== "assistant") continue; const text = (entry.parts ?? []).filter((p) => p?.type === "text").map((p) => String(p.text ?? "")).join("").trim(); const error = entry.info?.error; return { text, error: error ? stringifyPart(error) : undefined }; } return undefined; }
function extractText(value: unknown): string { const parts = (value as { parts?: unknown[] })?.parts; return Array.isArray(parts) ? parts.filter((p): p is { type: string; text: unknown } => (p as { type?: string })?.type === "text").map((p) => String(p.text ?? "")).join("").trim() : ""; }
function stringifyPart(value: unknown): string | undefined { if (value === undefined || value === null) return undefined; if (typeof value === "string") return value; if (typeof value === "object") return JSON.stringify(value); return String(value); }
async function getFreePort(): Promise<number> { const server = createServer(); await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); }); const address = server.address(); const port = typeof address === "object" && address ? address.port : 0; await new Promise<void>((resolve) => server.close(() => resolve())); if (!port) throw new Error("Failed to allocate an OpenCode port"); return port; }

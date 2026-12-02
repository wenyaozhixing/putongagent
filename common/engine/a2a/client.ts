/**
 * A2A（Agent2Agent）**出站**客户端。
 *
 * 定位：让本平台的 Agent 能发现并调用**平台之外**的 A2A Agent（跨框架/跨厂商/跨机器）。
 * 平台内部的点对点通信仍走 `dispatch-agent`（本机 REST，更简单、无暴露面）——这两条是并列的，
 * A2A 不是替代品。本模块**只做出站**：不监听端口、不暴露任何本平台 Agent，因此没有入站安全面。
 *
 * 协议：JSON-RPC 2.0 over HTTP(S)（A2A v1.0 的 REST/gRPC 绑定不在本阶段范围）。
 *  - 发现：`GET <base>/.well-known/agent-card.json`（兼容旧的 `agent.json` / `agent-card.json`）
 *  - 调用：`POST <endpoint>` 方法 `message/send`，返回 `Task` 或 `Message`
 *  - 轮询：任务未终态时用 `tasks/get` 轮询到终态或超时（不做 SSE，保持零额外依赖）
 *
 * 网络：复用进程级 undici dispatcher（`network.ts` 的连接/响应头/空闲超时），每个请求再加一层
 * `AbortSignal` 绝对超时，避免慢端把一次调用拖死。
 */

/** A2A 消息/工件的 Part。v1.0 用 `kind`，早期草案用 `type`，两种都读。 */
export interface A2aPart {
  kind?: string;
  type?: string;
  text?: string;
  data?: unknown;
  file?: unknown;
  mimeType?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface A2aMessage {
  role?: string;
  kind?: string;
  parts?: A2aPart[];
  messageId?: string;
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface A2aArtifact {
  artifactId?: string;
  name?: string;
  description?: string;
  parts?: A2aPart[];
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface A2aTask {
  kind?: string;
  id: string;
  contextId?: string;
  status?: { state?: string; message?: A2aMessage; timestamp?: string; [key: string]: unknown };
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface A2aSkill {
  id?: string;
  name?: string;
  description?: string;
  tags?: string[];
  examples?: string[];
  [key: string]: unknown;
}

export interface A2aAgentCard {
  name?: string;
  description?: string;
  url?: string;
  version?: string;
  protocolVersion?: string;
  preferredTransport?: string;
  capabilities?: Record<string, unknown>;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  skills?: A2aSkill[];
  securitySchemes?: Record<string, unknown>;
  security?: unknown[];
  [key: string]: unknown;
}

export class A2aError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: number | string, readonly data?: unknown) {
    super(message);
    this.name = "A2aError";
  }
}

/** 任务非终态 = 还要继续轮询。`input-required`/`auth-required` 会一直等（本阶段不实现补交互）。 */
const ACTIVE_STATES = new Set(["submitted", "working", "input-required", "auth-required"]);
export const isTerminalState = (state: string | undefined): boolean => !state || !ACTIVE_STATES.has(state);

/** Agent Card 的候选路径，按 A2A 常见约定顺序尝试。 */
const CARD_PATHS = ["/.well-known/agent-card.json", "/.well-known/agent.json", "/agent-card.json"];

export interface A2aRequestOptions {
  /** 单次 HTTP 请求的绝对超时（毫秒）。 */
  timeoutMs?: number;
  /** 轮询总时限（毫秒）：从发起 `message/send` 起算。 */
  totalTimeoutMs?: number;
  /** 轮询间隔（毫秒）。 */
  pollIntervalMs?: number;
  /** 鉴权令牌，作为 `Authorization: Bearer` 发送。 */
  token?: string;
  /** 额外请求头（如自定义 API Key 头）。 */
  headers?: Record<string, string>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;

function normalizeBase(baseUrl: string): string {
  const value = baseUrl.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new A2aError(`无效的 A2A 地址：${baseUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new A2aError(`A2A 地址必须是 http(s)：${baseUrl}`);
  return url.toString().replace(/\/$/, "");
}

async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new A2aError(`A2A 请求超时（${timeoutMs}ms）`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(options: A2aRequestOptions): Record<string, string> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token && !headers.authorization && !headers.Authorization) headers.authorization = `Bearer ${options.token}`;
  return headers;
}

/** 拉取并解析外部 Agent 的 Agent Card。`baseUrl` 可以是站点根，也可以直接指向卡片 JSON。 */
export async function fetchAgentCard(baseUrl: string, options: A2aRequestOptions = {}): Promise<A2aAgentCard> {
  const base = normalizeBase(baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const candidates = base.endsWith(".json") ? [base] : CARD_PATHS.map((p) => `${base}${p}`);
  let lastError = "";
  for (const url of candidates) {
    try {
      const response = await withTimeout(timeoutMs, (signal) => fetch(url, { headers: { accept: "application/json", ...authHeaders(options) }, signal }));
      if (response.status === 404) {
        lastError = `${url} → 404`;
        continue;
      }
      if (!response.ok) throw new A2aError(`拉取 Agent Card 失败（HTTP ${response.status}）：${url}`, response.status);
      const body = (await response.json()) as unknown;
      if (!body || typeof body !== "object") throw new A2aError(`Agent Card 不是 JSON 对象：${url}`);
      return body as A2aAgentCard;
    } catch (error) {
      if (error instanceof A2aError && error.status !== undefined) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new A2aError(`未找到 Agent Card（已尝试 ${candidates.length} 个路径）：${lastError}`);
}

export interface A2aResolvedAgent {
  baseUrl: string;
  endpoint: string;
  card: A2aAgentCard;
}

/** 发现 + 解析出真正的 JSON-RPC 端点：优先卡片里的 `url`，缺省回落到 baseUrl。 */
export async function resolveA2aAgent(baseUrl: string, options: A2aRequestOptions = {}): Promise<A2aResolvedAgent> {
  const base = normalizeBase(baseUrl);
  const card = await fetchAgentCard(base, options);
  let endpoint = base;
  if (typeof card.url === "string" && card.url.trim()) {
    try {
      endpoint = new URL(card.url, base).toString().replace(/\/$/, "");
    } catch {
      endpoint = base;
    }
  }
  return { baseUrl: base, endpoint, card };
}

/** 把 Part 数组里的文本拼起来（忽略非文本 part，不做文件下载）。 */
export function partsText(parts: A2aPart[] | undefined): string {
  return (parts ?? [])
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

/** 从一个 Task 里取出最可用的文本：优先 artifacts，其次 status.message，最后 history 里最后一条 agent 消息。 */
export function taskText(task: A2aTask): string {
  const fromArtifacts = (task.artifacts ?? []).map((artifact) => partsText(artifact.parts)).filter(Boolean).join("\n");
  if (fromArtifacts) return fromArtifacts;
  const fromStatus = partsText(task.status?.message?.parts);
  if (fromStatus) return fromStatus;
  const history = task.history ?? [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (message?.role === "agent") {
      const text = partsText(message.parts);
      if (text) return text;
    }
  }
  return "";
}

const isTask = (value: unknown): value is A2aTask =>
  Boolean(value) && typeof value === "object" && typeof (value as { status?: unknown }).status === "object";
const isMessage = (value: unknown): value is A2aMessage =>
  Boolean(value) && typeof value === "object" && Array.isArray((value as { parts?: unknown }).parts);

async function jsonRpc(endpoint: string, method: string, params: unknown, options: A2aRequestOptions): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const payload = { jsonrpc: "2.0", id: crypto.randomUUID(), method, params };
  const response = await withTimeout(timeoutMs, (signal) =>
    fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...authHeaders(options) },
      body: JSON.stringify(payload),
      signal,
    }),
  );
  const raw = await response.text();
  let body: { result?: unknown; error?: { code?: number | string; message?: string; data?: unknown } };
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    throw new A2aError(`A2A 返回的不是 JSON（HTTP ${response.status}）`, response.status);
  }
  if (body.error) throw new A2aError(`A2A 错误：${body.error.message ?? "未知错误"}`, response.status, body.error.code, body.error.data);
  if (!response.ok) throw new A2aError(`A2A 请求失败（HTTP ${response.status}）`, response.status);
  return body.result;
}

export interface A2aSendResult {
  /** 终态：completed / failed / canceled / rejected…；直接返回 Message 时为 "message"。 */
  state: string;
  /** 从 artifacts / status / history 中提取的文本（可能为空）。 */
  text: string;
  taskId: string | null;
  contextId: string | null;
  artifacts: A2aArtifact[];
  endpoint: string;
  raw: unknown;
}

export interface A2aSendInput extends A2aRequestOptions {
  text: string;
  contextId?: string;
  messageId?: string;
  /** 是否要求服务端阻塞到完成（`configuration.blocking`）。默认 false，由客户端轮询。 */
  blocking?: boolean;
  acceptedOutputModes?: string[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 调用一个外部 A2A Agent：`message/send` 后，若返回的任务仍在进行，则用 `tasks/get` 轮询到终态。
 * 直接返回 Message（无状态 agent 的常见形态）时立即结束。
 */
export async function sendA2aMessage(endpoint: string, input: A2aSendInput): Promise<A2aSendResult> {
  const url = normalizeBase(endpoint);
  const totalTimeoutMs = input.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const message: A2aMessage = {
    role: "user",
    parts: [{ kind: "text", text: input.text }],
    messageId: input.messageId ?? crypto.randomUUID(),
    ...(input.contextId ? { contextId: input.contextId } : {}),
  };
  const configuration: Record<string, unknown> = {};
  if (input.blocking !== undefined) configuration.blocking = input.blocking;
  if (input.acceptedOutputModes?.length) configuration.acceptedOutputModes = input.acceptedOutputModes;

  const result = await jsonRpc(url, "message/send", { message, ...(Object.keys(configuration).length ? { configuration } : {}) }, input);

  if (isMessage(result) && !isTask(result)) {
    return {
      state: "message",
      text: partsText(result.parts),
      taskId: result.taskId ?? null,
      contextId: result.contextId ?? null,
      artifacts: [],
      endpoint: url,
      raw: result,
    };
  }
  if (!isTask(result)) {
    return { state: "unknown", text: typeof result === "string" ? result : "", taskId: null, contextId: null, artifacts: [], endpoint: url, raw: result };
  }

  let task = result;
  const deadline = Date.now() + totalTimeoutMs;
  while (!isTerminalState(task.status?.state)) {
    if (Date.now() >= deadline) {
      throw new A2aError(`A2A 任务未在 ${totalTimeoutMs}ms 内完成（task=${task.id}，state=${task.status?.state}）`, undefined, undefined, { taskId: task.id, state: task.status?.state });
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    const polled = await jsonRpc(url, "tasks/get", { id: task.id }, input);
    if (isTask(polled)) task = polled;
  }

  const state = task.status?.state ?? "unknown";
  const text = taskText(task);
  if (state === "failed") {
    throw new A2aError(`A2A 任务失败：${text || (task.status?.message ? partsText(task.status.message.parts) : "无错误信息")}`, undefined, undefined, { taskId: task.id, state, text });
  }
  return { state, text, taskId: task.id, contextId: task.contextId ?? null, artifacts: task.artifacts ?? [], endpoint: url, raw: task };
}

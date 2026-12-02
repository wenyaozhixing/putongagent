import type { ModelConnection } from "../model-connections/types.js";
import type { RuntimeModel } from "./types.js";
import { shippedModelInput } from "./shipped-models.js";

export interface DiscoveredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  /**
   * The endpoints this model is served on, when the provider declares them (e.g. `["/messages"]`).
   * A router can expose one catalogue but serve a model on only some of its protocol endpoints, so
   * a Runtime whose endpoint is not among these cannot use the model. Absent means undeclared.
   */
  supportedEndpoints?: string[];
}

/** Runtime-owned opaque model id. The platform never interprets this value. */
export function connectionModelId(connectionId: string, modelId: string): string {
  return `connection:${connectionId}:${encodeURIComponent(modelId)}`;
}

export function parseConnectionModelId(value: string): { connectionId: string; modelId: string } | undefined {
  if (!value.startsWith("connection:")) return undefined;
  const rest = value.slice("connection:".length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return undefined;
  try {
    return { connectionId: rest.slice(0, separator), modelId: decodeURIComponent(rest.slice(separator + 1)) };
  } catch {
    // 坏转义（手改/旧包/外部客户端写进来的 `connection:c1:50%`）说明它不是平台编出来的 id。
    // 按本函数签名已经承诺的契约当作「不是连接模型 id」，让调用方走既有 fallback，
    // 而不是在建会话的工厂里抛一个指不出字段的 URIError。
    return undefined;
  }
}

export function connectionProviderId(connection: ModelConnection): string {
  return `connection-${connection.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * 平台保留的模型 id：**用运行时自己的默认模型**。
 *
 * 用户在模型列表里选它，语义是「不要给运行时注入任何模型，用它自己配置/自带的那个」——Claude Code
 * 的登录与配置、Codex/OpenCode/Pi 的本地配置、DSH 自己的路由。它让选择器能明确区分「平台连接的模型」
 * （一律带 `connection:` 前缀）与「运行时自己的模型」（内置模型带 `provider/`，这条是裸 `default`），
 * 而不是靠「什么都不选」这个看不见的默认。
 *
 * 它只在**平台这一侧**是一个可保存的 id：到 `RuntimeContext.model` 必须被解析回「没有模型」，绝不能把
 * 字符串 `default` 当成模型名传给 CLI（`--model default` 是错的）。每个外部 CLI 适配器在 `listModels`
 * 里摆出这条、在 `resolveModel` 里把它翻回「无模型」；`pi-sdk` 是平台自带的运行时，模型完全由平台目录
 * 决定，没有「运行时自己的默认」这回事，所以**不加**。
 */
export const RUNTIME_DEFAULT_MODEL_ID = "default";

/** 一个模型 id 是不是「用运行时自己的默认模型」那个保留值。 */
export function isRuntimeDefaultModel(value: string | undefined): boolean {
  return value?.trim() === RUNTIME_DEFAULT_MODEL_ID;
}

/**
 * 该运行时模型列表里的第一项：选它 = 用运行时自己的默认模型。
 *
 * `name` 是给人看的（UI 优先显示它而不是裸 `default`），`detail` 决定选择器把它归到哪个内置分组——
 * 传运行时自己的显示名，它就和该运行时的其他内置模型同组。
 */
export function runtimeDefaultModel(detail: string): RuntimeModel {
  return { id: RUNTIME_DEFAULT_MODEL_ID, name: "运行时默认模型", detail };
}

/**
 * Which request modalities one connection model accepts, most authoritative source first.
 *
 * A `/models` listing may report modalities (`input` or `input_modalities`); when it does not, what an
 * earlier listing reported is remembered, then the installed catalog covers the providers it ships.
 * When none of them has an answer, the model is declared able to take both and the endpoint decides
 * (see {@link UNKNOWN_MODEL_INPUT}) — the platform never guesses text-only on an endpoint's behalf.
 */
export async function modelInputFor(connection: ModelConnection, modelId: string, discovered?: string[]): Promise<string[]> {
  // Same order as {@link knownModelInput}; this one answers instead of staying silent, because a
  // Runtime has to put something in a model entry. "Nothing known" is answered with
  // {@link UNKNOWN_MODEL_INPUT} — never with a text-only claim the platform cannot back up.
  return (await knownModelInput(connection, modelId, discovered)) ?? [...UNKNOWN_MODEL_INPUT];
}

/**
 * What a Runtime must declare when the platform has no evidence about a model's modalities.
 *
 * `["text"]` is not a neutral fallback here: the harness reads a model entry without `"image"` as a
 * statement that the endpoint cannot see images, and silently drops every image before the request
 * leaves. Nobody made that statement — the endpoint simply never declared its modalities — so the
 * platform must not make it for them. Declaring both leaves the image in the request and lets the
 * endpoint answer for itself: a model that can see it works, and one that cannot fails visibly
 * instead of having its vision second-guessed. Better a visible failure than a silent omission.
 */
export const UNKNOWN_MODEL_INPUT: readonly string[] = ["text", "image"];

/**
 * What is actually known about a connection model's modalities, or undefined when nothing is.
 * Callers that can leave the decision to their Runtime — rather than writing a text-only default
 * into a model entry — use this instead of {@link modelInputFor}.
 */
export async function knownModelInput(connection: ModelConnection, modelId: string, discovered?: string[]): Promise<string[] | undefined> {
  const declared = connection.inputByModel?.[modelId];
  if (declared?.length) return declared;
  if (discovered?.length) return discovered;
  return discoveredModelInput(modelId, connection.baseUrl) ?? (await shippedModelInput(modelId, connection.baseUrl));
}

/**
 * What each endpoint last reported about its models' modalities, keyed by host + model id.
 *
 * Session creation must never probe a provider — a slow endpoint used to abort the whole turn and
 * blame the model for it — so the listing discovery already collected is remembered here instead:
 * the model list is fetched when the UI loads, which is before any session built on that model id.
 * Only a *reported* answer is stored; an entry that says nothing records nothing, so "we have no
 * idea" can never be read back as text-only. An explicit `inputByModel` stays above it, because that
 * is the user's correction and a remembered listing must not outrank it.
 */
const discoveredInput = new Map<string, string[]>();

/**
 * Same idea for a model's declared limits, keyed the same way.
 *
 * Discovery already reads `context_window` / `max_tokens` off the listing, but only the picker ever
 * looked at them; every Runtime that had to declare a model entry for a session wrote the
 * 128k/16k fallback instead. So a model that really carries a 1M window was driven as if it held a
 * tenth of that — the harness compacted early and capped output at a fraction of what it allows.
 * Remembering the reported limits is what lets a session use what the endpoint said about itself.
 */
const discoveredLimits = new Map<string, { contextWindow?: number; maxTokens?: number }>();

/** The host half of the key — the part that names the endpoint, not the path it spells it with. */
function endpointHost(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try { return new URL(baseUrl).host.toLowerCase(); } catch { return undefined; }
}

/**
 * `ANTHROPIC_BASE_URL` is a base: the SDK appends `/v1/messages` itself. A provider documents its
 * messages endpoint (`https://host/provider/v1/messages`), which is the natural thing for a user to
 * paste, and using that verbatim produces `…/messages/v1/messages` — a 404 the user cannot explain.
 * Only a trailing messages path is stripped; a value that is already a base is left untouched.
 *
 * Lives here rather than in one adapter because two runtimes need the same normalization: `claude`
 * (env `ANTHROPIC_BASE_URL`) and `pi-sdk` (pi's own `anthropic-messages` provider).
 */
export function anthropicBaseUrlOf(value: string): string {
  return value.trim().replace(/\/+$/, "").replace(/\/v1\/messages$/i, "").replace(/\/messages$/i, "");
}

/** The modalities discovery last reported for a model, or undefined when it never reported any. */
export function discoveredModelInput(modelId: string, baseUrl: string | undefined): string[] | undefined {
  const host = endpointHost(baseUrl);
  if (!host) return undefined;
  return discoveredInput.get(`${host}\n${modelId}`);
}

/**
 * The limits discovery last reported for a model, each left undefined when the endpoint said nothing.
 *
 * Reading this instead of hardcoding {@link DEFAULT_CONTEXT_WINDOW} is what keeps a session honest: a
 * 1M-token model compacted at 128k behaves like a 128k model, and its output is capped at a value the
 * provider never asked for. Absent fields still fall back to the shared defaults at the call site —
 * this only reports what someone actually said. Nothing is probed here: session creation may not
 * reach a provider, and the boot-time warm plus the model picker are what already filled this in.
 */
export function knownModelLimits(connection: ModelConnection, modelId: string): { contextWindow?: number; maxTokens?: number } {
  const host = endpointHost(connection.baseUrl);
  return (host ? discoveredLimits.get(`${host}\n${modelId}`) : undefined) ?? {};
}

/**
 * The output cap for a model whose provider never declared one, derived from the window it does hold.
 *
 * Why not one constant: a fixed 16k is a guess about the *endpoint*, and on a 1M-window model it is a
 * wrong one — deepseek's reasoning models spent that entire budget on thinking and came back with
 * `stopReason: length` and an empty body, which read as "the subagent left no conclusion". The line
 * vendors actually draw is a share of the window (DeepSeek's own listing allows 393,216 of 1,048,576,
 * i.e. a quarter to a third), so the fallback follows the window instead of ignoring it.
 *
 * `/8` with a 128k floor-exact cap: a 128k model still gets 16,384 — the number the constant used to
 * return — so nothing that worked under the old fallback changes behaviour, while 1M-window models get
 * 128k instead of a twelfth of what they allow. Never claim more than a quarter of the window: a cap
 * wider than `contextWindow` is an invalid request the endpoint rejects outright.
 */
export function defaultMaxOutputTokens(contextWindow: number): number {
  const quarter = Math.floor(contextWindow / 4);
  return Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.max(1_024, quarter), quarter);
}

/**
 * The limits a session must be built with: what discovery reported, else the shared fallbacks.
 *
 * Runtimes cannot leave these undefined — their model entry needs numbers — so the fallback is written
 * here once instead of in every adapter, and it stays visibly separate from a reported value. The two
 * fallbacks are the same pair everywhere, so which one is missing never changes the other.
 */
export function resolveModelLimits(connection: ModelConnection, modelId: string): { contextWindow: number; maxTokens: number } {
  const known = knownModelLimits(connection, modelId);
  const contextWindow = known.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  return { contextWindow, maxTokens: known.maxTokens ?? defaultMaxOutputTokens(contextWindow) };
}

/**
 * The modalities one `/models` entry declares. An OpenAI-compatible listing has no standard field for
 * this, so each provider that reports them picked its own name; both seen in the wild are read, with
 * `input` first because that is the one the older listings used.
 */
function listingInput(entry: Record<string, unknown>): string[] | undefined {
  for (const key of ["input", "input_modalities"]) {
    const value = entry[key];
    if (!Array.isArray(value)) continue;
    const input = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
    if (input.length) return input;
  }
  return undefined;
}

export async function toConnectionModel(connection: ModelConnection, model: DiscoveredModel, runtime: string): Promise<RuntimeModel> {
  const known = await knownModelInput(connection, model.id, model.input);
  return {
    id: connectionModelId(connection.id, model.id),
    name: model.name || model.id,
    detail: `${runtime} · ${connection.name}`,
    // Omitted when nothing is known, so a caller cannot read a text-only default as a statement
    // about the endpoint — a model the catalogue has never heard of must not be reported as unable
    // to see images.
    ...(known?.length ? { input: known } : {}),
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
  };
}

/**
 * Fallbacks for a model whose provider never declares its limits. Shared so every Runtime that
 * synthesizes an unknown model entry agrees on the same numbers instead of each hardcoding its own.
 *
 * `DEFAULT_MAX_OUTPUT_TOKENS` is the *cap* on the derived value, not the value itself — callers that
 * know the window ask {@link defaultMaxOutputTokens} (or {@link resolveModelLimits}) instead of using
 * this constant directly, or a 1M-window model is driven as if it held 16k of output.
 */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 128_000;

/**
 * Providers name a model's limits differently on their `/models` listing: OpenRouter-style endpoints
 * (CommandCode among them) send `context_length`, others `context_window`. Tried in order, so the
 * name this code originally expected still wins when both appear. Only names seen in the wild belong
 * here — an unverified alias is noise.
 */
const CONTEXT_WINDOW_KEYS = ["context_window", "context_length", "context_limit"];
// `output_budget` is what OpenDesign's listing calls the output cap; `max_output_tokens` matches the
// name the platform's own contract uses for the same thing.
const MAX_TOKENS_KEYS = ["max_tokens", "max_output_tokens", "output_budget"];

/**
 * The first positive numeric field among `keys`; 0 counts as "not declared", which falls back to a default.
 *
 * Some listings (OpenDesign among them) keep the limits in a nested `metadata` object instead of on the
 * model entry. Reading only the top level made every such model look like it had no declared limits, so
 * the platform reported its 128k/16k fallbacks as if the endpoint had said them — and the request was
 * assembled for a window a tenth the real size. Nested values are read after the top-level ones, so an
 * endpoint that fills both still has its explicit fields win.
 */
function firstPositiveNumber(entry: Record<string, unknown>, keys: string[]): number | undefined {
  const metadata = typeof entry.metadata === "object" && entry.metadata !== null ? entry.metadata as Record<string, unknown> : undefined;
  // Top level first, whole key list at a time: an explicit field on the entry outranks any nested one.
  for (const source of [entry, metadata]) {
    if (!source) continue;
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "number" && value > 0) return value;
    }
  }
  return undefined;
}

/**
 * 单条连接探测 `/models` 的超时。
 *
 * 它同时是**整份运行时目录的耗时上界**：目录要等每条连接都出结果，而任一条连接不可达（挂住不回）
 * 时，这里就是那段等待的长度。UI 的那个目录请求必须比它等得更久（`SLOW_REQUEST_TIMEOUT_MS`），
 * 否则目录请求会“必然超时”，被当成平台重启，白白再等一轮。
 */
export const MODEL_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * How long a connection is skipped after a failed `/models` probe.
 *
 * A dead connection (a 404 route, a 401 before the key is fixed) fails the same way on every catalog
 * build, so the model picker and the boot warm-up used to re-probe it — and log the same line — on
 * every listing. The failure is a property of the endpoint, not of the moment, so one probe a minute
 * is enough to notice a recovery while a busy session stops paying the timeout and stops logging.
 */
export const MODEL_DISCOVERY_FAILURE_COOLDOWN_MS = 60_000;

/** When each connection may be probed again; set on failure, cleared on success. */
const discoveryCooldownUntil = new Map<string, number>();

/**
 * Cooldown identity. The api key is part of it on purpose: fixing a 401 by adding or replacing the
 * key changes this key, so the very next listing probes again instead of waiting out the cooldown.
 */
function connectionKey(connection: ModelConnection): string {
  return `${connection.id}\n${connection.baseUrl}\n${connection.apiKey ?? ""}`;
}

/**
 * Fill the remembered-modality map before the first session needs it.
 *
 * Session creation is not allowed to probe a provider, so it can only read what discovery already
 * collected — normally the UI load, which happens before any chat. A session built first (a channel
 * message right after boot) would otherwise fall back to {@link UNKNOWN_MODEL_INPUT} and send an
 * image to a model that declared itself text-only. Warming at boot closes that window. Fire and
 * forget: nothing waits for it, and an unreachable endpoint just leaves its models unknown, which is
 * exactly the "try it" case.
 */
export async function warmModelInputDiscovery(connections: ModelConnection[]): Promise<void> {
  await Promise.all(connections.map((connection) => discoverOpenAICompatibleModels(connection).catch(() => [])));
}

/** OpenAI-compatible discovery belongs to Runtime code; Platform only stores the connection. */
async function probeOpenAICompatibleModels(connection: ModelConnection): Promise<DiscoveredModel[]> {
  // A connection with no OpenAI base URL has no `/models` to answer with; the request would 404
  // after a full timeout, so it is never made. Skipping here means every OpenAI-only Runtime filters
  // anthropic-only connections out of its model list for free.
  if (!connection.baseUrl) return [];
  const response = await fetch(`${connection.baseUrl.replace(/\/$/, "")}/models`, {
    headers: connection.apiKey ? { authorization: `Bearer ${connection.apiKey}` } : undefined,
    signal: AbortSignal.timeout(MODEL_DISCOVERY_TIMEOUT_MS),
  });
  // 没配 Key 的连接遇到 401/403，不是"探测失败"而是"这条连接还没配好"——安静地当作没有模型，不抛错。
  // 修的是**日志噪声**（每次启动 × 每个 runtime 各灌一行 401），而不是去跳过请求：跳过会把"同一网段里
  // 免鉴权的端点"（llama.cpp / vLLM 那种）一起误伤，那些端点是真能列出模型的。配了 Key 仍 401 才是真错误。
  if ((response.status === 401 || response.status === 403) && !connection.apiKey) return [];
  if (!response.ok) throw new Error(`Model discovery failed for ${connection.name}: HTTP ${response.status}`);
  const payload = await response.json() as { data?: unknown };
  if (!Array.isArray(payload.data)) return [];
  const models = payload.data.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || !entry.id.trim()) return [];
    return [{
      id: entry.id.trim(),
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined,
      contextWindow: firstPositiveNumber(entry, CONTEXT_WINDOW_KEYS),
      maxTokens: firstPositiveNumber(entry, MAX_TOKENS_KEYS),
      input: listingInput(entry),
      supportedEndpoints: Array.isArray(entry.supported_endpoints) ? entry.supported_endpoints.filter((v): v is string => typeof v === "string") : undefined,
    }];
  });
  // Remember the reported answer, so session creation — which is not allowed to probe — can still see.
  const host = endpointHost(connection.baseUrl);
  if (host) for (const model of models) {
    if (model.input?.length) discoveredInput.set(`${host}\n${model.id}`, model.input);
    if (model.contextWindow || model.maxTokens) {
      discoveredLimits.set(`${host}\n${model.id}`, { ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}), ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}) });
    }
  }
  return models;
}

/**
 * The last listing each connection answered with, so a failed catalog probe can reuse it (below).
 * Keyed by connection *and* base URL: repointing a connection must not inherit the old endpoint's
 * models.
 */
const lastGoodModels = new Map<string, DiscoveredModel[]>();

/**
 * 手动声明的模型，作为 {@link DiscoveredModel}：只有 id——端点没说的元数据，用户也没说，平台不编。
 *
 * 它存在的理由：`/models` 是平台唯一会问的接口，而有些端点这个接口是空的、没有的，或只有对话接口
 * （本地代理把 OpenAI 上游转成 Anthropic 就是这种）。对话链路明明通着，选择器却一个模型都没有。
 */
function declaredModels(connection: ModelConnection): DiscoveredModel[] {
  return (connection.models ?? []).map((id) => ({ id }));
}

/**
 * 端点报了什么就信什么，用户手写的只补端点没报的 id：同一个 id 以端点的元数据为准（它有上下文
 * 窗口和模态），而已经在列表里的 id 不重复出现。
 */
function withDeclaredModels(connection: ModelConnection, discovered: DiscoveredModel[]): DiscoveredModel[] {
  const declared = declaredModels(connection);
  if (!declared.length) return discovered;
  const seen = new Set(discovered.map((model) => model.id));
  return [...discovered, ...declared.filter((model) => !seen.has(model.id))];
}

/**
 * Discovery for callers that build a *catalog*: a failed probe reuses the last good listing.
 *
 * The model picker is built from /api/runtime/runtimes, which probes every connection's /models
 * once per Runtime. A probe that timed out used to be reported as "this connection has no models",
 * so one slow endpoint emptied the picker until the next cache generation. The listing the endpoint
 * gave us moments ago beats a fabricated empty one. The diagnostic route passes allowStale: false
 * because it must still surface *why* a connection is failing.
 */
export async function discoverOpenAICompatibleModels(connection: ModelConnection, options: { allowStale?: boolean } = {}): Promise<DiscoveredModel[]> {
  // 没有 OpenAI 端点（只有 Anthropic 的那种）就问不到 `/models`，但手写的模型照样能用。
  if (!connection.baseUrl) return declaredModels(connection);
  const key = connection.id + "\n" + connection.baseUrl;
  const cooldownKey = connectionKey(connection);
  const staleOk = options.allowStale !== false;
  // Inside the cooldown the endpoint is known to be failing: reuse the remembered listing (or none)
  // instead of paying another probe timeout and logging the same failure again. The diagnostic route
  // opts out (`allowStale: false`) because it must surface the current failure, not mask it.
  if (staleOk && (discoveryCooldownUntil.get(cooldownKey) ?? 0) > Date.now()) return withDeclaredModels(connection, lastGoodModels.get(key) ?? []);
  try {
    const models = await probeOpenAICompatibleModels(connection);
    lastGoodModels.set(key, models);
    discoveryCooldownUntil.delete(cooldownKey);
    return withDeclaredModels(connection, models);
  } catch (error) {
    if (staleOk) discoveryCooldownUntil.set(cooldownKey, Date.now() + MODEL_DISCOVERY_FAILURE_COOLDOWN_MS);
    const remembered = staleOk ? lastGoodModels.get(key) : undefined;
    if (remembered) return withDeclaredModels(connection, remembered);
    // 端点连 `/models` 都不给（404/401/hang）也不该把用户手写的模型一起吞掉：他说了有就列出来，
    // 真调不通时由上游在对话里报错——比“选择器里空着、用户以为平台不支持”要诚实得多。
    if (connection.models?.length) return declaredModels(connection);
    throw error;
  }
}

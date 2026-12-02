import type { ConnectionProtocol, ModelConnection, RuntimeInfo, RuntimeModel } from "./types";
import { currentLocale, translate, type Locale } from "./i18n";

export interface ModelOption { id: string; runtime: string; llmProvider: string; label: string; detail: string; contextWindow?: number; }
const WORD_OVERRIDES: Record<string, string> = { acp: "ACP", anthropic: "Anthropic", claude: "Claude", codex: "Codex", copilot: "Copilot", deepseek: "DeepSeek", dsh: "DSH", github: "GitHub", gpt: "GPT", official: "Official", openai: "OpenAI", opencode: "OpenCode", opus: "Opus", pi: "Pi", pro: "Pro", sonnet: "Sonnet" };
function humanizeToken(token: string): string { const lower = token.toLowerCase(); if (WORD_OVERRIDES[lower]) return WORD_OVERRIDES[lower]; if (/^[a-z]{1,3}$/.test(lower)) return lower.toUpperCase(); if (/^v\d+$/i.test(lower)) return lower.toUpperCase(); if (/^[a-z]+$/i.test(lower)) return lower.charAt(0).toUpperCase() + lower.slice(1); return token; }
export function humanize(id: string | undefined, fallback = ""): string { if (!id) return fallback; return id.split(/[_\-\/]+/).filter(Boolean).map(humanizeToken).join(" "); }
/**
 * 运行时给用户看的名字。`-acp` 通道与它的 CLI 通道是**同一个人**（见 engine/runtime/families.ts），
 * 所以印同一个名字；真正的区别由目录里的「通道」说明，不在名字里。
 */
const RUNTIME_LABELS: Record<string, string> = { "pi-sdk": "Pi SDK", "dsh-headless": "DSH Headless", "claude-acp": "Claude", "dsh-acp": "DSH" };
export function runtimeLabel(runtime?: string, locale: Locale = currentLocale()): string { if (!runtime) return translate(locale, "catalog.default"); return RUNTIME_LABELS[runtime] ?? humanize(runtime); }

/**
 * 目录里的一行是否代表这个运行时 id：family 条目代表整家人，所以老会话绑在 `claude`（CLI 通道）上时，
 * `claude-acp` 那一行依然算「当前」。
 */
/**
 * family 成员表：与 `engine/runtime/families.ts` 同源（界面不 import 引擎代码）。服务端把 `channels`
 * 一起发下来，正常路径用的是那份；这张表是"只有一行、没有 channels"时的兜底（旧数据、精简包）。
 */
const RUNTIME_FAMILY_MEMBERS: string[][] = [["claude-acp", "claude"], ["dsh-acp", "dsh"]];
function familyMembersOf(runtimeId: string): string[] { return RUNTIME_FAMILY_MEMBERS.find((members) => members.includes(runtimeId)) ?? [runtimeId]; }
export function runtimeCovers(item: { runtime: string; channels?: Array<{ runtime: string }> }, runtimeId: string | undefined): boolean {
  if (!runtimeId) return false;
  if (item.runtime === runtimeId) return true;
  if (item.channels?.some((channel) => channel.runtime === runtimeId)) return true;
  return familyMembersOf(item.runtime).includes(runtimeId);
}

/**
 * 这个运行时能不能指定模型：**只有「运行时默认模型」一条时不能**。
 *
 * Claude 家族就是这样（连接里的模型名交给 CLI 会把它切到减配 harness，缓存全毁）；此时界面上应当
 * 直接把「运行时默认模型」显示出来且不可改，而不是给一个只能点回原样的下拉框。
 */
export function modelsLocked(groups: ProviderGroup[]): boolean {
  const choices = groups.flatMap((group) => group.choices);
  return choices.length <= 1 && (choices.length === 0 || choices[0].id === RUNTIME_DEFAULT_MODEL_ID);
}

/**
 * 界面上显示某个 Agent 的名字。workspace 的目录名与 `manifest.name` 必须是 `meta-agent`
 * （平台按名字解析它：`dirname(agentsRoot)/meta-agent`），但给人看的是「元智能体」——
 * 显示与身份分开，改显示不动身份。
 */
export function agentLabel(name: string, locale: Locale = currentLocale()): string { return name === "meta-agent" ? translate(locale, "catalog.metaAgent") : name; }

/**
 * 卡片上显示的名字。优先级：用户设的展示名（非空）> `agentLabel` 兜底 > 身份名。
 * 展示名只影响显示，不动身份/目录名/会话引用。
 */
export function agentTitle(name: string, displayName?: string | null): string {
  const custom = displayName?.trim();
  return custom || agentLabel(name);
}

/**
 * 引擎侧保留的模型 id：「用运行时自己的默认模型」（`common/engine/runtime/model-catalog.ts`）。
 * UI 不引引擎模块，这个值必须和那边保持一致；对不上时 label 会退回裸 `default`，不会静默用错。
 */
export const RUNTIME_DEFAULT_MODEL_ID = "default";
/** 这条保留项的显示名：它**不是**「没选」，是用户显式选的「不要注入模型」。 */
/** 中文下的显示名：既有调用方与断言用的是这个名字，其他语言由 `modelLabel` 就地翻译。 */
export const RUNTIME_DEFAULT_MODEL_LABEL = translate("zh", "catalog.runtimeDefaultModel");

/** Runtime model IDs are opaque to the UI. Shown verbatim: the id is what the Runtime is handed, so a humanised rendering (`deepseek-flash` → "Deepseek Flash") would only restate it less precisely. */
export function modelLabel(modelId: string | undefined, locale: Locale = currentLocale()): string { if (!modelId) return translate(locale, "catalog.default"); if (modelId === RUNTIME_DEFAULT_MODEL_ID) return translate(locale, "catalog.runtimeDefaultModel"); return displayModelId(modelId); }
/**
 * A model's context window as a compact size — 128k, 1M — so the picker shows it at a glance instead
 * of making the user look it up. Blank when the Runtime reported no window, so nothing is implied.
 */
export function formatContextLength(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) { const millions = tokens / 1_000_000; return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`; }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}
export function normalizeModelId(modelId: string | undefined): string { return modelId?.trim() ?? ""; }
/**
 * The id the provider actually serves, shown to the user as the model's name.
 *
 * A connection model is addressed internally as `connection:<connectionId>:<modelId>`; the
 * prefix is platform plumbing, not part of the id on the wire, so it is stripped. Built-in
 * runtime ids (`provider/model`, a bare `sonnet`) already are the real id and pass through. The
 * provider's own `name` field is a brand label (`deepseek-flash` → `DeepSeek-V4.1-Flash`) and is
 * deliberately not used for display: the id is what gets sent, so showing it cannot mislead.
 */
export function displayModelId(id: string): string {
  const routed = routedModelId(id);
  if (routed !== undefined) return routed;
  if (!id.startsWith("connection:")) return id;
  const rest = id.slice("connection:".length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return id;
  try {
    return decodeURIComponent(rest.slice(separator + 1));
  } catch {
    // 坏转义只影响该怎么显示，不该把整块视图顶掉：原样显示这个 id 即可。
    return id;
  }
}

/**
 * 运行时侧的连接模型 id：`connection-<路由>/<模型>`（dsh 把平台连接挂成自己的 provider 路由，
 * 路由名是连接 id 的合法化形式），返回 `/` 后面的真实模型名；不是这种形态时返回 `undefined`。
 */
function routedModelId(id: string): string | undefined {
  if (!id.startsWith("connection-")) return undefined;
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(slash + 1) : undefined;
}

/** 引擎 `dshRouteName` 的镜像：连接 id → 运行时侧的 provider 路由名。 */
function routeNameOf(connectionId: string): string {
  return `connection-${connectionId.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
}

/**
 * Claude Code 自己的模型别名（`claude --help` 里 `--model` 的写法）。Claude runtime 只把 `claude-*`
 * 与这几个别名交给 `--model`；连接里的第三方 id 不发——见 `effectiveModelId`。
 */
const CLAUDE_MODEL_ALIASES = new Set(["sonnet", "opus", "haiku", "fable"]);

/** 引擎 `nativeModelArg` 的镜像：这个 id 是不是 Claude Code 自己能解析的模型名。 */
export function isNativeClaudeModel(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const served = displayModelId(modelId);
  return served.startsWith("claude-") || CLAUDE_MODEL_ALIASES.has(served);
}

/**
 * 界面上「实际会生效」的模型 id。
 *
 * Claude runtime 不再把连接里的第三方模型 id 交给 `--model`（`common/engine/runtime/adapters/claude-cli.ts`
 * 的 `nativeModelArg`）：这类 id 等价于「运行时默认模型」。界面照原样印出来会让人以为它在生效。
 * 连接仍负责地址与环境，所以这里只改显示，不动保存值——保存值改了就丢了连接。
 */
export function effectiveModelId(runtimeId: string | undefined, modelId: string | undefined): string | undefined {
  if (runtimeId !== "claude" || !modelId || !modelId.startsWith("connection:")) return modelId;
  return isNativeClaudeModel(modelId) ? modelId : RUNTIME_DEFAULT_MODEL_ID;
}
/**
 * 窄格子（概览的状态条）里印的模型名：`displayModelId` 之后再去掉与模型名重复的提供商前缀。
 * `deepseek/deepseek-v4.1-flash` → `deepseek-v4.1-flash`：提供商那半截由旁边的字段/悬停负责，
 * 在只有一行的格子里重复一遍纯属浪费宽度。前缀本身带信息的（`anthropic/claude-sonnet-4`）原样保留。
 */
export function modelShortId(id: string | undefined): string {
  if (!id) return translate(currentLocale(), "catalog.default");
  if (id === RUNTIME_DEFAULT_MODEL_ID) return translate(currentLocale(), "catalog.runtimeDefaultModel");
  const full = displayModelId(id);
  const slash = full.indexOf("/");
  if (slash <= 0) return full;
  const provider = full.slice(0, slash);
  const model = full.slice(slash + 1);
  return model === provider || model.startsWith(`${provider}-`) || model.startsWith(`${provider}.`) || model.startsWith(`${provider}_`) ? model : full;
}
/**
 * 悬停时回答「这是哪个模型」：真正交给 Runtime 的 id，加上它属于哪个提供商、跑在哪个运行时上。
 * 故意不带连接的内部 id —— 那是平台的管线，不是模型的身份。
 */
export function modelTooltip(modelId: string | undefined, options: { connectionName?: string; runtime?: string } = {}): string | undefined {
  if (!modelId) return undefined;
  return [displayModelId(modelId), options.connectionName && translate(currentLocale(), "catalog.provider", { name: options.connectionName }), options.runtime && translate(currentLocale(), "catalog.runtime", { runtime: options.runtime })].filter(Boolean).join(" · ");
}
/** 用户给这条连接起的名字（`connection:<id>:…` → 那条连接的名字）；解不出时为空。 */
export function connectionNameOf(modelId: string | undefined, connections: ModelConnection[]): string {
  const connectionId = modelId ? connectionIdOf(modelId, connections) : undefined;
  return connectionId ? connections.find((item) => item.id === connectionId)?.name ?? "" : "";
}
export function llmProviderLabel(modelId: string): string { const slash = modelId.indexOf("/"); return slash > 0 ? humanize(modelId.slice(0, slash)) : ""; }
export function toModelOption(runtimeId: string, model: RuntimeModel | string): ModelOption { const record = typeof model === "string" ? { id: model } : model; const slash = record.id.indexOf("/"); const llmProvider = slash > 0 ? record.id.slice(0, slash) : "";
  // 「运行时默认模型」的裸 `default` 不是模型名，印出来等于没说；用它的显示名。其余 id 走
  // `modelShortId`：它只去掉**重复的**路由前缀（`deepseek/deepseek-v4.1-flash` → `deepseek-v4.1-flash`），
  // 提供商那半截在界面上由旁边的分组名或字段负责，印两遍只是噪声（含信息的前缀如 anthropic/claude-* 照留）。
  const label = record.id === RUNTIME_DEFAULT_MODEL_ID ? (record.name || RUNTIME_DEFAULT_MODEL_LABEL) : modelShortId(record.id);
  return { id: record.id, runtime: runtimeId, llmProvider, label, detail: record.detail || `${runtimeLabel(runtimeId)}${llmProvider ? ` · ${humanize(llmProvider)}` : ""}`, contextWindow: record.contextWindow }; }
export function listModelOptions(runtimes: RuntimeInfo[]): ModelOption[] { return runtimes.flatMap((runtime) => runtime.models.map((model) => toModelOption(runtime.runtime, model))); }
/** 目录里的这一行代表那个运行时（family 合并后，老 id 靠 `runtimeCovers` 认回来）。 */
function runtimeEntry(runtimes: RuntimeInfo[], runtimeId: string | undefined): RuntimeInfo | undefined {
  if (!runtimeId) return undefined;
  return runtimes.find((item) => item.runtime === runtimeId) ?? runtimes.find((item) => runtimeCovers(item, runtimeId));
}
export function listRuntimeModelOptions(runtimes: RuntimeInfo[], runtimeId: string | undefined): ModelOption[] { const runtime = runtimeEntry(runtimes, runtimeId); return runtime ? runtime.models.map((model) => toModelOption(runtimeId!, model)) : []; }
export interface ModelOptionGroup { detail: string; options: ModelOption[]; }

/** One selectable model, resolved to the provider name the user recognises. */
export interface ModelChoice { id: string; label: string; provider: string; contextWindow?: number; }
/** Provider bucket in the picker. `missing` marks a configured provider this Runtime discovered no models for; `incompatible` marks one whose protocol this Runtime cannot speak at all. */
export interface ProviderGroup { provider: string; connectionId?: string; missing: boolean; incompatible?: boolean; reason?: string; choices: ModelChoice[]; }

/** The protocols a Runtime can drive; absent on the Runtime means openai-only, no Runtime means no gating. */
export function connectionProtocolsOf(runtimeId: string | undefined, runtimes: RuntimeInfo[]): ConnectionProtocol[] {
  if (!runtimeId) return [];
  return runtimeEntry(runtimes, runtimeId)?.connectionProtocols ?? ["openai"];
}

function protocolLabel(protocol: ConnectionProtocol, locale: Locale): string { return protocol === "anthropic" ? "Anthropic" : translate(locale, "catalog.openaiCompatible"); }

/** The protocols a connection exposes, from the base URLs it holds — the mirror of its engine-side `connectionProtocols`. */
function protocolsOfConnection(connection: ModelConnection): ConnectionProtocol[] {
  const offered: ConnectionProtocol[] = [];
  if (connection.baseUrl) offered.push("openai");
  if (connection.anthropicBaseUrl) offered.push("anthropic");
  return offered;
}

/**
 * "这条模型属于哪个平台连接"。两种 id 形态：平台包装的 `connection:<连接 id>:<模型>`，以及运行时
 * 把连接当成自己 provider 路由后报上来的 `connection-<路由>/<模型>`（dsh 的 `--patch` 覆盖层）。
 * 后者只能靠连接表反查路由名，所以连接要传进来；查不到就是运行时自己的模型，不算连接的。
 */
export function connectionIdOf(modelId: string, connections: ModelConnection[] = []): string | undefined {
  if (modelId.startsWith("connection:")) {
    const rest = modelId.slice("connection:".length);
    const separator = rest.indexOf(":");
    return separator > 0 ? rest.slice(0, separator) : undefined;
  }
  const slash = modelId.indexOf("/");
  if (slash <= 0) return undefined;
  const route = modelId.slice(0, slash);
  return connections.find((connection) => routeNameOf(connection.id) === route)?.id;
}

/**
 * Groups a Runtime's models by provider name: the user's configured providers first (even when
 * this Runtime discovered nothing for them, so the gap is visible instead of silent), then the
 * Runtime's built-in providers.
 */
export function buildProviderGroups(runtimeId: string | undefined, runtimes: RuntimeInfo[], connections: ModelConnection[]): ProviderGroup[] {
  const options = listRuntimeModelOptions(runtimes, runtimeId);
  const protocols = connectionProtocolsOf(runtimeId, runtimes);
  // Claude Code only accepts names from its own catalogue (anything else makes it switch to a
  // reduced harness and its prefix cache collapses — see `connectionModels` in the engine). Listing
  // the user's providers there would only show「未接入模型」/ protocol warnings that imply a fix
  // which does not exist, so hide them: the Runtime's own models are the whole list.
  const offersConnectionModels = runtimeEntry(runtimes, runtimeId)?.capabilities?.connectionModels !== false;
  const byConnection = new Map<string, ModelChoice[]>();
  const builtin = new Map<string, ModelChoice[]>();
  for (const option of options) {
    const connectionId = connectionIdOf(option.id, connections);
    if (connectionId) {
      const list = byConnection.get(connectionId) ?? [];
      list.push({ id: option.id, label: option.label, provider: connections.find((c) => c.id === connectionId)?.name ?? connectionId, contextWindow: option.contextWindow });
      byConnection.set(connectionId, list);
      continue;
    }
    const provider = builtinProviderName(option);
    const list = builtin.get(provider) ?? [];
    list.push({ id: option.id, label: option.label, provider, contextWindow: option.contextWindow });
    builtin.set(provider, list);
  }
  const groups: ProviderGroup[] = [];
  for (const connection of offersConnectionModels ? connections : []) {
    const choices = byConnection.get(connection.id) ?? [];
    // A runtime the provider shares no protocol with cannot use it at all — not a discovery gap but
    // a mismatch, and saying so is what tells the user to pick another Runtime or another provider.
    const offered = protocolsOfConnection(connection);
    const incompatible = protocols.length > 0 && !offered.some((protocol) => protocols.includes(protocol));
    groups.push(incompatible
      ? { provider: connection.name, connectionId: connection.id, missing: false, incompatible: true, reason: translate(currentLocale(), "catalog.incompatibleReason", { offered: offered.map((p) => protocolLabel(p, currentLocale())).join(" / ") || translate(currentLocale(), "catalog.none"), needed: protocols.map((p) => protocolLabel(p, currentLocale())).join(" / ") }), choices: [] }
      : { provider: connection.name, connectionId: connection.id, missing: choices.length === 0, choices });
  }
  for (const [provider, choices] of [...builtin.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    groups.push({ provider, missing: false, choices });
  }
  return groups;
}

function builtinProviderName(option: ModelOption): string {
  const suffix = option.detail.includes("·") ? option.detail.split("·").pop()!.trim() : "";
  if (suffix && suffix !== runtimeLabel(option.runtime)) return suffix;
  return option.llmProvider ? humanize(option.llmProvider) : runtimeLabel(option.runtime);
}

/** Case-insensitive match over provider name, model name and the raw id. */
export function filterProviderGroups(groups: ProviderGroup[], query: string): ProviderGroup[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return groups;
  const matches = (value: string): boolean => value.toLowerCase().includes(needle);
  return groups
    .map((group) => ({ ...group, choices: group.choices.filter((choice) => matches(choice.label) || matches(choice.id) || matches(group.provider)) }))
    .filter((group) => group.choices.length > 0 || ((group.missing || group.incompatible) && matches(group.provider)));
}

/** Group models by their provider detail so a 1000+ entry catalog stays navigable; user-configured connections come first. */
export function groupModelOptions(options: ModelOption[]): ModelOptionGroup[] {
  const groups = new Map<string, ModelOption[]>();
  for (const option of options) {
    const key = option.detail || runtimeLabel(option.runtime);
    const list = groups.get(key);
    if (list) list.push(option); else groups.set(key, [option]);
  }
  const isConnection = (group: ModelOptionGroup): number => (group.options[0]?.id.startsWith("connection:") ? 0 : 1);
  return [...groups.entries()].map(([detail, list]) => ({ detail, options: list }))
    .sort((a, b) => isConnection(a) - isConnection(b) || a.detail.localeCompare(b.detail));
}

export function findModelOption(runtimes: RuntimeInfo[], modelId: string | undefined, runtimeId?: string): ModelOption | undefined { if (!modelId) return undefined; return (runtimeId ? listRuntimeModelOptions(runtimes, runtimeId) : listModelOptions(runtimes)).find((item) => item.id === modelId); }
export function configLabel(runtimeId?: string, modelId?: string, fallbackRuntime?: string): string { const locale = currentLocale(); const fallback = translate(locale, "catalog.default"); const parts = [runtimeLabel(runtimeId || fallbackRuntime || "", locale)].filter((part) => part && part !== fallback); if (modelId) parts.push(modelLabel(modelId, locale)); return parts.join(" · ") || fallback; }

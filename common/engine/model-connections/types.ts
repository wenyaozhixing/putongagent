/**
 * A wire protocol a connection can serve. One provider may offer an OpenAI-compatible endpoint and
 * an Anthropic-compatible endpoint at once, so a connection holds one base URL per protocol and a
 * Runtime that speaks a protocol the connection does not expose cannot use it.
 */
export type ConnectionProtocol = "openai" | "anthropic";

/** The optional tool endpoints a provider may expose next to chat (see {@link ConnectionTools}). */
export type ConnectionToolKind = "search" | "tts" | "asr";

/**
 * One optional tool endpoint (search / ASR).
 *
 * `apiKey` 留空 = **复用本连接的主 Key**（DeepSeek 就是同一个 Key），填了则覆盖——给「搜索要单独买 Key」
 * 的提供商留出路。`baseUrl` 是这项能力算不算「已配置」的唯一判据：没有地址就没有可发请求的地方。
 */
export interface ConnectionToolEndpoint {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

/** TTS 多两项：音色与音频格式，其余同 {@link ConnectionToolEndpoint}。 */
export interface ConnectionTtsEndpoint extends ConnectionToolEndpoint {
  voiceId?: string;
  format?: string;
}

/**
 * 选填的工具端点：联网搜索 / 语音合成 / 语音识别。
 *
 * 三项**全部选填，缺省 = 完全维持现状**：一个都没有时存储里不出现 `tools`，读写行为与加这个字段之前一样。
 * 只描述「配置存在哪」，不描述怎么用——消费方（联网搜索技能、语音能力、runtime 适配器）另行接入。
 */
export interface ConnectionTools {
  search?: ConnectionToolEndpoint;
  tts?: ConnectionTtsEndpoint;
  asr?: ConnectionToolEndpoint;
}

export interface ModelConnection {
  /** Stable platform-local identifier. */
  id: string;
  /** User-facing name. */
  name: string;
  /** OpenAI-compatible base URL. Empty only when the provider offers Anthropic and nothing else. */
  baseUrl: string;
  /** Anthropic-compatible base URL for the same provider; absent when it does not offer one. */
  anthropicBaseUrl?: string;
  /**
   * Provider website the user goes to for **getting an API key / topping up** — not the API endpoint.
   *
   * The list shows it as a「官网」link so "where do I even get a key" is one click away instead of a
   * search. Optional everywhere: a self-hosted endpoint has no website, and a user who edits the
   * address by hand may have nothing to type here. Absent (or not http/https) means the link is hidden.
   */
  websiteUrl?: string;
  /** Credential kept in platform configuration and never returned to the browser. */
  apiKey: string;
  /**
   * Request modalities this endpoint serves, per model id, e.g. `{ "mimo-v2.5": ["text", "image"] }`.
   *
   * The `/models` listing is OpenAI-compatible and reports no modalities, so a Runtime that has to
   * hand-declare a connection's models otherwise assumes text-only and silently drops images. Only
   * the endpoint's owner knows the answer, so this is the place it gets stated. Absent means unknown,
   * not "text only".
   */
  inputByModel?: Record<string, string[]>;
  /**
   * Model ids the user typed in by hand.
   *
   * Some endpoints publish no `/models` at all, answer it with an empty list, or only serve chat (a
   * local proxy that translates an OpenAI upstream into Anthropic is exactly that). The chat path
   * works, yet the picker offers nothing, because the only thing the platform knows how to ask is
   * `/models`. The user knows the ids, so this is where they say them.
   *
   * Taken as a union with whatever discovery reports: the endpoint's entry wins for the same id
   * (it carries the context window and modalities), and the hand-written ids fill the gaps.
   */
  models?: string[];
  /** 选填的搜索 / TTS / ASR 端点；每个子项的 `apiKey` 与主 Key 一样是凭据（见 {@link ConnectionTools}）。 */
  tools?: ConnectionTools;
  createdAt: string;
  updatedAt: string;
}

/** 工具端点的对外形状：**没有 apiKey**，只有「配没配」这一位。 */
export interface PublicToolEndpoint {
  baseUrl?: string;
  model?: string;
  /** 这一项是否填了自己的 Key（false = 复用本连接的主 Key）。 */
  hasApiKey: boolean;
}

export interface PublicTtsEndpoint extends PublicToolEndpoint {
  voiceId?: string;
  format?: string;
}

export interface PublicConnectionTools {
  search?: PublicToolEndpoint;
  tts?: PublicTtsEndpoint;
  asr?: PublicToolEndpoint;
}

export interface PublicModelConnection {
  id: string;
  name: string;
  baseUrl: string;
  anthropicBaseUrl?: string;
  /** Where to get a key / top up (see {@link ModelConnection.websiteUrl}); absent hides the link. */
  websiteUrl?: string;
  inputByModel?: Record<string, string[]>;
  /** Hand-written model ids, listed even when the endpoint's `/models` says nothing (see {@link ModelConnection.models}). */
  models?: string[];
  /** 已配置的工具端点，**不含任何 Key**，每项只带 `hasApiKey`。 */
  tools?: PublicConnectionTools;
  hasApiKey: boolean;
  createdAt: string;
  updatedAt: string;
}

/** The protocols this connection can actually serve, from the base URLs it has. */
export function connectionProtocols(connection: ModelConnection): ConnectionProtocol[] {
  const protocols: ConnectionProtocol[] = [];
  if (connection.baseUrl) protocols.push("openai");
  if (connection.anthropicBaseUrl) protocols.push("anthropic");
  return protocols;
}

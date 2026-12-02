import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 诊断补丁：把**真正发给模型的请求**在离开发送之前原样存一份。
 *
 * 为什么要在 `fetch` 这一层：平台拼给模型的东西有两半——Runtime 自己的系统提示（pi 现渲染），
 * 和平台每轮注入的 prompt 前缀（gene / 记忆 / 技能清单 / 环境）。前者只有 Runtime 知道，后者
 * 只有平台知道，唯一同时看见两者完整拼接结果的地方，就是那次 HTTP 请求体本身。在这里抓，
 * 「拿到的就是发出去的」，不靠任何一侧的映射表复述。
 *
 * 三条约束，和 trace 一致：
 * 1. **默认关**：不落盘就不产生任何行为变化，`installed` 一次，未开启时只多一次 `stat`。
 * 2. **不影响请求**：抓取在 detach 的 Promise 里做，请求立即放行；任何异常吞掉（诊断补丁不能
 *    成为新的故障源）。body 用 `clone()` 读，绝不消费原件。
 * 3. **脱敏**：请求头只留 `content-type` / `user-agent`，`authorization` 一律不落盘。
 *
 * 开关走文件而不是环境变量：运行中的服务读不到新环境变量，要开要关就得重启——诊断恰恰是最
 * 不该重启的场景。`<runtimeRoot>/llm-capture.json` 改完 ~1 秒内生效，不用重启。
 */

/** 开关文件，放在 runtime 根下（改它不用重启）。 */
export const CAPTURE_CONFIG_FILE = "llm-capture.json";
/** 环境变量入口，优先于开关文件；`off`/`0` 关，给一个绝对路径则直接指定目录。 */
export const CAPTURE_ENV = "PROTO_AGENT_LLM_CAPTURE";
/** 开关文件的读取缓存：宁可多抓一秒，也不要每个请求都读一次盘。 */
const CONFIG_TTL_MS = 1_000;

export interface LlmCaptureConfig {
  enabled: boolean;
  /** 落盘目录；缺省 `<runtimeRoot>/llm-captures`。 */
  dir: string;
}

export interface LlmCaptureOptions {
  runtimeRoot: string;
  env?: NodeJS.ProcessEnv;
  /** 测试注入用；缺省 `globalThis.fetch`。 */
  fetchImpl?: typeof fetch;
}

/**
 * 只抓模型请求：模型发现（`/models`）、鉴权、遥测一律不抓——那些不是「送给 LLM 的字符串」，
 * 抓进来只会把目录塞满噪音。
 */
const MODEL_ENDPOINT = /\/(chat\/completions|completions|messages|responses|generateContent|streamGenerateContent)(\?|$)/i;

/** 装一次就够：重复调用直接拿回同一个 dispose（`before_agent_start` 之类的热路径会重复进来）。 */
const installed = new WeakMap<typeof fetch, () => void>();

export function installLlmCapture(options: LlmCaptureOptions): () => void {
  const target = options.fetchImpl ?? globalThis.fetch;
  const existing = installed.get(target);
  if (existing) return existing;
  const original = target.bind(globalThis) as typeof fetch;
  let sequence = 0;
  const warned = new Set<string>();

  const patched = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // 开关没开就走原路，一个字段都不碰。
    const config = await resolveCaptureConfig(options).catch(() => null);
    if (!config) return original(input as RequestInfo, init);
    const url = requestUrl(input);
    if (!URL_CAN_BE_MODEL.test(url) || !MODEL_ENDPOINT.test(new URL(url).pathname)) return original(input as RequestInfo, init);
    const index = ++sequence;
    // detach：请求先发，落盘并行。诊断不能给每一轮加上一次磁盘往返的延迟。
    void capture(options, config, index, url, input, init)
      .catch((error: unknown) => {
        const key = error instanceof Error ? error.message : String(error);
        if (warned.has(key)) return;
        warned.add(key);
        console.warn(`[llm-capture] 落盘失败（不影响本轮）：${key}`);
      });
    return original(input as RequestInfo, init);
  }) as typeof fetch;
  globalThis.fetch = patched;
  const dispose = (): void => {
    if (globalThis.fetch === patched) globalThis.fetch = original;
    installed.delete(target);
  };
  installed.set(target, dispose);
  return dispose;
}

const URL_CAN_BE_MODEL = /^https?:/i;

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url;
}

let cachedConfig: { at: number; value: LlmCaptureConfig | null } | undefined;

/** 解析开关：环境变量是**绝对总开关**（`off` 压过开关文件），否则看 `<runtimeRoot>/llm-capture.json`；都没有=关。带 ~1s 缓存。 */
export async function resolveCaptureConfig(options: LlmCaptureOptions): Promise<LlmCaptureConfig | null> {
  const now = Date.now();
  if (cachedConfig && now - cachedConfig.at < CONFIG_TTL_MS) return cachedConfig.value;
  const env = options.env ?? process.env;
  const fallbackDir = path.join(options.runtimeRoot, "llm-captures");
  const flag = (env[CAPTURE_ENV] ?? "").trim();
  const lowered = flag.toLowerCase();
  let value: LlmCaptureConfig | null;
  if (lowered === "off" || lowered === "0" || lowered === "false") {
    // 绝对关闭：改开关文件也没用，免得排障时忘了自己开过。
    value = null;
  } else {
    value = await readCaptureConfigFile(path.join(options.runtimeRoot, CAPTURE_CONFIG_FILE), fallbackDir);
    // 没开关文件时，环境变量给一个路径就等于打开：方便一条命令起一次性的抓取进程。
    if (!value && flag) value = { enabled: true, dir: path.isAbsolute(flag) ? flag : fallbackDir };
  }
  cachedConfig = { at: now, value };
  return value;
}

async function readCaptureConfigFile(file: string, fallbackDir: string): Promise<LlmCaptureConfig | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as { enabled?: unknown; dir?: unknown };
    if (parsed.enabled !== true) return null;
    const dir = typeof parsed.dir === "string" && parsed.dir.trim() ? parsed.dir : fallbackDir;
    return { enabled: true, dir };
  } catch {
    return null;
  }
}

/** 测试与开关热更用：清掉缓存，下一次请求立刻重读开关文件。 */
export function resetCaptureConfigCache(): void {
  cachedConfig = undefined;
}

async function capture(
  options: LlmCaptureOptions,
  config: LlmCaptureConfig,
  index: number,
  url: string,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<void> {
  const text = await requestBodyText(input, init);
  if (text === null) return;
  let body: unknown = text;
  let parsed = false;
  try {
    body = JSON.parse(text);
    parsed = true;
  } catch {
    // 非 JSON（几乎不会发生）：仍然把原文存下来，至少能看见发了什么。
  }
  await mkdir(config.dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `${String(index).padStart(3, "0")}-${stamp}`;
  const record = {
    capturedAt: new Date().toISOString(),
    url,
    method: init?.method ?? (input instanceof Request ? input.method : "POST"),
    bytes: Buffer.byteLength(text, "utf8"),
    headers: safeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
    ...(parsed ? {} : { parseError: true }),
    body: parsed ? body : text,
  };
  await writeFile(path.join(config.dir, `${base}.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  await writeFile(path.join(config.dir, `${base}.txt`), flattenRequest(index, url, body, parsed), "utf8");
}

/**
 * 请求体的文本形式。`clone()` 只复制，不消费——原件照样发给提供商。
 * pi 走的是 OpenAI SDK / 各厂 SDK，body 通常是 JSON 字符串；`ReadableStream` 靠 `Request` 复制。
 */
async function requestBodyText(input: RequestInfo | URL, init: RequestInit | undefined): Promise<string | null> {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (body === undefined || body === null) return null;
  try {
    const request = new Request(input as RequestInfo, init);
    if (!request.body) return null;
    return await request.clone().text();
  } catch {
    return null;
  }
}

/** 只留能判断「这次请求是谁发的」的头部；`authorization` 一律不落盘。 */
function safeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const entries = headers instanceof Headers ? headers.entries() : Array.isArray(headers) ? headers : Object.entries(headers);
  for (const [key, value] of entries as Iterable<[string, string]>) {
    const lowered = key.toLowerCase();
    if (lowered === "content-type" || lowered === "user-agent") out[lowered] = value;
  }
  return out;
}

/**
 * 把请求体摊成人能读的「完整字符串」：一段一段按角色排好，末尾补一段可调用的工具清单。
 * 数字、工具名、分段标题都是原文的一部分，不做任何改写——用户要看的就是模型看到的字。
 */
export function flattenRequest(index: number, url: string, body: unknown, parsed: boolean): string {
  if (!parsed || typeof body !== "object" || body === null) {
    return `# 请求 #${index}\n${url}\n\n（请求体不是 JSON，原样附上）\n\n${String(body)}`;
  }
  const record = body as Record<string, unknown>;
  const model = typeof record.model === "string" ? record.model : "(未声明)";
  const lines: string[] = [`# 请求 #${index}`, `url: ${url}`, `model: ${model}`];
  const system = record.system ?? record.systemInstruction ?? record.system_instruction;
  const messages = Array.isArray(record.messages) ? record.messages : Array.isArray(record.contents) ? record.contents : [];
  lines.push(`messages: ${messages.length} 段`, "");
  if (system !== undefined) lines.push("=== system（独立字段）===", renderContent(system), "");
  messages.forEach((message, position) => {
    const entry = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>;
    const role = typeof entry.role === "string" ? entry.role : "unknown";
    const content = entry.content ?? entry.parts ?? entry.text;
    lines.push(`=== [${position}] ${role} ===`, renderContent(content), "");
  });
  const tools = record.tools;
  if (Array.isArray(tools)) {
    const names = tools.map((tool) => {
      const entry = (typeof tool === "object" && tool !== null ? tool : {}) as Record<string, unknown>;
      const fn = entry.function as Record<string, unknown> | undefined;
      const name = fn?.name ?? entry.name ?? entry.type;
      return typeof name === "string" ? name : "(无名)";
    });
    lines.push(`=== 工具清单（${tools.length} 个）===`, names.join(", "), "");
  }
  return lines.join("\n");
}

/** 内容渲染：文本原样；图片/工具调用/工具结果用方括号标注，让分段结构一读就清楚。 */
function renderContent(content: unknown): string {
  if (content === undefined || content === null) return "(空)";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => renderPart(part)).join("\n");
  }
  return renderPart(content);
}

function renderPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (typeof part !== "object" || part === null) return String(part);
  const entry = part as Record<string, unknown>;
  const type = typeof entry.type === "string" ? entry.type : "";
  const text = entry.text;
  if (typeof text === "string" && (type === "" || type === "text" || type === "input_text")) return text;
  if (type === "image" || type === "image_url" || type === "input_image") return "[图片]";
  if (type === "tool_use" || type === "function_call") return `[调用工具 ${String(entry.name ?? entry.id ?? "")}]${safeJson(entry.input ?? entry.arguments)}`;
  if (type === "tool_result") return `[工具结果${entry.is_error ? "（报错）" : ""}]\n${renderContent(entry.content ?? entry.text)}`;
  return safeJson(entry);
}

function safeJson(value: unknown): string {
  try {
    return ` ${JSON.stringify(value)}`;
  } catch {
    return "";
  }
}

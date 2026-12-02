import type { ModelConnectionStore } from "../model-connections/store.js";
import type { ConnectionToolEndpoint, ModelConnection } from "../model-connections/types.js";

/**
 * 语音识别（ASR）：把一段录好的音频转成文字。
 *
 * 为什么在服务端转发而不是浏览器直连：
 * 1. **Key 不出服务端**——模型连接里的 Key 就存在这台机器上，浏览器永远拿不到（同搜索 / TTS 的规矩）；
 * 2. 出站代理、超时、证书这些平台已经调好了（`engine/runtime/network.ts`），浏览器直连会绕过它们；
 * 3. 换一家 ASR 时只改「模型连接」里的端点，界面一行都不用动。
 *
 * 端点来源只有一处：**模型连接里配了 `tools.asr.baseUrl` 的那条**。与右上角选的对话模型无关——那
 * 决定「谁来回答」，这里决定「谁来听写」，一个连接可以只有对话能力（比如聚合网关），没有听写接口。
 */

/** DeepSeek 单文件上限 8 MiB；这里自己也守一道，免得把整段大文件读进内存再被对方 413。 */
export const MAX_ASR_BYTES = 8 * 1024 * 1024;

/** DeepSeek 单次最长 120 秒。超了对方回 422，提前说清楚比让用户等一次失败更好。 */
export const MAX_ASR_SECONDS = 120;

/** 听写请求的业务超时：120 秒音频对方通常几秒出结果，留到 2 分钟足够，卡住就报错而不是一直转圈。 */
const ASR_TIMEOUT_MS = 120_000;

/**
 * 听写出错时的语义错误。
 *
 * 引擎不认识 HTTP，所以这里只带 `status`（给路由转成响应码）与 `code`（给界面选话术），
 * 由 `server/routes/asr.ts` 转成 `ApiError` —— 与 `errors.ts` 那三个领域错误是同一条分层规矩。
 */
export class AsrError extends Error {
  constructor(readonly status: number, message: string, readonly code: string, readonly extra?: Record<string, unknown>) {
    super(message);
    this.name = "AsrError";
  }
}

/** 一条可用的听写端点：地址 + 实际使用的 Key（`apiKey` 留空 = 复用该连接的主 Key）。 */
export interface ResolvedAsrEndpoint {
  connectionId: string;
  connectionName: string;
  baseUrl: string;
  apiKey: string;
  model?: string;
}

export interface AsrResult {
  text: string;
  /** 音频时长（毫秒），端点给了就透传，界面用它显示「这段多长」。 */
  durationMs?: number;
  /** 实际使用的连接名，便于界面对不上时排查"到底走的哪家"。 */
  via: string;
}

/** 允许的音频类型：只认 16 位 PCM WAV 与 Ogg Opus（其余会被对方 400）。 */
export type AsrAudioKind = "wav" | "ogg";

/**
 * 按**文件内容**判格式，不看 `content-type`（浏览器的 `Blob.type` 常常是空串或 `application/octet-stream`）。
 *
 * WAV 要连位深一起看：`fmt ` 块里的 `bitsPerSample` 必须是 16，8 位/24 位/浮点音频对方同样拒收。
 * 判断不出来就回 `undefined`，由调用方给一句人话，而不是把字节硬发出去换回一个 400。
 */
export function detectAudioKind(bytes: Buffer): AsrAudioKind | undefined {
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE") {
    // 逐个 chunk 找 `fmt `：RIFF 允许 `JUNK`/`LIST` 之类的块排在它前面。
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const id = bytes.toString("latin1", offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      if (id === "fmt ") {
        if (offset + 8 + 14 > bytes.length) return undefined;
        const bits = bytes.readUInt16LE(offset + 8 + 14);
        return bits === 16 ? "wav" : undefined;
      }
      offset += 8 + size + (size % 2);
    }
    return undefined;
  }
  if (bytes.length >= 4 && bytes.toString("latin1", 0, 4) === "OggS") return "ogg";
  return undefined;
}

/**
 * 选一条能听写的连接。
 *
 * 优先用 `preferredId`（当前会话的模型连接）——用户在它上面配了听写就用它；自己是第一次命中它时
 * 不做特判，没配才按存储顺序往回落。顺序由 `ModelConnectionStore.read()` 定（内置提供商在前），
 * 所以 DeepSeek 天然是默认落点，与「DeepSeek 排第一」的产品决定一致。
 */
export async function resolveAsrEndpoint(store: ModelConnectionStore, preferredId?: string): Promise<ResolvedAsrEndpoint> {
  const rows = await store.listForRuntime();
  const usable = rows.filter((row) => row.tools?.asr?.baseUrl);
  const preferred = preferredId ? usable.find((row) => row.id === preferredId) : undefined;
  const chosen = preferred ?? usable[0];
  if (!chosen) throw missingEndpointError();
  return endpointOf(chosen);
}

function endpointOf(connection: ModelConnection): ResolvedAsrEndpoint {
  const asr = connection.tools?.asr as ConnectionToolEndpoint;
  const apiKey = asr.apiKey || connection.apiKey;
  if (!apiKey) throw new AsrError(409, endpointMessage.missingKey(connection.name), "ASR_NOT_CONFIGURED");
  return {
    connectionId: connection.id,
    connectionName: connection.name,
    baseUrl: asr.baseUrl!.replace(/\/$/, ""),
    apiKey,
    ...(asr.model ? { model: asr.model } : {}),
  };
}

/** 服务端文案走英文 + `code`，界面按 code 翻成人话（同 api.ts 其它错误的做法；服务端没有 i18n）。 */
const endpointMessage = {
  missingKey: (name: string) => `the "${name}" connection has no API key, so it cannot transcribe audio`,
};

function missingEndpointError(): AsrError {
  return new AsrError(
    409,
    "no model connection has a speech-to-text (ASR) endpoint configured; add one under Settings → Model connections → Tools",
    "ASR_NOT_CONFIGURED",
  );
}

/** 把端点的错误码翻成一句能照着做的中文（400/422 之外的原因不编）。 */
function explainUpstreamStatus(status: number): string {
  switch (status) {
    case 400: return "这个音频格式对方认不出来（只接受 16 位 PCM WAV 或 Ogg Opus）";
    case 408: return "音频上传超时了，换个网络或说短一点再试";
    case 413: return "音频超过 8 MB 了，说短一点再试";
    case 422: return "音频超过 120 秒了，分成几段再试";
    case 429: return "听写并发被占满了，等几秒再试";
    case 503: return "听写服务正忙，稍后再试";
    case 504: return "听写超时了，说短一点再试";
    default: return "";
  }
}

/**
 * 发一次听写。
 *
 * 分界线很明确：**网络层错误**（连不上、超时）如实说「连不上」并带上地址；**对方的 4xx/5xx** 按
 * 状态码说人话，同时把对方的原文塞进 `extra.upstream`（排查时有用，界面默认不展示）。
 */
export async function transcribeAudio(
  endpoint: ResolvedAsrEndpoint,
  audio: Buffer,
  kind: AsrAudioKind,
  fetchImpl: typeof fetch = fetch,
): Promise<AsrResult> {
  const boundary = `----protoagent${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const filename = kind === "wav" ? "speech.wav" : "speech.ogg";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${kind === "wav" ? "audio/wav" : "audio/ogg"}\r\n\r\n`),
    audio,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASR_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(endpoint.baseUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${endpoint.apiKey}`, "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "AbortError" ? "听写等了太久没有回应" : "连不上听写服务";
    throw new AsrError(502, `${reason}（${endpoint.baseUrl}）：${error instanceof Error ? error.message : String(error)}`, "ASR_UNREACHABLE");
  } finally {
    clearTimeout(timer);
  }
  const raw = await response.text().catch(() => "");
  if (!response.ok) {
    const explained = explainUpstreamStatus(response.status);
    throw new AsrError(
      response.status === 413 ? 413 : 502,
      explained || `听写服务返回 ${response.status}`,
      "ASR_UPSTREAM",
      { upstream: raw.slice(0, 500) || undefined, upstreamStatus: response.status },
    );
  }
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* 下面统一报形状不对 */ }
  const text = typeof parsed.text === "string" ? parsed.text : "";
  if (!raw.trim() || typeof parsed.text !== "string") {
    throw new AsrError(502, "听写服务返回的内容看不懂（没有 text 字段）", "ASR_BAD_RESPONSE", { upstream: raw.slice(0, 500) });
  }
  return {
    text,
    ...(typeof parsed.duration_ms === "number" ? { durationMs: parsed.duration_ms } : {}),
    via: endpoint.connectionName,
  };
}

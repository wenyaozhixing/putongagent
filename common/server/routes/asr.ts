import type { IncomingMessage } from "node:http";
import { AsrError, detectAudioKind, MAX_ASR_BYTES, resolveAsrEndpoint, transcribeAudio } from "../../engine/asr/index.js";
import type { ModelConnectionStore } from "../../engine/model-connections/store.js";
import { parseConnectionModelId } from "../../engine/runtime/model-catalog.js";
import type { SessionService } from "../../engine/session/service.js";
import { ApiError } from "../http.js";
import type { Route } from "../router.js";

/**
 * 语音输入：浏览器录一段音频 → 这里转发给「模型连接」里配好的 ASR 端点 → 回一段文字。
 *
 * 请求体就是**音频字节本身**（`POST /api/asr?sessionId=…`），不是 multipart：
 * 浏览器发 `<Blob>` 最省事（`fetch(url, { body: blob })`），服务端也不用解析一遍再重新拼一遍。
 * 与附件上传（`routes/sessions.ts` 的 `attachments/:name`）是同一种"裸 body 流式落盘"形态。
 *
 * 为什么带 `sessionId`：听写端点是**按连接**配的，而「用哪条连接」在用户心里是"我在跟谁说话"。
 * 带上会话，就优先用该会话模型所属的那条连接（用户给某家单独配了听写就用它）；没配才回落到
 * 存储里第一条配了听写的连接。不带 `sessionId` 也能用（命令行 / 脚本），此时直接回落。
 */

/** 把流读成 Buffer，边读边守上限：8 MiB 之后再来的字节一律不要，报 413。 */
async function readAudio(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_ASR_BYTES) throw new ApiError(413, `audio exceeds ${MAX_ASR_BYTES} bytes`, "ASR_TOO_LARGE");
    chunks.push(Buffer.from(chunk as Buffer));
  }
  if (!size) throw new ApiError(400, "audio body is empty", "ASR_EMPTY_BODY");
  return Buffer.concat(chunks);
}

/** 会话当前用哪条模型连接（`connection:<id>:<model>` 才解析得出来，运行时自带模型没有连接）。 */
async function preferredConnectionId(sessions: SessionService | undefined, sessionId: string | undefined): Promise<string | undefined> {
  if (!sessions || !sessionId) return undefined;
  try {
    const session = await sessions.get(sessionId);
    return session.model ? parseConnectionModelId(session.model)?.connectionId : undefined;
  } catch {
    // 会话不在了不该让听写失败：听写不依赖会话本身，只是少了"优先用哪条连接"这一层偏好。
    return undefined;
  }
}

export function createAsrRoutes(deps: { modelConnections: ModelConnectionStore; sessions?: SessionService; transcribe?: typeof transcribeAudio }): Route[] {
  const run = deps.transcribe ?? transcribeAudio;
  return [
    {
      method: "GET",
      path: "/api/asr",
      handler: async ({ url }) => {
        const preferred = await preferredConnectionId(deps.sessions, url.searchParams.get("sessionId") ?? undefined);
        try {
          const endpoint = await resolveAsrEndpoint(deps.modelConnections, preferred);
          return { available: true, via: endpoint.connectionName, connectionId: endpoint.connectionId, maxSeconds: 120, maxBytes: MAX_ASR_BYTES };
        } catch (error) {
          if (error instanceof AsrError) return { available: false, reason: error.message, code: error.code, maxSeconds: 120, maxBytes: MAX_ASR_BYTES };
          throw error;
        }
      },
    },
    {
      method: "POST",
      path: "/api/asr",
      handler: async ({ request, url }) => {
        const audio = await readAudio(request);
        const kind = detectAudioKind(audio);
        if (!kind) throw new ApiError(400, "audio must be 16-bit PCM WAV or Ogg Opus", "ASR_BAD_FORMAT");
        const preferred = await preferredConnectionId(deps.sessions, url.searchParams.get("sessionId") ?? undefined);
        try {
          const endpoint = await resolveAsrEndpoint(deps.modelConnections, preferred);
          return await run(endpoint, audio, kind);
        } catch (error) {
          // 引擎层只带语义（status / code / extra），响应形状由这里统一决定。
          if (error instanceof AsrError) throw new ApiError(error.status, error.message, error.code, error.extra);
          throw error;
        }
      },
    },
  ];
}

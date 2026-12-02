import type { IncomingMessage } from "node:http";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionAttachment } from "../engine/session/types.js";
import { attachmentDir, attachmentPath, attachmentTextPath, mimeForFile, sanitizeFileName, storeAttachmentBytes, uniqueFileName } from "../engine/session/attachments.js";
import { ApiError } from "./http.js";
import { extractText } from "./extract.js";

/** Ceiling on one upload. Generous by design: it guards against a runaway body, it is not a limit. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/**
 * Stream one upload into the session's attachment directory, then extract its text.
 *
 * Streamed rather than carried as base64 inside the send request: docx/pptx are routinely megabytes,
 * and the path this replaces dropped anything past a silent 4MB ceiling with only a console note.
 */
export async function storeUpload(agentRoot: string, sessionId: string, rawName: string, request: IncomingMessage, limitBytes: number = MAX_ATTACHMENT_BYTES): Promise<SessionAttachment> {
  const dir = attachmentDir(agentRoot, sessionId);
  await mkdir(dir, { recursive: true });
  const displayName = sanitizeFileName(rawName);
  const id = await uniqueFileName(dir, displayName);
  const target = attachmentPath(agentRoot, sessionId, id);

  const size = await streamRequestToFile(request, target, limitBytes, "附件");

  const text = await extractText(target, id);
  if (text !== null) {
    await mkdir(path.dirname(attachmentTextPath(agentRoot, sessionId, id)), { recursive: true });
    await writeFile(attachmentTextPath(agentRoot, sessionId, id), text, "utf8");
  }

  return { id, name: displayName, mime: mimeForFile(id), size, direction: "in", ...(text !== null ? { hasText: true } : {}) };
}

/**
 * 把一段已经拿到手的字节（渠道下载、导入）落成附件，并抽出可读文本。
 *
 * 与 `storeUpload` 唯一的不同是字节从哪来：一个来自 HTTP 请求流，一个已经被下载到内存里。
 * 落盘与抽取的规则必须与上传一致，否则「QQ 收到的文档」和「网页上传的文档」对模型是两个样子。
 */
export async function storeDownloadedFile(agentRoot: string, sessionId: string, rawName: string, data: Buffer): Promise<SessionAttachment> {
  const attachment = await storeAttachmentBytes(agentRoot, sessionId, rawName, data);
  const text = await extractText(attachmentPath(agentRoot, sessionId, attachment.id), attachment.id);
  if (text === null) return attachment;
  await mkdir(path.dirname(attachmentTextPath(agentRoot, sessionId, attachment.id)), { recursive: true });
  await writeFile(attachmentTextPath(agentRoot, sessionId, attachment.id), text, "utf8");
  return { ...attachment, hasText: true };
}

/**
 * Stream a request body to `target`, enforcing a byte ceiling and cleaning up a partial file.
 *
 * Shared by attachment uploads and Agent pack imports: both are raw-body transfers where the bytes
 * are the whole point, and neither may be buffered in memory.
 */
export async function streamRequestToFile(request: IncomingMessage, target: string, limitBytes: number, label = "上传"): Promise<number> {
  const limitMb = Math.floor(limitBytes / 1024 / 1024);
  let size = 0;
  const handle = await open(target, "w");
  try {
    for await (const chunk of request) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > limitBytes) throw new ApiError(413, `${label}超过 ${limitMb}MB 上限`);
      await handle.write(buffer);
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(target, { force: true });
    throw error;
  }
  await handle.close();
  if (!size) {
    await rm(target, { force: true });
    throw new ApiError(400, `${label}内容为空`);
  }
  return size;
}

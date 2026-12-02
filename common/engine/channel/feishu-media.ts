/**
 * 飞书消息里的**资源**（图片/文件）：消息体解析、类型判定、大小上限。
 *
 * 与 `feishu.ts` 分开的理由和微信那边一样：这一层是纯数据变换，能单测；
 * 适配器那层是 WebSocket 事件与 SDK 调用，测起来要整个 mock。
 *
 * 飞书与微信的差别值得记一笔：飞书**不需要自己做协议**——上传/下载都在官方 SDK 里
 * （`im.image.create` / `im.file.create` / `im.messageResource.get`），所以这里没有加解密，
 * 只有「消息体怎么读」和「这份文件该用哪种消息发」。
 *
 * 两个硬限制来自飞书开放平台，撞上去是服务端报错，不如在本地先判：
 * - 图片消息：≤ 10MB（超过就得当文件发，否则发不出去）
 * - 文件消息：≤ 30MB
 */
import type { ChannelOutboundFile } from "./types.js";

/** 图片消息上限（飞书文档：上传图片不超过 10MB）。 */
export const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** 文件消息上限（飞书文档：上传文件不超过 30MB）。 */
export const FEISHU_FILE_MAX_BYTES = 30 * 1024 * 1024;

/** 出站文件该走哪种消息：图片能直接预览，其余走文件。 */
export type FeishuOutboundPlan = { msgType: "image" } | { msgType: "file"; fileType: FeishuFileType };

/** `im.file.create` 的 `file_type` 取值（飞书只认这几个）。 */
export type FeishuFileType = "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";

/** 一条消息里带的资源：`kind` 决定下载接口的 `type` 参数。 */
export interface FeishuInboundMedia {
  kind: "image" | "file";
  /** 图片是 `image_key`，文件是 `file_key`——下载时都叫 `file_key`。 */
  fileKey: string;
  name: string;
  mime?: string;
}

function pickText(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 消息体 → 资源描述。不是图片/文件就返回 null（上层据此回一句「看不了」）。
 *
 * 飞书的 `content` 是 JSON 字符串：图片是 `{image_key}`，文件是 `{file_key, file_name}`。
 * 图片消息**不带文件名也不带格式**，所以名字先给个占位，等下载到字节再按魔数补后缀。
 */
export function inboundMediaOf(messageType: string, content: string, index = 0): FeishuInboundMedia | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content || "{}") as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  if (messageType === "image") {
    const fileKey = pickText(parsed, "image_key");
    return fileKey ? { kind: "image", fileKey, name: `图片-${index + 1}` } : null;
  }
  if (messageType === "file") {
    const fileKey = pickText(parsed, "file_key");
    if (!fileKey) return null;
    const name = pickText(parsed, "file_name") || `文件-${index + 1}`;
    const mime = mimeByName(name);
    return { kind: "file", fileKey, name, ...(mime ? { mime } : {}) };
  }
  return null;
}

/** 扩展名 → MIME。只列常见的，认不出来就留空让上层按内容处理。 */
const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  heic: "image/heic",
  pdf: "application/pdf",
  zip: "application/zip",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/opus",
};

function extensionOf(name: string): string {
  const base = name.trim().toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1) : "";
}

/** 文件名 → MIME。认不出来返回 undefined（不瞎猜，让下载方按字节判断）。 */
export function mimeByName(name: string): string | undefined {
  return MIME_BY_EXTENSION[extensionOf(name)];
}

/** 图片魔数 → MIME。飞书图片消息不给格式，只能看字节。 */
export function sniffImageMime(data: Buffer): string | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && data.subarray(0, 3).toString("latin1") === "GIF") return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return "image/bmp";
  return undefined;
}

/** MIME → 扩展名（补图片文件名用）。 */
export function imageExtensionForMime(mime: string): string {
  const found = Object.entries(MIME_BY_EXTENSION).find(([extension, candidate]) => candidate === mime && extension !== "jpeg");
  return found ? `.${found[0]}` : "";
}

/** 这份文件是图片吗（按 MIME，其次按扩展名）。 */
export function isImageFile(file: Pick<ChannelOutboundFile, "mime" | "name">): boolean {
  if (file.mime?.toLowerCase().startsWith("image/")) return true;
  return (mimeByName(file.name) ?? "").startsWith("image/");
}

/** 扩展名 → 飞书 `file_type`。飞书只认这几种，认不出来一律 `stream`。 */
export function feishuFileTypeFor(file: Pick<ChannelOutboundFile, "mime" | "name">): FeishuFileType {
  const extension = extensionOf(file.name);
  if (extension === "pdf") return "pdf";
  if (extension === "doc" || extension === "docx") return "doc";
  if (extension === "xls" || extension === "xlsx" || extension === "csv") return "xls";
  if (extension === "ppt" || extension === "pptx") return "ppt";
  if (extension === "mp4" || extension === "mov") return "mp4";
  if (extension === "opus") return "opus";
  const mime = (file.mime || "").toLowerCase();
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("video/")) return "mp4";
  return "stream";
}

/**
 * 出站文件 → 发送方式。超过对应上限直接抛错：宁可在本地说清楚「太大发不了」，
 * 也不要让飞书回一个用户看不懂的错误码。
 */
export function outboundPlanFor(file: Pick<ChannelOutboundFile, "mime" | "name" | "size">): FeishuOutboundPlan {
  if (isImageFile(file) && file.size <= FEISHU_IMAGE_MAX_BYTES) return { msgType: "image" };
  if (file.size > FEISHU_FILE_MAX_BYTES) {
    const limitMb = Math.floor(FEISHU_FILE_MAX_BYTES / 1024 / 1024);
    throw new Error(`超过飞书 ${limitMb}MB 上限`);
  }
  return { msgType: "file", fileType: feishuFileTypeFor(file) };
}

/** 图片消息体。 */
export function imageMessageContent(imageKey: string): string {
  return JSON.stringify({ image_key: imageKey });
}

/** 文件消息体。 */
export function fileMessageContent(fileKey: string): string {
  return JSON.stringify({ file_key: fileKey });
}

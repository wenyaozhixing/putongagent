/**
 * 微信 ilink 的**文件/媒体**协议：CDN 上传下载 + AES-128-ECB 加解密 + 消息项拼装。
 *
 * 与 `weixin.ts`（长轮询、发消息）分开的理由：这一层是纯数据变换，能拿假 fetch 单测，
 * 而适配器那层一半是循环与去重逻辑，不好测。协议号与腾讯 `@tencent-weixin/openclaw-weixin`
 * 插件一致（它也没有官方 SDK，字段就是它 HTTP 定义里的字段）。
 *
 * 流程：
 *   出站 —— 读文件 → MD5/大小/随机 AES key → `ilink/bot/getuploadurl` 拿上传地址
 *          → POST 密文到 CDN（响应头 `x-encrypted-param` 就是下载参数）→ 拼成消息项发送
 *   入站 —— 消息项里的 `media.encrypt_query_param` + `media.aes_key` → GET CDN → AES 解密 → 明文
 *
 * 密钥编码有个坑（两边都要认）：`aes_key` 有两种写法——base64(16 字节裸密钥)（图片那种）
 * 和 base64(32 个十六进制字符)（文件/语音/视频）。发送时按参考实现一律发后者。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** CDN 网关。服务端一般会直接返回完整 URL（`full_url` / `upload_full_url`），这里只是兜底拼接用。 */
export const WEIXIN_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";

/** `UploadMediaType`：决定 CDN 那边把它当什么存，也决定收件人看到的是图片/视频还是文件。 */
export const WeixinMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3, VOICE: 4 } as const;

const UPLOAD_MAX_ATTEMPTS = 3;
const CDN_TIMEOUT_MS = 120_000;

/** CDN 引用：出站拼、入站解，两边形状一样。 */
export interface WeixinCdnMedia {
  encrypt_query_param?: string;
  /** base64，见文件头注释的两种编码。 */
  aes_key?: string;
  /** 0=只加密 fileid，1=打包缩略图等（发文件/图片/视频都填 1）。 */
  encrypt_type?: number;
  /** 服务端直接给的完整 URL，有它就不用自己拼。 */
  full_url?: string;
}

export interface WeixinUploadUrlRequest {
  filekey: string;
  media_type: number;
  to_user_id: string;
  /** 明文大小 */
  rawsize: number;
  /** 明文 MD5（十六进制小写） */
  rawfilemd5: string;
  /** 密文大小（AES-128-ECB + PKCS7 补齐后） */
  filesize: number;
  no_need_thumb?: boolean;
  /** 十六进制 AES key */
  aeskey: string;
}

export interface WeixinUploadUrlResponse {
  upload_param?: string;
  thumb_upload_param?: string;
  upload_full_url?: string;
}

/** 上传完成后的产物：拼消息项要用的全部字段。 */
export interface UploadedWeixinMedia {
  filekey: string;
  /** 填进 `media.encrypt_query_param`。 */
  encryptQueryParam: string;
  /** 十六进制 AES key（拼消息项时再 base64）。 */
  aesKey: string;
  rawSize: number;
  /** AES 补齐后的密文大小。 */
  cipherSize: number;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** AES-128-ECB 是定长分组 + PKCS7：密文大小永远比明文大 1~16 字节。 */
export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

export function encryptAesEcb(data: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function decryptAesEcb(data: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** 把 `aes_key` 的两种编码都还原成 16 字节裸密钥。认不出来就报错，不要瞎猜。 */
export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) return Buffer.from(decoded.toString("ascii"), "hex");
  throw new Error(`aes_key 既不是 16 字节裸密钥也不是 32 位十六进制：解码后 ${decoded.length} 字节`);
}

/** 消息项里要填的 base64 密钥：参考实现发的是「十六进制字符串的 base64」，不是裸密钥的 base64。 */
export function aesKeyForMessage(aesKeyHex: string): string {
  return Buffer.from(aesKeyHex).toString("base64");
}

export function buildCdnDownloadUrl(encryptedQueryParam: string, cdnBaseUrl = WEIXIN_CDN_BASE_URL): string {
  return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

export function buildCdnUploadUrl(params: { uploadParam: string; filekey: string; cdnBaseUrl?: string }): string {
  const base = params.cdnBaseUrl ?? WEIXIN_CDN_BASE_URL;
  return `${base}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`;
}

/** 下载并解密一个 CDN 引用。没有 `aes_key` 就不是加密的，直接取明文。 */
export async function downloadWeixinMedia(
  media: WeixinCdnMedia,
  options: { cdnBaseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<Buffer> {
  const url = media.full_url?.trim() || (media.encrypt_query_param ? buildCdnDownloadUrl(media.encrypt_query_param, options.cdnBaseUrl) : "");
  if (!url) throw new Error("这条消息没有给出可下载的 CDN 地址");
  const response = await (options.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(CDN_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`CDN 下载失败（HTTP ${response.status}）`);
  const body = Buffer.from(await response.arrayBuffer());
  if (!body.length) throw new Error("CDN 返回了空文件");
  if (!media.aes_key) return body;
  return decryptAesEcb(body, parseAesKey(media.aes_key));
}

/**
 * 上传一份内存里的文件到微信 CDN，拿回拼消息项要的参数。
 *
 * `getUploadUrl` 由适配器注入（它带着 token 与签名头），这一层只管加解密与 POST，
 * 这样测试不用起 HTTP 服务。
 */
export async function uploadWeixinMedia(params: {
  data: Buffer;
  mediaType: number;
  toUserId: string;
  getUploadUrl: (body: WeixinUploadUrlRequest) => Promise<WeixinUploadUrlResponse>;
  cdnBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<UploadedWeixinMedia> {
  const { data, mediaType, toUserId, getUploadUrl } = params;
  if (!data.length) throw new Error("文件是空的，没法上传");
  const filekey = randomBytes(16).toString("hex");
  const rawfilemd5 = createHash("md5").update(data).digest("hex");
  const cipherSize = aesEcbPaddedSize(data.length);
  const aesKey = randomBytes(16);

  const upload = await getUploadUrl({
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize: data.length,
    rawfilemd5,
    filesize: cipherSize,
    no_need_thumb: true,
    aeskey: aesKey.toString("hex"),
  });
  const uploadFullUrl = upload.upload_full_url?.trim();
  const uploadParam = upload.upload_param?.trim();
  if (!uploadFullUrl && !uploadParam) throw new Error("微信没给上传地址（getuploadurl 返回里既没有 upload_full_url 也没有 upload_param）");

  const url = uploadFullUrl || buildCdnUploadUrl({ uploadParam: uploadParam!, filekey, cdnBaseUrl: params.cdnBaseUrl });
  const ciphertext = encryptAesEcb(data, aesKey);
  const encryptQueryParam = await postCiphertext({ url, ciphertext, fetchImpl: params.fetchImpl });

  return { filekey, encryptQueryParam, aesKey: aesKey.toString("hex"), rawSize: data.length, cipherSize };
}

/** 4xx 是「参数不对」，重试没用；用它把这类错误和 5xx/网络错误区分开。 */
class CdnClientError extends Error {}

/**
 * POST 密文到 CDN。成功标志是响应头 `x-encrypted-param`——是它（不是响应体）给出下载参数。
 * 4xx 直接失败（参数不对，重试没用）；5xx / 网络错误重试两次。
 */
async function postCiphertext(params: { url: string; ciphertext: Buffer; fetchImpl?: typeof fetch }): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await (params.fetchImpl ?? fetch)(params.url, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(params.ciphertext),
        signal: AbortSignal.timeout(CDN_TIMEOUT_MS),
      });
      if (response.status >= 400 && response.status < 500) {
        throw new CdnClientError(`CDN 上传被拒（HTTP ${response.status}：${response.headers.get("x-error-message") ?? "无说明"}）`);
      }
      if (response.status !== 200) throw new Error(`CDN 上传失败（HTTP ${response.status}：${response.headers.get("x-error-message") ?? "无说明"}）`);
      const encryptedParam = response.headers.get("x-encrypted-param");
      if (!encryptedParam) throw new Error("CDN 上传成功但没给 x-encrypted-param 响应头");
      return encryptedParam;
    } catch (error) {
      lastError = error;
      if (error instanceof CdnClientError) break;
      if (attempt < UPLOAD_MAX_ATTEMPTS) await sleep(500 * attempt);
    }
  }
  throw new Error(`CDN 上传失败：${describe(lastError)}`);
}

/** MIME → 上传类型：图片/视频才能在微信里直接预览，其余一律当文件发。 */
export function mediaTypeForMime(mime: string, fileName = ""): number {
  const type = (mime || "").toLowerCase();
  if (type.startsWith("image/")) return WeixinMediaType.IMAGE;
  if (type.startsWith("video/")) return WeixinMediaType.VIDEO;
  if (type) return WeixinMediaType.FILE;
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) return WeixinMediaType.IMAGE;
  if (["mp4", "mov", "webm", "mkv", "avi"].includes(ext)) return WeixinMediaType.VIDEO;
  return WeixinMediaType.FILE;
}

/** 拼消息项：`file_item` / `image_item` / `video_item`，字段按上传类型选。 */
export function mediaMessageItem(uploaded: UploadedWeixinMedia, mediaType: number, fileName: string): Record<string, unknown> {
  const media: WeixinCdnMedia = { encrypt_query_param: uploaded.encryptQueryParam, aes_key: aesKeyForMessage(uploaded.aesKey), encrypt_type: 1 };
  if (mediaType === WeixinMediaType.IMAGE) return { type: 2, image_item: { media, mid_size: uploaded.cipherSize } };
  if (mediaType === WeixinMediaType.VIDEO) return { type: 5, video_item: { media, video_size: uploaded.cipherSize } };
  return { type: 4, file_item: { media, file_name: fileName, len: String(uploaded.rawSize) } };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 微信适配器 —— 接微信「ilink 机器人」通道（`ilinkai.weixin.qq.com`），纯 HTTP 长轮询。
 *
 * 没有官方 Node SDK，协议按腾讯 `@tencent-weixin/openclaw-weixin` 插件的 HTTP 定义实现：
 *
 *   POST /ilink/bot/getupdates        { get_updates_buf }  → { msgs, get_updates_buf }
 *   POST /ilink/bot/sendmessage       { msg, base_info }   → 空体（失败才报错）
 *   GET  /ilink/bot/get_bot_qrcode    ?bot_type=3          → { qrcode, qrcode_img_content }
 *   GET  /ilink/bot/get_qrcode_status ?qrcode=…            → { status, bot_token, ilink_bot_id, … }
 *
 * 与 QQ/飞书不同，这里没有长连，就是"每次问一句有没有新消息"的**长轮询**：出站请求，
 * 同样不需要公网 IP。限制也说清楚——**没有流式、没有按钮、没有群聊**；文件走 CDN（见
 * `weixin-media.ts`）：收文件时下载解密进会话附件，发文件时加密上传再发一条文件消息。
 * 回复必须带上该用户最近一条消息里的 `context_token`，所以只在"收到消息之后"才能回。
 *
 * 动态 import：这个模块只在真正启动一个微信渠道时被加载。
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { allowInbound } from "./policy.js";
import type { ChannelAccount, ChannelAdapter, ChannelAdapterContext, ChannelAdapterHooks, ChannelInbound, ChannelInboundFile, ChannelOutboundFile, ChannelStateStore } from "./types.js";
import { downloadWeixinMedia, mediaMessageItem, mediaTypeForMime, uploadWeixinMedia } from "./weixin-media.js";
import type { WeixinCdnMedia, WeixinUploadUrlRequest, WeixinUploadUrlResponse } from "./weixin-media.js";

/** 默认网关。扫码结果里 `baseurl` 会给一个更准的，写进渠道定义后以它为准。 */
export const WEIXIN_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
/** 协议版本标在每次请求里；变了服务端行为可能不同，所以它在两边各写死一份。 */
const CHANNEL_VERSION = "proto-agent-weixin/1.0";
/** 长轮询的服务端等待时长（客户端超时要比它长一点）。 */
const POLL_TIMEOUT_MS = 35_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** 消息类型：0 无 / 1 用户 / 2 机器人。只要用户的。 */
const MESSAGE_TYPE_USER = 1;
/** 内容项类型：1 文本 / 4 文件。图片(2)/语音(3)/视频(5) 暂不处理，收到时旧行为是不理。 */
const ITEM_TYPE_TEXT = 1;
const ITEM_TYPE_FILE = 4;
/** 会话失效：凭据不能再用了，得重新扫码。 */
const ERRCODE_SESSION_EXPIRED = -14;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 30_000;
/** 去重窗口：协议是 at-least-once，重启或重试都可能把同一条消息再来一遍。 */
const DEDUP_MAX = 500;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 微信只吃纯文本：Markdown 的星号、井号在它那儿就是字面量，剥掉比留着好看。 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```\w*\n?/g, "").replace(/```/g, ""))
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "");
}

interface WeixinMessageItem {
  type?: number;
  text_item?: { text?: string };
  file_item?: { media?: WeixinCdnMedia; file_name?: string; len?: string; md5?: string };
}

interface WeixinMessage {
  seq?: number;
  message_id?: string;
  msg_type?: number;
  from_user_id?: string;
  item_list?: WeixinMessageItem[];
  context_token?: string;
  ref_message?: { title?: string; content?: string };
}

interface GetUpdatesResponse {
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
}

/** 一个微信账号的协议客户端：只管发请求，不管重试与去重（那是适配器的事）。 */
function createClient(account: ChannelAccount) {
  const baseUrl = (account.baseUrl || WEIXIN_DEFAULT_BASE_URL).replace(/\/+$/, "");

  const request = async <T>(endpoint: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> => {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    const response = await fetch(`${baseUrl}/ilink/bot/${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        AuthorizationType: "ilink_bot_token",
        Authorization: `Bearer ${account.appSecret}`,
        // 腾讯要求每次请求带一个随机的 base64 4 字节，算是防重放。
        "X-WECHAT-UIN": randomBytes(4).toString("base64"),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) throw new Error(`微信网关 HTTP ${response.status}`);
    const raw = await response.text();
    if (!raw.trim()) return {} as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new Error(`微信网关返回了非 JSON：${endpoint}`);
    }
  };

  return {
    baseUrl,
    /** 长轮询取消息。超时是正常的（就是"这段时间没有新消息"），不当错误。 */
    async getUpdates(cursor: string, signal: AbortSignal): Promise<GetUpdatesResponse> {
      try {
        return await request<GetUpdatesResponse>("getupdates", { get_updates_buf: cursor, base_info: { channel_version: CHANNEL_VERSION } }, POLL_TIMEOUT_MS + 5_000, signal);
      } catch (error) {
        if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return { msgs: [] };
        throw error;
      }
    },
    async sendText(toUserId: string, text: string, contextToken: string): Promise<void> {
      await sendItems(toUserId, [{ type: ITEM_TYPE_TEXT, text_item: { text } }], contextToken);
    },
    /** 发媒体项（文件/图片/视频）。上传、拼项在 `weixin-media.ts`，这里只管发。 */
    async sendItem(toUserId: string, item: unknown, contextToken: string): Promise<void> {
      await sendItems(toUserId, [item], contextToken);
    },
    /** 上传前先问一次地址与加密参数（服务端会给完整上传 URL 或一段签名参数）。 */
    async getUploadUrl(body: WeixinUploadUrlRequest): Promise<WeixinUploadUrlResponse> {
      return request<WeixinUploadUrlResponse>("getuploadurl", { ...body, base_info: { channel_version: CHANNEL_VERSION } }, REQUEST_TIMEOUT_MS);
    },
  };

  /** 一条出站消息：`item_list` 里的项由调用方拼好。 */
  async function sendItems(toUserId: string, items: unknown[], contextToken: string): Promise<void> {
    await request("sendmessage", {
      msg: {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: `proto-agent-${Date.now()}-${randomBytes(4).toString("hex")}`,
        message_type: 2,
        message_state: 2,
        item_list: items,
        ...(contextToken ? { context_token: contextToken } : {}),
      },
      base_info: { channel_version: CHANNEL_VERSION },
    }, REQUEST_TIMEOUT_MS);
  }
}

/** 从消息里抠出文本；不是文本就是空串。 */
function textOf(message: WeixinMessage): string {
  let text = "";
  for (const item of message.item_list ?? []) if (item.type === ITEM_TYPE_TEXT && item.text_item?.text) text += item.text_item.text;
  const quoted = message.ref_message;
  if (quoted && (quoted.title || quoted.content)) text = `[引用: ${[quoted.title, quoted.content].filter(Boolean).join(" | ")}]\n${text}`;
  return text.trim();
}

/** 装一个微信机器人。 */
export async function createWeixinAdapter(account: ChannelAccount, hooks: ChannelAdapterHooks, context: ChannelAdapterContext): Promise<ChannelAdapter> {
  const client = createClient(account);
  const state: ChannelStateStore = context.state;
  const controller = new AbortController();
  const seen = new Set<string>();
  const contexts = new Map<string, string>();

  const send = async (toUserId: string, text: string): Promise<void> => {
    await client.sendText(toUserId, stripMarkdown(text), contextOf(toUserId));
  };

  /** 回复必须带 `context_token`（微信不让主动发起会话）。没有就报错，不要静默丢消息。 */
  const contextOf = (toUserId: string): string => {
    const token = contexts.get(toUserId) ?? "";
    if (!token) throw new Error("这个用户还没发过消息，微信不允许平台主动发起会话");
    return token;
  };

  /** 发一个文件：加密上传到 CDN，再发一条对应的消息项（图片/视频能直接预览，其余是文件）。 */
  const sendFile = async (toUserId: string, file: ChannelOutboundFile): Promise<void> => {
    const token = contextOf(toUserId);
    const data = await readFile(file.path);
    const mediaType = mediaTypeForMime(file.mime, file.name);
    const uploaded = await uploadWeixinMedia({
      data,
      mediaType,
      toUserId,
      getUploadUrl: (body) => client.getUploadUrl(body),
    });
    await client.sendItem(toUserId, mediaMessageItem(uploaded, mediaType, file.name), token);
  };

  /** 入站文件：只有「怎么拿」在这里决定（CDN + AES 解密），落盘交给 Manager。 */
  const filesOf = (message: WeixinMessage): ChannelInboundFile[] => {
    const files: ChannelInboundFile[] = [];
    for (const [index, item] of (message.item_list ?? []).entries()) {
      if (item.type !== ITEM_TYPE_FILE) continue;
      const media = item.file_item?.media;
      if (!media) continue;
      const size = Number(item.file_item?.len ?? "");
      files.push({
        name: item.file_item?.file_name?.trim() || `微信文件-${index + 1}`,
        ...(Number.isFinite(size) && size > 0 ? { size } : {}),
        load: () => downloadWeixinMedia(media),
      });
    }
    return files;
  };

  const handle = (message: WeixinMessage): void => {
    const peer = message.from_user_id ?? "";
    if (!peer) return;
    if (message.msg_type !== undefined && message.msg_type !== MESSAGE_TYPE_USER) return;

    // 去重：`message_id` 缺失时用 seq 兜底（两者都没有就只好不去重了）。
    const key = message.message_id || (message.seq !== undefined ? `seq_${message.seq}` : "");
    if (key) {
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > DEDUP_MAX) for (const old of [...seen].slice(0, seen.size - DEDUP_MAX)) seen.delete(old);
    }
    if (message.context_token) contexts.set(peer, message.context_token);

    // 微信这条通道只有一对一：私聊走白名单，群聊那套策略在这里用不上。
    if (!allowInbound(account, { scope: "dm", id: peer })) return;

    const text = textOf(message);
    // 文件消息往往没有文字（直接拖一份文档过来），只有文件也要能触发一轮。
    const files = filesOf(message);
    if (!text && !files.length) return;
    const inbound: ChannelInbound = {
      conversationKey: `c2c:${peer}`,
      senderId: peer,
      text,
      sceneLabel: "私聊",
      ...(files.length ? { files } : {}),
      reply: (replyText: string) => send(peer, replyText),
      sendFiles: async (outbound: ChannelOutboundFile[]) => {
        for (const file of outbound) await sendFile(peer, file);
      },
    };
    void hooks.onMessage(inbound);
  };

  /** 长轮询是"一个 while 循环 + 退避"，坏了就重来，不再另起一个循环。 */
  const poll = async (): Promise<void> => {
    let failures = 0;
    let announced = false;
    while (!controller.signal.aborted) {
      try {
        const cursor = (await state.get(account.id, "cursor")) ?? "";
        const response = await client.getUpdates(cursor, controller.signal);
        if (controller.signal.aborted) return;

        if (response.errcode === ERRCODE_SESSION_EXPIRED) {
          hooks.onState("error", "微信登录已失效，请删掉这个渠道后重新扫码绑定");
          return;
        }
        if (response.errcode) throw new Error(`微信网关错误 ${response.errcode}：${response.errmsg ?? ""}`);
        failures = 0;
        if (!announced) { announced = true; hooks.onState("connected"); }

        // 先把游标落盘再处理消息：重放一条消息有去重兜底，丢一条就真丢了。
        if (response.get_updates_buf) await state.set(account.id, "cursor", response.get_updates_buf);
        for (const message of response.msgs ?? []) handle(message);
      } catch (error) {
        if (controller.signal.aborted) return;
        failures += 1;
        hooks.onState(failures >= 3 ? "error" : "connecting", describe(error));
        await sleep(Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS), controller.signal);
      }
    }
  };

  hooks.onState("connecting");
  void poll().catch((error: unknown) => {
    if (!controller.signal.aborted) hooks.onState("error", describe(error));
  });

  return {
    stop: async () => {
      // 只停轮询。**游标保留**：重启后接着上次的地方读，而不是把最近的消息重放一遍。
      // 删除渠道时才清状态（见路由层）。
      controller.abort();
    },
  };
}

/** 可被 abort 的 sleep；被取消就立刻返回（循环条件会收尾）。 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(timer); resolve(); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

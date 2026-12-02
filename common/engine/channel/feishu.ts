/**
 * 飞书 / Lark 适配器 —— 用飞书官方 SDK `@larksuiteoapi/node-sdk` 接飞书开放平台的自建应用。
 *
 * 传输是 WebSocket 长连（SDK 的 WSClient）：**不需要公网 IP、不需要回调地址、不需要校验 token**，
 * 和 QQ 渠道一个性质。用它而不是自己实现协议，是因为鉴权、心跳、重连和事件解密全在 SDK 里。
 *
 * 这个模块只在真正启动一个飞书渠道时被**动态 import**：SDK 缺失或加载失败只会让这个渠道进 `error`，
 * 不会把平台启动路径拖下水。
 *
 * 两个平台差异值得记一笔：
 * - QQ 的准入（白名单/@）是 SDK 中间件干的，飞书没有中间件，所以这里显式调 `allowInbound`；
 * - 群聊要判断"有没有 @ 我"，得先知道机器人自己的 open_id（`/open-apis/bot/v3/info`）。
 *
 * 图片/文件走 SDK 自己的上传下载（`im.image.create` / `im.file.create` / `im.messageResource.get`），
 * 消息体解析与上限判定在 `feishu-media.ts`。
 */
import { createReadStream } from "node:fs";
import { allowInbound } from "./policy.js";
import { fileMessageContent, imageExtensionForMime, imageMessageContent, inboundMediaOf, outboundPlanFor, sniffImageMime } from "./feishu-media.js";
import type { FeishuInboundMedia } from "./feishu-media.js";
import type { ChannelAccount, ChannelAdapter, ChannelAdapterContext, ChannelAdapterHooks, ChannelInboundFile, ChannelOutboundFile } from "./types.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 启动时验凭据的等待上限：超时就当验不过（网络问题也会体现在这个提示里）。 */
const IDENTITY_TIMEOUT_MS = 8_000;

/** 品牌名 → SDK 域名。缺省飞书（国内版）；`lark` 是国际版；其他当自建域名透传。 */
function resolveDomain(lark: typeof import("@larksuiteoapi/node-sdk"), brand: string | undefined): number | string {
  if (brand === "lark") return lark.Domain.Lark;
  if (!brand || brand === "feishu") return lark.Domain.Feishu;
  return brand.replace(/\/+$/, "");
}

/** 飞书事件里的消息体（只声明我们用得到的字段）。 */
interface FeishuMessage {
  chat_id?: string;
  chat_type?: string;
  message_id?: string;
  message_type?: string;
  content?: string;
  mentions?: Array<{ key?: string; id?: { open_id?: string } }>;
}

/** 抹平后的一条消息：媒体要等适配器拿到 client 才能下，所以这里只给"是什么"。 */
interface ParsedMessage {
  chatId: string;
  senderId: string;
  isGroup: boolean;
  allowed: boolean;
  text: string;
  messageId: string;
  messageType: string;
  content: string;
}

interface FeishuEvent {
  event?: {
    message?: FeishuMessage;
    sender?: { sender_id?: { open_id?: string } };
  };
  message?: FeishuMessage;
  sender?: { sender_id?: { open_id?: string } };
}

/** 把 SDK 事件抹平成渠道消息能用的形状；解析不出来就返回 null（这条消息不处理，不是错误）。 */
function parse(account: ChannelAccount, data: unknown, botOpenId: string): ParsedMessage | null {
  const raw = data as FeishuEvent;
  const event = raw?.event ?? raw;
  const message = event?.message;
  if (!message) return null;

  const chatId = message.chat_id ?? "";
  const senderId = event?.sender?.sender_id?.open_id ?? "";
  if (!chatId || !senderId) return null;

  // 私聊/群聊：优先用官方 chat_type（p2p/group），拿不到再按 chat_id 前缀猜（群是 oc_ 开头）。
  const isGroup = message.chat_type ? message.chat_type !== "p2p" : chatId.startsWith("oc_");
  const mentions = message.mentions ?? [];
  // 拿不到机器人身份时，「@ 了我」无从判断：开着「必须 @ 我」就按**没 @** 处理（不发一轮完整回合），
  // 否则群里每条消息都会触发 Agent——而界面只有一个绿色「已连接」，用户查不到原因。
  // 降级本身通过 `onWarning` 持续显示，身份解析成功后自动恢复（见 createFeishuAdapter 的重试）。
  const mentionedBot = botOpenId
    ? mentions.some((mention) => mention.id?.open_id === botOpenId)
    : account.requireMentionInGroup
      ? false
      : undefined;

  const allowed = allowInbound(account, { scope: isGroup ? "group" : "dm", id: isGroup ? chatId : senderId, ...(mentionedBot === undefined ? {} : { mentionedBot }) });

  const messageType = message.message_type ?? "";
  let text = "";
  if (messageType === "text") {
    try {
      text = String((JSON.parse(message.content ?? "{}") as { text?: unknown }).text ?? "");
    } catch {
      text = message.content ?? "";
    }
    // 去掉 @机器人 留下的占位符（形如 `@_user_1`），否则它会混进给 Agent 的 prompt 里。
    for (const mention of mentions) if (mention.key) text = text.split(mention.key).join("");
    text = text.trim();
  }

  return {
    chatId,
    senderId,
    isGroup,
    allowed,
    text,
    messageId: message.message_id ?? "",
    messageType,
    content: message.content ?? "",
  };
}

/** 装一个飞书应用。 */
export async function createFeishuAdapter(account: ChannelAccount, hooks: ChannelAdapterHooks, _context: ChannelAdapterContext): Promise<ChannelAdapter> {
  const lark = await import("@larksuiteoapi/node-sdk");

  const domain = resolveDomain(lark, account.baseUrl);
  const client = new lark.Client({ appId: account.appId, appSecret: account.appSecret, domain, disableTokenCache: false });
  const dispatcher = new lark.EventDispatcher({ encryptKey: "", verificationToken: "" });

  // 机器人自己的 open_id：只有它才能把"@了谁"翻译成"@了我"。解析失败只让 @ 判定降级，不影响收发。
  let botOpenId = "";
  let identityTimer: ReturnType<typeof setInterval> | undefined;
  const resolveBotIdentity = async (): Promise<void> => {
    const response = await client.request<{ bot?: { open_id?: string } }>({ method: "GET", url: "/open-apis/bot/v3/info" });
    const openId = response?.bot?.open_id;
    if (!openId) return;
    botOpenId = openId;
    // 身份拿到了：@ 判定恢复，降级提示要一起撤掉。
    if (identityTimer) { clearInterval(identityTimer); identityTimer = undefined; }
    hooks.onWarning?.(undefined);
  };

  const send = async (chatId: string, text: string): Promise<void> => {
    const params = { params: { receive_id_type: "chat_id" as const } };
    // post + md 能渲染 Markdown；应用没开对应能力时退回纯文本，宁可少渲染也不要发不出去。
    const post = JSON.stringify({ zh_cn: { content: [[{ tag: "md", text }]] } });
    try {
      await client.im.message.create({ ...params, data: { receive_id: chatId, msg_type: "post", content: post } });
    } catch {
      await client.im.message.create({ ...params, data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) } });
    }
  };

  /** 下载一条消息里的资源。SDK 只给流，这里收成 Buffer——体积上限由 Manager 守。 */
  const fetchResource = async (messageId: string, fileKey: string, kind: FeishuInboundMedia["kind"]): Promise<Buffer> => {
    try {
      const response = await client.im.messageResource.get({ params: { type: kind }, path: { message_id: messageId, file_key: fileKey } });
      const chunks: Buffer[] = [];
      for await (const chunk of response.getReadableStream()) chunks.push(Buffer.from(chunk as Buffer));
      return Buffer.concat(chunks);
    } catch (error) {
      // 最常见的两个原因：应用没开「获取消息中的资源文件」权限，或消息太旧资源已过期。
      throw new Error(`飞书取不回这个文件（可能是应用没开图片/文件权限，或消息已过期）：${describe(error)}`);
    }
  };

  /**
   * 入站的图片/文件：这里只管「怎么拿」与「叫什么」，落盘交给 Manager。
   *
   * 图片消息不带格式，只有拿到字节才能确认，所以 `load()` 里按魔数回填 `mime` / 后缀——
   * Manager 是**先下载再取名**的，回填能被用上。
   */
  const fileOf = (messageId: string, media: FeishuInboundMedia): ChannelInboundFile => {
    const file: ChannelInboundFile = {
      name: media.name,
      ...(media.mime ? { mime: media.mime } : {}),
      load: async () => {
        const data = await fetchResource(messageId, media.fileKey, media.kind);
        if (media.kind === "image") {
          const mime = sniffImageMime(data);
          if (mime) {
            file.mime = mime;
            const current = file.name ?? media.name;
            if (!current.includes(".")) file.name = `${current}${imageExtensionForMime(mime)}`;
          }
        }
        return data;
      },
    };
    return file;
  };

  /** 发一个文件：图片先上传拿 image_key，其余上传拿 file_key，再发对应消息类型。 */
  const sendFile = async (chatId: string, file: ChannelOutboundFile): Promise<void> => {
    const plan = outboundPlanFor(file);
    const params = { params: { receive_id_type: "chat_id" as const } };
    if (plan.msgType === "image") {
      const uploaded = await client.im.image.create({ data: { image_type: "message", image: createReadStream(file.path) } });
      const imageKey = uploaded?.image_key;
      if (!imageKey) throw new Error("飞书没返回 image_key");
      await client.im.message.create({ ...params, data: { receive_id: chatId, msg_type: "image", content: imageMessageContent(imageKey) } });
      return;
    }
    const uploaded = await client.im.file.create({ data: { file_type: plan.fileType, file_name: file.name, file: createReadStream(file.path) } });
    const fileKey = uploaded?.file_key;
    if (!fileKey) throw new Error("飞书没返回 file_key");
    await client.im.message.create({ ...params, data: { receive_id: chatId, msg_type: "file", content: fileMessageContent(fileKey) } });
  };

  dispatcher.register({
    "im.message.receive_v1": (data: unknown) => {
      const parsed = parse(account, data, botOpenId);
      if (!parsed || !parsed.allowed) return;
      const media = inboundMediaOf(parsed.messageType, parsed.content);
      if (media && !parsed.messageId) {
        // 没有 message_id 就调不了资源下载接口：说清楚，不要静默吞掉（用户会以为发成功了）。
        void send(parsed.chatId, "（这条文件/图片没取到：消息里缺 id）").catch(() => undefined);
        return;
      }
      if (!media) {
        // 语音、表情包、合并转发这些还没做：如实告知，不要假装收到了。
        if (parsed.messageType !== "text") {
          void send(parsed.chatId, "（这条消息我看不了：飞书这边我目前能读文字、图片和文件）").catch(() => undefined);
          return;
        }
        if (!parsed.text) return;
      }
      const files = media && parsed.messageId ? [fileOf(parsed.messageId, media)] : [];
      void hooks.onMessage({
        conversationKey: parsed.isGroup ? `group:${parsed.chatId}` : `c2c:${parsed.senderId}`,
        senderId: parsed.senderId,
        text: parsed.text,
        sceneLabel: parsed.isGroup ? "群聊" : "私聊",
        ...(files.length ? { files } : {}),
        reply: (text: string) => send(parsed.chatId, text),
        sendFiles: async (outbound: ChannelOutboundFile[]) => {
          for (const file of outbound) await sendFile(parsed.chatId, file);
        },
      });
    },
  });

  hooks.onState("connecting");
  // 先用一次真实的 API 调用把凭据验一遍。WS 长连失败只会安静地重连，不验一次的话用户只能看到
  // 一个永远停在"连接中"的渠道；验一次就能当场给出"App ID / Secret 不对"这种可行动的原因。
  // 不过也照样往下连：网络毛刺会自己好（连上后 onReady 会把状态掰回 connected）。
  try {
    await Promise.race([
      resolveBotIdentity(),
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("请求超时")), IDENTITY_TIMEOUT_MS)),
    ]);
  } catch (error) {
    const reason = `读不到机器人信息，请核对 App ID / App Secret（也可能是连不上飞书）：${describe(error)}`;
    hooks.onState("error", reason);
    // 只是「这一秒连不上」很常见（网络毛刺、飞书抖动）。每 60 秒重试一次，成功后自动恢复 @ 判定，
    // 不让一次超时把群聊永久锁死；降级事实用 warning 挂在状态上，连上了也看得见。
    if (account.requireMentionInGroup) {
      hooks.onWarning?.("拿不到机器人身份，「必须 @ 我」暂时判不了——开着的群里消息不会触发回合（每 60 秒重试一次）");
      identityTimer = setInterval(() => { void resolveBotIdentity().catch(() => undefined); }, 60_000);
      identityTimer.unref?.();
    }
  }

  const wsClient = new lark.WSClient({
    appId: account.appId,
    appSecret: account.appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.warn,
    onReady: () => hooks.onState("connected"),
    onError: (error: Error) => hooks.onState("error", describe(error)),
  });

  const stopRetry = (): void => { if (identityTimer) { clearInterval(identityTimer); identityTimer = undefined; } };
  try {
    await wsClient.start({ eventDispatcher: dispatcher });
  } catch (error) {
    wsClient.close({ force: true });
    throw error;
  }

  return {
    stop: async () => {
      stopRetry();
      wsClient.close({ force: true });
    },
  };
}

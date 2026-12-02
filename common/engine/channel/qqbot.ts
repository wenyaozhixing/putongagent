/**
 * QQ 机器人适配器 —— 用腾讯官方协议层 SDK `@tencent-connect/qqbot-nodejs` 接 QQ 开放平台。
 *
 * 为什么用它而不是自己实现协议：鉴权/心跳/RESUME/重连状态机/大文件分块上传/SILK 语音/流式消息
 * 全在 SDK 里，且它是**独立的**（唯一传递依赖是 `ws`，与 OpenClaw 无关）。平台这边只需要写
 * "QQ 事件 → ChannelInbound"和"回复发回 QQ"这两件事。
 *
 * 传输是 WebSocket 出站长连 → **不需要公网 IP、不需要回调地址**。
 *
 * 这个模块只在真正启动一个 QQ 渠道时被**动态 import**：SDK 缺失或加载失败只会让这个渠道进
 * `error` 状态，不会把平台启动路径拖下水。
 */
import type { QQBot, QQBotInboundMessage, ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import { ApiError } from "@tencent-connect/qqbot-nodejs";
import type { ChannelAccount, ChannelAdapter, ChannelAdapterHooks, ChannelInbound, ChannelInboundFile, ChannelOutboundFile, ChannelScopePolicy } from "./types.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toSdkPolicy(policy: ChannelScopePolicy): { mode: ChannelScopePolicy["mode"]; allow: string[] } {
  return { mode: policy.mode, allow: policy.allow };
}

/**
 * 发一条文本。被动回复（带 `msgId`）有关联入站消息的时效窗口，Agent 跑久了会过期；
 * 这时退化成主动消息再发一次，而不是把用户的回答吞掉。
 *
 * 只在**服务端明确回了一个业务错误**时退化（`ApiError.bizCode`），网络类错误不重试——
 * 否则一次超时就会变成两条一模一样的消息。
 */
async function sendText(bot: QQBot, target: ReplyTarget, text: string): Promise<void> {
  try {
    await bot.sendText(target, text);
  } catch (error) {
    if (!(error instanceof ApiError) || target.msgId === undefined) throw error;
    console.warn(`[channel] 被动回复失败（${error.bizCode ?? error.httpStatus}），改用主动消息：${text.slice(0, 40)}`);
    await bot.sendText({ scope: target.scope, targetId: target.targetId }, text);
  }
}

/** 入站附件：SDK 已经抹平成 url + content_type，这里只挑出能下载的那些。 */
function filesOf(msg: QQBotInboundMessage): ChannelInboundFile[] | undefined {
  const files = (msg.attachments ?? [])
    .filter((attachment) => Boolean(attachment.url))
    .map((attachment) => ({
      url: attachment.url,
      ...(attachment.filename ? { name: attachment.filename } : {}),
      ...(attachment.content_type ? { mime: attachment.content_type } : {}),
      ...(attachment.size ? { size: attachment.size } : {}),
    }));
  return files.length ? files : undefined;
}

/**
 * 发一个文件。图片/视频用自己的消息类型才能在 QQ 里直接预览，其余走通用文件。
 * 与文本同一个退化策略：被动回复窗口过了就用主动消息再发一次。
 */
async function sendFile(bot: QQBot, target: ReplyTarget, file: ChannelOutboundFile): Promise<void> {
  const send = (to: ReplyTarget) => file.mime.startsWith("image/")
    ? bot.sendImage(to, { localPath: file.path })
    : file.mime.startsWith("video/")
      ? bot.sendVideo(to, { localPath: file.path })
      : bot.sendFile(to, { localPath: file.path }, { fileName: file.name });
  try {
    await send(target);
  } catch (error) {
    if (!(error instanceof ApiError) || target.msgId === undefined) throw error;
    console.warn(`[channel] 被动发送文件失败（${error.bizCode ?? error.httpStatus}），改用主动消息：${file.name}`);
    await send({ scope: target.scope, targetId: target.targetId });
  }
}

/** 把 SDK 的入站消息抹平成渠道消息。 */
function toInbound(bot: QQBot, msg: QQBotInboundMessage): ChannelInbound {
  const target = msg.replyTarget;
  const isGroup = target.scope === "group";
  const files = filesOf(msg);
  return {
    conversationKey: isGroup ? `group:${target.targetId}` : `c2c:${msg.senderId}`,
    senderId: msg.senderId,
    ...(msg.senderName ? { senderName: msg.senderName } : {}),
    text: msg.content,
    sceneLabel: isGroup ? "群聊" : "私聊",
    ...(files ? { files } : {}),
    reply: (text: string) => sendText(bot, target, text),
    sendFiles: async (outbound: ChannelOutboundFile[]) => {
      for (const file of outbound) await sendFile(bot, target, file);
    },
  };
}

/** 装一个 QQ 机器人。 */
export async function createQqBotAdapter(account: ChannelAccount, hooks: ChannelAdapterHooks): Promise<ChannelAdapter> {
  const sdk = await import("@tencent-connect/qqbot-nodejs");
  const { QQBot, accessPolicy, mentionGate, rateLimiter, typingIndicator } = sdk;

  const bot = new QQBot({
    appId: account.appId,
    appSecret: account.appSecret,
    accountId: account.id,
    // 没有经过审核的机器人没有 markdown 权限，开着会被服务端拒（40034090）。
    markdownSupport: false,
    logger: {
      info: (msg: string) => console.log(`[channel:${account.id}] ${msg}`),
      error: (msg: string) => console.warn(`[channel:${account.id}] ${msg}`),
    },
  });

  // 准入：白名单在 SDK 里就已经拦掉，消息不会进到 Manager（更不会触达 Agent）。
  bot.use(accessPolicy({ c2c: toSdkPolicy(account.dm), group: toSdkPolicy(account.group) }));
  // 群聊默认必须 @ 机器人；@了别人的消息直接丢。私聊引用回复机器人时视同被点名。
  bot.use(mentionGate({
    requireMentionInGroup: account.requireMentionInGroup,
    ignoreOtherMentions: true,
    isImplicitMention: (ctx) => ctx.message.kind === "group" && Boolean(ctx.message.refMsgIdx),
  }));
  if (account.rateLimitPerMinute > 0) {
    bot.use(rateLimiter({
      perSender: { max: account.rateLimitPerMinute, windowMs: 60_000 },
      onLimit: (ctx) => { void bot.sendText(ctx.replyTarget, "⏳ 慢一点，我还在处理上一条~").catch(() => undefined); },
    }));
  }
  // Agent 一轮可能跑几分钟，keepAlive 让"正在输入中"一直亮着。
  bot.use(typingIndicator({ keepAlive: true }));

  bot.on("ready", () => hooks.onState("connected"));
  bot.on("error", (error: unknown) => hooks.onState("error", describe(error)));
  bot.on("message", (_ctx, msg) => hooks.onMessage(toInbound(bot, msg)));

  const controller = new AbortController();
  hooks.onState("connecting");
  // `start()` 会一直阻塞到 abort；这里不能 await，否则工厂函数永远不返回。
  void bot.start(controller.signal).catch((error: unknown) => {
    if (controller.signal.aborted) return;
    hooks.onState("error", describe(error));
  });

  return {
    stop: async () => {
      controller.abort();
      bot.stop();
    },
  };
}

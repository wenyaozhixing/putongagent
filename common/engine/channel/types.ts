/**
 * 渠道（Channel）——把外部 IM 平台接到平台上，让 Agent 从 QQ/微信这类地方被使用。
 *
 * 与 Scheduler 的分工完全一致：**渠道只负责"消息从哪来、回哪去"，SessionService 负责"怎么跑"**。
 * 适配器（adapter）把各平台的差异抹平成 {@link ChannelInbound}，Manager 负责会话映射与串行。
 */

/**
 * 渠道种类。加一种：进这个联合类型 → 写一个适配器（照 `feishu.ts` 的样子）→ Manager 按 kind 分发。
 * 会话逻辑不用动——适配器只解决"消息从哪来、回哪去"，怎么跑始终是 SessionService 的事。
 */
export type ChannelKind = "qqbot" | "feishu" | "weixin";

/**
 * 一个作用域（私聊 / 群聊）的准入策略。
 *
 * **默认必须收口**：IM 入口等于"陌生人可以让你的 Agent 在你机器上跑命令"。`allow` 里的每一项
 * 是平台侧的 openid（私聊=用户 openid，群聊=群 openid），`*` 表示不限。
 */
export interface ChannelScopePolicy {
  mode: "open" | "allowlist" | "disabled";
  allow: string[];
}

/**
 * 渠道会话轮换策略。
 *
 * 渠道会话原先只增不轮换：映射一旦建立就永久复用同一个 Session，聊到几万条之后每一轮都要背全量历史，
 * 模型慢、贵，且迟早撞上下文上限。这里把"什么时候换"变成可配置策略，`enabled=false` 时完全退回旧行为。
 */
export interface ChannelRotationPolicy {
  /** 总开关。关掉就与旧版行为一致（永久复用，映射有条目就不换）。 */
  enabled: boolean;
  /** 距最后一条消息超过多少小时就换新会话。0 = 不按空闲时间换。 */
  idleHours: number;
  /** 消息条数超过多少就换。0 = 不按条数换。 */
  maxMessages: number;
  /** 估算 token 超过多少就换。0 = 不按体积换。 */
  maxTokens: number;
  /** 意图判定：`rule` 只用规则；`rule+ai` 规则没把握时让模型兜底（默认，多一次小调用）。 */
  intentJudge: "rule" | "rule+ai";
  /** 换会话后是否自动归档上一段。 */
  archivePrevious: boolean;
}

/** 一次轮换的原因。`config-drift` 不换会话（只原地改 runtime/model），所以它只出现在日志里。 */
export type ChannelRotationReason = "explicit" | "idle" | "size" | "config-drift";

/**
 * 一段渠道会话的记录。
 *
 * 旧格式只有 sessionId（裸字符串），新格式是对象；读盘时两种都要认（旧解码器只认字符串，
 * 直接写对象再回滚会静默清空全部映射）。
 */
export interface ChannelConversationRecord {
  /** 当前在用的平台 sessionId。 */
  sessionId: string;
  /** 第几段（从 1 开始）。给用户看的 #N 用它。 */
  generation: number;
  /** 之前用过的 sessionId（新的在前），用于"继续上一个"回退。 */
  previous: string[];
  createdAt: string;
  /** 上一次轮换的时间与原因。 */
  rotatedAt?: string;
  rotationReason?: ChannelRotationReason;
  /** 交班写入状态：`pending`=已建会话但交班还没写；`done`=已写（或不需要写）。 */
  handoff?: "pending" | "done";
}

/** 一个渠道账号（一个 QQ 机器人 = 一个账号）。 */
export interface ChannelAccount {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  appId: string;
  /** 落盘时会经过平台凭据保护器封存（Windows=DPAPI；POSIX 现状无保护器，与模型连接一致）。 */
  appSecret: string;
  /** 收到消息后交给哪个 Agent 处理。 */
  agent: string;
  dm: ChannelScopePolicy;
  group: ChannelScopePolicy;
  /**
   * 渠道自己的入口地址覆盖。飞书是品牌域名（`feishu` / `lark`），微信是 ilink 网关地址。
   * 缺省表示用适配器内置的默认值。
   */
  baseUrl?: string;
  /** 群聊里是否必须 @ 机器人才响应。默认 true。 */
  requireMentionInGroup: boolean;
  /** 每个发送者每分钟最多几条消息；超出的被丢弃并回一句提示。 */
  rateLimitPerMinute: number;
  /** 会话轮换策略。缺省见 `DEFAULT_ROTATION`（开启、空闲 24h、80 条、60k tokens）。 */
  rotation?: ChannelRotationPolicy;
  createdAt: string;
}

/** 连接状态。`error` 是"起不来/掉线了"，具体原因在 `lastError`。 */
export type ChannelConnState = "stopped" | "connecting" | "connected" | "error";

/** 运行期状态。**只活在内存里**：连接状态没有跨重启的意义，计数也从本次启动算起。 */
export interface ChannelStatus {
  state: ChannelConnState;
  lastError?: string;
  connectedAt?: string;
  lastMessageAt?: string;
  messagesIn?: number;
  messagesOut?: number;
  /** 该账号名下已建立的会话数（会话映射的条目数）。 */
  conversations?: number;
  /** 本次启动以来换过几次会话（只活在内存里）。 */
  rotations?: number;
  /**
   * 连着但降级了（不是错误，不能用 `lastError` 表达）：例如拿不到机器人身份，
   * 群里「必须 @ 我」判不了。它**不随 connected 清掉**，只在适配器说降级解除时消失。
   */
  warning?: string;
}

/** 定义 + 状态的合并视图（API/UI 用）。 */
export interface Channel extends ChannelAccount {
  status: ChannelStatus;
}

/**
 * 一条入站文件。适配器只给出「去哪拿」，落盘由 Manager 做——只有它知道会话目录。
 *
 * QQ 的文件消息往往**没有文字**（用户直接拖一份文档过来），所以文件不是文本的附属品：
 * 只有文件也要能触发一轮。
 */
export interface ChannelInboundFile {
  /** 可下载地址。QQ 是带签名的 CDN 链接，不需要额外鉴权。给不出地址的渠道可以不填（改用 `load`）。 */
  url?: string;
  name?: string;
  mime?: string;
  size?: number;
  /**
   * 自己拿字节。微信的文件是 CDN 引用 + AES 密钥，不是一个能直接 GET 的链接，
   * 解密只有适配器知道（密钥在消息项里），所以由它给出这一段。给了就不用 `url`。
   */
  load?: () => Promise<Buffer>;
}

/** 一条要发回渠道的文件：已经落在会话附件目录里了。 */
export interface ChannelOutboundFile {
  path: string;
  name: string;
  mime: string;
  size: number;
}

/** 适配器抹平后交给 Manager 的一条入站消息。 */
export interface ChannelInbound {
  /** 会话键：私聊 `c2c:<openid>`，群聊 `group:<groupOpenid>`。同一键 = 同一个平台会话。 */
  conversationKey: string;
  senderId: string;
  senderName?: string;
  text: string;
  /** 人类可读的场景，用于日志与入站提示（如「私聊」「群聊」）。 */
  sceneLabel: string;
  /** 把文本发回这个会话。适配器自己知道该用被动回复还是主动消息。 */
  reply: (text: string) => Promise<void>;
  /** 入站文件。缺省表示这个渠道没有文件能力。 */
  files?: ChannelInboundFile[];
  /** 把文件发回这个会话。不实现 = 这个渠道还发不了文件（Manager 会如实告知用户）。 */
  sendFiles?: (files: ChannelOutboundFile[]) => Promise<void>;
}

export interface ChannelAdapterHooks {
  onMessage: (message: ChannelInbound) => void | Promise<void>;
  onState: (state: ChannelConnState, error?: string) => void;
  /**
   * 「连上了，但某些判定降级了」——例如飞书拿不到机器人身份时「必须 @ 我」无法判断。
   *
   * 以前这种事实只能写成 `onState("error")`，紧接着 `onReady` 把状态改成 connected，
   * `#setState` 又把 `lastError` 删掉，界面上只剩绿色「已连接」，用户没有任何线索去查权限
   * （2026-11-07 review P2）。传 `undefined` 表示降级解除。
   */
  onWarning?: (warning?: string) => void;
}

/** 一个已启动的适配器实例。 */
export interface ChannelAdapter {
  stop(): Promise<void>;
}

/** 适配器可以放自己运行期状态的地方（如微信长轮询游标），按账号分片。 */
export interface ChannelStateStore {
  get(accountId: string, key: string): Promise<string | undefined>;
  set(accountId: string, key: string, value: string): Promise<void>;
  /** 不给 key 就是清掉这个账号的全部状态。 */
  clear(accountId: string, key?: string): Promise<void>;
}

/** 工厂拿到的运行环境：账号、钩子，以及一个放自己状态的地方。 */
export interface ChannelAdapterContext {
  state: ChannelStateStore;
}

/** 适配器工厂。测试注入假实现；运行期按 kind 动态加载对应适配器（加载失败只影响这个渠道）。 */
export type ChannelAdapterFactory = (
  account: ChannelAccount,
  hooks: ChannelAdapterHooks,
  context: ChannelAdapterContext,
) => Promise<ChannelAdapter>;

/**
 * 扫码绑定的结果凭据。各渠道字段含义不同（QQ：AppID + AppSecret；微信：bot_id + token），
 * 但形状一样，所以上层创建渠道时不必分渠道写两套。
 */
export interface QrCredentials {
  appId: string;
  appSecret: string;
  /** 扫码人自己的平台侧 id。建渠道时写进私聊白名单——扫码是拿到它的唯一时机。 */
  userOpenid?: string;
  /** 渠道网关地址（微信扫码结果里会给一个），建渠道时带上。 */
  baseUrl?: string;
}

export type QrState = "pending" | "ready" | "failed";

/** 给 UI 的扫码视图。**`appSecret` 不在其中**：密钥只在服务端内存里流转。 */
export interface QrSessionView {
  id: string;
  state: QrState;
  /** 二维码内容（一个 URL）。`state !== "pending"` 时不再给。 */
  url?: string;
  appId?: string;
  userOpenid?: string;
  error?: string;
}

/** 扫码绑定服务。QQ 走腾讯三步协议，微信走 ilink 二维码接口；对上层是同一个形状。 */
export interface QrBindService {
  /** `kind` 只有登记处（多实现分发）会看，单实现自己忽略。 */
  start(kind?: ChannelKind): Promise<QrSessionView>;
  view(id: string): QrSessionView | undefined;
  /** 扫码成功后的凭据（含密钥）。只给服务端自己用，不要放进任何 API 响应。 */
  credentials(id: string): QrCredentials | undefined;
  cancel(id: string): void;
}

/** 定义存储（`runtime/channels.json`）。 */
export interface ChannelStore {
  list(): Promise<ChannelAccount[]>;
  get(id: string): Promise<ChannelAccount | null>;
  create(account: ChannelAccount): Promise<void>;
  update(account: ChannelAccount): Promise<void>;
  remove(id: string): Promise<void>;
}

/** 会话映射存储（`runtime/channel-sessions.json`）：账号 + 会话键 → 平台 sessionId。 */
export interface ChannelSessionStore {
  get(accountId: string, conversationKey: string): Promise<string | undefined>;
  set(accountId: string, conversationKey: string, sessionId: string): Promise<void>;
  /** 不给 conversationKey 就是清掉这个账号的全部映射。 */
  clear(accountId: string, conversationKey?: string): Promise<void>;
  /** 该账号名下全部映射（会话键 → sessionId）。 */
  entries(accountId: string): Promise<Record<string, string>>;
}

/**
 * 能读写完整记录的会话映射存储。
 *
 * 管理器按能力探测：实现了它的存储可以记"这是第几段、上一段是谁"，只实现了 {@link ChannelSessionStore}
 * 的存储（测试替身、外部实现）仍然可用，只是没有轮换记录。
 */
export interface ChannelSessionRecordStore extends ChannelSessionStore {
  getRecord(accountId: string, conversationKey: string): Promise<ChannelConversationRecord | undefined>;
  /** 整条记录覆盖写。实现必须串行化——`channel-sessions.json` 是整文件读改写。 */
  setRecord(accountId: string, conversationKey: string, record: ChannelConversationRecord): Promise<void>;
  /** 该账号名下全部记录。 */
  records(accountId: string): Promise<Record<string, ChannelConversationRecord>>;
}

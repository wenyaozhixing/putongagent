import type { Agent } from "../agent/types.js";
import type { AgentRepository } from "../agent/repository.js";
import type { RuntimeRegistry } from "../runtime/index.js";
import type { RuntimeProfile } from "../runtime/profile.js";
import type { SessionService } from "../session/service.js";
import { SESSION_TITLE_MAX } from "../session/service.js";
import type { Session, SessionAttachment, SessionMessage } from "../session/types.js";
import { attachmentPath, storeAttachmentBytes } from "../session/attachments.js";
import { renderMessageText } from "../session/context.js";
import { ConflictError, NotFoundError } from "../errors.js";
import { canResume, estimateTokens, handoffText, idleExceeded, intentCandidates, rotationPolicy, rotateNotice, ruleIntent, sizeExceeded, themeOf, type SessionFacts, type SessionIntent } from "./rotation.js";
import type {
  Channel,
  ChannelAccount,
  ChannelAdapter,
  ChannelAdapterFactory,
  ChannelConnState,
  ChannelConversationRecord,
  ChannelInbound,
  ChannelInboundFile,
  ChannelOutboundFile,
  ChannelRotationPolicy,
  ChannelSessionRecordStore,
  ChannelSessionStore,
  ChannelStateStore,
  ChannelStatus,
  ChannelStore,
} from "./types.js";

export interface ChannelManagerOptions {
  store: ChannelStore;
  sessionStore: ChannelSessionStore;
  sessions: SessionService;
  agents: AgentRepository;
  runtimes: RuntimeRegistry;
  runtimeProfile: RuntimeProfile;
  /** 适配器工厂。缺省按 kind 动态加载对应适配器（加载失败只影响该渠道，不影响平台）。 */
  createAdapter?: ChannelAdapterFactory;
  /** 适配器放自己运行期状态的地方（微信长轮询游标）。缺省只在内存里（重启即忘，但不会崩）。 */
  stateStore?: ChannelStateStore;
  /**
   * 把一条入站文件落到会话附件目录。缺省只写文件；server 层注入带文本抽取的版本
   * （抽取要调外部转换器，engine 不碰）。
   */
  storeInboundFile?: (session: Session, file: { name: string; data: Buffer }) => Promise<SessionAttachment>;
  /**
   * 把聊天里的一句回复交给工作流 Gate 判定（「批准」/「拒绝」）。返回 true 表示"这句话被 Gate 消费了，
   * 不要再当成普通提问"。由 server 层注入——engine 不认识工作流运行注册表。
   */
  decideGate?: (sessionId: string, text: string) => Promise<boolean>;
}

/** 连接相关字段的指纹：变了才需要重启这个账号的适配器。 */
function fingerprint(account: ChannelAccount): string {
  return JSON.stringify([
    account.enabled ? "1" : "0",
    account.appId,
    account.appSecret,
    account.agent,
    account.dm,
    account.group,
    account.requireMentionInGroup,
    account.rateLimitPerMinute,
  ]);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 渠道文件的体积上限。与网页上传同一口径（50MB）：它守的是失控的下载，不是业务上限。 */
const MAX_CHANNEL_FILE_BYTES = 50 * 1024 * 1024;
/** 下载超时：CDN 链接一般几十秒就能拉完，卡住不该无限等（链接过期也会体现在这里）。 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** MIME → 扩展名：QQ 常常只给 content_type 不给文件名（链接路径只是一个 `/download`）。 */
const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "text/plain": ".txt",
};

/** 拉一份入站文件到内存。有体积上限也有超时，失败一律抛给调用方。 */
async function downloadFile(file: ChannelInboundFile): Promise<Buffer> {
  const limitMb = Math.floor(MAX_CHANNEL_FILE_BYTES / 1024 / 1024);
  if (file.size !== undefined && file.size > MAX_CHANNEL_FILE_BYTES) throw new Error(`超过 ${limitMb}MB 上限`);
  // 适配器自己会拿（如微信的 CDN + AES 解密）就用它，否则拉链接。
  const data = file.load ? await file.load() : await fetchFile(file);
  if (!data.length) throw new Error("文件是空的");
  if (data.length > MAX_CHANNEL_FILE_BYTES) throw new Error(`超过 ${limitMb}MB 上限`);
  return data;
}

async function fetchFile(file: ChannelInboundFile): Promise<Buffer> {
  if (!file.url) throw new Error("这个渠道没给下载地址");
  const response = await fetch(file.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`);
  return Buffer.from(await response.arrayBuffer());
}

/** 文件名：优先适配器给的，其次链接末段（QQ 的末段恒为 `download`，不能用），否则按 MIME 补个后缀。 */
function fileNameFor(file: ChannelInboundFile, index: number): string {
  const named = file.name?.trim();
  if (named) return named;
  let fromUrl = "";
  try { fromUrl = file.url ? decodeURIComponent(new URL(file.url).pathname.split("/").pop() ?? "") : ""; } catch { fromUrl = ""; }
  const usable = fromUrl && fromUrl !== "download" ? fromUrl : `文件-${index + 1}`;
  const extension = usable.includes(".") ? "" : EXTENSION_BY_MIME[file.mime ?? ""] ?? "";
  return `${usable}${extension}`;
}

/** 这一轮产出的文件：SessionService 把它们记在最后一条 assistant 消息上。 */
function producedFiles(session: Session | undefined): ChannelOutboundFile[] {
  const last = session?.messages?.at(-1);
  if (!last || last.role !== "assistant" || !last.attachments?.length) return [];
  return last.attachments
    .filter((attachment) => attachment.direction === "out")
    .map((attachment) => ({
      path: attachmentPath(session!.agentRoot, session!.id, attachment.id),
      name: attachment.name,
      mime: attachment.mime,
      size: attachment.size,
    }));
}

/** 同一会话必须串行：平台一个 Session 同时只能跑一轮，并发 send 会直接报错。 */
/**
 * 「每人每分钟上限」。以前只有 QQ 适配器装了中间件，飞书/微信设了等于没设——界面上还显示已生效。
 *
 * 放在这里而不是各适配器里：所有渠道的消息都要经过 `#handleMessage`，一处判定三类渠道一致，
 * 也不会因为新接一个渠道忘了装。超限**直接丢弃**（与界面文案一致），不排队——排队等于把刹车换成漏斗。
 */
class RateGate {
  private readonly hits = new Map<string, number[]>();

  /** true = 放行；false = 这条丢弃。`limit <= 0` 表示不限。 */
  allow(key: string, limitPerMinute: number, now = Date.now()): boolean {
    if (limitPerMinute <= 0) return true;
    const windowStart = now - 60_000;
    const kept = (this.hits.get(key) ?? []).filter((at) => at > windowStart);
    if (kept.length >= limitPerMinute) {
      this.hits.set(key, kept);
      return false;
    }
    kept.push(now);
    this.hits.set(key, kept);
    // 长期空跑的账号不该在内存里堆时间戳：超过一小时没动静就整条清掉。
    if (this.hits.size > 500) for (const [oldKey, stamps] of this.hits) if (!stamps.length || stamps[stamps.length - 1] <= windowStart) this.hits.delete(oldKey);
    return true;
  }
}

class TurnQueue {
  private readonly chains = new Map<string, Promise<unknown>>();
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(key, next.catch(() => undefined));
    return next;
  }
}

/** QQ 单条文本有上限，超长按行切开（没有行就硬切）。 */
export function chunkText(text: string, size = 1500): string[] {
  const out: string[] = [];
  let rest = text ?? "";
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  out.push(rest);
  return out;
}

/** 渠道种类在会话名里的前缀，用来和 WebUI 里自己开的对话区分。 */
const KIND_LABEL: Record<ChannelAccount["kind"], string> = { qqbot: "QQ", feishu: "飞书", weixin: "微信" };

/** 模型意图判定的超时：超时即"没判断出来"，按不换处理——绝不让一次慢调用把用户消息卡住。 */
const JUDGE_TIMEOUT_MS = 4_000;
/** 同一句话 10 分钟内重复出现不再调模型（用户常复读同一句）。 */
const JUDGE_CACHE_MS = 10 * 60_000;
/** 记录里最多留几段历史，用于「继续上一个」。 */
const MAX_PREVIOUS = 5;

async function withTimeout<T>(promise: Promise<T | undefined>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
  try { return await Promise.race([promise, timeout]); } finally { if (timer) clearTimeout(timer); }
}

/**
 * 会话体量事实。**空闲时间取最后一条消息的 `createdAt`**：`updatedAt` 会因为改名/归档/换模型刷新，
 * 拿它算空闲会让"刚改过标题的旧会话"看起来还在聊。
 */
function sessionFacts(session: Session): SessionFacts {
  const messages: SessionMessage[] = session.messages ?? [];
  const scope = { agentRoot: session.agentRoot, sessionId: session.id };
  const text = messages.map((message) => renderMessageText(message, scope)).join("\n");
  return {
    ...(messages.length ? { lastMessageAt: messages[messages.length - 1]!.createdAt } : {}),
    messageCount: messages.length,
    estimatedTokens: estimateTokens(text),
  };
}

/** 交班内容：主题行（首条用户消息）+ 最后若干轮原文，都来自上一段会话。 */
function handoffLines(session: Session): { theme?: string; lines: string[] } {
  const scope = { agentRoot: session.agentRoot, sessionId: session.id };
  const all = (session.messages ?? []).map((message) => ({ role: message.role, text: renderMessageText(message, scope) }));
  return {
    ...(themeOf(all) ? { theme: themeOf(all) } : {}),
    lines: all
      .filter((message) => message.text.trim())
      .slice(-20)
      .map((message) => `${message.role === "user" ? "用户" : "助手"}：${message.text.replace(/\s+/g, " ").slice(0, 400)}`),
  };
}

/**
 * 渠道建会话时给的初始标题：`QQ · <首条消息>`。
 * 用首条消息而不是只写前缀，是因为侧栏本来就靠它认对话——只写“QQ”会让所有渠道会话长得一样。
 * 与 UI 的 `sessionTitle()` 同一口径：取第一行、压空白、超长截断。
 */
export function channelSessionTitle(account: ChannelAccount, text: string): string {
  const prefix = KIND_LABEL[account.kind] ?? account.kind;
  const line = (text ?? "").trim().split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
  if (!line) return prefix;
  const head = `${prefix} · `;
  const room = SESSION_TITLE_MAX - head.length - 1;
  return `${head}${line.length > room ? `${line.slice(0, room)}…` : line}`;
}

/**
 * 渠道管理器：把已启用的渠道账号跑起来，把入站消息变成平台的 Session。
 *
 * 不变式（与 Scheduler 对齐）：
 * - Manager 只决定"消息进哪个 Session、回答发回哪去"，SessionService 决定怎么跑；
 * - `channels.json` 是定义的唯一事实来源，`reconcile()` 让任何写入方（API/UI/手改）在一个周期内生效；
 * - 启动/载入**绝不致命**：一个坏账号只让那个渠道不可用，不该拖垮平台；
 * - 状态只在内存里：连接状态没有跨重启的意义。
 */
export class ChannelManager {
  private readonly options: ChannelManagerOptions;
  private readonly adapters = new Map<string, { adapter: ChannelAdapter; fingerprint: string }>();
  private readonly status = new Map<string, ChannelStatus>();
  /** 「每人每分钟上限」的计数（按 账号 + 发送人）：见 `#handleMessage`。 */
  private readonly rateGate = new RateGate();
  private readonly queue = new TurnQueue();
  private started = false;
  /** 工作流 Gate 判定；由 server 层在拿到运行注册表后注入（见 main.ts）。 */
  private gateDecider?: (sessionId: string, text: string) => Promise<boolean>;
  /** 「这个会话是不是有活没干完」——由 server 层注入（blocked 工作流、跑着的托管任务）。 */
  private busyProbe?: (sessionId: string) => Promise<string | undefined>;
  /** 模型意图兜底；由 server 层注入（engine 不认识 model 连接与 runtime 选型）。 */
  private intentJudge?: (input: { sessionId: string; text: string; previousText?: string }) => Promise<SessionIntent | undefined>;
  /** 同一句话的判定结果缓存：用户常复读同一句，不该重复计费。 */
  private readonly judgeCache = new Map<string, { at: number; intent: SessionIntent | undefined }>();
  private readonly stateStore: ChannelStateStore;

  constructor(options: ChannelManagerOptions) {
    this.options = options;
    this.gateDecider = options.decideGate;
    this.stateStore = options.stateStore ?? new MemoryChannelStateStore();
  }

  /**
   * 注入工作流 Gate 判定：入站消息先问它"这句话是不是 Gate 决策"，是就不当提问。
   * engine 不认识工作流运行注册表，所以只能由 server 层注入。
   */
  setGateDecider(decider: (sessionId: string, text: string) => Promise<boolean>): void {
    this.gateDecider = decider;
  }

  /**
   * 注入「有活没干完」的探测：有 pending Gate 或跑着托管任务的会话**不轮换**。
   * Gate 判定与 job 回调都按 sessionId 绑定，把会话换掉就等于把那个任务挂到了新会话外面。
   */
  setBusyProbe(probe: (sessionId: string) => Promise<string | undefined>): void {
    this.busyProbe = probe;
  }

  /** 注入模型意图兜底：规则没把握时才调它（见 `rotation.ts` 的判定契约）。 */
  setIntentJudge(judge: (input: { sessionId: string; text: string; previousText?: string }) => Promise<SessionIntent | undefined>): void {
    this.intentJudge = judge;
  }

  /** 启动已启用的渠道。绝不抛：起不来的账号进 `error` 状态，平台照常启动。 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.reconcile();
  }

  /** 停掉全部适配器。 */
  async stop(): Promise<void> {
    for (const { adapter } of this.adapters.values()) await adapter.stop().catch(() => undefined);
    this.adapters.clear();
    for (const id of this.status.keys()) this.#status(id, "stopped");
    this.started = false;
  }

  /**
   * 让运行中的适配器与 `channels.json` 对齐：新增的启动、删除的停止、改了的重启。
   * API 在写完后立刻调（即时生效）；平台启动时调一次。绝不抛。
   */
  async reconcile(): Promise<void> {
    let accounts: ChannelAccount[];
    try {
      accounts = await this.options.store.list();
    } catch (error) {
      console.warn(`[warn] 读取 channels.json 失败，本轮对账跳过：${message(error)}`);
      return;
    }

    const seen = new Set<string>();
    for (const account of accounts) {
      seen.add(account.id);
      const running = this.adapters.get(account.id);
      if (!account.enabled) {
        if (running) await this.#stopAccount(account.id);
        else this.#status(account.id, "stopped");
        continue;
      }
      if (running?.fingerprint === fingerprint(account)) continue;
      if (running) await this.#stopAccount(account.id);
      await this.#startAccount(account);
    }

    for (const id of [...this.adapters.keys()]) if (!seen.has(id)) await this.#stopAccount(id);
  }

  /** 定义 + 状态：API/UI 用。`conversations` 是会话映射的条目数。 */
  async views(): Promise<Channel[]> {
    let accounts: ChannelAccount[];
    try {
      accounts = await this.options.store.list();
    } catch (error) {
      console.warn(`[warn] 读取 channels.json 失败：${message(error)}`);
      accounts = [];
    }
    return Promise.all(accounts.map(async (account) => {
      const entries = await this.options.sessionStore.entries(account.id).catch(() => ({}));
      return {
        ...account,
        status: { ...this.#statusOf(account.id), state: this.#stateOf(account.id), conversations: Object.keys(entries).length },
      };
    }));
  }

  /** 立即启停一个账号（不依赖 enabled 字段），用于 UI 的"测试连接"。 */
  async startAccount(id: string): Promise<void> {
    const account = await this.options.store.get(id);
    if (!account) throw new NotFoundError(`Channel not found: ${id}`);
    if (!account.enabled) throw new ConflictError(`Channel is disabled: ${id}`);
    if (this.adapters.has(id)) return;
    await this.#startAccount(account);
  }

  async stopAccount(id: string): Promise<void> {
    if (!this.adapters.has(id)) {
      this.#status(id, "stopped");
      return;
    }
    await this.#stopAccount(id);
  }

  /** 该账号的会话映射（会话键 → sessionId）。 */
  async conversations(id: string): Promise<Record<string, string>> {
    return this.options.sessionStore.entries(id);
  }

  /** 忘掉某个会话（或该账号全部会话）：下一条消息重新建 Session。 */
  async forget(id: string, conversationKey?: string): Promise<void> {
    await this.options.sessionStore.clear(id, conversationKey);
    await this.reconcile();
  }

  /** 删渠道时把适配器自己的状态（如微信长轮询游标）也清掉：账号都没了，游标留着只会误导。 */
  async forgetState(id: string): Promise<void> {
    await this.stateStore.clear(id);
  }

  // ──────────────────────────── 内部 ──────────────────────────── //

  async #startAccount(account: ChannelAccount): Promise<void> {
    this.#status(account.id, "connecting");
    try {
      const factory = this.options.createAdapter ?? (await defaultAdapterFactory(account));
      const adapter = await factory(account, {
        onMessage: (inbound) => this.#handleMessage(account, inbound),
        onState: (state, error) => this.#setState(account.id, state, error),
        onWarning: (warning) => this.#setState(account.id, this.#stateOf(account.id), undefined, warning),
      }, { state: this.stateStore });
      this.adapters.set(account.id, { adapter, fingerprint: fingerprint(account) });
      console.log(`[channel] ${account.name} (${account.id}) 已启动 → Agent「${account.agent}」`);
    } catch (error) {
      const reason = message(error);
      this.#status(account.id, "error", reason);
      console.warn(`[warn] 渠道「${account.name}」启动失败：${reason}`);
    }
  }

  async #stopAccount(id: string): Promise<void> {
    const entry = this.adapters.get(id);
    this.adapters.delete(id);
    this.#status(id, "stopped");
    if (entry) await entry.adapter.stop().catch((error: unknown) => console.warn(`[warn] 渠道 ${id} 停止失败：${message(error)}`));
  }

  #statusOf(id: string): ChannelStatus {
    return this.status.get(id) ?? { state: "stopped" };
  }

  #stateOf(id: string): ChannelConnState {
    return this.#statusOf(id).state;
  }

  #status(id: string, state: ChannelConnState, error?: string): void {
    this.#setState(id, state, error);
  }

  #setState(id: string, state: ChannelConnState, error?: string, warning?: string): void {
    const current = this.#statusOf(id);
    const next: ChannelStatus = { ...current, state };
    // 只在出错时记 lastError，成功时清掉——否则修好了还挂着上一条报错。
    if (state === "error") next.lastError = error ?? current.lastError ?? "未知错误";
    else delete next.lastError;
    // 降级不是错误：连上了也该留着，否则「必须 @ 我」判不了这件事会被绿色「已连接」抹掉。
    if (warning === undefined) delete next.warning;
    else next.warning = warning;
    if (state === "connected" && current.state !== "connected") next.connectedAt = new Date().toISOString();
    this.status.set(id, next);
  }

  async #handleMessage(account: ChannelAccount, inbound: ChannelInbound): Promise<void> {
    const current = this.#statusOf(account.id);
    this.status.set(account.id, { ...current, lastMessageAt: new Date().toISOString(), messagesIn: (current.messagesIn ?? 0) + 1 });

    // 「每人每分钟上限」在这里统一判定：以前只有 QQ 适配器装了中间件，飞书/微信设了等于没设，
    // 界面上却显示已生效——群里有人连发 20 条就串行跑 20 轮完整回合（2026-11-07 review P1）。
    // QQ 适配器那份仍保留：它会在丢弃时回一句「慢一点」，比静默丢弃友好；两边同一个上限，不叠加。
    if (!this.rateGate.allow(`${account.id}:${inbound.senderId}`, account.rateLimitPerMinute)) {
      console.warn(`[warn] 渠道「${account.name}」丢弃 ${inbound.senderId} 的消息：超过每人每分钟 ${account.rateLimitPerMinute} 条`);
      return;
    }

    const text = (inbound.text ?? "").trim();
    const files = inbound.files ?? [];
    // 只有文件、没有文字也要跑：用户直接拖一份文档过来就是这种情况。
    if (!text && !files.length) return;

    await this.queue.run(`${account.id}\u0000${inbound.conversationKey}`, async () => {
      try {
        await this.#turn(account, inbound, text, files);
      } catch (error) {
        const reason = message(error);
        console.warn(`[warn] 渠道 ${account.id} 处理消息失败：${reason}`);
        await inbound.reply(`⚠️ 处理失败：${reason}`).catch(() => undefined);
      }
    });
  }

  /**
   * 一条入站消息的完整处理：定会话 → Gate → 意图 → 配置对齐 → 空闲轮换 → 跑 → 体积轮换 → 回复。
   *
   * 顺序本身是设计的一部分：
   * - **Gate 判定在轮换之前**：隔夜回来回一句「批准」，若先轮换，blocked 的工作流会永久失联（它按 sessionId 认人）；
   * - **有活没干的会话豁免轮换**：待批工作流与托管任务的回调也按 sessionId 认人；
   * - **体积检查在一轮结束之后**：否则正被回答的那条长消息会被判给下一段。
   */
  async #turn(account: ChannelAccount, inbound: ChannelInbound, text: string, files: ChannelInboundFile[] = []): Promise<void> {
    const key = inbound.conversationKey;
    const policy = rotationPolicy(account);
    const now = new Date();
    // 标题/意图要一句能看的文本；纯文件消息用文件名当种子，不能都叫「QQ」。
    const seed = text || files.map((file) => file.name?.trim()).filter(Boolean).join(" ");

    // 还没有会话，而用户第一句就在说「开新会话」：本来就新，别白建一个再换掉。
    if (policy.enabled && !(await this.#readRecord(account.id, key)) && ruleIntent({ text }) === "rotate") {
      await inbound.reply("这本来就是新会话，直接说事就行。");
      return;
    }

    let { record, session } = await this.#resolve(account, key);
    if (!session) {
      session = await this.#createSession(account, seed);
      record = { sessionId: session.id, generation: 1, previous: [], createdAt: now.toISOString() };
      await this.#writeRecord(account.id, key, record);
    }

    // 工作流停在 Gate 上时，聊天里的一句「批准」/「拒绝」就是决策——不是提问，也不该被轮换吃掉。
    // 与 HTTP 路径共用同一套判定（routes/sessions.ts 的 decideWorkflowFromText）。
    if (text && await this.gateDecider?.(session.id, text)) return;

    const intent = policy.enabled && text ? await this.#intent(policy, text, session) : undefined;

    // 「继续上一个」：只改映射与归档状态，不重建任何东西。
    if (intent === "resume" && canResume(record)) {
      const previousId = record!.previous[0]!;
      const target = await this.options.sessions.get(previousId).catch(() => undefined);
      if (!target) {
        await inbound.reply("上一段会话已经不在了，继续用现在这段就行。");
        return;
      }
      await this.options.sessions.setArchived(session.id, true).catch(() => undefined);
      await this.options.sessions.setArchived(previousId, false).catch(() => undefined);
      await this.#writeRecord(account.id, key, { ...record!, sessionId: previousId, previous: record!.previous.slice(1), rotatedAt: now.toISOString(), rotationReason: "explicit" });
      await inbound.reply(`已回到上一段会话（#${Math.max(1, record!.generation - 1)}）。`);
      return;
    }

    // 用户明说要换：换，并且这条消息本身不送 runtime（他要的是换会话，不是一个回答）。
    if (intent === "rotate") {
      const busy = await this.#busy(session.id);
      if (busy) {
        await inbound.reply(`现在${busy}，先不换会话——换过去那段任务就接不上了。`);
        return;
      }
      const rotated = await this.#rotate(account, key, record, session, "explicit", text, policy);
      await inbound.reply(rotateNotice(rotated.record.generation));
      return;
    }

    // 配置漂移（Agent 换了 runtime/model）：原地改，不换会话——否则平台改一次默认模型会让全部会话一起轮换。
    await this.#syncRuntime(account, session).catch((error: unknown) => {
      console.warn(`[warn] 渠道 ${account.id} 原地对齐 runtime/model 失败：${message(error)}`);
    });

    let announce = "";
    if (policy.enabled) {
      const facts = sessionFacts(session);
      if (idleExceeded(facts, policy, now) && !(await this.#busy(session.id))) {
        const rotated = await this.#rotate(account, key, record, session, "idle", seed, policy);
        record = rotated.record;
        session = rotated.session;
        announce = rotateNotice(rotated.record.generation, `闲置超过 ${policy.idleHours} 小时`);
      }
    }

    // 文件落在**真正要跑的这一段**会话目录里：轮换定下来之后才存，否则文件会落进刚被归档的那段。
    const failedFiles: string[] = [];
    const attachments = await this.#storeFiles(session, files, failedFiles);
    if (!text && !attachments.length) {
      await inbound.reply(failedFiles.length ? `文件没收到：${failedFiles.join("；")}` : "没收到内容，再说一次？").catch(() => undefined);
      return;
    }

    // 有文件、没文字时给一句占位符：模型看到的是下面渲染出的附件路径，不是这句话。
    const prompt = text || "（发来文件）";
    const outcome = await this.options.sessions.startSendAndWait(session.id, prompt, attachments);
    let answer = outcome.kind === "completed"
      ? outcome.content
      : outcome.kind === "cancelled" ? "（这一轮被取消了）" : `⚠️ 处理失败：${outcome.message}`;

    // 取一次最新会话：既要看体积要不要轮换，也要拿到这一轮产出的文件（两者都记在它身上）。
    const latest = await this.options.sessions.get(session.id).catch(() => undefined);
    const produced = producedFiles(latest);

    // 这一段太长了：这一轮答完就换，下一条开始进新会话（内容通过交班带过去）。
    if (policy.enabled) {
      if (latest && sizeExceeded(sessionFacts(latest), policy) && !(await this.#busy(session.id))) {
        const rotated = await this.#rotate(account, key, record, latest, "size", seed, policy).catch((error: unknown) => {
          console.warn(`[warn] 渠道 ${account.id} 体积轮换失败，继续用当前会话：${message(error)}`);
          return undefined;
        });
        if (rotated) answer = `${rotateNotice(rotated.record.generation, "这一段够长了，下一条开始进新会话")}\n${answer}`;
      }
    }
    if (announce) answer = `${announce}\n${answer}`;

    for (const part of chunkText(answer)) await inbound.reply(part).catch((error: unknown) => {
      console.warn(`[warn] 渠道 ${account.id} 回复失败：${message(error)}`);
    });
    const after = this.#statusOf(account.id);
    this.status.set(account.id, { ...after, messagesOut: (after.messagesOut ?? 0) + chunkText(answer).length });
    // 文件放在文字之后：先给回答，再补上他操作过的文件。
    await this.#sendFiles(account, inbound, produced);
  }

  /** 把入站文件下载并落进会话附件目录。单个失败只记名字，不拖垮这一轮。 */
  async #storeFiles(session: Session, files: ChannelInboundFile[], failed: string[]): Promise<SessionAttachment[]> {
    const stored: SessionAttachment[] = [];
    for (const [index, file] of files.entries()) {
      const label = file.name?.trim() || `文件-${index + 1}`;
      try {
        const data = await downloadFile(file);
        stored.push(await this.#storeFile(session, { name: fileNameFor(file, index), data }));
      } catch (error) {
        failed.push(`${label}（${message(error)}）`);
        console.warn(`[warn] 渠道文件「${label}」下载失败：${message(error)}`);
      }
    }
    return stored;
  }

  async #storeFile(session: Session, file: { name: string; data: Buffer }): Promise<SessionAttachment> {
    const store = this.options.storeInboundFile;
    if (store) return store(session, file);
    return storeAttachmentBytes(session.agentRoot, session.id, file.name, file.data);
  }

  /** 把这一轮产出的文件发回渠道。发失败只提示，不影响已经发出的文字。 */
  async #sendFiles(account: ChannelAccount, inbound: ChannelInbound, files: ChannelOutboundFile[]): Promise<void> {
    if (!files.length) return;
    if (!inbound.sendFiles) {
      await inbound.reply(`（这个渠道还发不了文件，${files.length} 个文件留在了会话里）`).catch(() => undefined);
      return;
    }
    const failed: string[] = [];
    for (const file of files) {
      try {
        await inbound.sendFiles([file]);
      } catch (error) {
        failed.push(`${file.name}（${message(error)}）`);
        console.warn(`[warn] 渠道 ${account.id} 发送文件「${file.name}」失败：${message(error)}`);
      }
    }
    if (failed.length) await inbound.reply(`⚠️ 有 ${failed.length} 个文件没发出去：${failed.join("；")}`).catch(() => undefined);
    const after = this.#statusOf(account.id);
    this.status.set(account.id, { ...after, messagesOut: (after.messagesOut ?? 0) + files.length - failed.length });
  }

  /** 映射 → 记录 + 会话。映射指向的 Session 已被删除时就地清掉（人工删会话不该留下一个死 id）。 */
  async #resolve(account: ChannelAccount, conversationKey: string): Promise<{ record?: ChannelConversationRecord; session?: Session }> {
    const record = await this.#readRecord(account.id, conversationKey);
    if (!record) return {};
    const session = await this.options.sessions.get(record.sessionId).catch(() => undefined);
    if (session) return { record, session };
    console.warn(`[warn] 渠道 ${account.id} 的会话 ${record.sessionId} 已不存在，下一条消息新建`);
    await this.options.sessionStore.clear(account.id, conversationKey).catch(() => undefined);
    return {};
  }

  /**
   * 换一段新会话。**写映射失败就不切换**（新会话归档掉、继续用旧的）：`channel-sessions.json`
   * 是整文件读改写，宁可这一条老老实实回答，也不能让映射指向一个没人知道的会话。
   */
  async #rotate(
    account: ChannelAccount,
    conversationKey: string,
    record: ChannelConversationRecord | undefined,
    previous: Session,
    reason: ChannelConversationRecord["rotationReason"],
    seedText: string,
    policy: ChannelRotationPolicy,
  ): Promise<{ record: ChannelConversationRecord; session: Session }> {
    const nowIso = new Date().toISOString();
    const session = await this.#createSession(account, seedText);
    const chain = [record?.sessionId ?? previous.id, ...(record?.previous ?? [])].filter((id, index, list) => Boolean(id) && list.indexOf(id) === index);
    const next: ChannelConversationRecord = {
      sessionId: session.id,
      generation: (record?.generation ?? 1) + 1,
      previous: chain.slice(0, MAX_PREVIOUS),
      createdAt: nowIso,
      rotatedAt: nowIso,
      ...(reason ? { rotationReason: reason } : {}),
      handoff: "pending",
    };
    try {
      await this.#writeRecord(account.id, conversationKey, next);
    } catch (error) {
      await this.options.sessions.setArchived(session.id, true).catch(() => undefined);
      throw error;
    }
    if (policy.archivePrevious) await this.options.sessions.setArchived(previous.id, true).catch(() => undefined);

    // 交班：0 次模型调用。失败只降级（如实告知），不阻断切换。
    try {
      await this.options.sessions.postNotice(session.id, handoffText(handoffLines(previous)), "user");
      await this.#writeRecord(account.id, conversationKey, { ...next, handoff: "done" });
    } catch (error) {
      console.warn(`[warn] 渠道 ${account.id} 交班写入失败（新会话已建，上下文可能断层）：${message(error)}`);
    }

    const status = this.#statusOf(account.id);
    this.status.set(account.id, { ...status, rotations: (status.rotations ?? 0) + 1 });
    console.log(`[channel] ${account.id} ${conversationKey} 换会话 ${previous.id} → ${session.id}（${reason ?? "explicit"}，第 ${next.generation} 段）`);
    return { record: next, session };
  }

  /** 新建一段渠道会话。标题始终带渠道前缀，侧栏里能和 WebUI 自己开的对话区分开。 */
  async #createSession(account: ChannelAccount, text: string): Promise<Session> {
    const agent = await this.options.agents.load(account.agent);
    const { runtime, model } = resolveRuntime(agent, this.options);
    return this.options.sessions.create({
      agent: agent.name,
      agentRoot: agent.root,
      agentRevision: agent.revision,
      runtime,
      model,
      title: channelSessionTitle(account, text),
      ...(agent.runtime?.permissions ? { permissions: agent.runtime.permissions } : {}),
    });
  }

  /**
   * 原地对齐 runtime/model（配置漂移）。**改的是这个会话，不是换一个**：换会话等于把上下文清零，
   * 而用户只是改了个模型。
   */
  async #syncRuntime(account: ChannelAccount, session: Session): Promise<void> {
    if (session.agent !== account.agent) return;
    const agent = await this.options.agents.load(account.agent);
    const { runtime, model } = resolveRuntime(agent, this.options);
    const runtimeDrift = session.runtime !== runtime;
    const modelDrift = model !== undefined && (session.model ?? "") !== model;
    if (!runtimeDrift && !modelDrift) return;
    await this.options.sessions.setRuntime(session.id, runtime, model);
    console.log(`[channel] ${account.id} 会话 ${session.id} 原地切到 ${runtime}/${model ?? "默认模型"}（不换会话）`);
  }

  /** 意图判定：规则优先，模型只在"短句 + 提到对话本身"且规则弃权时兜底。 */
  async #intent(policy: ChannelRotationPolicy, text: string, session: Session): Promise<SessionIntent | undefined> {
    const previousText = [...(session.messages ?? [])].reverse().find((item) => item.role === "user" && item.text.trim())?.text;
    const ruled = ruleIntent({ text, previousText });
    if (ruled) return ruled;
    if (policy.intentJudge !== "rule+ai" || !this.intentJudge) return undefined;
    if (!intentCandidates({ text, previousText })) return undefined;

    const cacheKey = `${session.id}\u0000${text}`;
    const cached = this.judgeCache.get(cacheKey);
    if (cached && Date.now() - cached.at < JUDGE_CACHE_MS) return cached.intent;

    let intent: SessionIntent | undefined;
    try {
      intent = await withTimeout(this.intentJudge({ sessionId: session.id, text, previousText }), JUDGE_TIMEOUT_MS);
    } catch (error) {
      console.warn(`[warn] 渠道意图判定失败，按不换处理：${message(error)}`);
      intent = undefined;
    }
    if (this.judgeCache.size > 200) this.judgeCache.clear();
    this.judgeCache.set(cacheKey, { at: Date.now(), intent });
    console.log(`[channel] 意图判定 judge=ai rotate=${intent === "rotate"} text=${text.slice(0, 40)}`);
    return intent;
  }

  async #busy(sessionId: string): Promise<string | undefined> {
    try {
      return await this.busyProbe?.(sessionId);
    } catch {
      return undefined;
    }
  }

  #recordStore(): ChannelSessionRecordStore | undefined {
    const store = this.options.sessionStore as Partial<ChannelSessionRecordStore>;
    return typeof store.getRecord === "function" && typeof store.setRecord === "function" ? (store as ChannelSessionRecordStore) : undefined;
  }

  async #readRecord(accountId: string, conversationKey: string): Promise<ChannelConversationRecord | undefined> {
    const store = this.#recordStore();
    if (store) return store.getRecord(accountId, conversationKey);
    const sessionId = await this.options.sessionStore.get(accountId, conversationKey);
    return sessionId ? { sessionId, generation: 1, previous: [], createdAt: new Date(0).toISOString() } : undefined;
  }

  async #writeRecord(accountId: string, conversationKey: string, record: ChannelConversationRecord): Promise<void> {
    const store = this.#recordStore();
    if (store) {
      await store.setRecord(accountId, conversationKey, record);
      return;
    }
    await this.options.sessionStore.set(accountId, conversationKey, record.sessionId);
  }
}

/**
 * 这次对话该用哪个 Runtime/model。与 Scheduler 同一口径：Agent 自己的选择优先，
 * 但它必须是个真的注册过的 Runtime，否则回落平台默认——绝不把一个"模型在外面、运行时在里面"的
 * 死组合写进 Session。
 */
function resolveRuntime(agent: Agent, options: ChannelManagerOptions): { runtime: string; model?: string } {
  const { runtimes, runtimeProfile } = options;
  const agentRuntime = agent.runtime?.provider && runtimes.has(agent.runtime.provider) ? agent.runtime.provider : undefined;
  if (agentRuntime) return { runtime: agentRuntime, model: agent.runtime?.model ?? runtimeProfile.model };
  return { runtime: runtimeProfile.provider, model: runtimeProfile.model };
}

/** 默认适配器：按 kind 动态加载。加载失败只让这个渠道不可用（不 import 到平台启动路径上）。 */
async function defaultAdapterFactory(account: ChannelAccount): Promise<ChannelAdapterFactory> {
  switch (account.kind) {
    case "feishu": {
      const { createFeishuAdapter } = await import("./feishu.js");
      return createFeishuAdapter;
    }
    case "weixin": {
      const { createWeixinAdapter } = await import("./weixin.js");
      return createWeixinAdapter;
    }
    default: {
      const { createQqBotAdapter } = await import("./qqbot.js");
      return createQqBotAdapter;
    }
  }
}

/** 没有落盘需求时的兜底状态存储：同一进程内有效，重启即忘。 */
class MemoryChannelStateStore implements ChannelStateStore {
  private readonly values = new Map<string, string>();

  async get(accountId: string, key: string): Promise<string | undefined> {
    return this.values.get(`${accountId}\u0000${key}`);
  }

  async set(accountId: string, key: string, value: string): Promise<void> {
    this.values.set(`${accountId}\u0000${key}`, value);
  }

  async clear(accountId: string, key?: string): Promise<void> {
    if (key !== undefined) {
      this.values.delete(`${accountId}\u0000${key}`);
      return;
    }
    for (const stored of [...this.values.keys()]) if (stored.startsWith(`${accountId}\u0000`)) this.values.delete(stored);
  }
}

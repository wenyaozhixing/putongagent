/**
 * 派活批次（peer batch）——一个入口 Agent 把一件事拆给多个子 Agent 做，用户能看到每一步。
 *
 * 与后台任务（`engine/job`）的分工：`job` 只回答「这一轮跑完了没有」，它不知道「这批活一共几步、
 * 哪一步等哪一步、这一步做完算不算过」。所以这里**另立一层事实**，`job` 结构一个字不改：
 * 一条 peer 任务 = 一个普通 job（带 `batchId`/`taskId`/`silent` 三个标记），批次与任务存在自己的文件里。
 *
 * 三条纪律（都来自评审）：**状态只能是事实推出来的**（见 `derive.ts`）；**每个终态都有真实来源**；
 * **界面看得见的动作必须真能改状态**。
 */

/** 任务的落盘状态。**只存事实，不存界面文案**：`review` 之后到底是被点通过还是被打回，都要落下来。 */
export type PeerTaskState = "pending" | "running" | "review" | "done" | "rejected" | "stuck" | "cancelled";

/** 产物：文件、一条回复、或一个链接。三者都能被校验，所以都能当「做完了」的依据。 */
export interface PeerArtifact {
  id: string;
  taskId: string;
  kind: "file" | "text" | "link";
  /** `file` 用：绝对路径。 */
  path?: string;
  /** `text` 用：该轮最后一条 assistant 消息的 id（不复制正文，正文留在会话里）。 */
  messageId?: string;
  /** `link` 用。 */
  url?: string;
  /** 产出它的那一轮（回填后用于在会话里定位）。 */
  executionId?: string;
  /** 校验结论：`false` 时**不许**进 review。 */
  verified: boolean;
  /** 校验说了什么（`"ok"`、`"empty file"`、`"missing"`、`"no ffprobe"`……）。这是事实，不是文案。 */
  verifyNote: string;
  checkedAt: string;
  /** 派活方没登记时由平台从该轮最后一条回复自动登记。 */
  auto?: boolean;
  /** 文件产物的内容指纹与大小：**路径只是地址，指纹才是身份**（拷贝旧文件刷不掉它）。 */
  sha256?: string;
  bytes?: number;
  /**
   * 校验那一刻的修改时间。**只为省一次重算指纹**：大小与 mtime 都没变就当没动过，
   * 变了再算 sha256 比对（见 `service.ts` 的 `recheckFile`）。成片几十 MB，不能每 30 秒重算一遍。
   */
  mtimeMs?: number;
}

/**
 * 计划里的事件流水：只记事实（谁在什么时候做了什么），按时间追加。
 *
 * 为什么不只存最终状态：返工时要知道「这步重派过几次、上次为什么失败、谁改过要求」——
 * 只看最终状态会把这些全抹掉，人会以为一次就做成了。
 */
export interface PeerEvent {
  at: string;
  kind: "created" | "task" | "dispatch" | "artifact" | "settle" | "rework" | "reject" | "retry" | "extend" | "cancel" | "abandon" | "spec" | "dismiss";
  text: string;
  taskId?: string;
}

export interface PeerTask {
  id: string;
  title: string;
  /** 干这一步的 Agent。 */
  agent: string;
  /** 承载这一轮的会话；一个会话同一时刻只允许挂一个活跃任务（见 `service.ts` 的校验）。 */
  peerSessionId: string;
  /** 派活那一刻从会话上读到的执行 id：叫停时用它判断「当前这一轮还是不是我们派的那一轮」。 */
  executionId?: string;
  /** 依赖的任务 id；全部 `done` 才会真派活。 */
  deps: string[];
  state: PeerTaskState;
  /** 被打回的次数（`rework`）。上限见 `PEER_REWORK_LIMIT`。 */
  rework: number;
  /** 一共派过几次（自动重试也计）。 */
  attempts: number;
  /** 这条任务登记过的 job，最后一个是当前的。 */
  jobIds: string[];
  /** 这步的预算（毫秒）；「延长预算」改的就是它。 */
  timeoutMs?: number;
  artifacts: PeerArtifact[];
  startedAt?: string;
  endedAt?: string;
  /** 用户打回时写的一句话（只留一条，不追加）。 */
  rejectNote?: string;
  /** 这一步要交什么（一句话），写进计划给人看，也进 next 的 prompt。 */
  goal?: string;
  /** 验收判据：什么算做完了。返工时原样给回子 Agent，避免它自己猜标准。 */
  accept?: string;
  /** 返工时要连带作废的下游步骤标题：让当事人知道「别替它们补」，也不再重复干这些。 */
  reworkDownstream?: string[];
  /** 返工前它自己交过的那几个文件（重置会清掉产物记录，但路径要留着给它改）。 */
  reworkPrevious?: string[];
  /** 派活那一刻的共享要求版本：版本变了，旧产物就该被怀疑。 */
  specVersion?: number;
  /** 上一版的文字结论（会话里那条回复的 id）：返工时要照着它改，不能只给一句要求。 */
  reworkPreviousReply?: string;
  /**
   * 平台自己这边失败的原因（派活登记不上、执行人不存在……）。
   * 与 job 的 `detail` 分开：那是对方进程说的话，这是我们没把它派出去。
   */
  lastError?: string;
  /** 用户放弃时留痕。 */
  abandoned?: boolean;
}

export interface PeerBatch {
  id: string;
  title: string;
  ownerAgent: string;
  /** 哪个会话发起的：界面按它取列表，任务跑完的结论也回这里。 */
  ownerSessionId: string;
  /** 共享要求的文件路径（画幅/时长/验收判据）；只放稳定约束，不放进度。 */
  specPath?: string;
  specVersion: number;
  createdAt: string;
  updatedAt: string;
  /**
   * 用户点了「关闭」的时间。
   *
   * 2026-11-07 用户要求「任务完了点关闭就彻底关掉，连横条都不显示」——这个记忆必须落在
   * 批次文件里，不能只放在浏览器（localStorage 换个标签页/换台机器/清一次缓存就没了，
   * 面板会莫名其妙再冒出来）。干活重新开始（`dispatch`）时清掉它，新进展照样看得见。
   */
  dismissedAt?: string;
  tasks: PeerTask[];
  /**
   * 「这一批做完了」的叫醒任务（hook 等待，带 `batchId`）。
   *
   * 为什么要有：任务跑完的回执只回到**执行人**的会话（见 `dispatch` 里 job 的 `sessionId`），
   * 发起方这边没有任何推送，于是 Agent 只好自己登记一个 `while … sleep` 的轮询任务盯着——
   * 界面于是把同一件事说两遍：「协作 0/1 步完成」上面一条，「后台 1 条任务在跑」下面一条
   * （2026-11-09 用户第三次按这个口径反馈）。由批次自带这一条钩子，发起方不用再手写轮询。
   */
  wakeJobId?: string;
  /** 已经打钩叫醒过的时间：结算每 30 秒跑一次，靠它保证只叫一次。 */
  wokeAt?: string;
  /** 计划文件（分工 + 进度 + 事件流水）的绝对路径；每个参与方都读这一份。 */
  planPath?: string;
  /** 事件流水（最多保留 `PEER_EVENT_LIMIT` 条，超出丢最旧的）。 */
  events?: PeerEvent[];
}

/** 一批最多几个任务：再多就不是「一件活在分工」，而是又一个项目管理器。 */
export const PEER_MAX_TASKS = 12;
/** 计划里事件流水的保留条数：够回看一次协作的全过程，又不让文件越滚越大。 */
export const PEER_EVENT_LIMIT = 200;
/** 打回上限：第 3 次打回就转 `stuck`，让人来定，而不是无限重派。 */
export const PEER_REWORK_LIMIT = 2;
/** 单任务预算缺省值。派活方可以按活的长度改。 */
export const PEER_DEFAULT_TASK_TIMEOUT_MS = 60 * 60 * 1000;
/**
 * job 期限 = 任务预算 + 这段宽限。
 *
 * 为什么不是等值：dispatch 自己的超时（`--timeout`）会先到并**主动 abort 目标会话**，平台侧的
 * `expiresAt` 只做兜底。等值的话两者是毫秒竞态，谁先到全看调度——那就等于每次超时都在掷骰子。
 */
export const PEER_EXPIRES_GRACE_MS = 60 * 1000;
/**
 * 派活后抓「这一轮执行 id」的窗口与间隔。
 *
 * 为什么需要：`dispatch.mjs` 是另一个进程，发消息要等 spawn + node 启动（≈200ms），
 * 登记那一刻还拿不到执行 id。短促轮询几次拿到就落盘——叫停才能对上「我们派的那一轮」，
 * 而不是去盲猜（盲猜会弄错用户自己正在聊的那一轮）。拿不到就不编。
 */
export const PEER_EXECUTION_CAPTURE_MS = 5000;
export const PEER_EXECUTION_POLL_MS = 200;
/**
 * 叫醒任务的期限：批次可能跨很多轮、单步预算 60 分钟，不能用 job 的 30 分钟缺省值——
 * 那会让「到点提醒一次」在活还没干完时就叫醒发起方。批次落地/关闭时这条钩子会被撤掉，
 * 所以放宽到 7 天只是兜底，不是常态。
 */
export const PEER_WAKE_EXPIRES_MS = 7 * 24 * 60 * 60 * 1000;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isoText(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  return Number.isNaN(Date.parse(raw)) ? undefined : raw;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function normalizeArtifact(input: unknown, taskId: string): PeerArtifact | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const kind = raw.kind === "file" || raw.kind === "text" || raw.kind === "link" ? raw.kind : null;
  if (!kind) return null;
  const id = text(raw.id);
  if (!id) return null;
  return {
    id,
    taskId,
    kind,
    ...(text(raw.path) ? { path: text(raw.path)! } : {}),
    ...(text(raw.messageId) ? { messageId: text(raw.messageId)! } : {}),
    ...(text(raw.url) ? { url: text(raw.url)! } : {}),
    ...(text(raw.executionId) ? { executionId: text(raw.executionId)! } : {}),
    ...(text(raw.sha256) ? { sha256: text(raw.sha256)! } : {}),
    ...(typeof raw.bytes === "number" && Number.isFinite(raw.bytes) && raw.bytes >= 0 ? { bytes: Math.floor(raw.bytes) } : {}),
    ...(typeof raw.mtimeMs === "number" && Number.isFinite(raw.mtimeMs) && raw.mtimeMs > 0 ? { mtimeMs: Math.round(raw.mtimeMs) } : {}),
    verified: raw.verified === true,
    verifyNote: text(raw.verifyNote) ?? "",
    checkedAt: isoText(raw.checkedAt) ?? new Date(0).toISOString(),
    ...(raw.auto === true ? { auto: true } : {}),
  };
}

function normalizeTask(input: unknown): PeerTask | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const id = text(raw.id);
  const title = text(raw.title);
  const agent = text(raw.agent);
  const peerSessionId = text(raw.peerSessionId);
  if (!id || !title || !agent || !peerSessionId) return null;
  const state = raw.state;
  const allowed: PeerTaskState[] = ["pending", "running", "review", "done", "rejected", "stuck", "cancelled"];
  return {
    id,
    title,
    agent,
    peerSessionId,
    ...(text(raw.executionId) ? { executionId: text(raw.executionId)! } : {}),
    deps: Array.isArray(raw.deps) ? raw.deps.filter((dep): dep is string => typeof dep === "string" && Boolean(dep.trim())) : [],
    state: typeof state === "string" && (allowed as string[]).includes(state) ? (state as PeerTaskState) : "pending",
    rework: count(raw.rework),
    attempts: count(raw.attempts),
    jobIds: Array.isArray(raw.jobIds) ? raw.jobIds.filter((job): job is string => typeof job === "string") : [],
    ...(typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? { timeoutMs: Math.round(raw.timeoutMs) } : {}),
    artifacts: Array.isArray(raw.artifacts)
      ? raw.artifacts.map((item) => normalizeArtifact(item, id)).filter((item): item is PeerArtifact => item !== null)
      : [],
    ...(isoText(raw.startedAt) ? { startedAt: isoText(raw.startedAt)! } : {}),
    ...(isoText(raw.endedAt) ? { endedAt: isoText(raw.endedAt)! } : {}),
    ...(text(raw.rejectNote) ? { rejectNote: text(raw.rejectNote)! } : {}),
    ...(text(raw.goal) ? { goal: text(raw.goal)! } : {}),
    ...(text(raw.accept) ? { accept: text(raw.accept)! } : {}),
    ...(Array.isArray(raw.reworkDownstream)
      ? { reworkDownstream: raw.reworkDownstream.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) }
      : {}),
    ...(Array.isArray(raw.reworkPrevious)
      ? { reworkPrevious: raw.reworkPrevious.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) }
      : {}),
    ...(typeof raw.specVersion === "number" && Number.isFinite(raw.specVersion) && raw.specVersion > 0 ? { specVersion: Math.floor(raw.specVersion) } : {}),
    ...(text(raw.reworkPreviousReply) ? { reworkPreviousReply: text(raw.reworkPreviousReply)! } : {}),
    ...(text(raw.lastError) ? { lastError: text(raw.lastError)! } : {}),
    ...(raw.abandoned === true ? { abandoned: true } : {}),
  };
}

function normalizeEvent(input: unknown): PeerEvent | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const at = isoText(raw.at);
  const kind = text(raw.kind);
  const body = text(raw.text);
  if (!at || !kind || !body) return null;
  return {
    at,
    kind: kind as PeerEvent["kind"],
    text: body,
    ...(text(raw.taskId) ? { taskId: text(raw.taskId)! } : {}),
  };
}

/**
 * 宽容加载：坏字段丢掉、坏记录整条丢，绝不抛。
 *
 * 理由同 `job/store.ts`：一个手改坏的批次文件不该让整页面板消失——那比少一行更难解释。
 */
export function normalizeBatch(input: unknown): PeerBatch | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const id = text(raw.id);
  const title = text(raw.title);
  const ownerAgent = text(raw.ownerAgent);
  const ownerSessionId = text(raw.ownerSessionId);
  if (!id || !title || !ownerAgent || !ownerSessionId) return null;
  return {
    id,
    title,
    ownerAgent,
    ownerSessionId,
    ...(text(raw.specPath) ? { specPath: text(raw.specPath)! } : {}),
    specVersion: Math.max(1, count(raw.specVersion)),
    createdAt: isoText(raw.createdAt) ?? new Date(0).toISOString(),
    updatedAt: isoText(raw.updatedAt) ?? new Date(0).toISOString(),
    ...(isoText(raw.dismissedAt) ? { dismissedAt: isoText(raw.dismissedAt)! } : {}),
    ...(text(raw.wakeJobId) ? { wakeJobId: text(raw.wakeJobId)! } : {}),
    ...(isoText(raw.wokeAt) ? { wokeAt: isoText(raw.wokeAt)! } : {}),
    ...(text(raw.planPath) ? { planPath: text(raw.planPath)! } : {}),
    events: Array.isArray(raw.events)
      ? raw.events
          .map(normalizeEvent)
          .filter((event): event is PeerEvent => event !== null)
          .slice(-PEER_EVENT_LIMIT)
      : [],
    tasks: Array.isArray(raw.tasks)
      ? raw.tasks.map(normalizeTask).filter((task): task is PeerTask => task !== null).slice(0, PEER_MAX_TASKS)
      : [],
  };
}

/** 最新一条已校验通过的产物（界面只按它说「做完了」）。 */
export function verifiedArtifact(task: PeerTask): PeerArtifact | undefined {
  for (let i = task.artifacts.length - 1; i >= 0; i -= 1) {
    const artifact = task.artifacts[i];
    if (artifact && artifact.verified) return artifact;
  }
  return undefined;
}

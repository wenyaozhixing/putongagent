import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Session, SessionMessage, SessionStore, SessionSummary } from "./types.js";
import { NotFoundError } from "../errors.js";
import { writeFileAtomic } from "../agent/atomic-write.js";
export interface SessionAgent { name: string; root: string; }
export interface SessionAgentsProvider {
  list(): Promise<SessionAgent[]>;
  /** 只要「名字 → 根目录」时的快路（不加载 manifest、不查版本号）；没有就退回 `list()`。 */
  listRoots?(): Promise<SessionAgent[]>;
}
type LegacySession = Session & { environment?: unknown; connectionId?: unknown };

/** `session list` 里首条消息的截断长度：够推导默认标题，又不让一条超长粘贴撑大整个列表。 */
export const SUMMARY_PREVIEW_MAX = 200;

/** 冷启动时要并发读上千个会话文件；一次性 `Promise.all` 会把文件描述符打到 ulimit。 */
const SUMMARY_READ_CONCURRENCY = 16;

/** 有界并发 map：保持返回顺序，同时在飞的在途任务数不超过 `limit`。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) { const index = next++; if (index >= items.length) return; results[index] = await fn(items[index]!); }
  });
  await Promise.all(workers);
  return results;
}

/** 会话快照的落盘后缀：`<id>.json`。 */
const SESSION_SUFFIX = ".json";

/**
 * 目录扫描的第一步：**按文件名形状**粗筛，只认主干里没有点号的 `<id>.json`。
 *
 * 同一个 `sessions/` 目录里还住着 `<id>.inbox.json`（待汇报收件箱）、`<id>.said.json`（已说账本，
 * 见 inbox.ts）、`<id>.<execution>.ndjson`（轮日志草稿）这些旁路文件；它们没有 `updatedAt`/`agent`，
 * 不是会话。过去这里写的是**排除名单**，于是每加一个旁路文件就得回来改一次——漏了 `.inbox.json`
 * （2026-10-18）、又漏了 `.said.json`（2026-11-02），两次都把旁路文件当成会话参与 `updatedAt`
 * 排序，冷启动的 `recoverStaleExecutions()` 直接抛异常、平台起不来。形状规则不会再有下一次。
 *
 * 文件名终究只是粗筛：用户、同步软件、打包工具往这个目录丢一个 `notes.json` 照样能过。真正的
 * 判定在 {@link parseSession}——**按内容形状判**，认不出来的一律跳过，绝不抛错。
 */
export function isSessionFile(name: string): boolean {
  if (!name.endsWith(SESSION_SUFFIX)) return false;
  const stem = name.slice(0, -SESSION_SUFFIX.length);
  return stem.length > 0 && !stem.includes(".");
}

/**
 * 目录里所有**可能**是会话的条目：名字形状对、且不是目录。
 *
 * 形状之外还要看类型：一个叫 `notes.json` 的**目录**（备份脚本很爱这么干）会让 `readFile` 报
 * EISDIR——那是错误码、不是「会话不存在」，不在这里滤掉就会重演同一个「一条陌生条目弄挂整个
 * 会话列表」的老毛病。
 */
async function sessionFileNames(dir: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return []; throw error; }
  return entries.filter((entry) => !entry.isDirectory() && isSessionFile(entry.name)).map((entry) => entry.name);
}

/** 非会话文件只提示一次：列表是 5 秒一次的轮询，同一条警告刷屏没有意义。 */const warnedNonSessions = new Set<string>();

function warnNotASession(file: string, reason: string): null {
  if (!warnedNonSessions.has(file)) {
    // 上限只是防止长期运行把内存撑大；清空后最坏是同一个文件再提示一次。
    if (warnedNonSessions.size >= 500) warnedNonSessions.clear();
    warnedNonSessions.add(file);
    console.warn(`[session] 跳过 ${file}：${reason}（不是会话快照，按非会话文件忽略）`);
  }
  return null;
}

/**
 * 判断一份磁盘内容到底是不是会话快照：**认形状，不认文件名**。
 *
 * 返回 `null` 表示「这不是会话」或「这份会话已经坏了」——调用方一律跳过。抛错是不行的：一个陌生
 * 文件或一份坏快照不该让平台起不来（`main.ts` 的 `recoverStaleExecutions()` 直接读 `list()`），
 * 也不该让整个会话列表 500。坏文件留在盘上不动，用户还能自己救回来。
 */
export function parseSession(raw: string, expectedId: string, file: string): Session | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return warnNotASession(file, "不是合法 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return warnNotASession(file, "顶层不是对象");
  const record = value as Record<string, unknown>;
  // id 必须和文件名一致：`<id>.json` 是会话的唯一地址，对不上说明这不是会话（或文件被挪错了名）。
  if (record.id !== expectedId) return warnNotASession(file, `id 字段与文件名「${expectedId}」不一致`);
  if (typeof record.agent !== "string" || !record.agent) return warnNotASession(file, "缺 agent");
  if (typeof record.updatedAt !== "string" || Number.isNaN(Date.parse(record.updatedAt))) return warnNotASession(file, "缺可解析的 updatedAt");
  if (record.messages !== undefined && !Array.isArray(record.messages)) return warnNotASession(file, "messages 不是数组");
  return value as Session;
}

/** Project a stored session down to what the sidebar list needs — and nothing from the transcript. */
function toSummary(session: Session): SessionSummary {
  const messages = session.messages ?? [];
  const first = messages[0]?.text ?? "";
  return {
    id: session.id,
    agent: session.agent,
    archived: !!session.archived,
    pinned: !!session.pinned,
    ...(session.title !== undefined ? { title: session.title } : {}),
    executionStatus: session.executionStatus,
    status: session.status,
    preview: first.length > SUMMARY_PREVIEW_MAX ? first.slice(0, SUMMARY_PREVIEW_MAX) : first,
    messageCount: messages.length,
    updatedAt: session.updatedAt,
  };
}

/** File-backed Session store. Legacy credential fields are stripped on every read/write. */
export class FileSessionStore implements SessionStore {
  private readonly idCache = new Map<string, string>(); private readonly rootCache = new Map<string, string>();
  /**
   * 摘要缓存，key 是会话文件的绝对路径。命中判定看 `mtime` + 字节数；平台自身的写操作（create /
   * update / delete）主动失效，所以正确性不依赖时间戳，手改文件也能凭 mtime 察觉。进程重启即清空。
   */
  private readonly summaryCache = new Map<string, { mtimeMs: number; size: number; summary: SessionSummary | null }>();
  constructor(private readonly agents: SessionAgentsProvider) {}
  private dirOf(agentRoot: string): string { return path.join(agentRoot, "sessions"); }
  private fileOf(agentRoot: string, id: string): string { return path.join(this.dirOf(agentRoot), `${id}.json`); }
  private async listAgents(): Promise<SessionAgent[]> {
    // 会话只需要根目录。走完整 `list()` 会把每个 Agent 都加载一遍（manifest + 一次 git 探版本），
    // 而调用方是 5 秒一次的会话列表轮询——那笔开销全是纯浪费（实测进程内 110ms → 10ms）。
    const agents = await (this.agents.listRoots ? this.agents.listRoots() : this.agents.list());
    for (const agent of agents) this.rootCache.set(agent.name, agent.root);
    return agents;
  }
  private async rootOf(name: string): Promise<string | undefined> { const cached = this.rootCache.get(name); if (cached) return cached; const agents = await this.listAgents(); return agents.find((agent) => agent.name === name)?.root; }
  /**
   * 写临时文件再 rename，保证读者永远看到完整 JSON —— 实现就是共用的 `writeFileAtomic`
   *（临时名 uuid 唯一、失败清临时文件、Windows 瞬时锁退避重试）。这里只留一层薄封装。
   *
   * 为什么不能自己再内联一份（2026-10-18 的教训）：这里曾是复制出来的第二份实现——临时名用
   * `pid + Date.now()`（同毫秒两次写撞名 → 后一个 rename 拿 ENOENT），没有失败清理、没有重试，
   * Windows 上 Defender 扫一下目标文件就让本轮存盘失败并丢回复。同一个策略在两处各写一遍，
   * 修一处漏一处，所以现在只留一份。
   *
   * 临时文件不带 `.json` 结尾，所以本类的目录扫描（list / summaries / counts）永远不会把它
   * 当成一个会话；进程半路被杀留下的 `.tmp-*` 同样如此。
   */
  private async atomicWrite(file: string, value: string): Promise<void> { await writeFileAtomic(file, value); }
  private sanitize(value: LegacySession): Session { delete value.environment; delete value.connectionId; return value; }
  async create(session: Session): Promise<void> { const root = await this.rootOf(session.agent); if (!root) throw new NotFoundError(`Session owner not found: ${session.agent}`); await mkdir(this.dirOf(root), { recursive: true }); const file = this.fileOf(root, session.id); try { await readFile(file, "utf8"); throw new Error(`Session already exists: ${session.id}`); } catch (error) { if (error instanceof Error && error.message.startsWith("Session already exists")) throw error; if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; } await this.atomicWrite(file, `${JSON.stringify(this.sanitize({ ...session } as LegacySession), null, 2)}\n`); this.summaryCache.delete(file); this.idCache.set(session.id, root); }
  async get(id: string): Promise<Session | null> { const cachedRoot = this.idCache.get(id); if (cachedRoot) { const hit = await this.readFrom(cachedRoot, id); if (hit) return hit; this.idCache.delete(id); } for (const agent of await this.listAgents()) { const found = await this.readFrom(agent.root, id); if (found) { this.idCache.set(id, agent.root); return found; } } return null; }
  private async readFrom(agentRoot: string, id: string): Promise<Session | null> { return this.readCandidate(this.fileOf(agentRoot, id), id); }
  /**
   * 读一份候选文件，**认不出会话就返回 `null`**（见 {@link parseSession}）：读不到照样是 `null`，
   * 只有真正的 IO 错误（EACCES/EMFILE…）才抛——那是环境问题，不该被当成「会话不存在」。
   */
  private async readCandidate(file: string, expectedId: string): Promise<Session | null> {
    let raw: string;
    try { raw = await readFile(file, "utf8"); } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
    const session = parseSession(raw, expectedId, file);
    return session ? this.sanitize(session as LegacySession) : null;
  }
  async update(session: Session): Promise<void> { const root = await this.rootOf(session.agent); if (!root) throw new NotFoundError(`Session owner not found: ${session.agent}`); await mkdir(this.dirOf(root), { recursive: true }); const sanitized = this.sanitize({ ...session } as LegacySession); const file = this.fileOf(root, session.id); sanitized.messages = await this.mergeMessages(file, sanitized.messages ?? []); await this.atomicWrite(file, `${JSON.stringify(sanitized, null, 2)}\n`); this.summaryCache.delete(file); this.idCache.set(session.id, root); }

  /**
   * Messages are append-only. A read-modify-write that raced a send (stop, rename, pin, another
   * writer) may be holding a transcript from **before** the user's message was persisted; writing it
   * back verbatim would erase that message from the session file — the conversation then looks like
   * the message was never sent. Merge anything already on disk by id instead.
   *
   * Incoming wins for the same id (status transitions must stick), and `createdAt` restores the
   * chronological order. There is no message-delete operation, so union is safe.
   */
  private async mergeMessages(file: string, incoming: SessionMessage[]): Promise<SessionMessage[]> {
    let existing: SessionMessage[] = [];
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as LegacySession;
      if (Array.isArray(parsed.messages)) existing = parsed.messages;
    } catch { return incoming; }
    if (!existing.length) return incoming;
    const byId = new Map<string, SessionMessage>();
    for (const message of existing) byId.set(message.id, message);
    for (const message of incoming) byId.set(message.id, message);
    return [...byId.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }
  async delete(id: string): Promise<void> { const root = this.idCache.get(id); if (root) { const file = this.fileOf(root, id); await rm(file, { force: true }); this.summaryCache.delete(file); this.idCache.delete(id); return; } for (const agent of await this.listAgents()) { const file = this.fileOf(agent.root, id); try { await rm(file, { force: true }); this.summaryCache.delete(file); this.idCache.delete(id); return; } catch {} } }
  async list(agent?: string, archived?: boolean): Promise<Session[]> {
    const agents = await this.listAgents();
    const owners = agent ? agents.filter((item) => item.name === agent) : agents;
    // 冷启动要读上千份会话正文，串行跑实测 ~200ms，而启动恢复要整表扫两次。按**文件**并发读
    // （与 `listSummaries` 同一个上限，同一份 `mapLimit`），判定与过滤语义完全不变。
    const targets: Array<{ root: string; file: string }> = [];
    for (const owner of owners) {
      const dir = this.dirOf(owner.root);
      await mkdir(dir, { recursive: true });
      for (const file of await sessionFileNames(dir)) targets.push({ root: owner.root, file: path.join(dir, file) });
    }
    const read = await mapLimit(targets, SUMMARY_READ_CONCURRENCY, (target) =>
      this.readCandidate(target.file, path.basename(target.file).slice(0, -SESSION_SUFFIX.length)));
    const sessions: Session[] = [];
    for (let index = 0; index < targets.length; index += 1) {
      // 目录里的一切都可能是别的 json（旁路文件、同步软件冲突副本、用户手丢的文件、坏快照）。
      // 认不出会话就跳过：一条陌生文件不该让整个会话列表（以及启动恢复）抛错。
      const session = read[index];
      if (!session) continue;
      if (agent && session.agent !== agent) continue;
      if (archived !== undefined && !!session.archived !== archived) continue;
      sessions.push(session);
      this.idCache.set(session.id, targets[index]!.root);
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Same shape as `list()`, minus the transcript — and cheap enough to call on a timer.
   *
   * Unchanged files are served from `summaryCache` after a `stat`, so a 1000-session poll costs a
   * `readdir` plus 1000 stats rather than reading and parsing ~130 MB of JSON.
   */
  async listSummaries(agent?: string, archived?: boolean): Promise<SessionSummary[]> {
    const agents = await this.listAgents();
    const owners = agent ? agents.filter((item) => item.name === agent) : agents;
    const summaries: SessionSummary[] = [];
    for (const owner of owners) {
      const dir = this.dirOf(owner.root);
      await mkdir(dir, { recursive: true });
      const files = await sessionFileNames(dir);
      const read = await mapLimit(files, SUMMARY_READ_CONCURRENCY, (file) => this.summaryOf(path.join(dir, file), owner));
      for (const summary of read) {
        if (!summary) continue;
        if (agent && summary.agent !== agent) continue;
        if (archived !== undefined && summary.archived !== archived) continue;
        summaries.push(summary);
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * One file to summary, through the cache; `null` when the file vanished between readdir and stat —
   * or when it is not a session at all (a sidecar, a stray copy, a corrupt snapshot). The negative
   * result is cached too, so a foreign `*.json` dropped into the directory is parsed once, not every
   * 5-second poll; fixing the file bumps `mtime`/size and it is picked back up.
   */
  private async summaryOf(file: string, owner: SessionAgent): Promise<SessionSummary | null> {
    let info;
    try { info = await stat(file); } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
    const cached = this.summaryCache.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.summary;
    const session = await this.readCandidate(file, path.basename(file).slice(0, -SESSION_SUFFIX.length));
    const summary = session ? toSummary(session) : null;
    this.summaryCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, summary });
    if (session) this.idCache.set(session.id, owner.root);
    return summary;
  }

  /**
   * Count session files per Agent: `readdir` only, never the file contents.
   *
   * 只数文件名的形状（`<id>.json`），所以一份名为 `broken.json` 的坏文件也会被算进去，而 `list()`
   * 会跳过它。数字差一换来「计数不起进程、不读 100MB 正文」——列表里的数字只是参考，不必与解析结果
   * 逐条对齐；反过来，为了对齐而在计数时读盘才真的会把轮询拖垮。
   */
  async countByAgent(): Promise<Map<string, number>> {
    const owners = await this.listAgents();
    const counts = new Map<string, number>();
    // 37 个目录的 `readdir` 互不依赖：串行只是白等 37 次往返（轮询路径，5 秒一次）。
    const lengths = await Promise.all(owners.map(async (owner) => {
      const dir = this.dirOf(owner.root);
      await mkdir(dir, { recursive: true });
      return (await sessionFileNames(dir)).length;
    }));
    owners.forEach((owner, index) => counts.set(owner.name, lengths[index]!));
    return counts;
  }

  /**
   * 每个 Agent 最近一次会话写入的时间戳（ms，session 文件的 mtime；原子写 + rename 会更新它）。
   * 只 `stat` 不读内容——目录排序用的"最近使用"，不值得为它反序列化整个会话。从未用过的不在 map 里。
   */
  async lastActivityByAgent(owners?: readonly SessionAgent[]): Promise<Map<string, number>> {
    const activity = new Map<string, number>();
    // `owners` 由调用方传：`/api/agent-ui` 手上已经有一份 Agent 列表，不必为它把每个 Agent
    // 再完整加载一遍（manifest + 版本号）。不传就退回自己列。
    for (const owner of owners ?? (await this.listAgents())) {
      const dir = this.dirOf(owner.root);
      await mkdir(dir, { recursive: true });
      const files = await sessionFileNames(dir);
      // 单目录里上千个文件时逐个 await 就是 500+ 次串行往返；只读 mtime，可以放心并发。
      const mtimes = await mapLimit(files, SUMMARY_READ_CONCURRENCY, async (name) => {
        try { return (await stat(path.join(dir, name))).mtimeMs; } catch { return 0; /* 文件在 readdir 与 stat 之间被删：跳过 */ }
      });
      let latest = 0;
      for (const mtime of mtimes) if (mtime > latest) latest = mtime;
      if (latest) activity.set(owner.name, latest);
    }
    return activity;
  }
}

export async function migrateLegacySessions(legacyDir: string, agents: SessionAgentsProvider): Promise<number> {
  let files: string[]; try { files = await sessionFileNames(legacyDir); } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0; throw error; }
  if (!files.length) return 0; const byName = new Map((await agents.list()).map((agent) => [agent.name, agent.root])); let migrated = 0;
  for (const file of files) {
    const source = path.join(legacyDir, file);
    let raw: string;
    try { raw = await readFile(source, "utf8"); } catch { continue; }
    // 同一个判据：认不出会话就**原地留着**。旧代码把解析不了的直接当「不属于任何 Agent」删掉，
    // 一个陌生 json 就这样在启动时被默默删了。
    const session = parseSession(raw, file.slice(0, -SESSION_SUFFIX.length), source) as LegacySession | null;
    if (!session) continue;
    const root = byName.get(session.agent);
    if (root) { await mkdir(path.join(root, "sessions"), { recursive: true }); delete session.environment; delete session.connectionId; await writeFileAtomic(path.join(root, "sessions", `${session.id}.json`), `${JSON.stringify(session, null, 2)}\n`); await rm(source, { force: true }); migrated += 1; } else await rm(source, { force: true });
  }
  return migrated;
}

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { platform } from "../../../platforms/index.js";
import { NotFoundError } from "../errors.js";
import type { ChannelAccount, ChannelConversationRecord, ChannelSessionRecordStore, ChannelSessionStore, ChannelStateStore, ChannelStore } from "./types.js";
import { validateAccount } from "./validate.js";
import { withFileLock } from "../fs-lock.js";

/**
 * 默认保护器：什么都不做。与 ModelConnectionStore 同口径——生产路径只有一处构造
 * （`server/platform.ts`）且必须传平台的保护器；这个默认值只是让测试不必构造平台层。
 */
const NO_PROTECTION = platform.secretProtector;

/** 模块级：同一进程里所有实例共用一个序号，跨进程由 pid 区分（同 schedule/store.ts 的坑）。 */
let tempSeq = 0;

/** Atomically replace a JSON file (temp + rename), never leaving a half-written file behind. */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${tempSeq += 1}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temp, file);
}

/** Tolerant read: a missing/broken file yields `null`, never a throw. */
async function readJson(file: string): Promise<unknown | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.warn(`[warn] ${path.basename(file)} 读不了，按空处理：${file}`);
    return null;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    console.warn(`[warn] ${path.basename(file)} 不是合法 JSON，按空处理：${file}`);
    return null;
  }
}

/**
 * File-backed channel store: `runtime/channels.json` — definitions only.
 *
 * `appSecret` 落盘封存、读出解开。解不开的封存值**原样保留**：换机器/换用户后 DPAPI 打不开，
 * 这时对外报空（诚实——现在确实用不了），但绝不能把用户唯一的凭据抹掉。
 */
export class FileChannelStore implements ChannelStore {
  private readonly file: string;
  private readonly protector: typeof NO_PROTECTION;
  /** 最近一次读到、但没解开的封存值：id → 落盘原文。写回时原样保留。 */
  private readonly unopened = new Map<string, string>();

  constructor(root: string, protector: typeof NO_PROTECTION = NO_PROTECTION) {
    this.file = path.join(root, "channels.json");
    this.protector = protector;
  }

  private openSecret(sealed: string, id: string): string {
    if (!sealed) return "";
    if (!this.protector.isSealed(sealed)) return sealed;
    const plain = this.protector.open(sealed);
    if (plain !== undefined) return plain;
    this.unopened.set(id, sealed);
    return "";
  }

  private sealSecret(plain: string, id: string): string {
    if (!plain) {
      // 空值有两种来历：真的没填，或者解不开。后者必须原样写回，否则凭据被永久抹掉。
      const kept = this.unopened.get(id);
      if (kept !== undefined) return kept;
      return plain;
    }
    if (this.protector.isSealed(plain)) return plain;
    return this.protector.seal(plain) ?? plain;
  }

  private async read(): Promise<ChannelAccount[]> {
    const parsed = await readJson(this.file);
    const list = (parsed as { accounts?: unknown } | null)?.accounts;
    if (!Array.isArray(list)) return [];
    const out: ChannelAccount[] = [];
    for (const entry of list) {
      const raw = entry && typeof entry === "object" ? { ...(entry as Record<string, unknown>) } : entry;
      const sealed = typeof (raw as { appSecret?: unknown })?.appSecret === "string" ? (raw as { appSecret: string }).appSecret : "";
      const id = typeof (raw as { id?: unknown })?.id === "string" ? (raw as { id: string }).id : "";
      const account = validateAccount(raw);
      if (!account.ok) {
        console.warn(`[warn] 跳过非法渠道账号（${account.reason}）：${JSON.stringify(entry).slice(0, 120)}`);
        continue;
      }
      account.account.appSecret = this.openSecret(sealed, id);
      out.push(account.account);
    }
    return out;
  }

  private async write(accounts: ChannelAccount[]): Promise<void> {
    const rows = accounts.map((account) => ({ ...account, appSecret: this.sealSecret(account.appSecret, account.id) }));
    await writeJsonAtomic(this.file, { accounts: rows });
  }

  async list(): Promise<ChannelAccount[]> {
    return this.read();
  }

  async get(id: string): Promise<ChannelAccount | null> {
    return (await this.read()).find((account) => account.id === id) ?? null;
  }

  // 整文件读改写必须串行：两个渠道同时保存时只剩一条，而调用方拿到的是「Channel not found」
  // 这种看不出原因的错（实测 4 并发 create 只活 1 条）。用与 job / schedule 同一把锁。
  async create(account: ChannelAccount): Promise<void> {
    await withFileLock(this.file, async () => {
      const accounts = await this.read();
      if (accounts.some((entry) => entry.id === account.id)) throw new Error(`Channel already exists: ${account.id}`);
      accounts.push(account);
      await this.write(accounts);
    });
  }

  async update(account: ChannelAccount): Promise<void> {
    await withFileLock(this.file, async () => {
      const accounts = await this.read();
      const index = accounts.findIndex((entry) => entry.id === account.id);
      if (index < 0) throw new NotFoundError(`Channel not found: ${account.id}`);
      accounts[index] = account;
      await this.write(accounts);
    });
  }

  async remove(id: string): Promise<void> {
    await withFileLock(this.file, async () => {
      const accounts = await this.read();
      const next = accounts.filter((entry) => entry.id !== id);
      if (next.length === accounts.length) throw new NotFoundError(`Channel not found: ${id}`);
      await this.write(next);
    });
  }
}

/** File-backed conversation map: `runtime/channel-sessions.json` — `{ [accountId]: { [key]: 记录 } }`.
 *
 * 存的是一条完整记录（第几段、上一段是谁），但**旧版存的是裸字符串 sessionId**：读盘必须两种都认，
 * 否则新代码回滚到旧版本时会把映射静默清空（旧解码器只认 `typeof === "string"`）。
 *
 * 写入是整文件读改写，所以所有变更都串行化：两个会话同时轮换时，后一个不能基于旧快照覆盖前一个。
 */
export class FileChannelSessionStore implements ChannelSessionRecordStore {
  private readonly file: string;
  /** 串行化闸：整文件读改写没有锁，只能自己排队。 */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.file = path.join(root, "channel-sessions.json");
  }

  private async read(): Promise<Record<string, Record<string, ChannelConversationRecord>>> {
    const parsed = await readJson(this.file);
    const raw = (parsed as { conversations?: unknown } | null)?.conversations;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, Record<string, ChannelConversationRecord>> = {};
    const fallbackCreatedAt = new Date(0).toISOString();
    for (const [accountId, entries] of Object.entries(raw as Record<string, unknown>)) {
      if (!entries || typeof entries !== "object") continue;
      const clean: Record<string, ChannelConversationRecord> = {};
      for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
        // 旧格式：裸字符串。补成第 1 段，没有可回退的上一段。
        if (typeof value === "string" && value) {
          clean[key] = { sessionId: value, generation: 1, previous: [], createdAt: fallbackCreatedAt };
          continue;
        }
        if (!value || typeof value !== "object") continue;
        const record = value as Partial<ChannelConversationRecord>;
        if (typeof record.sessionId !== "string" || !record.sessionId) continue;
        clean[key] = {
          sessionId: record.sessionId,
          generation: typeof record.generation === "number" && record.generation > 0 ? Math.trunc(record.generation) : 1,
          previous: Array.isArray(record.previous) ? record.previous.filter((id): id is string => typeof id === "string" && Boolean(id)) : [],
          createdAt: typeof record.createdAt === "string" && record.createdAt ? record.createdAt : fallbackCreatedAt,
          ...(record.rotatedAt ? { rotatedAt: record.rotatedAt } : {}),
          ...(record.rotationReason ? { rotationReason: record.rotationReason } : {}),
          ...(record.handoff === "pending" || record.handoff === "done" ? { handoff: record.handoff } : {}),
        };
      }
      out[accountId] = clean;
    }
    return out;
  }

  private async write(all: Record<string, Record<string, ChannelConversationRecord>>): Promise<void> {
    await writeJsonAtomic(this.file, { conversations: all });
  }

  /** 串行化的整文件读改写：读、改、写跑在同一条链上，别的写入者会在它后面排队。 */
  private mutate<T>(fn: (all: Record<string, Record<string, ChannelConversationRecord>>) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const all = await this.read();
      const result = fn(all);
      await this.write(all);
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async get(accountId: string, conversationKey: string): Promise<string | undefined> {
    return (await this.read())[accountId]?.[conversationKey]?.sessionId;
  }

  async set(accountId: string, conversationKey: string, sessionId: string): Promise<void> {
    await this.mutate((all) => {
      const current = all[accountId]?.[conversationKey];
      all[accountId] = {
        ...(all[accountId] ?? {}),
        [conversationKey]: { sessionId, generation: current?.generation ?? 1, previous: current?.previous ?? [], createdAt: current?.createdAt ?? new Date().toISOString() },
      };
    });
  }

  async getRecord(accountId: string, conversationKey: string): Promise<ChannelConversationRecord | undefined> {
    return (await this.read())[accountId]?.[conversationKey];
  }

  async setRecord(accountId: string, conversationKey: string, record: ChannelConversationRecord): Promise<void> {
    await this.mutate((all) => {
      all[accountId] = { ...(all[accountId] ?? {}), [conversationKey]: record };
    });
  }

  async records(accountId: string): Promise<Record<string, ChannelConversationRecord>> {
    return { ...((await this.read())[accountId] ?? {}) };
  }

  async clear(accountId: string, conversationKey?: string): Promise<void> {
    await this.mutate((all) => {
      if (!all[accountId]) return;
      if (conversationKey === undefined) delete all[accountId];
      else {
        delete all[accountId][conversationKey];
        if (!Object.keys(all[accountId]).length) delete all[accountId];
      }
    });
  }

  async entries(accountId: string): Promise<Record<string, string>> {
    const records = (await this.read())[accountId] ?? {};
    const out: Record<string, string> = {};
    for (const [key, record] of Object.entries(records)) out[key] = record.sessionId;
    return out;
  }
}

/**
 * File-backed adapter state: `runtime/channel-state.json` — `{ [accountId]: { [key]: value } }`。
 *
 * 只装适配器自己的东西（典型是微信长轮询游标）——它是"平台跑过到哪了"，不是用户配的任何东西，
 * 所以和 `channels.json` 分开存，删渠道时一起清掉。写失败只警告：状态丢了顶多重拉一遍，
 * 不该把一条入站消息弄丢。
 */
export class FileChannelStateStore implements ChannelStateStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "channel-state.json");
  }

  private async read(): Promise<Record<string, Record<string, string>>> {
    const parsed = await readJson(this.file);
    const raw = (parsed as { state?: unknown } | null)?.state;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, Record<string, string>> = {};
    for (const [accountId, entries] of Object.entries(raw as Record<string, unknown>)) {
      if (!entries || typeof entries !== "object") continue;
      const clean: Record<string, string> = {};
      for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
        if (typeof value === "string") clean[key] = value;
      }
      out[accountId] = clean;
    }
    return out;
  }

  private async write(all: Record<string, Record<string, string>>): Promise<void> {
    try {
      await writeJsonAtomic(this.file, { state: all });
    } catch (error: unknown) {
      console.warn(`[warn] channel-state.json 写失败：${error instanceof Error ? error.message : error}`);
    }
  }

  async get(accountId: string, key: string): Promise<string | undefined> {
    return (await this.read())[accountId]?.[key];
  }

  async set(accountId: string, key: string, value: string): Promise<void> {
    // 微信的轮询游标就存在这里：并发整份写回会让游标回退，重启后旧消息被当成新消息重放一轮。
    await withFileLock(this.file, async () => {
      const all = await this.read();
      all[accountId] = { ...(all[accountId] ?? {}), [key]: value };
      await this.write(all);
    });
  }

  async clear(accountId: string, key?: string): Promise<void> {
    await withFileLock(this.file, async () => {
      const all = await this.read();
      if (!all[accountId]) return;
      if (key === undefined) delete all[accountId];
      else {
        delete all[accountId][key];
        if (!Object.keys(all[accountId]).length) delete all[accountId];
      }
      await this.write(all);
    });
  }
}

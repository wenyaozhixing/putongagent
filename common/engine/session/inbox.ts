import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../agent/atomic-write.js";

/**
 * 会话的待汇报收件箱：**一段回合正在跑时**攒下来的平台回合（几乎都是后台任务结束的回报）。
 *
 * 为什么单独一个文件，而不是 `Session` 上的一个字段：
 *
 * 会话记录是「整份快照覆盖写」（`FileSessionStore.update`），而一个回合计里会拿着开跑时的旧
 * 快照回写一次（比如重建 runtime session 时补 `assetsFingerprint`）。收件箱若在那份旧快照里，
 * 后台任务刚写进去的回报会被这一写抹掉——而这类丢失是静默的：任务结束了、退出码有了，却永远
 * 不会被讲到。`messages` 靠 append-only 合并躲过同一类事故（见 `mergeMessages`），收件箱没有
 * 那种天然幂等，所以给它一个**不与会话快照竞争**的落点。
 *
 * 写入串行化按会话做：同一进程内的读-改-写不会互相覆盖；跨进程并发不在支持范围内（平台只有
 * 一个写入者）。
 */
export interface SessionInboxItem {
  id: string;
  /** 等会话空闲后要执行的那一轮的完整指令。 */
  instruction: string;
  /**
   * 一句话说清「这是哪件事」。只出现在**最后一种情况**里：这条汇报试满次数仍没说出来时，
   * 平台要留下一条人话说明（不能只说「有 N 条后台结果」——用户得知道是哪几件）。
   */
  notice: string;
  createdAt: string;
  /**
   * 这件事被递进上下文几次（`primary` 轮之外都算，见 {@link noteInboxOffered}）。缺省按 0 处理。
   */
  offers?: number;
  /**
   * 用户按了「停止」：不要再自动开口，留到他下一次发言时一并说。
   *
   * 落盘而不是只放内存：重启/部署后进程里的 `suppressedReports` 会丢，盘上的「别说」不能跟着丢。
   * 新到的结果不带这个标记（新事件值得说）；用户一开口就整批清掉。
   */
  muted?: boolean;
  /**
   * 幂等键：同一个 key 在收件箱里只允许存在一条（见 {@link appendInboxOnce}），说出口后记进
   * {@link readSaidKeys} 的账本。生产方（后台任务的回调）用它把「重试」与「重复汇报」分开。
   *
   * 为什么必须有：等待器对「先落盘再叫醒」的失败按退避重试，宁可多叫一次也不肯丢；重启后那条
   * `firing` 也会被当成「还没叫醒」再叫一次——两条路都会把同一件事递两遍。同一件事说两遍比晚几秒
   * 贵得多：它要占一整轮、烧一次全量上下文，用户还得读第二遍。
   */
  key?: string;
  /**
   * 只是**事实**，不是「有事要汇报」：不唤醒任何人，等这个会话下一次自然开口时跟着那一轮进上下文
   * （见 `SessionService.queueNotice`）。
   *
   * 与 `muted` 的区别：`muted` 是「用户叫停过，先别说」，`quiet` 是「这件事本来就不值一轮」——
   * 用户没说停，平台也不该为它开回合。单独一个标记而不是靠调用方自觉，是因为补发器、重启扫尾、
   * 取消归档这三条路都会「看到有待汇报就排一轮」，少一处判据就等于白说。
   */
  quiet?: boolean;
}

/** 同一个会话的收件箱与「已说账本」共用这把锁：两个文件的读-改-写都不许并发落到同一个会话上。 */
function lockKey(agentRoot: string, sessionId: string): string {
  return `${agentRoot}\u0000${sessionId}`;
}

/**
 * 一条待汇报要「被提过几次」才算送到。
 *
 * 专为说这件事开的一轮（`primary`）说完就结清——那句回复就是用户读到的东西。但另外两种轮次里，
 * 这句话只是顺带携带（用户自己那一轮问的是别的事，重启核验只关心部署），平台无法验证它到底提没提：
 * 只算一次「提过」，下一次再提一次才结清。宁可多说一遍，不可静默弄丢。
 */
export const INBOX_OFFER_LIMIT = 2;

const locks = new Map<string, Promise<unknown>>();

/** 同一个会话的收件箱读改写排队执行，绝不并发落到同一个文件上。 */
async function serial<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  // 前一个失败也不能毒化后面所有等待者，所以成功/失败都要接着跑。
  const next: Promise<T> = previous.then(run, run);
  const tail = next.then(() => undefined, () => undefined);
  locks.set(key, tail);
  try {
    return await next;
  } finally {
    // 只有链条尾部才能清理，否则会抹掉别人的排队位。
    if (locks.get(key) === tail) locks.delete(key);
  }
}

export function inboxFile(agentRoot: string, sessionId: string): string {
  return path.join(agentRoot, "sessions", `${sessionId}.inbox.json`);
}

/**
 * 读收件箱。文件不存在就是空。
 *
 * 文件**坏掉**不能也当成空：那是「这一批后台结果永远没人说」的静默丢失。所以把它原样改名留档，
 * 再写一条**看得见的待办**（告诉用户这件事），链路本身不因为读不通一个队列就整条失败。
 */
export async function readInbox(agentRoot: string, sessionId: string): Promise<SessionInboxItem[]> {
  const file = inboxFile(agentRoot, sessionId);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    // **只有「文件不存在」才是空。** 其它读错误（EMFILE / EACCES / EISDIR / EIO）必须往上抛：
    // 下面的读-改-写（append/consume/noteOffered）会把它当成空写回，把整条队列 rm 或覆盖掉——
    // 一次瞬时读失败就变成整批后台结果无声消失。
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error("收件箱内容不是一个数组");
    return parsed.filter((item): item is SessionInboxItem =>
      Boolean(item) && typeof (item as SessionInboxItem).instruction === "string" && typeof (item as SessionInboxItem).id === "string");
  } catch (error) {
    const kept = `${file}.corrupt-${Date.now()}`;
    await rename(file, kept).catch(() => undefined);
    console.warn(`[session] 收件箱解析失败，已原样留档到 ${kept}：${error instanceof Error ? error.message : String(error)}`);
    // 也不能就这么当空：这一批后台结果从此再没人说，用户也永远不知道发生过。留一条**看得见**的
    // 待办，让平台在下一轮里把这件事告诉用户（原件已经原样留档，可人工找回）。
    const notice: SessionInboxItem = {
      id: randomUUID(),
      instruction: `【平台通知】这个会话的待汇报收件箱文件损坏（内容不是合法的 JSON），已原样留档到 ${kept}。`
        + "请告诉用户：那一批后台结果没能自动汇报，需要时可以从这个文件里找回；其余对话不受影响。",
      notice: "待汇报收件箱损坏（原件已留档）",
      createdAt: new Date().toISOString(),
    };
    await writeInbox(agentRoot, sessionId, [notice]).catch(() => undefined);
    return [notice];
  }
}

async function writeInbox(agentRoot: string, sessionId: string, items: SessionInboxItem[]): Promise<void> {
  const file = inboxFile(agentRoot, sessionId);
  if (!items.length) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(items, null, 2)}\n`);
}

/** 追加待汇报项，返回追加后的全量（调用方用来判断要不要立刻提示用户）。 */
export async function appendInbox(agentRoot: string, sessionId: string, items: SessionInboxItem[]): Promise<SessionInboxItem[]> {
  if (!items.length) return readInbox(agentRoot, sessionId);
  return serial(lockKey(agentRoot, sessionId), async () => {
    const all = [...(await readInbox(agentRoot, sessionId)), ...items];
    await writeInbox(agentRoot, sessionId, all);
    return all;
  });
}

/**
 * 追加一条**带幂等键**的待汇报，返回磁盘上到底是不是新加的。
 *
 * 判重与追加在同一把锁里：两个来源（一次退避重试、重启后的第二次叫醒）同时进来时只有一个能加进去，
 * 另一个拿到 `false` 就不再为它开会话——同一件事不会被说两遍。
 */
export async function appendInboxOnce(agentRoot: string, sessionId: string, item: SessionInboxItem & { key: string }): Promise<boolean> {
  return serial(lockKey(agentRoot, sessionId), async () => {
    const all = await readInbox(agentRoot, sessionId);
    if (all.some((existing) => existing.key === item.key)) return false;
    await writeInbox(agentRoot, sessionId, [...all, item]);
    return true;
  });
}

/**
 * 记一条**不唤醒**的事实（`quiet`），并让同一个键的旧值被新值覆盖。
 *
 * 两种判重刻意不一样：
 * - 键还在收件箱里（**没说出口**）→ 就地覆盖。这是状态类事实（「当前模型连接是 X」），旧的没被读到
 *   就已经过期了，留着只会让下一轮读到两条互相矛盾的事实。
 * - 键已经说出口（在 {@link readSaidKeys} 的账本里）→ **追加一条新的**。值是在说出口之后才变的，
 *   那就必须再说一遍，否则那次变更永远没人知道。
 *
 * 返回 `appended` 只给调用方做统计/日志用：这条路径**永远不唤醒**会话，不需要它来决定开不开回合。
 */
export async function upsertInboxQuiet(
  agentRoot: string,
  sessionId: string,
  input: { key: string; instruction: string; notice?: string },
): Promise<{ item: SessionInboxItem; appended: boolean }> {
  return serial(lockKey(agentRoot, sessionId), async () => {
    // 账本与收件箱一起读：两者中间没有 await，读到的必定是同一时刻的一致快照。
    const all = await readInbox(agentRoot, sessionId);
    const said = await readSaidKeys(agentRoot, sessionId);
    const now = new Date().toISOString();
    const notice = input.notice?.trim() || input.instruction.replace(/\s+/g, " ").slice(0, 80);
    const index = said.has(input.key) ? -1 : all.findIndex((entry) => entry.key === input.key);
    if (index < 0) {
      const item: SessionInboxItem = { id: randomUUID(), instruction: input.instruction, notice, createdAt: now, quiet: true, key: input.key };
      await writeInbox(agentRoot, sessionId, [...all, item]);
      return { item, appended: true };
    }
    // 就地覆盖：id 不变（可能已经有别的地方拿着它），`offers` 归零——新值还没被读过一次。
    const replaced: SessionInboxItem = { ...all[index]!, instruction: input.instruction, notice, createdAt: now, offers: undefined };
    const next = [...all];
    next[index] = replaced;
    await writeInbox(agentRoot, sessionId, next);
    return { item: replaced, appended: false };
  });
}

/**
 * 标记这些项「已经交给 Agent 了」——按 id 逐条移除，而不是把文件清空。
 *
 * 清空是错的：补发是一轮真实回合，跑起来要几十毫秒；这期间又结束一个后台任务时，它新追加的
 * 项会被清空操作一并抹掉。按 id 移除只放行**读过的那批**，新到的一个不动。
 *
 * 调用时机也刻意放在回合**已经跑起来之后**（见 `SessionService.drainInbox`）：宁可进程在
 * 半路被杀、重启后把同一批汇报再说一次，也不能因为「先删后跑、跑挂了」而永远不说。
 */
export async function consumeInbox(agentRoot: string, sessionId: string, ids: Iterable<string>): Promise<void> {
  const done = new Set(ids);
  if (!done.size) return;
  await serial(lockKey(agentRoot, sessionId), async () => {
    const all = await readInbox(agentRoot, sessionId);
    const rest = all.filter((item) => !done.has(item.id));
    await writeInbox(agentRoot, sessionId, rest);
    // 说出口的才从「待说」区退出、进「已说」区：幂等键的判据就是「这句话到底说没说出口过」。
    const said = [...new Set(all.filter((item) => done.has(item.id) && item.key).map((item) => item.key as string))];
    if (said.length) await markSaid(agentRoot, sessionId, said);
  });
}

/**
 * 「已说账本」：这一条（幂等键）已经真的说进某一轮上下文了。
 *
 * 与收件箱分开存：收件箱是**待说**，说出口就删；账本记的是**说过**，所以它在收件箱清空之后还必须
 * 活着——重试与重启后的第二次叫醒就是靠它认出「这件事已经报过了」。
 *
 * 规模有界：只留最近 {@link SAID_LIMIT} 条、只留 {@link SAID_TTL_MS} 以内的。丢了一条老账最坏的
 * 结果是同一件事再说一遍，不是把结果丢掉。
 */
export const SAID_LIMIT = 200;
/** 账本条目保留时长：比任何合理的重试窗口都长（等待器的退避总共约 42 分钟）。 */
export const SAID_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function saidFile(agentRoot: string, sessionId: string): string {
  return path.join(agentRoot, "sessions", `${sessionId}.said.json`);
}

interface SaidEntry { key: string; at: string }

/** 账本坏了当成空的：它只是判重用的加速表，读不通的代价是多说一遍，不是把结果丢掉。 */
async function readSaidFile(file: string): Promise<SaidEntry[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is SaidEntry => Boolean(entry) && typeof (entry as SaidEntry).key === "string");
  } catch {
    console.warn(`[session] 已说账本解析失败，按空处理（最坏结果：同一件事再说一遍）：${file}`);
    return [];
  }
}

/** 这些幂等键说过没有。读失败时**抛**（不静默当成没说）——当成没说就会再说一遍。 */
export async function readSaidKeys(agentRoot: string, sessionId: string): Promise<Set<string>> {
  const entries = await readSaidFile(saidFile(agentRoot, sessionId));
  const cutoff = Date.now() - SAID_TTL_MS;
  return new Set(entries.filter((entry) => (Date.parse(entry.at) || 0) > cutoff).map((entry) => entry.key));
}

/** 记下这些键已经说出口。调用方必须已经持有会话锁（{@link consumeInbox} 内），所以这里不再加锁。 */
async function markSaid(agentRoot: string, sessionId: string, keys: string[]): Promise<void> {
  const file = saidFile(agentRoot, sessionId);
  const cutoff = Date.now() - SAID_TTL_MS;
  const existing = (await readSaidFile(file)).filter((entry) => (Date.parse(entry.at) || 0) > cutoff);
  const known = new Set(existing.map((entry) => entry.key));
  const at = new Date().toISOString();
  const next = [...existing, ...keys.filter((key) => !known.has(key)).map((key) => ({ key, at }))].slice(-SAID_LIMIT);
  // 全空就删文件：没说过任何话的会话不该在盘上留下一个空账本。
  if (!next.length) { await rm(file, { force: true }); return; }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * 记下「这件事已经递进某一轮上下文」——只给**顺手带上**这句话的轮次用（见 {@link INBOX_OFFER_LIMIT}）。
 *
 * 返回更新后的全量，调用方据此判断哪些项已经提够次数、可以结清。
 */
export async function noteInboxOffered(
  agentRoot: string,
  sessionId: string,
  ids: Iterable<string>,
): Promise<SessionInboxItem[]> {
  const offered = new Set(ids);
  if (!offered.size) return readInbox(agentRoot, sessionId);
  return serial(`${agentRoot}\u0000${sessionId}`, async () => {
    const all = await readInbox(agentRoot, sessionId);
    const next = all.map((item) => (offered.has(item.id) ? { ...item, offers: (item.offers ?? 0) + 1 } : item));
    await writeInbox(agentRoot, sessionId, next);
    return next;
  });
}

/**
 * 整批标记/解除「用户已叫停自动汇报」。
 *
 * 与 `appendInbox` 共用同一把会话锁；读失败会往上抛（绝不把空写回）。新到的项不带 `muted`，
 * 所以「新事件值得说」这件事不需要额外的解除动作。
 */
export async function setInboxMuted(agentRoot: string, sessionId: string, muted: boolean): Promise<void> {
  await serial(lockKey(agentRoot, sessionId), async () => {
    const all = await readInbox(agentRoot, sessionId);
    if (!all.length) return;
    await writeInbox(agentRoot, sessionId, all.map((item) => ({ ...item, muted: muted || undefined })));
  });
}

/** 删除收件箱（会话被删除时调用，和它的附件、草稿一起走）。走同一个锁，免得删完又被排队的写建回来。 */
export async function removeInbox(agentRoot: string, sessionId: string): Promise<void> {
  await serial(lockKey(agentRoot, sessionId), async () => {
    await rm(inboxFile(agentRoot, sessionId), { force: true });
    await rm(saidFile(agentRoot, sessionId), { force: true });
  });
}

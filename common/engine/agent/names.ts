import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import type { AgentManifest } from "./types.js";
import { AgentWorkspace } from "./workspace.js";
import { BREAKING_TEXT_RE } from "../../../platforms/index.js";
import { ConflictError, InvalidInputError } from "../errors.js";

/**
 * 一个 Agent 有两个名字，规则都在这个文件里：
 *
 * - **身份名**（`manifest.name` = 工作区目录名）：唯一、不可改，是路径 / 派发 / 所有接口的键。
 * - **显示名**（`manifest.display_name`）：给人看的，可空，空了回退身份名。
 *
 * 两者**共用一个命名空间**（见 {@link assertNameAvailable}）：人看到任何一个名字都会以为那是一个
 * Agent，允许「显示名撞别人身份名」就等于让「我要派给 X」变成猜谜。所有会改名字的路径
 * （创建 / 派生 / 改名 / 导入）都必须在这套规则下走一遍，并且查重与落盘要拿同一把锁
 * （{@link acquireNameLock}）——否则两路并发都能通过查重，落地成两个同名 Agent。
 */

/** 显示名上限：够写中文名/团队昵称，又能稳稳落在一行卡片、一个 tab、一条侧栏里。 */
export const DISPLAY_NAME_MAX = 32;

/**
 * 读 manifest 里的显示名，**宽容**：缺失、不是字符串（旧版本写的数字 / 手改坏）、全空白都当「没设」。
 *
 * 这里不能写成 `manifest.display_name?.trim()`：字段被改成数字时那一行会抛，而 `list()` 把抛异常的
 * Agent 当作坏工作区跳过——一个字段的格式问题就让整个 Agent 从界面上消失。
 */
export function manifestDisplayName(manifest: AgentManifest | undefined | null): string | null {
  const raw = manifest?.display_name;
  if (typeof raw !== "string") return null;
  // 读侧也要过一遍校验（手改 / 老版本写入的值）：带换行的显示名会原样进每轮身份段与卡片。
  return validDisplayName(raw);
}

/**
 * 读 manifest 里的说明，**同校正**：老数据与导入包里可能已经躺着换行 / 零宽字符，
 * 而说明是裸插进身份段的一行（`- 说明：${description}`）——注入前必须压成一行。
 */
export function manifestDescription(manifest: AgentManifest | undefined | null): string | null {
  const raw = manifest?.description;
  if (typeof raw !== "string") return null;
  return normalizeDescription(raw) || null;
}

/**
 * 规范化用户写的说明：**压成一行**，不报错。
 *
 * 说明是裸插进每轮身份段的一行（`- 说明：${description}`），所以任何能断开一行结构的字符
 * （换行 / 行分隔符 / 零宽与双向覆盖 / 反引号）都必须消失——但它们**被替换成空格**，而不是
 * 变成一条「写不进去」的错误：
 *
 * - 创建对话框把用户写的「目标」多行文本**直接当说明传进来**（`home.tsx` → `api.agents.create(name, goal, goal)`），
 *   编辑对话框的说明也是多行 textarea。报错等于「把目标写清楚反而建不出 Agent」，用户只会看到
 *   「创建智能体失败」（2026-11-07 截图的那次）。
 * - 读侧一直是这个口径（{@link manifestDescription}）——存量脏值本来就被压成一行。写侧与读侧
 *   口径不一致时，存进去的值与读出来的值不同，用户会以为「改了没保存」。
 *
 * 防注入的口径没有放松：换行照样活不下来，压完之后仍然是一行、仍然伪造不出
 * 「- 事实：…」这种条目。可见字符一个不折叠（说明比显示名长得多，折叠会毁掉语义）。
 */
export function normalizeDescription(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]+/gu, " ").replace(/\s+/g, " ").trim();
}

/**
 * 元智能体的可见名（界面上那个中文名）不属于 `manifest.display_name`，但**同样占用命名空间**：
 * 否则可以建一个真叫「元智能体」的 Agent，首页两张同名卡，`dispatch 元智能体` 还会派给新建的那个。
 * 这里只收「不看语言」的那一份：中文名与英文名都算，避免中文用户建完英文用户又撞一次。
 */
export const BUILTIN_DISPLAY_NAMES: Readonly<Record<string, readonly string[]>> = {
  "meta-agent": ["元智能体", "Meta Agent"],
};

/** 一个身份名对应的「内置可见名」（没有则空数组）。 */
export function builtinDisplayNames(identity: string): readonly string[] {
  return BUILTIN_DISPLAY_NAMES[identity] ?? [];
}

/**
 * 名字里那些「看起来一模一样、实际是两个码位」的东西：零宽空格/连字符、双向覆盖符、变体选择符。
 * `trim()` 与 `toLowerCase()` 都不会动它们——实测 `"平台测试员\u200b"` 能绕过查重，造出两张同形卡。
 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

/** 去掉不可见格式字符，并把全角/兼容字符归一（NFKC）：`Ａ` → `A`、`㎏` → `kg`。 */
function fold(value: string): string {
  return value.normalize("NFKC").replace(INVISIBLE, "");
}

/**
 * 校验并规范化用户写的显示名。
 *
 * 控制字符（含换行、制表）一律拒：显示名会原样进每轮的身份提示段（`session/injection.ts`），
 * 一个换行就能在里面伪造出「- 事实：…」这样的条目；同理它也会进 tab 标题与卡片。
 * 前后空白去掉而不是保留——`「  小助手 」` 与 `小助手` 在界面上没有区别，留着只会造出两个名字。
 */
export function normalizeDisplayName(value: string): string {
  const text = fold(value).trim();
  if (!text) throw new InvalidInputError("显示名不能为空");
  // 控制符 / 格式符（含零宽与双向覆盖）/ 行分隔符 / 反引号：都会原样进每轮身份段。
  if (BREAKING_TEXT_RE.test(text)) throw new InvalidInputError("显示名不能包含换行、控制字符或不可见字符");
  // 名字叫得出来却派不到：`load()` 先按身份名口径校验，带 `/` 的显示名永远解不成 Agent。
  if (/[/\\]/.test(text) || text === "." || text === "..") throw new InvalidInputError("显示名不能包含路径分隔符");
  if (text.length > DISPLAY_NAME_MAX) throw new InvalidInputError(`显示名不能超过 ${DISPLAY_NAME_MAX} 个字符`);
  return text;
}

/** 校验失败返回 `null`：导入这种「在看别人的数据」的场景，一个坏字段不该让整包导不进来。 */
export function validDisplayName(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return normalizeDisplayName(value);
  } catch {
    return null;
  }
}

/**
 * 名字比较的键：归一（NFKC）+ 去不可见字符 + 去空白 + 大小写不敏感。
 * `Platform-Tester`、`platform-tester`、`平台测试员\u200b` 的「同形」版本都会落到同一个键上。
 */
export function nameKey(value: string): string {
  // 连续空白也折叠成一个空格：`平台  测试员` 与 `平台 测试员` 在 HTML 里是同一个样子（空白折叠），
  // 只 `trim()` 会造出两张看起来完全一样的卡。
  return fold(value).replace(/\s+/g, " ").trim().toLowerCase();
}

export interface NameEntry {
  identity: string;
  display: string;
}

/** 所有 Agent 的身份名与生效显示名（只读 manifest，不起 git——校验要快且不依赖 git）。 */
export async function nameEntries(agentsRoot: string): Promise<NameEntry[]> {
  // 读不到不等于不存在：查重是「读全部 → 判断 → 写一个 manifest」，读失败当成空目录就等于静默放行。
  // 实测一个临时坏目录 / 一个掉线的网络盘就能让 `isNameFree("元智能体")` 返回 true，下一行就把别人的名字抢了。
  // 名字服务不可用时宁可直接报错（对方拿到 500 而不是一张同名卡）。
  let entries;
  try {
    entries = await readdir(agentsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // 还没建过 Agent：确实没有
    throw new Error(`名字服务不可用：读不到 Agent 目录 ${agentsRoot}（${error instanceof Error ? error.message : String(error)}）`);
  }
  const out: NameEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const manifest = await new AgentWorkspace(path.join(agentsRoot, entry.name)).readManifest().catch((error: unknown) => {
      // 目录里没有 manifest = 不是 Agent（拉了一半的残留目录），可以跳过；
      // 读得到但解析不了的 manifest = 这个 Agent 还在，名字还被占着——跳过就等于把名字释放给别人。
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`名字服务不可用：${entry.name} 的 manifest 读不出来（${error instanceof Error ? error.message : String(error)}）`);
    });
    if (!manifest?.name) continue;
    // 没设显示名时，生效的可见名就是「内置可见名」（元智能体）或身份名——查重必须按**人看到的**名字算。
    out.push({ identity: manifest.name, display: manifestDisplayName(manifest) ?? builtinDisplayNames(manifest.name)[0] ?? manifest.name });
  }
  return out;
}

/**
 * 候选名字撞了谁：返回「是谁的哪种名字」，没撞返回 `undefined`。
 *
 * `exceptName` 是「这次操作的那个 Agent」的身份名——它自己的两个名字不算冲突。
 */
export async function findNameConflict(agentsRoot: string, candidate: string, exceptName?: string): Promise<string | undefined> {
  const key = nameKey(candidate);
  const wanted = fold(candidate).trim();
  for (const entry of await nameEntries(agentsRoot)) {
    if (exceptName && entry.identity === exceptName) continue;
    const aliases = [entry.display, ...builtinDisplayNames(entry.identity)];
    const kind = nameKey(entry.identity) === key ? "身份名" : aliases.some((alias) => nameKey(alias) === key) ? "显示名" : undefined;
    if (!kind) continue;
    // 报「谁占着」，而不是把自己的名字回显给自己：候选名 = 对方的身份名时，旧文案是
    // 「「platform-tester」是智能体「platform-tester」的身份名」，用户看不出下一步该做什么。
    const owner = aliases[0] && nameKey(aliases[0]) !== nameKey(entry.identity) ? `${aliases[0]}（身份名 ${entry.identity}）` : entry.identity;
    return `名字已被占用：「${wanted}」已是智能体「${owner}」的${kind}，请换一个名字`;
  }
  return undefined;
}

/** 同上，撞了就抛 {@link ConflictError}（server 层映射成 409，前端能分清「没有」和「不行」）。 */
export async function assertNameAvailable(agentsRoot: string, candidate: string, exceptName?: string): Promise<void> {
  const conflict = await findNameConflict(agentsRoot, candidate, exceptName);
  if (conflict) throw new ConflictError(conflict);
}

export async function isNameFree(agentsRoot: string, candidate: string, exceptName?: string): Promise<boolean> {
  return (await findNameConflict(agentsRoot, candidate, exceptName)) === undefined;
}

/**
 * 名字改动的互斥锁：**进程内串行 + 进程间文件锁**。
 *
 * 查重是「读全部 manifest → 判断 → 写一个 manifest」，两步之间只要有第二路并发进来，两边都会
 * 认为自己是唯一合法的。名字是全局唯一资源，所以这一段必须串行：拿锁 → 查重 + 落盘 → 放锁。
 *
 * 只锁进程内是不够的（2026-10-30 实测两条路都通过查重、落地成两张同名卡）：
 * 服务端与 `cli/agents.js import|import` 是**两个进程**，各自持有自己的 `lockTail`，
 * 于是在 `<agentsRoot>/.platform/name.lock` 上再抢一把文件锁（`wx` 原子创建）。
 * 文件锁内容带 pid/host：持有者进程已经没了（kill -9 / 断电）的锁可以直接接管；
 * 活着的一直等到超时，报「忙」而不是无限挂起（导入里的 git 卡在慢盘上时，以前会把全平台的名字写入卡死）。
 */
const NAME_LOCK_FILE = path.join(".platform", "name.lock");
/** 等锁上限：一次改名/导入的正常耗时在秒级；超过这个数说明对方干死了，报错比挂着强。 */
const NAME_LOCK_WAIT_MS = 10_000;
const NAME_LOCK_POLL_MS = 40;
/** 连持有者信息都读不到（写到一半）时的兜底：超过这个年龄就当它死了。 */
const NAME_LOCK_STALE_MS = 120_000;

let lockTail: Promise<void> = Promise.resolve();
/** 本进程已持有的根（重入计数）：同一进程里嵌套拿锁不能自己把自己锁死。 */
const heldByThisProcess = new Map<string, number>();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

function lockPath(agentsRoot: string): string {
  return path.join(agentsRoot, NAME_LOCK_FILE);
}

/** 持有者已死（同机 pid 没了）或锁太老 → 删掉它，返回 true 表示可以立刻重试。 */
async function clearIfStale(file: string): Promise<boolean> {
  const info = await readFile(file, "utf8").then((raw) => JSON.parse(raw) as { pid?: number; host?: string }).catch(() => undefined);
  const age = await stat(file).then((s) => Date.now() - s.mtimeMs).catch(() => Number.POSITIVE_INFINITY);
  const holderGone = info !== undefined
    && info.host === hostname()
    && typeof info.pid === "number"
    && !(() => { try { process.kill(info.pid!, 0); return true; } catch { return false; } })();
  if (!holderGone && !(Number.isFinite(age) && age > NAME_LOCK_STALE_MS)) return false;
  await rm(file, { force: true });
  return true;
}

async function acquireFileLock(agentsRoot: string): Promise<void> {
  const file = lockPath(agentsRoot);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + NAME_LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(file, JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() }), { encoding: "utf8", flag: "wx" });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (await clearIfStale(file)) continue;
    if (Date.now() >= deadline) throw new ConflictError(`另一个进程正在改名或导入（名字锁已占用 ${NAME_LOCK_WAIT_MS / 1000} 秒），请稍后重试`);
    await sleep(NAME_LOCK_POLL_MS);
  }
}

/** 拿锁；返回的函数必须调用（放进 `finally`），否则后面所有改名字的请求都会排队等死。 */
export async function acquireNameLock(agentsRoot: string): Promise<() => void> {
  const root = path.resolve(agentsRoot);
  const own = heldByThisProcess.get(root) ?? 0;
  if (own > 0) {
    heldByThisProcess.set(root, own + 1);
    return () => {
      const left = (heldByThisProcess.get(root) ?? 1) - 1;
      if (left > 0) heldByThisProcess.set(root, left); else heldByThisProcess.delete(root);
    };
  }

  let openGate!: () => void;
  const mine = new Promise<void>((resolve) => { openGate = resolve; });
  const previous = lockTail;
  lockTail = previous.then(() => mine);
  await previous;
  try {
    await acquireFileLock(root);
  } catch (error) {
    openGate();
    throw error;
  }
  heldByThisProcess.set(root, 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    heldByThisProcess.delete(root);
    // 删文件是异步的：下一个拿锁的（不管同进程还是别的进程）会轮询到它消失为止。
    void rm(lockPath(root), { force: true }).catch(() => undefined).then(() => openGate());
  };
}

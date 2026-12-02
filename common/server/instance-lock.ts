import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 一个数据根同时只允许一个平台进程。
 *
 * 为什么需要（2026-11-29 真事故）：第二个实例起来时把另一个实例**正在跑**的回合按「上次进程遗留」
 * 收口成 `failed / Execution interrupted by server restart`（`recoverStaleExecutions`），
 * 同时清掉 `activeExecutionId`；而真正的那一轮还在原来的进程里跑，谁再发消息都会被
 * `Session is busy`（500）顶回来——界面显示空闲、消息进队列、永远发不出去；跑完的那一轮收尾时发现
 * 执行权已被别人改掉，直接 `return`，回复静默丢失。
 *
 * 那道防线原来在 `common/scripts/server.mjs` 上，挂在 **pid 文件**（在 `XDG_RUNTIME_DIR` 下）——
 * 换一个 `XDG_RUNTIME_DIR` 就能对同一份数据根起第二个实例。数据根才是所有权单位，所以锁必须跟着
 * 数据根走，并且由**平台进程自己**在动任何 store 之前拿（`main.ts`），这样 `server.mjs`、直接
 * `node dist/common/server/main.js`、Electron 启动器、临时冒烟脚本走的是同一条判据。
 *
 * 锁文件放 `runtime/`（数据根下、本来就在 .gitignore 里），内容只有「谁占着」：pid + 主机 + 启动时刻。
 * 判活用 pid + Linux 的进程启动时间（pid 会被复用，单看号会认错人）；跨主机的锁只能靠时长兜底。
 */

/** 锁文件名（在数据根的 `runtime/` 下）。 */
export const INSTANCE_LOCK_NAME = "instance.lock";

export interface InstanceLockHolder {
  /** 每次加锁随机生成：释放时只删自己那把，别人接手后再删就把「有人占着」抹掉了。 */
  token: string;
  pid: number;
  host: string;
  startedAt: string;
  port: number;
  repoRoot: string;
  /** Linux `/proc/<pid>/stat` 的启动时间片：pid 被复用时它对不上，是判「是不是同一个进程」最硬的证据。 */
  startTime?: string;
}

/** 跨主机的锁查不了 pid，只能按时长判僵死（与 `workflow/lock.ts` 同一口径）。 */
const FOREIGN_STALE_MS = 6 * 60 * 60 * 1000;

/** 数据根已被另一个活着的平台进程占用。`holder` 读不出来时是 undefined（坏文件）。 */
export class InstanceLockedError extends Error {
  constructor(
    readonly holder: InstanceLockHolder | undefined,
    readonly file: string,
  ) {
    super(holder
      ? `数据根已被平台进程 pid ${holder.pid} 占用（端口 ${holder.port}，启动于 ${holder.startedAt}，目录 ${holder.repoRoot}）。`
        + `同一份数据根不支持第二个实例：要么先停掉它（node common/scripts/server.mjs stop），`
        + `要么给这一份独立的数据根（PROTO_AGENT_HOME / XDG_RUNTIME_DIR）。锁文件：${file}`
      : `数据根已被另一个进程占用（锁文件内容读不出来）：${file}`);
    this.name = "InstanceLockedError";
  }
}

export interface InstanceLock {
  readonly file: string;
  /** 只删自己那把；重复调用安全。 */
  release(): void;
}

export interface AcquireInstanceLockInput {
  /** 数据根下的 runtime 目录（`<dataRoot>/runtime`）；锁就放在这里。 */
  runtimeRoot: string;
  port: number;
  repoRoot: string;
}

export function lockFilePath(runtimeRoot: string): string {
  return path.join(runtimeRoot, INSTANCE_LOCK_NAME);
}

export function acquireInstanceLock(input: AcquireInstanceLockInput): InstanceLock {
  const file = lockFilePath(input.runtimeRoot);
  const holder: InstanceLockHolder = {
    token: randomUUID(),
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    port: input.port,
    repoRoot: path.resolve(input.repoRoot),
    ...(startTimeOf(process.pid) ? { startTime: startTimeOf(process.pid)! } : {}),
  };
  // 两次机会：抢不到且持有者活着就立刻失败；持有者已僵死则回收后重试一次。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (tryCreate(file, holder)) {
      return { file, release: () => releaseLock(file, holder.token) };
    }
    const stale = readInstanceLock(input.runtimeRoot);
    if (!stale) {
      // 读不出来（坏文件 / 被抓着的半截）：当作可回收，但不能直接删——
      // 若同时有两个实例在回收，谁先删谁就可能把对方刚建好的锁带走。走同一条「先挪走再验」的路。
      reclaimStaleLock(file, undefined);
      continue;
    }
    if (holderIsAlive(stale)) throw new InstanceLockedError(stale, file);
    reclaimStaleLock(file, stale.token);
  }
  throw new InstanceLockedError(readInstanceLock(input.runtimeRoot), file);
}

/**
 * 回收一把僵死的锁——**先原子挪走，再验它还是不是那一把**。
 *
 * 直接 `unlink` 有余地：读定「持有者已死」到这里，另一个进程可能刚回收完并建了新的锁，
 * 这一 `unlink` 就把**活锁**删了，于是两个实例都以为自己独占了。所以：
 * ① `rename` 到唯一临时名（原子，路径上已经没有它）；
 * ② 读临时文件，token 还是那个僵死持有者的 → 真是垃圾，删掉；已经被换了 → 写回去（用 `wx`，
 *    不覆盖同时新建的第三个锁）并让对方赢，自己下一轮重试。
 */
function reclaimStaleLock(file: string, deadToken: string | undefined): void {
  const parked = `${file}.reclaim-${randomUUID()}`;
  try { renameSync(file, parked); } catch { return; } // 已经不在了：下一轮直接建
  const parkedToken = (() => {
    try {
      const parsed = JSON.parse(readFileSync(parked, "utf8")) as Partial<InstanceLockHolder>;
      return typeof parsed.token === "string" ? parsed.token : undefined;
    } catch {
      return undefined;
    }
  })();
  const stillStale = deadToken === undefined ? true : parkedToken === deadToken;
  if (stillStale) {
    try { unlinkSync(parked); } catch { /* 已经没了 */ }
    return;
  }
  // 挪走的其实是别人的新锁：放回去（`wx` 不覆盖），宁可自己这一轮失败也不能删别人的。
  try { writeFileSync(file, readFileSync(parked, "utf8"), { encoding: "utf8", flag: "wx" }); } catch { /* 已有更新的锁，放不回去就算了 */ }
  try { unlinkSync(parked); } catch { /* 已经没了 */ }
}

/** `wx` 是原子的：文件已存在就抛 EEXIST，这正是互斥要的语义。 */
function tryCreate(file: string, holder: InstanceLockHolder): boolean {
  try {
    writeFileSync(file, `${JSON.stringify(holder, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function readInstanceLock(runtimeRoot: string): InstanceLockHolder | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockFilePath(runtimeRoot), "utf8")) as Partial<InstanceLockHolder>;
    if (typeof parsed.pid !== "number" || !Number.isFinite(parsed.pid) || parsed.pid <= 0) return undefined;
    return {
      token: typeof parsed.token === "string" ? parsed.token : "",
      pid: parsed.pid,
      host: typeof parsed.host === "string" ? parsed.host : "",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      port: typeof parsed.port === "number" ? parsed.port : 0,
      repoRoot: typeof parsed.repoRoot === "string" ? parsed.repoRoot : "",
      ...(typeof parsed.startTime === "string" ? { startTime: parsed.startTime } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 数据根上**已经有本平台在应答**吗（按它自己写的 `runtime/listen.json` 去探 `/api/health`）。
 *
 * 为什么锁之外还要这一步：锁是这一版才有的，升级前已经在跑的实例手上没有锁——而它同样会因为
 * 第二个实例的启动恢复把正在跑的回合收口掉。探到的 pid 不是自己就说明「另一个实例还活着」，
 * 此时拒绝启动（哪怕它没锁）。反过来，`listen.json` 是死的（进程已退出 / 端口没人应答）就照常往下走。
 */
export async function liveInstanceElsewhere(runtimeRoot: string): Promise<{ pid: number; port: number } | undefined> {
  const info = (() => {
    try {
      const parsed = JSON.parse(readFileSync(path.join(runtimeRoot, "listen.json"), "utf8")) as { pid?: unknown; port?: unknown };
      return typeof parsed.port === "number" && typeof parsed.pid === "number" ? { pid: parsed.pid, port: parsed.port } : undefined;
    } catch {
      return undefined;
    }
  })();
  if (!info || info.pid === process.pid) return undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { data?: { ok?: unknown; pid?: unknown } };
    const data = body?.data;
    // 只认「形状像本平台且 pid 也对得上」：别的服务占着这个端口不算。
    return data?.ok === true && typeof data.pid === "number" && data.pid === info.pid ? info : undefined;
  } catch {
    return undefined;
  }
}

/** 持有者是不是还活着。跨主机查不了 pid：只按时长判僵死。 */
export function holderIsAlive(holder: InstanceLockHolder): boolean {
  if (holder.pid === process.pid) return true;
  if (holder.host && holder.host !== os.hostname()) return ageMs(holder) < FOREIGN_STALE_MS;
  try {
    process.kill(holder.pid, 0);
  } catch (error) {
    // EPERM = 进程活着、只是不归我管；报成「死了」会把别人的实例当成僵死回收。
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  // pid 能被复用：记过启动时间就对一遍，对不上说明这个号已经是别的进程了。
  const actual = startTimeOf(holder.pid);
  if (holder.startTime && actual) return holder.startTime === actual;
  return true;
}

function ageMs(holder: InstanceLockHolder): number {
  const started = Date.parse(holder.startedAt);
  return Number.isFinite(started) ? Date.now() - started : Number.POSITIVE_INFINITY;
}

/**
 * `/proc/<pid>/stat` 第 22 字段（starttime）；读不到（没有 /proc 的平台、pid 已不存在、没权限）时
 * `undefined`——调用方据此退回「活着的就当同一个」这条保守判据。
 *
 * 刻意不写「是不是 Linux」：平台判断只允许出现在 `platforms/index.ts`（见 `platform-boundary`
 * 测试），而这里要的其实是「这个系统给不给进程启动时间」，探一下比断言平台更准。
 */
function startTimeOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function releaseLock(file: string, token: string): void {
  const holder = (() => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Partial<InstanceLockHolder>;
    } catch {
      return undefined;
    }
  })();
  if (holder && typeof holder.token === "string" && holder.token !== token) return;
  try { unlinkSync(file); } catch { /* 已经没了 */ }
}

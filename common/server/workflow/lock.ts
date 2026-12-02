import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

/**
 * 一个仓库同时只跑一个 run 的互斥锁。
 *
 * 为什么要有它：一轮 run 会改工作树、可以由平台回退、还可以提交——两个 run 落在同一个仓库上时，
 * 它们改的是同一批文件，一方的回退会把另一方的改动一起撤掉，提交也会被错算到别人头上
 * （实测：两个 `self-evolve` 并行，B 的提交让 A 被判越界、走了回退分支）。
 *
 * 语义刻意选「立刻失败」而不是排队：排队会让第二轮拿着早已过期的取证在半小时后开工，比报错更糟。
 * 锁文件放在 git 目录里（不是工作树），所以它不会出现在 `git status`，也不会被提交或回退。
 */

export interface RunLockHolder {
  token: string;
  pid: number;
  host: string;
  startedAt: string;
  sessionId: string;
  workflow: string;
  gitRoot: string;
}

export class RunLockBusyError extends Error {
  constructor(
    readonly holder: RunLockHolder | undefined,
    readonly lockFile: string,
  ) {
    const who = holder
      ? `「${holder.workflow}」正在这个仓库上跑（会话 ${holder.sessionId}，pid ${holder.pid}，开始于 ${holder.startedAt}）`
      : "另一个运行正占用这个仓库（锁文件内容读不出来）";
    super(`${who}；同一仓库同时只允许一个 run，本轮未启动。等它结束后重跑，或确认它已僵死后删掉 ${lockFile}`);
    this.name = "RunLockBusyError";
  }
}

export interface RunLock {
  readonly file: string;
  release(): Promise<void>;
}

export interface AcquireRunLockInput {
  /** 本轮操作的 git 根（Agent 工作区，或平台源码检出）。 */
  gitRoot: string;
  sessionId: string;
  workflow: string;
}

/** 锁超过这个时长、且不是本机进程，就当僵死回收：别的机器上的 pid 我们查不了。 */
const FOREIGN_STALE_MS = 6 * 60 * 60 * 1000;

export async function acquireRunLock(input: AcquireRunLockInput): Promise<RunLock> {
  const file = await lockFileFor(input.gitRoot);
  const holder: RunLockHolder = {
    token: randomUUID(),
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    sessionId: input.sessionId,
    workflow: input.workflow,
    gitRoot: path.resolve(input.gitRoot),
  };

  // 只有两次机会：抢不到、且持有者还活着，就立刻失败；持有者已僵死则回收后重试一次。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (await tryCreate(file, holder)) return { file, release: () => releaseLock(file, holder.token) };
    const current = await readHolder(file);
    if (current && isAlive(current)) throw new RunLockBusyError(current, file);
    if (current && current.host !== holder.host && ageMs(current) < FOREIGN_STALE_MS) {
      throw new RunLockBusyError(current, file);
    }
    await unlink(file).catch(() => undefined);
  }
  throw new RunLockBusyError(await readHolder(file), file);
}

/** 锁文件：git 目录优先（工作树看不到它），不是 git 仓库时退回临时目录。 */
async function lockFileFor(gitRoot: string): Promise<string> {
  const name = "proto-agent-workflow.lock";
  try {
    const { stdout } = await promisify(execFile)("git", ["-C", gitRoot, "rev-parse", "--git-dir"], { timeout: 15_000 });
    const dir = stdout.trim();
    if (dir) return path.join(path.resolve(gitRoot, dir), name);
  } catch { /* 不是 git 仓库：退回临时目录 */ }
  return path.join(os.tmpdir(), `proto-agent-${createHash("sha256").update(path.resolve(gitRoot)).digest("hex").slice(0, 16)}.lock`);
}

/** `wx` 是原子的：文件已存在就抛 EEXIST，这正是互斥要的语义。 */
async function tryCreate(file: string, holder: RunLockHolder): Promise<boolean> {
  try {
    await writeFile(file, `${JSON.stringify(holder, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    // 目录不存在（git 目录被挪走等）：退到临时目录，绝不因为「锁写不进去」就放行。
    const fallback = path.join(os.tmpdir(), `proto-agent-${createHash("sha256").update(path.resolve(holder.gitRoot)).digest("hex").slice(0, 16)}.lock`);
    if (fallback === file) throw error;
    try {
      await writeFile(fallback, `${JSON.stringify(holder, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (second) {
      if ((second as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw second;
    }
  }
}

async function readHolder(file: string): Promise<RunLockHolder | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<RunLockHolder>;
    if (typeof parsed.token !== "string" || typeof parsed.pid !== "number") return undefined;
    return {
      token: parsed.token,
      pid: parsed.pid,
      host: typeof parsed.host === "string" ? parsed.host : "",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "?",
      workflow: typeof parsed.workflow === "string" ? parsed.workflow : "?",
      gitRoot: typeof parsed.gitRoot === "string" ? parsed.gitRoot : "?",
    };
  } catch {
    return undefined;
  }
}

/** 本机进程用信号 0 探活；跨机器的锁只能靠时长判断，不能靠 pid。 */
function isAlive(holder: RunLockHolder): boolean {
  if (holder.host !== os.hostname()) return true;
  if (holder.pid === process.pid) return true;
  try {
    process.kill(holder.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ageMs(holder: RunLockHolder): number {
  const started = Date.parse(holder.startedAt);
  return Number.isFinite(started) ? Date.now() - started : Number.POSITIVE_INFINITY;
}

/** 只删自己那把锁：别人接手后再删，就会把正在跑的 run 变成「没人占着」。 */
async function releaseLock(file: string, token: string): Promise<void> {
  const current = await readHolder(file);
  if (current && current.token !== token) return;
  await unlink(file).catch(() => undefined);
}

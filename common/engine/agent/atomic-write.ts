import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

/**
 * 原子写：先写同目录的临时文件，再 `rename` 覆盖目标。
 *
 * 为什么不能直接 `writeFile`（2026-10-15 的坑）：`writeFile` 是"截断再写"，中间有一段
 * **文件是 0 字节**的窗口。那一刻任何读取者都会拿到空文件——写 `agent.md` 时撞上 `git add`
 * 算哈希，就把 201 行正文提交成了一个空 blob（commit `80b87e3`），
 * 之后一次 `git checkout` / `git stash` 就能把 agent 的身份文件清空。
 * 同一分区内 `rename` 是原子的：外部要么看到完整旧内容、要么看到完整新内容，不存在读到一半。
 *
 * 代价：进程若正好在 `writeFile` 与 `rename` 之间被杀，会残留一个 `<目标名>.tmp-*`。
 * 这个窗口只有毫秒级，且残留物是临时文件、不是半截正文——比丢资产轻得多。
 */

/**
 * 覆盖式 `rename` 会瞬间失败的错误码。
 *
 * POSIX 上「rename 覆盖一个已存在的目标」不会因为别人也在用它而失败，所以这三条**只出现在
 * Windows**：目标文件被另一个进程以「不共享删除」的方式打开时，`MoveFileEx(REPLACE_EXISTING)`
 * 直接回 EPERM（偶尔 EACCES/EBUSY）。真实来源是实时扫描/索引/备份/用户拿资源管理器或编辑器
 * 开着它——它们都是几十毫秒级的临时占用，退避重试一次就过去了。
 *
 * 不用重试的错误（ENOENT / EIO / ENOSPC / EISDIR…）说明是别的问题（临时文件丢了、磁盘满、
 * 目标是目录），重试只会把错误推迟，照旧立刻抛。
 */
const TRANSIENT_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** 退避表：4 次重试，最坏多等 ~0.5s。会话文件是整份快照、写入幂等，重试不会放大副作用。 */
export const LOCK_RETRY_DELAYS_MS: readonly number[] = [20, 60, 150, 300];

function isTransientLock(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && TRANSIENT_LOCK_CODES.has(String((error as { code: unknown }).code));
}

/** Tick-based sleep: `setTimeout` 让出事件循环，不会阻塞服务（这点不能被换成忙等）。 */
function sleep(ms: number): Promise<void> { return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); }); }

/**
 * 按退避表重试一次「可能撞上别人的文件锁」的操作。第 `round` 次尝试从 0 开始，
 * 瞬时锁错误就等 `delaysMs[round]` 再来，非瞬时错误立刻抛，用尽后抛最后一次的原始错误
 * （调用方拿到的仍是可以归因的 EPERM，而不是被包装过的模糊失败）。
 *
 * 单独导出是为了能被单测直接驱动：在 Linux CI 上没法真的复现 Windows 的 EPERM。
 */
export async function withLockRetry<T>(attempt: (round: number) => Promise<T>, delaysMs: readonly number[] = LOCK_RETRY_DELAYS_MS): Promise<T> {
  for (let round = 0; ; round += 1) {
    try { return await attempt(round); }
    catch (error) {
      if (!isTransientLock(error) || round >= delaysMs.length) throw error;
      await sleep(delaysMs[round]!);
    }
  }
}

export interface AtomicWriteOptions {
  /** 覆盖退避表（`[]` = 只试一次）。测试与特殊场景用，正常路径不要传。 */
  retryDelaysMs?: readonly number[];
  /**
   * 目标文件权限（如凭据用 `0o600`）。
   *
   * 必须在**创建临时文件时**就给：先 `writeFile` 再 `chmod` 会留下一个按进程 umask（常见 0644）
   * 全世界可读的窗口，里面就是 token（01#3）。`rename` 不改变已存在目标的权限，所以写完再补一次
   * `chmod`，把老版本留下的宽松权限也收回来。
   */
  mode?: number;
}

export async function writeFileAtomic(target: string, content: string, options: AtomicWriteOptions = {}): Promise<void> {
  const temporary = `${target}.tmp-${randomUUID()}`;
  try {
    // 整个「写临时文件 + 改名」一起重试：Windows 上创建新文件本身也可能被实时扫描短暂挡住
    // （EPERM），只重试 rename 会漏掉这一类。临时名每次调用唯一，重写同名临时文件是安全的。
    await withLockRetry(async () => {
      await writeFile(temporary, content, options.mode === undefined ? "utf8" : { encoding: "utf8", mode: options.mode });
      await rename(temporary, target);
      if (options.mode !== undefined) await chmod(target, options.mode).catch(() => undefined);
    }, options.retryDelaysMs);
  } catch (error) {
    // 用尽重试（或非瞬时错误）才真失败：临时文件必须清掉，否则会话目录里会留一堆 `.tmp-*`
    //（2026-10-18 Windows 事故里那个 `.json.2144.43.tmp` 就是这么留下的）。
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

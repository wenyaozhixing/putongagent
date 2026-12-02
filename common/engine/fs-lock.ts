import { mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * 「读全量 → 改 → 整份写回」这类 JSON 文件的互斥：**进程内排队 + 跨进程锁文件**。
 *
 * 为什么需要跨进程那一层：`runtime/` 下的定义与状态文件不止一个写者。平台进程在写，
 * `job.js` / `schedule.js` 这些 CLI（另一个进程）也在写同一份文件——同一类问题在
 * `job-state.json` 上已经实测过 200 次跨进程自增只剩 214。只加进程内的链式锁等于没加：
 * 两次提交都从同一份基线出发，后写的那份整份覆盖前面所有次，而双方都返回成功。
 *
 * 锁文件 + `O_EXCL`：抢到的人在锁里干活，抢不到的人 2~10ms 退避重试；持锁进程被 `kill -9`
 * 时锁文件会留下来，`mtime` 超 10s 视为死锁直接接管——一条坏锁不该让整个平台写不动文件。
 *
 * 用法：把**整段读改写**放进 `work` 里，不要把网络调用/长任务放进来（锁是按文件串行的）。
 */
const fileLocks = new Map<string, Promise<unknown>>();

async function withLockFile<T>(file: string, work: () => Promise<T>): Promise<T> {
  const lockPath = `${file}.lock`;
  await mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > 10_000) await rm(lockPath, { force: true });
      } catch {
        /* 已被释放，下一轮直接抢 */
      }
      if (Date.now() > deadline) throw new Error(`等文件锁超时：${lockPath}`);
      await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 8));
    }
  }
  try {
    return await work();
  } finally {
    await rm(lockPath, { force: true });
  }
}

export async function withFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  // 进程内先排队（省掉同进程无谓的锁文件争抢），跨进程再靠锁文件。
  const previous = fileLocks.get(file) ?? Promise.resolve();
  const run = previous.then(() => withLockFile(file, work), () => withLockFile(file, work));
  // 锁链上只留「已经结束」的信号：前一次失败不该把后来的写入堵死。
  fileLocks.set(file, run.then(() => undefined, () => undefined));
  return run;
}

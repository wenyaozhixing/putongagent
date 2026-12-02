import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "../fs-lock.js";
import { canReviveLate, isTerminalPhase } from "./types.js";
import type { JobStateData, JobStateStore, JobStateTransition, JobStatus } from "./types.js";

/** 模块级：同一进程里所有实例共用一个序号，跨进程由 pid 区分。 */
let tempSeq = 0;

/**
 * File-backed runtime-status store: `runtime/job-state.json`, keyed by job id.
 *
 * 只由 JobWaiter 写。与定义分家是刻意的（同 schedule-state.json 的理由）：状态每次叫醒都要写，
 * 若与定义同处一文件，人手改的 `jobs.json` 就会和回写互相覆盖。
 */
export class FileJobStateStore implements JobStateStore {
  private readonly file: string;
  /**
   * 上一次读到的解析结果 + 它对应的文件身份（`mtime` / 字节数 / inode）。
   *
   * 对账周期里 `get()` 是按任务逐个调的：一台机器上 97 条登记就是 97 次「读 50KB 再 `JSON.parse`」
   * → 实测 30ms/5s 的纯白烧。只写者本来就只有等待器自己，外部改文件（`job.js complete`）会换
   * inode 或 mtime，所以一次 `stat` 就足以判定复用安全。
   */
  private cached?: { mtimeMs: number; size: number; ino: number; state: Record<string, JobStatus> };

  constructor(root: string) {
    this.file = path.join(root, "job-state.json");
  }

  /**
   * Tolerant read: a missing or broken file yields `{}` — status is never worth failing over.
   *
   * `fresh` 是给写路径用的：缓存靠 `mtime/size/ino` 三元判定，粗粒度时间戳的文件系统
   * （FAT/exFAT、部分 SMB/NFS）上同尺寸、同毫秒的两次写会命中缓存——读回旧值再写下去就是丢写。
   * 锁内的读-改-写一律 `fresh`，多一次 `readFile` 换正确性。
   */
  private async read(fresh = false): Promise<Record<string, JobStatus>> {
    let info;
    try {
      info = await stat(this.file);
    } catch {
      this.cached = undefined;
      return {};
    }
    const cached = fresh ? undefined : this.cached;
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.ino === info.ino) return { ...cached.state };
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch {
      this.cached = undefined;
      return {};
    }
    let state: Record<string, JobStatus>;
    try {
      const parsed = JSON.parse(raw) as JobStateData;
      state = parsed && typeof parsed.state === "object" && parsed.state ? parsed.state : {};
    } catch {
      console.warn(`[warn] job-state.json 不是合法 JSON，按空处理：${this.file}`);
      state = {};
    }
    this.cached = { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino, state };
    return { ...state };
  }

  private async write(state: Record<string, JobStatus>): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${tempSeq += 1}.tmp`;
    await writeFile(temp, `${JSON.stringify({ state } satisfies JobStateData, null, 2)}\n`, "utf8");
    await rename(temp, this.file);
    // 刚写的就是最新事实：顺手换掉缓存，下一次 `get()` 不必回读整份文件。
    try {
      const info = await stat(this.file);
      this.cached = { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino, state };
    } catch { this.cached = undefined; }
  }

  async all(): Promise<Record<string, JobStatus>> {
    return this.read();
  }

  async get(id: string): Promise<JobStatus> {
    return (await this.read())[id] ?? { phase: "pending" };
  }

  async update(id: string, patch: Partial<JobStatus> | ((previous: JobStatus) => Partial<JobStatus>)): Promise<JobStatus> {
    return withFileLock(this.file, async () => {
      const state = await this.read(true);
      const previous = state[id] ?? { phase: "pending" as const };
      const change = typeof patch === "function" ? patch(previous) : patch;
      // 终态不变式放在**唯一底层写入口**：`fired/failed/cancelled` 一旦落定，任何调用方——
      // 包括忘了判断、直接 `update(id,{phase:"pending"})` 的写入方——都改不回去（第八轮实测：
      // 只把守卫放在 `transition` 里挡不住假写入方，拉回后下个周期会真的把人叫醒一次）。
      // 唯一放行的是「提醒过之后结果才到」：`signaledStatus` 产出的那种（带 `lateDelivered`）。
      // `phase: undefined` 也算「想改相位」（它命中的是「显式 undefined = 删字段」那条语义，
      // 盘上会留下无相位条目 → 每周期重跑一次命令且结果永远送不出去，第九轮 P1 实测）。
      const wantsPhaseChange = Object.prototype.hasOwnProperty.call(change, "phase") && change.phase !== previous.phase;
      // 放行信号必须是「结果到达」本身（`signaled`），不能只是一个想改相位的 patch：
      // 否则 `fired` 但结果还没送出去时，任何写入方都能把它拉回 `pending` 又重复叫醒。
      const revivingLate = canReviveLate(previous) && change.signaled === true && change.phase === "pending";
      const guarded: Partial<JobStatus> =
        isTerminalPhase(previous.phase) && wantsPhaseChange && !revivingLate
          ? (Object.fromEntries(Object.entries(change).filter(([key]) => key !== "phase")) as Partial<JobStatus>)
          : change;
      const next: JobStatus = { ...previous, ...guarded };
      // 显式 `undefined` = 删掉这个字段（`nextAttemptAt: undefined` 表示「不再退避」）。
      for (const [key, value] of Object.entries(guarded)) {
        if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
      }
      state[id] = next;
      await this.write(state);
      return next;
    });
  }

  async ensure(id: string, status: JobStatus): Promise<JobStatus> {
    return withFileLock(this.file, async () => {
      const state = await this.read(true);
      if (state[id]) return state[id];
      state[id] = status;
      await this.write(state);
      return status;
    });
  }

  async transition(id: string, change: JobStateTransition): Promise<JobStatus> {
    return withFileLock(this.file, async () => {
      const state = await this.read(true);
      const previous = state[id] ?? { phase: "pending" as const };
      // 前置态不在名单里：原样返回，不写盘（这就是 CAS，判定与写在同一把锁内）。
      if (change.from && !change.from.includes(previous.phase)) return previous;
      if (change.unless && !change.unless(previous)) return previous;
      // 终态不变式：`fired/failed/cancelled` 只允许「到期提醒之后结果才到」这一种回退，
      // 而且要调用方显式声明。少了这一条，任何一个忘了判断的写入方都能把叫停拉回 pending，
      // 用户就再被叫醒一次（第七轮矩阵里 3 处实测）。
      if (isTerminalPhase(previous.phase) && change.to && change.to !== previous.phase && change.reviveFromTerminal !== true) {
        return previous;
      }
      const rawPatch = typeof change.patch === "function" ? change.patch(previous) : change.patch ?? {};
      // `patch` 里塞 `phase` 就是绕过 `from`/`to` 判定的一条暗道：相位只能由 `to` 决定。
      const patch = Object.fromEntries(Object.entries(rawPatch).filter(([key]) => key !== "phase")) as Partial<JobStatus>;
      const head = change.to ? { phase: change.to } : {};
      const merged = { ...patch, ...head };
      const next: JobStatus = { ...previous, ...merged };
      for (const key of Object.keys(merged)) {
        if ((merged as Record<string, unknown>)[key] === undefined) delete (next as unknown as Record<string, unknown>)[key];
      }
      if (JSON.stringify(next) === JSON.stringify(previous)) return previous;
      state[id] = next;
      await this.write(state);
      return next;
    });
  }

  /**
   * 清孤儿状态。
   *
   * `keepIds` 是调用方算出来的名单，和真正读盘之间有一小段间隙（实测 p99 0.84ms）：这期间另一个进程
   * 刚登记并敲钟的任务会被当成孤儿，连 `signaled/exitCode` 一起删掉，甚至让托管命令被重跑第二次
   * （第六轮 P1 阻塞 A1/A2）。所以除了名单还要一个**锁内谓词**：对已经出结果、已经在跑、正在叫醒的
   * 条目，无论名单里有没有都留着——它们不可能是孤儿。
   */
  async prune(keepIds: readonly string[], protect?: (status: JobStatus) => boolean): Promise<void> {
    await withFileLock(this.file, async () => {
      const state = await this.read(true);
      const keep = new Set(keepIds);
      let changed = false;
      for (const id of Object.keys(state)) {
        if (keep.has(id)) continue;
        if (protect?.(state[id]) === true) continue;
        delete state[id];
        changed = true;
      }
      if (changed) await this.write(state);
    });
  }
}

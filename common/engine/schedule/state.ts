import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "../fs-lock.js";
import type { ScheduleStateData, ScheduleStateStore, ScheduleStatus } from "./types.js";

/** 模块级：同一进程里所有实例共用一个序号，跨进程由 pid 区分。 */
let tempSeq = 0;

/**
 * File-backed runtime-status store: `runtime/schedule-state.json`, keyed by task id.
 *
 * 只由 Scheduler 写。与定义文件分家是刻意的：调度器每跑一次就更新状态，若状态与定义同处一文件，
 * 那份"配置"就会被人/Agent 的手改与调度器的回写互相覆盖（见 docs/详细设计/14 §三）。
 */
export class FileScheduleStateStore implements ScheduleStateStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "schedule-state.json");
  }

  /** Tolerant read: a missing or broken file yields `{}` — status is never worth failing over. */
  private async read(): Promise<Record<string, ScheduleStatus>> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as ScheduleStateData;
      return parsed && typeof parsed.state === "object" && parsed.state ? parsed.state : {};
    } catch {
      console.warn(`[warn] schedule-state.json 不是合法 JSON，按空处理：${this.file}`);
      return {};
    }
  }

  private async write(state: Record<string, ScheduleStatus>): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${tempSeq += 1}.tmp`;
    await writeFile(temp, JSON.stringify({ state } satisfies ScheduleStateData, null, 2) + "\n", "utf8");
    await rename(temp, this.file);
  }

  async all(): Promise<Record<string, ScheduleStatus>> {
    return this.read();
  }

  async get(id: string): Promise<ScheduleStatus> {
    return (await this.read())[id] ?? {};
  }

  // 同一分钟触发的定时任务天然并发，`run()` 一次就要写 4 次状态；不串行时实测 8 条并发 set
  // 只剩 1 条——`runCount` 丢了 `maxRuns` 永远到不了，`lastSessionId` 丢了 `sessionMode: reuse`
  // 静默退回新建，`running` 丢了并发保护与界面「运行中」都看不见（2026-11-07 review P1）。
  async set(id: string, status: ScheduleStatus): Promise<void> {
    await withFileLock(this.file, async () => {
      const state = await this.read();
      state[id] = status;
      await this.write(state);
    });
  }

  async prune(keepIds: readonly string[]): Promise<void> {
    await withFileLock(this.file, async () => {
      const state = await this.read();
      const keep = new Set(keepIds);
      let changed = false;
      for (const id of Object.keys(state)) {
        if (!keep.has(id)) { delete state[id]; changed = true; }
      }
      if (changed) await this.write(state);
    });
  }
}

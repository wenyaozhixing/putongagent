import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "../fs-lock.js";
import type { ScheduleDefinition, ScheduleStore, ScheduleStoreData } from "./types.js";
import { validateDefinition } from "./validate.js";
import { NotFoundError } from "../errors.js";

/** 模块级：同一进程里所有实例共用一个序号，跨进程由 pid 区分。 */
let tempSeq = 0;

/** File-backed definition store: `runtime/schedules.json` — definitions only. */
export class FileScheduleStore implements ScheduleStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "schedules.json");
  }

  /** Tolerant read: a broken or absent file yields the valid subset, never a throw. */
  private async read(): Promise<ScheduleDefinition[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      console.warn(`[warn] schedules.json 读不了，按空处理：${this.file}`);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(`[warn] schedules.json 不是合法 JSON，按空处理：${this.file}`);
      return [];
    }
    const list = (parsed as { tasks?: unknown }).tasks;
    if (!Array.isArray(list)) {
      console.warn(`[warn] schedules.json 缺少 tasks 数组，按空处理：${this.file}`);
      return [];
    }
    const out: ScheduleDefinition[] = [];
    for (const entry of list) {
      const result = validateDefinition(entry);
      if (result.ok) out.push(result.task);
      else console.warn(`[warn] 跳过非法定时任务：${result.reason}`);
    }
    return out;
  }

  private async write(tasks: ScheduleDefinition[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    // 临时名必须每次唯一（模块级序号 + pid）：`Date.now()` 在同一毫秒内会撞名，先 rename 的把文件搬走，
    // 后一个就 ENOENT——和 session/store.ts 修过的是同一个坑，这里当时漏了。
    const temp = `${this.file}.${process.pid}.${tempSeq += 1}.tmp`;
    const content = JSON.stringify({ tasks } satisfies ScheduleStoreData, null, 2) + "\n";
    await writeFile(temp, content, "utf8");
    await rename(temp, this.file);
  }

  async list(agent?: string): Promise<ScheduleDefinition[]> {
    const tasks = await this.read();
    return agent ? tasks.filter((task) => task.agent === agent) : tasks;
  }

  async get(id: string): Promise<ScheduleDefinition | null> {
    return (await this.read()).find((t) => t.id === id) ?? null;
  }

  // 写路径一律进锁：以前连进程内的锁都没有，实测同进程 8 次并发 create 只活下来 1 条，
  // 而 8 个请求都回 201；CLI（另一个进程）与 UI 撞在一起时，PATCH/DELETE 还会把「刚被加进来的任务」
  // 一并抹掉（2026-11-07 review P1）。
  async create(task: ScheduleDefinition): Promise<void> {
    await withFileLock(this.file, async () => {
      const tasks = await this.read();
      if (tasks.some((t) => t.id === task.id)) throw new Error(`Schedule already exists: ${task.id}`);
      tasks.push(task);
      await this.write(tasks);
    });
  }

  async update(task: ScheduleDefinition): Promise<void> {
    await withFileLock(this.file, async () => {
      const tasks = await this.read();
      const idx = tasks.findIndex((t) => t.id === task.id);
      if (idx === -1) throw new NotFoundError(`Schedule not found: ${task.id}`);
      tasks[idx] = task;
      await this.write(tasks);
    });
  }

  async remove(id: string): Promise<void> {
    await withFileLock(this.file, async () => {
      const tasks = await this.read();
      const filtered = tasks.filter((t) => t.id !== id);
      if (filtered.length === tasks.length) throw new NotFoundError(`Schedule not found: ${id}`);
      await this.write(filtered);
    });
  }
}

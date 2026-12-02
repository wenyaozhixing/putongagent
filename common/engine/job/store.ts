import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "../fs-lock.js";
import { NotFoundError } from "../errors.js";
import type { JobDefinition, JobStore, JobStoreData } from "./types.js";
import { validateJob } from "./validate.js";

/** 模块级：同一进程里所有实例共用一个序号，跨进程由 pid 区分（同 schedule/store.ts）。 */
let tempSeq = 0;

/**
 * 定义文件的「读全量 → 改 → 整体写」必须串行，而且是**跨进程**串行：`job.js add|cancel|remove`
 * 是另一个进程，平台进程与它撞在一起时，后写的那份会把对方刚登记的定义整份覆盖掉——实测
 * 4 轮 × 8 个独立进程并发 `add`，每轮丢 0~2 条，而 8 个进程全都报 `job=<id>` 并 exit 0。
 * 丢的那条命令照跑，跑完既没人叫醒也没人记录（2026-11-07 review P1）。
 */
/** File-backed definition store: `runtime/jobs.json` — definitions only. */
export class FileJobStore implements JobStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "jobs.json");
  }

  /** Tolerant read: a broken or absent file yields the valid subset, never a throw. */
  private async read(): Promise<JobDefinition[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      console.warn(`[warn] jobs.json 读不了，按空处理：${this.file}`);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(`[warn] jobs.json 不是合法 JSON，按空处理：${this.file}`);
      return [];
    }
    const list = (parsed as { jobs?: unknown }).jobs;
    if (!Array.isArray(list)) {
      console.warn(`[warn] jobs.json 缺少 jobs 数组，按空处理：${this.file}`);
      return [];
    }
    const out: JobDefinition[] = [];
    for (const entry of list) {
      // 负载读时不能再算一遍相对期限：`expiresIn` 早已在写入时换算成 `expiresAt`，
      // 这里的 now 只在老数据缺字段时兜底。
      const result = validateJob(entry);
      if (result.ok) out.push(result.job);
      else console.warn(`[warn] 跳过非法后台任务：${result.reason}`);
    }
    return out;
  }

  private async write(jobs: JobDefinition[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    // 临时名必须每次唯一（模块级序号 + pid），否则同一毫秒内两次写会撞名。
    const temp = `${this.file}.${process.pid}.${tempSeq += 1}.tmp`;
    await writeFile(temp, `${JSON.stringify({ jobs } satisfies JobStoreData, null, 2)}\n`, "utf8");
    await rename(temp, this.file);
  }

  async list(agent?: string): Promise<JobDefinition[]> {
    const jobs = await this.read();
    return agent ? jobs.filter((job) => job.agent === agent) : jobs;
  }

  async get(id: string): Promise<JobDefinition | null> {
    return (await this.read()).find((job) => job.id === id) ?? null;
  }

  async create(job: JobDefinition): Promise<void> {
    await withFileLock(this.file, async () => {
      const jobs = await this.read();
      if (jobs.some((entry) => entry.id === job.id)) throw new Error(`Job already exists: ${job.id}`);
      jobs.push(job);
      await this.write(jobs);
    });
  }

  async update(job: JobDefinition): Promise<void> {
    await withFileLock(this.file, async () => {
      const jobs = await this.read();
      const index = jobs.findIndex((entry) => entry.id === job.id);
      if (index === -1) throw new NotFoundError(`Job not found: ${job.id}`);
      jobs[index] = job;
      await this.write(jobs);
    });
  }

  async remove(id: string): Promise<void> {
    await withFileLock(this.file, async () => {
      const jobs = await this.read();
      const filtered = jobs.filter((job) => job.id !== id);
      if (filtered.length === jobs.length) throw new NotFoundError(`Job not found: ${id}`);
      await this.write(filtered);
    });
  }
}

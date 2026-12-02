import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeBatch, type PeerBatch } from "./model.js";

/** 模块级序号：同一毫秒内两次写不会撞临时名（同 `job/store.ts`）。 */
let tempSeq = 0;

/**
 * 批次文件仓库：一个批次一个文件（`runtime/peer-batches/<id>.json`）。
 *
 * 为什么不塞进 `jobs.json`：那是 job 的定义库，写入频率与生命周期都不同（job 一条一轮，批次活几天）；
 * 混在一起会让「对账」和「界面取数」互相拖累。分开之后 peer 层坏了也不影响后台任务。
 */
export class FilePeerStore {
  private readonly dir: string;

  constructor(runtimeRoot: string) {
    this.dir = path.join(runtimeRoot, "peer-batches");
  }

  private fileOf(id: string): string {
    // id 只允许我们自己生成的形态：任何带分隔符的东西一律不许拼进路径。
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`invalid batch id: ${id}`);
    return path.join(this.dir, `${id}.json`);
  }

  private async readFileOf(file: string): Promise<PeerBatch | null> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      console.warn(`[warn] 批次文件读不了，跳过：${file}`);
      return null;
    }
    try {
      return normalizeBatch(JSON.parse(raw));
    } catch {
      console.warn(`[warn] 批次文件不是合法 JSON，跳过：${file}`);
      return null;
    }
  }

  async list(ownerSessionId?: string): Promise<PeerBatch[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const out: PeerBatch[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const batch = await this.readFileOf(path.join(this.dir, name));
      if (!batch) continue;
      if (ownerSessionId && batch.ownerSessionId !== ownerSessionId) continue;
      out.push(batch);
    }
    // 新的在前：面板先看最近的活。
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async get(id: string): Promise<PeerBatch | null> {
    return this.readFileOf(this.fileOf(id));
  }

  async save(batch: PeerBatch): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = this.fileOf(batch.id);
    const next: PeerBatch = { ...batch, updatedAt: new Date().toISOString() };
    const temp = `${file}.${process.pid}.${tempSeq += 1}.tmp`;
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(temp, file);
  }

  async remove(id: string): Promise<void> {
    await rm(this.fileOf(id), { force: true });
  }
}

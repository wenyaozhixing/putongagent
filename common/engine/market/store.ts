import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../agent/atomic-write.js";
import { isUnderRoot } from "../safe-path.js";
import type { MarketListItem } from "./client.js";

/**
 * 市场的本地派生数据（`<runtimeRoot>/market/`）。
 *
 * 两条纪律：
 * 1. **不引入 SQLite**。平台数据层是 `runtime/*.json`，加原生模块会拖累三平台打包。
 * 2. 这两个文件都是「删了不影响正确性」的派生数据：损坏 → 忽略 → 重新拉；写入走
 *    `writeFileAtomic`（含 Windows 的 EPERM/EACCES/EBUSY 退避），不要手写 tmp+rename。
 *
 * `installs.json` **只用于展示**：它记的是「我装过什么」，不是「本机现在有什么」。
 * 注入给界面前必须与 `/api/agents` 对账（见 `routes/market.ts`），对不上就当未安装。
 */

/** 列表快照：只有「同一个基址 + 同一个排序 + 第一页无筛选」才敢拿来当离线回落。 */
export interface MarketCache {
  fetchedAt: string;
  baseUrl: string;
  /** 这份快照是按哪个排序拉的（`new` / `hot`）。老快照没这个字段，按 `new` 认。 */
  sort?: MarketSort;
  items: MarketListItem[];
}

export type MarketSort = "new" | "hot";

export interface MarketInstall {
  version: string;
  sha256: string;
  installedName: string;
  installedAt: string;
  /**
   * 装进去的资产相对路径清单（来自包的 `manifest.json`）。
   * 升级时据此删掉新版本已经不再提供的文件——否则旧文件永远留在工作区里（04#4）。
   */
  files?: string[];
}

/** 键带基址：换了 `MARKET_BASE_URL`（自建 hub）后，另一个市场的同名 slug 不会被标成已安装。 */
export function installKey(baseUrl: string, slug: string): string {
  return `${baseUrl.replace(/\/+$/, "")}|${slug}`;
}

/** 24 小时前的下载残留才算垃圾：正在安装的包不能被另一个请求扫掉。 */
const TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 单条列表项的字段校验：一个字段类型不对就让**整页**崩（旧快照遇上新代码就是这样，02#7）。
 * 判不了的条目直接丢掉——少一张卡比白屏好。
 */
function isListItem(value: unknown): value is MarketListItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.slug === "string" && raw.slug.length > 0
    && typeof raw.title === "string"
    && typeof raw.version === "string"
    && typeof raw.priceCents === "number" && Number.isFinite(raw.priceCents)
    && typeof raw.free === "boolean"
    && Array.isArray(raw.tags) && raw.tags.every((tag) => typeof tag === "string");
}

export class MarketStore {
  readonly dir: string;
  readonly tmpDir: string;
  private readonly cacheFile: string;
  private readonly installsFile: string;
  /** 写串行化：`recordInstall`/`forgetInstall` 是「读-改-写」，并发时后写的那份会吞掉先写的（03#3）。 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(runtimeRoot: string) {
    this.dir = path.join(runtimeRoot, "market");
    this.tmpDir = path.join(this.dir, "tmp");
    this.cacheFile = path.join(this.dir, "cache.json");
    this.installsFile = path.join(this.dir, "installs.json");
  }

  async readCache(): Promise<MarketCache | null> {
    try {
      const parsed = JSON.parse(await readFile(this.cacheFile, "utf8")) as Partial<MarketCache>;
      if (!parsed || typeof parsed !== "object" || typeof parsed.baseUrl !== "string" || typeof parsed.fetchedAt !== "string" || !Array.isArray(parsed.items)) return null;
      const items = parsed.items.filter(isListItem);
      if (!items.length) return null;
      const sort: MarketSort = parsed.sort === "hot" ? "hot" : "new";
      return { fetchedAt: parsed.fetchedAt, baseUrl: parsed.baseUrl, sort, items };
    } catch {
      return null;
    }
  }

  async writeCache(baseUrl: string, items: MarketListItem[], sort: MarketSort = "new"): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const cache: MarketCache = { fetchedAt: new Date().toISOString(), baseUrl, sort, items: items.filter(isListItem).slice(0, 60) };
    await writeFileAtomic(this.cacheFile, `${JSON.stringify(cache, null, 2)}\n`);
  }

  async readInstalls(): Promise<Record<string, MarketInstall>> {
    try {
      const parsed = JSON.parse(await readFile(this.installsFile, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, MarketInstall> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const raw = value as Record<string, unknown>;
        if (typeof raw.version !== "string" || typeof raw.sha256 !== "string" || typeof raw.installedName !== "string") continue;
        out[key] = {
          version: raw.version,
          sha256: raw.sha256,
          installedName: raw.installedName,
          installedAt: typeof raw.installedAt === "string" ? raw.installedAt : new Date(0).toISOString(),
          ...(Array.isArray(raw.files) && raw.files.every((file) => typeof file === "string") ? { files: raw.files as string[] } : {}),
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  async writeInstalls(next: Record<string, MarketInstall>): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFileAtomic(this.installsFile, `${JSON.stringify(next, null, 2)}\n`);
  }

  /**
   * 读-改-写走同一条队列：两个安装同时完成时，后写的不能把先写的那条记录抹掉。
   * 只包内存状态的读取与落盘，不包安装本身（安装可以并行）。
   */
  private mutate<T>(change: (all: Record<string, MarketInstall>) => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const all = await this.readInstalls();
      const result = await change(all);
      await this.writeInstalls(all);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async recordInstall(baseUrl: string, slug: string, install: MarketInstall): Promise<void> {
    await this.mutate((all) => { all[installKey(baseUrl, slug)] = install; });
  }

  async forgetInstall(baseUrl: string, slug: string): Promise<void> {
    await this.mutate((all) => { delete all[installKey(baseUrl, slug)]; });
  }

  /** 换市场基址时把别的市场的记账清掉：留着只会让「已安装」永远对不上（07#6）。 */
  async purgeForeignInstalls(baseUrl: string): Promise<number> {
    const prefix = `${baseUrl.replace(/\/+$/, "")}|`;
    return this.mutate((all) => {
      let dropped = 0;
      for (const key of Object.keys(all)) {
        if (key.startsWith(prefix)) continue;
        delete all[key];
        dropped += 1;
      }
      return dropped;
    });
  }

  /** 给安装流程用的临时目录（`mkdtemp` 由调用方建，装完即删）。 */
  async ensureTmp(): Promise<string> {
    await mkdir(this.tmpDir, { recursive: true });
    return this.tmpDir;
  }

  /**
   * 清理上次崩溃留下的下载残留。只扫自己的目录、失败静默——不要挂到启动流程里，
   * 也不要去扫 `os.tmpdir()` 全量（那是别人的）。
   *
   * **目录也要删**：安装用的是 `mkdtemp` 建的目录，原来只删文件（`!info.isFile() → continue`），
   * 于是每取消/失败一次就在 `market/tmp` 里留一整个包解不开的垃圾，永不回收（03#1）。
   */
  async sweepTmp(maxAgeMs = TMP_MAX_AGE_MS): Promise<number> {
    let removed = 0;
    const entries = await readdir(this.tmpDir).catch(() => [] as string[]);
    const now = Date.now();
    for (const entry of entries) {
      const target = path.join(this.tmpDir, entry);
      const info = await stat(target).catch(() => null);
      if (!info) continue;
      if (now - info.mtimeMs < maxAgeMs) continue;
      if (!isUnderRoot(target, this.tmpDir)) continue;
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }

  /** 立刻删掉一个临时目录（安装成功/失败/取消后都要走它）。 */
  async removeTmp(dir: string): Promise<void> {
    // 必须严格在 tmpDir 之下：`startsWith` 挡不住 `/tmp/market-evil` 这种前缀相同的兄弟目录，
    // 也挡不住「拼接结果正好等于根」。
    if (!isUnderRoot(dir, this.tmpDir)) return;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

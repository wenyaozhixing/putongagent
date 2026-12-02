import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * `SKILL.md` frontmatter 的解析与**按 mtime/size/ino 校验的缓存**。
 *
 * 为什么值得缓存：能力清单每轮都要为「名字 + 摘要」读一遍**所有** SKILL.md 的全文——本地几十个，
 * 加上共享池几十个（2026-11-04 本机实测：一个 Agent 一轮 65 个文件、`buildCapabilityList` ≈ 4.8ms）。
 * 而其中真正需要的只是开头那一段 frontmatter，正文一行都不进提示。缓存把「每次 readFile 全文」
 * 换成「一次 stat」，同一份文件在一轮里被问两遍（清单 + 引用段）时也只读一次。
 *
 * 为什么按 stat 而不是靠事件失效：最大的写入源是 bash（本机 trace 里 10347 次调用 vs edit 661 次），
 * 任何「写的时候删缓存 / 监听文件变化」都覆盖不到；stat 是唯一不依赖调用方自觉的判据。
 * 命中条件同时比 `mtimeMs`（含亚毫秒）、`size`、`ino`：`ino` 一变就是换了文件（池升级、编辑器原子替换、
 * `git checkout` 都是 rename），只看时间戳会在同尺寸改写时漏判。
 *
 * 只缓存 frontmatter **解析结果**，不缓存正文：摘要之外的内容不进提示，缓存它只是白占内存。
 * 非文件、超大文件（> {@link MAX_CACHED_BYTES}）不缓存——它们不是 SKILL.md，不该把 LRU 挤满。
 *
 * 两个消费者共用这一份缓存：每轮注入要 `description`（{@link readSkillFrontmatter}），界面技能卡片要
 * `version` / `category`（{@link readSkillFrontmatterFields}）。两处问的是同一批文件，各建一套缓存就等于
 * 同一份 SKILL.md 每轮读两遍；YAML 解析（实测 0.076ms/份，40 个技能 ≈ 3ms）也只在这里算一次。
 */

/** The YAML frontmatter block at the top of a SKILL.md. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

/** LRU 上限：技能总量是几十个量级，512 条足够装下十几个 Agent 的工作区 + 池，又不会无限涨。 */
export const FRONTMATTER_CACHE_MAX = 512;

/** 超过这个大小就不是 SKILL.md 了（正常几 KB），不值得为它留在缓存里。 */
const MAX_CACHED_BYTES = 256 * 1024;

/** 一个 SKILL.md 的 frontmatter 结论。`present` 区分「没有这个文件」和「有文件但没写 description」。 */
export interface SkillFrontmatter {
  present: boolean;
  description: string | null;
}

/** frontmatter 里的字段，值统一成单行字符串（`version: 2` 也变 `"2"`，与卡片原来显示的一致）。 */
export type SkillFrontmatterFields = Record<string, string>;

/** 界面卡片要的那份结论：只要字段，不要整段正文。 */
export interface SkillFrontmatterInfo {
  present: boolean;
  fields: SkillFrontmatterFields;
}

interface CacheEntry {
  present: boolean;
  description: string | null;
  fields: SkillFrontmatterFields;
  mtimeMs: number;
  size: number;
  ino: number;
}

export interface FrontmatterCacheStats {
  /** 命中次数（stat 证明内容没变，没读文件）。 */
  hits: number;
  /** 未命中次数（没吃到缓存、查了磁盘；含文件不存在）。 */
  misses: number;
  /** 当前缓存条目数。 */
  entries: number;
}

const cache = new Map<string, CacheEntry>();
let hits = 0;
let misses = 0;

/** frontmatter 原文块（不含两侧 `---` 行）；没有这一块就是 null。 */
export function frontmatterBlock(doc: string): string | null {
  return FRONTMATTER.exec(doc)?.[1] ?? null;
}

/**
 * frontmatter 块里的字段（YAML 解析失败就当没有，卡片照旧只显示名字）。
 *
 * 与 {@link frontmatterDescription} 并存：注入那条走正则、只取 `description` 并对齐多行标量；
 * 卡片这条要 `version` / `category`，交给 YAML 解析更省事，两者结论来自同一个块，都在缓存里算一次。
 */
export function frontmatterFields(block: string | null): SkillFrontmatterFields {
  if (block === null) return {};
  let raw: unknown;
  try {
    raw = parseYaml(block);
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object") return {};
  const fields: SkillFrontmatterFields = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      if (value.trim()) fields[key] = value.trim();
    } else if (typeof value === "number") {
      fields[key] = String(value);
    }
  }
  return fields;
}

/**
 * The `description:` value from a SKILL.md frontmatter block, if there is one.
 *
 * 多行标量要跟进：`description: >` / `|` 的正文在后续**缩进**行里（多数 Skill 用的就是这个写法）。
 * 只看 `description:` 那一行，技能清单里就会剩下一个光秃秃的 `>`（2026-10-27 在 38 个 Skill 上实测
 * 有 7 个是这么显示的）——那等于这些能力在清单里没有说明。
 */
export function frontmatterDescription(doc: string): string | null {
  const block = frontmatterBlock(doc);
  if (!block) return null;
  const lines = block.split(/\r?\n/);
  const at = lines.findIndex((entry) => entry.startsWith("description:"));
  if (at < 0) return null;
  const head = lines[at].slice("description:".length).trim();
  const parts: string[] = /^[>|][+-]?$/.test(head) ? [] : [head];
  for (const line of lines.slice(at + 1)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) break; // 顶格即下一个字段；缩进行的续写属于这个 description
    parts.push(line.trim());
  }
  return parts.join(" ").replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "") || null;
}

/**
 * 真正的读取：先 stat 比 mtime/size/ino，命中就不开文件；未命中就读全文并算出两种结论一起存。
 *
 * 读文件**之后**再 stat 一次：文件在我读的中途被改写时，读到的是半份内容，绝不能把它记成
 * 「已稳定的结论」——那会让下一次读直接复述错误内容，而不是重新读一遍。这种情况照常返回
 * 本次结果（这次调用没得选），但**不入缓存**。
 */
async function load(file: string): Promise<CacheEntry | null> {
  const key = path.resolve(file);
  const before = await stat(key).catch(() => null);
  if (before === null) {
    misses += 1; // 没吃到缓存：文件不存在也是一次白查，计数里要看得见
    cache.delete(key);
    return null;
  }
  const entry = cache.get(key);
  if (entry !== undefined && entry.mtimeMs === before.mtimeMs && entry.size === before.size && entry.ino === before.ino) {
    hits += 1;
    // LRU：命中的条目挪到队尾（Map 按插入顺序淘汰）。
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }
  misses += 1;
  if (!before.isFile() || before.size > MAX_CACHED_BYTES) {
    cache.delete(key);
    return null;
  }
  const doc = await readFile(key, "utf8").catch(() => null);
  if (doc === null) {
    cache.delete(key);
    return null;
  }
  const result: CacheEntry = {
    present: true,
    description: frontmatterDescription(doc),
    fields: frontmatterFields(frontmatterBlock(doc)),
    mtimeMs: 0,
    size: 0,
    ino: 0,
  };
  const after = await stat(key).catch(() => null);
  if (after !== null && after.mtimeMs === before.mtimeMs && after.size === before.size) {
    result.mtimeMs = after.mtimeMs;
    result.size = after.size;
    result.ino = after.ino;
    cache.set(key, result);
    while (cache.size > FRONTMATTER_CACHE_MAX) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }
  return result;
}

/**
 * 读一个 SKILL.md 的 frontmatter 结论，命中缓存时不打开文件（只 stat 一次）。
 *
 * 读文件**之后**再 stat 一次：文件在我读的中途被改写时，读到的是半份内容，绝不能把它记成
 * 「已稳定的结论」——那会让下一次读直接复述错误内容，而不是重新读一遍。这种情况照常返回
 * 本次结果（这次调用没得选），但**不入缓存**。
 */
export async function readSkillFrontmatter(file: string): Promise<SkillFrontmatter> {
  const entry = await load(file);
  return entry === null ? { present: false, description: null } : { present: entry.present, description: entry.description };
}

/**
 * 界面技能卡片用的那份：同一份缓存，返回 frontmatter 字段（`version` / `category` / `description`）。
 *
 * 以前卡片列表自己 `readFile` 每份 SKILL.md 的**全文**再 YAML 解析一遍；接进这份缓存后，文件没变时
 * 只剩一次 stat，并且和每轮注入共享同一次读取——同一份 SKILL.md 不再被两条路径各读一遍。
 */
export async function readSkillFrontmatterFields(file: string): Promise<SkillFrontmatterInfo> {
  const entry = await load(file);
  return entry === null ? { present: false, fields: {} } : { present: entry.present, fields: { ...entry.fields } };
}

/** 缓存计数，供测试与排查「到底读了没有」。 */
export function frontmatterCacheStats(): FrontmatterCacheStats {
  return { hits, misses, entries: cache.size };
}

/** 清空缓存与计数（测试用；也能在排查时确认某次读确实来自磁盘）。 */
export function clearFrontmatterCache(): void {
  cache.clear();
  hits = 0;
  misses = 0;
}

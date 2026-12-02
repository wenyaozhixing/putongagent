import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import type { CreateKnowledgeInput, Knowledge } from "./types.js";

export class KnowledgeStore {
  constructor(readonly root: string) {}

  private get dir(): string {
    return path.join(this.root, "knowledge", "wiki");
  }

  async save(input: CreateKnowledgeInput): Promise<Knowledge> {
    await mkdir(this.dir, { recursive: true });
    const now = new Date().toISOString();
    const knowledge: Knowledge = {
      id: randomUUID(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };

    const file = path.join(this.dir, `${knowledge.id}.yaml`);
    await writeFile(file, stringify(knowledge), "utf8");
    // 入库三步的第 3 步：索引与记账各加一行。技能判定「索引里没有 = 查不到」，所以平台自己写的
    // 条目也必须进索引，否则 Agent 下一轮 grep 索引时看不见它（2026-11-07 review P2）。
    await this.index(knowledge).catch(() => undefined);
    return knowledge;
  }

  async get(id: string): Promise<Knowledge> {
    const file = path.join(this.dir, `${id}.yaml`);
    return parse(await readFile(file, "utf8")) as Knowledge;
  }

  /**
   * 一条知识的**正文**。
   *
   * 面板以前只显示 240 字摘要，而全平台没有「读一条知识」的接口——`get()` 零调用，
   * 想知道一篇到底写了什么只能去翻文件系统（2026-11-07 review P2）。
   *
   * `id` 是两种约定里的 id：结构化条目是 uuid（读 `wiki/<uuid>.yaml`），文档是相对
   * `knowledge/` 的路径（如 `wiki/failure-patterns/x.md`）。路径必须落在 `knowledge/` 里，
   * 别让 `../` 把任意文件读出去。
   */
  async read(id: string): Promise<{ id: string; kind: "entry" | "doc"; title: string; content: string }> {
    const file = this.fileOf(id);
    const content = await readFile(file, "utf8");
    if (file.endsWith(".yaml")) {
      const entry = (parse(content) ?? {}) as Partial<Knowledge>;
      return { id, kind: "entry", title: typeof entry.title === "string" ? entry.title : id, content };
    }
    return { id, kind: "doc", title: path.basename(file, ".md"), content };
  }

  /** 改一条：只让改人写的三个字段（`title`/`statement`/`evidence`），并刷新 `updatedAt`。 */
  async update(id: string, patch: Partial<Pick<Knowledge, "title" | "statement" | "evidence">>): Promise<Knowledge> {
    const file = this.fileOf(id);
    if (!file.endsWith(".yaml")) throw new Error("只有结构化条目能改（散文文档请直接编辑文件）");
    const current = (parse(await readFile(file, "utf8")) ?? {}) as Knowledge;
    const next: Knowledge = {
      ...current,
      ...(typeof patch.title === "string" ? { title: patch.title } : {}),
      ...(typeof patch.statement === "string" ? { statement: patch.statement } : {}),
      ...(Array.isArray(patch.evidence) ? { evidence: patch.evidence.filter((item): item is string => typeof item === "string") } : {}),
      updatedAt: new Date().toISOString(),
    };
    await writeFile(file, stringify(next), "utf8");
    return next;
  }

  /** 删一条。结构化条目删文件；文档也删文件（面板上看得见的东西，面板里就该能删掉）。 */
  async remove(id: string): Promise<void> {
    await rm(this.fileOf(id), { force: true });
  }

  /** id → 磁盘路径，并保证没有逃出 `knowledge/`。 */
  private fileOf(id: string): string {
    const root = path.join(this.root, "knowledge");
    const resolved = path.resolve(root, id);
    const candidate = id.endsWith(".md") || id.endsWith(".yaml") ? resolved : path.join(this.dir, `${id}.yaml`);
    const inside = path.relative(root, candidate);
    if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) throw new Error("知识 id 不合法");
    return candidate;
  }

  /**
   * 索引一行 + 记账一行（技能 §3 第 3 步）。
   *
   * 幂等：索引里已经有指向这条的路径就不再追加——重复入库同一篇不该在索引里堆十行。
   */
  private async index(knowledge: Knowledge): Promise<void> {
    const wiki = path.join(this.root, "knowledge", "wiki");
    const rel = `wiki/${knowledge.id}.yaml`;
    const indexPath = path.join(wiki, "wiki_index.md");
    const existing = await readFile(indexPath, "utf8").catch(() => "");
    if (!existing.includes(rel)) {
      const summary = knowledge.statement.replace(/\s+/g, " ").slice(0, 120);
      const line = `- ${knowledge.title} — ${summary} — ${rel}\n`;
      await mkdir(wiki, { recursive: true });
      // 文件不存在时补一个标题，别让索引变成一个没有名字的列表。
      await appendFile(indexPath, existing ? line : `# Knowledge Index\n\n${line}`, "utf8");
    }
    const logPath = path.join(wiki, "log.md");
    const stamp = new Date().toISOString().slice(0, 10);
    await appendFile(logPath, `${stamp} 新增 ${knowledge.title} 平台入库（API/面板）\n`, "utf8").catch(() => undefined);
  }

  /**
   * 列出这个 Agent 的知识。
   *
   * 平台上**两套约定并存**，所以两种都读：
   *  - `knowledge/wiki/<uuid>.yaml`：平台自己写的结构化条目（id/title/statement/evidence）；
   *  - `knowledge/**` 下的 `.md`：元智能体的 Skill 教 Agent 写的**文档**（按主题分目录的散文，没有
   *    frontmatter，例如 `knowledge/wiki/failure-patterns/failure-patterns.md`）。
   *
   * 只认前者时，面板对真实 Agent 永远是空的——QA 报告 P1-2 里那个 Agent 磁盘上有二十来篇 .md，面板却
   * 一条都没有，任何依赖此面板的审查都会得出"这个 Agent 没有知识"的错误结论。
   *
   * 文档没有 id/title 字段，就按"一级标题 → title、第一段正文 → statement、相对路径 → id、文件时间 →
   * updatedAt"投影，并标 `kind: "doc"`，让界面知道这不是一条结构化记录。投影不出来的字段留空，不编。
   */
  async list(): Promise<Knowledge[]> {
    // 读不写盘：这个 `list()` 也会被对**共享池**调用（`listKnowledge`），一次 GET 不该往池里建目录。
    const root = path.join(this.root, "knowledge");
    const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
    const result: Knowledge[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(entry.parentPath ?? root, entry.name);
      if (entry.name.endsWith(".yaml")) {
        // 形状不对的条目跳过：下面按 title 排序，一篇没有 title 的 yaml 会让整个面板抛 TypeError。
        try {
          const parsed = parse(await readFile(full, "utf8")) as Partial<Knowledge> | null;
          if (parsed && typeof parsed === "object" && typeof parsed.title === "string") {
            result.push({ ...(parsed as Knowledge), evidence: Array.isArray(parsed.evidence) ? parsed.evidence : [] });
          }
        } catch { /* 跳过 */ }
        continue;
      }
      if (entry.name.endsWith(".md")) {
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (PLATFORM_MAINTAINED.has(rel)) continue;
        result.push(await documentKnowledge(full, root));
      }
    }
    return result.sort((a, b) => a.title.localeCompare(b.title));
  }
}

/**
 * 平台自己维护的两个文件：索引与流水。
 *
 * 它们在 `knowledge/wiki/` 下，但不是知识条目——`list()` 把 `.md` 一律当文档投影后，面板就多出
 * 「Knowledge Index」「log」两条假知识，谁也搜不到、点开也没有正文（2026-11-07 全量测试抓到）。
 */
const PLATFORM_MAINTAINED = new Set(["wiki/wiki_index.md", "wiki/log.md"]);

/** 把一篇散文文档投影成面板要的形状：只取文档里真实存在的东西。 */
async function documentKnowledge(full: string, root: string): Promise<Knowledge> {
  const text = await readFile(full, "utf8").catch(() => "");
  const lines = text.split(/\r?\n/);
  const heading = lines.find((line) => /^#\s+\S/.test(line));
  const paragraph = lines
    .map((line) => line.trim())
    .find((line) => line && !/^[#>`|!\[\]()-]/.test(line) && !/^\d+\./.test(line)) ?? "";
  const info = await stat(full).catch(() => undefined);
  const updatedAt = info ? info.mtime.toISOString() : "";
  return {
    id: path.relative(root, full),
    title: heading ? heading.replace(/^#\s+/, "").trim() : path.basename(full, ".md"),
    statement: paragraph.slice(0, 240),
    evidence: [],
    createdAt: updatedAt,
    updatedAt,
    kind: "doc",
  };
}

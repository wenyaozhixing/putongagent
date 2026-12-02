import { execFile } from "node:child_process";
import { GitRepository } from "../storage/git.js";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { writeFileAtomic } from "./atomic-write.js";
import { AgentWorkspace } from "./workspace.js";
import { readReference } from "./reference.js";

const execFileAsync = promisify(execFile);

/**
 * 升级作用于**四类资产** —— 就是 `agent.md` 的 Self-Evolution 段自己写的"只能修改"那几类。
 *
 * `gene.md` **不在内**（2026-11-03）：基因已经改成平台级（`<数据根>/shared-pool/gene.md`，全平台一份），
 * 不再是每个 Agent 的资产——它随平台发版、由 `agents.js pool upgrade` 分发，不该由逐 Agent 的升级去碰。
 * 工作区里如果还躺着一份迁移前的 `gene.md`，那是遗留副本（只有池里没有平台基因时才会被读到），本就不该
 * 由模板覆盖：升一次就会把用户的旧副本改成模板内容，反而坐实了双真源。
 */
export const UPGRADE_ROOTS: readonly string[] = ["agent.md", "skills", "knowledge", "workflows"];

/**
 * 上游（平台 / 上一次升级）写的提交 —— 这些**不算"这个 agent 动过"**。
 *
 * 判据是"动过这个文件的提交是谁写的"（见 docs/详细设计/18 §三）：
 * 全是上游写的 → 这个文件还是**先天**（元资产）→ 可升；
 * 有别的提交 → 它已经变成**后天**（那个 agent 自己的）→ 绝不碰。
 *
 * ⚠️ 这份名单**故意比 `server/data-home.ts` 那份宽**（它还认 `fork …` / `adopt legacy` / `upgrade:`）：
 * data-home 决定"平台要不要**自动覆盖**那份 meta-agent 活副本"，宁可保守；而这里决定"这个文件是不是先天"，
 * 把"上游搬进来的"和"上一次升级同步的"都算先天才对。两处策略不同，别合并成一份。
 */
const UPSTREAM_SUBJECTS = [
  // 平台的 fork 提交，**实际落进仓库的是带前缀的**：`agent: fork <child> from <parent>@<rev>`
  // （前缀来自 `repository.ts: commitInitialAgent` 的 `agent: ${message}`）。
  // 这里必须同时认带前缀与不带前缀两种，否则**历史 fork 出来的 agent 全部会被判成「后天」**——
  // 升级机制对它们就等于失效（只剩「模板新加的文件」能补）。不带前缀那种留给测试/老数据。
  /^(?:agent: )?fork .+ from .+@/,
  /^seed meta-agent$/,
  /^update meta-agent from template$/,
  /^adopt legacy meta-agent$/,
  /^upgrade: /, // 升级自己写的提交，重跑时不该被当成"它动过"
];

export function isUpstreamCommit(subject: string): boolean {
  const s = subject.trim();
  return UPSTREAM_SUBJECTS.some((re) => re.test(s));
}

export type FileVerdict =
  | "current" // 与模板一致 → 无需动作
  | "update" // 还是先天、模板更新了 → 覆盖
  | "add" // 模板有、它从来没有过（该路径在这个仓库里无历史）→ 补上
  | "local" // 它自己改过 → 不碰，报出来
  | "deleted"; // 它自己删过 → 不复活，报出来

export interface UpgradeItem {
  path: string;
  verdict: FileVerdict;
}

export interface AgentAudit {
  name: string;
  /**
   * **整个工作区**有没有未提交改动（含无关文件）。仅供参考/报告。
   *
   * 升级**不再**按它整块跳过：只碰五类资产，无关文件脏不影响覆盖、也不影响逐路径提交，
   * 不该连坐（实测「.agent/runtime.yaml 脏 → 25–28 个先天资产全部跳过」）。真正的门槛是逐文件的 {@link blocked}。
   */
  clean: boolean;
  /** 可直接升的（含"补上"）—— 目标文件本身没有未提交改动。 */
  upgradable: UpgradeItem[];
  /** 该升、但**目标文件本身**有未提交改动 → 不能覆盖（会毁掉它正在写的东西），只报出来。 */
  blocked: string[];
  /** 它自己改过的 —— 只报，不动。 */
  conflicted: string[];
  /** 它自己删过的 —— 只报，不复活。 */
  deleted: string[];
  /**
   * 资产引用型的 Agent（`manifest.asset_ref`）：技能/知识/流程来自平台共享池，**不参与逐文件比对**
   * ——否则每个引用型 Agent 都会报出「30 个先天文件被它删掉了」，那是把「引用」误读成「删除」。
   * 但 `agent.md` 不在池里，仍要按先天/后天规则同步（见 {@link REFERENCE_UPGRADE_ROOTS}）。
   */
  referenced?: boolean;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

async function exists(target: string): Promise<boolean> {
  return Boolean(await stat(target).catch(() => undefined));
}

/**
 * 工作区里**有未提交改动**的路径集合（含未跟踪、含重命名两侧）。
 *
 * 用 `-z`（NUL 分隔）：路径里的空格/换行不会把条目切错。重命名在 `-z` 下形如 `R  <新>\0<旧>\0`，
 * 两个路径都算脏。
 */
async function dirtyPaths(agentRoot: string): Promise<Set<string>> {
  const raw = await git(agentRoot, ["status", "--porcelain", "-z"]).catch(() => "");
  const out = new Set<string>();
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    out.add(entry.slice(3));
    if (code.includes("R") || code.includes("C")) {
      const old = parts[++i];
      if (old) out.add(old);
    }
  }
  return out;
}

/** `rel` 是否命中脏集合：精确命中，或其**上层目录被整体标脏**（`?? dir/` 这种，git 只报目录）。 */
function isDirty(dirty: Set<string>, rel: string): boolean {
  if (dirty.has(rel)) return true;
  for (const d of dirty) if (d.endsWith("/") && rel.startsWith(d)) return true;
  return false;
}

/** 递归列出 `root` 下的所有文件（相对 root 的 posix 路径）；root 本身是文件时返回它自己。 */
async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const target = prefix ? path.join(root, prefix) : root;
  const info = await stat(target).catch(() => undefined);
  if (!info) return [];
  if (info.isFile()) return [prefix];
  const entries = await readdir(target, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(root, rel)));
    else out.push(rel);
  }
  return out;
}

/**
 * 引用型 Agent 还归逐 Agent 升级的那部分：只有 `agent.md`。
 *
 * 另外三组（skills / knowledge / workflows）随池发版，池一改下一轮就是新版，逐文件覆盖既没意义、
 * 还会盖掉本地覆盖。但 `agent.md`（身份 + 公共段落）不在池里：以前把引用型整份拒绝，代价是模板
 * 改了 Reply Style 这类公共段，引用型 Agent 永远拿不到，只能靠人一个个手抄。
 */
export const REFERENCE_UPGRADE_ROOTS: readonly string[] = ["agent.md"];

/** 模板里"这次该升的"全部文件（五类资产之下，可只取其中几组）。 */
export async function templateFiles(templateRoot: string, roots: readonly string[] = UPGRADE_ROOTS): Promise<string[]> {
  const out: string[] = [];
  for (const root of roots) out.push(...(await listFiles(templateRoot, root)));
  return out.sort();
}

/** 该路径在这个 agent 仓库里的历史是不是**只有上游写的**（从没有过 → `null`）。 */
async function attribution(agentRoot: string, rel: string): Promise<"upstream" | "local" | null> {
  const log = await git(agentRoot, ["log", "--format=%s", "--", rel]).catch(() => "");
  const subjects = log.split("\n").map((s) => s.trim()).filter(Boolean);
  if (subjects.length === 0) return null; // 这个路径在这个仓库里从没有过
  return subjects.every(isUpstreamCommit) ? "upstream" : "local";
}

/**
 * **一次 git 调用**拿到"每个路径是不是只被上游动过"。
 *
 * 为什么不是每文件一次 `git log`：那是 N 个文件 × M 个 agent 次进程启动 —— 给首页徽标算个数字都要好几秒。
 * 一次 `git log --name-only` 就能拿到"哪个提交动了哪些文件"，反推每个路径的归属。
 */
async function attributions(agentRoot: string): Promise<Map<string, "upstream" | "local">> {
  const raw = await git(agentRoot, ["log", "--name-only", "--format=\u0001%s"]).catch(() => "");
  const map = new Map<string, "upstream" | "local">();
  for (const chunk of raw.split("\u0001")) {
    if (!chunk.trim()) continue;
    const [subject, ...paths] = chunk.split("\n");
    const upstream = isUpstreamCommit(subject ?? "");
    for (const line of paths) {
      const rel = line.trim();
      if (!rel) continue;
      // 只要有一条不是上游写的，这个路径就已经是"后天"
      if (map.get(rel) === "local" || !upstream) map.set(rel, "local");
      else map.set(rel, "upstream");
    }
  }
  return map;
}

/** 判定一个文件是先天还是后天（见 docs/详细设计/18 §三）。`attrs` 是预算好的归属表（省 git 调用）。 */
export async function classifyFile(
  agentRoot: string, templateRoot: string, rel: string, attrs?: Map<string, "upstream" | "local">,
): Promise<FileVerdict> {
  const here = await exists(path.join(agentRoot, rel));
  const who = attrs ? attrs.get(rel) ?? null : await attribution(agentRoot, rel);

  if (here) {
    const mine = await readFile(path.join(agentRoot, rel), "utf8");
    const theirs = await readFile(path.join(templateRoot, rel), "utf8");
    // agent.md 一半是它的身份（H1 + Identity 天生与模板不同）—— "是否已最新"只能看【合并后会不会变】，不能比字面。
    if (rel === "agent.md") {
      if (mergeAgentMarkdown(mine, theirs) === mine) return "current";
    } else if (mine === theirs) {
      // 先比内容再比归属：它自己提交过、但内容已经和模板逐字一致 → 没有可升的东西。
      // 反过来会把它永久钉成「待合并」——比如它自己补过一条规则、后来模板也收了同一条。
      return "current";
    }
    return who === "local" ? "local" : "update";
  }
  // 文件不存在：有两件相反的事，不能混（混了会漏掉升级最常见的场景 —— 发布加了新技能）
  return who === null ? "add" : "deleted";
}

/** 盘点一个 agent：哪些能升、哪些它自己动过、哪些它删过。纯读，不改任何东西。 */
export async function auditAgent(
  agentRoot: string, templateRoot: string, name = path.basename(agentRoot), options: { roots?: readonly string[] } = {},
): Promise<AgentAudit> {
  const dirty = await dirtyPaths(agentRoot).catch(() => new Set<string>());
  const audit: AgentAudit = { name, clean: dirty.size === 0, upgradable: [], blocked: [], conflicted: [], deleted: [] };
  const attrs = await attributions(agentRoot); // 一次调用拿全部归属，别每文件一次
  for (const rel of await templateFiles(templateRoot, options.roots)) {
    const verdict = await classifyFile(agentRoot, templateRoot, rel, attrs);
    if (verdict === "update" || verdict === "add") {
      // 要写这个文件、而它自己正有未提交改动 → 覆盖就会毁掉它正在写的东西。只挡这一个（以前是整块跳过）。
      if (isDirty(dirty, rel)) audit.blocked.push(rel);
      else audit.upgradable.push({ path: rel, verdict });
    } else if (verdict === "local") audit.conflicted.push(rel);
    else if (verdict === "deleted") audit.deleted.push(rel);
  }
  return audit;
}

/** 盘点一批 agent（不传名字就全盘）。 */
/**
 * 同时审几个 Agent。
 *
 * 每个 Agent 的审计几乎全在**等子进程和等磁盘**（两次 git + 逐个模板文件比对），串行跑等于把 N 份
 * 等待加在一起：35 个 Agent 实测 830ms，其中 CPU 只占一小截。上限只是别把几十个进程一次性点到机器上
 * ——Windows 上开进程本身很贵，「全部并行」会从等变成抢。
 */
const AUDIT_CONCURRENCY = 8;

export async function auditAll(agentsRoot: string, templateRoot: string, names?: readonly string[]): Promise<AgentAudit[]> {
  const all = (await readdir(agentsRoot, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && !e.name.startsWith(".")) // 隐藏目录（如 .platform 密钥仓库）不是 agent
    .map((e) => e.name);
  const wanted = (names && names.length ? all.filter((n) => names.includes(n)) : all).sort();
  // 结果按名字顺序落位：取哪个由游标决定，不靠完成先后，所以输出与串行版逐项一致。
  const out: AgentAudit[] = new Array(wanted.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < wanted.length) {
      const index = cursor++;
      const name = wanted[index]!;
      const root = path.join(agentsRoot, name);
      // 引用型 Agent 的四类资产随池发版（见 `AgentAudit.referenced`），只比对 `agent.md`。
      const reference = readReference(await new AgentWorkspace(root).readManifest().catch(() => null));
      out[index] = reference
        ? { ...(await auditAgent(root, templateRoot, name, { roots: REFERENCE_UPGRADE_ROOTS })), referenced: true }
        : await auditAgent(root, templateRoot, name);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AUDIT_CONCURRENCY, wanted.length) }, worker));
  return out;
}

/**
 * `agent.md` 的升级 —— fork 的**对称操作**。
 *
 * fork 时平台只改"第一段（`## Identity`）里的名字"（`repository.ts: retitleAgentMarkdown`）；
 * 升级就反过来：**保留 H1 与 `## Identity`**，只把**模板里有的**段落换成模板的版本，
 * **它自己加的段落保留**（绝不删）。
 */
export function mergeAgentMarkdown(current: string, template: string): string {
  const sections = (doc: string): string[] => doc.split(/\n(?=## )/).map((s) => s.replace(/\s+$/, ""));
  const heading = (section: string): string | null => /^## (.+)$/m.exec(section)?.[1]?.trim() ?? null;
  const identityAt = (list: string[]): number => list.findIndex((s) => heading(s) === "Identity");

  const mine = sections(current);
  const theirs = sections(template);
  // 身份 = H1 + `## Identity` 那段。两边都**按段落名找**（不按序号），免得模板加了段就错位。
  const keepCount = identityAt(mine) >= 0 ? identityAt(mine) + 1 : 1; // 找不到就只保 H1（保守）
  const kept = mine.slice(0, keepCount); // H1 + Identity —— 它的，绝不动
  const mineTail = mine.slice(keepCount); // 它剩下的段
  const at = identityAt(theirs);
  const theirsTail = theirs.slice(at >= 0 ? at + 1 : 1); // 模板的通用段（**跳过模板自己的 H1 与 Identity**）

  const replaced = new Set(theirsTail.map(heading).filter((h): h is string => Boolean(h)));
  const out = [...kept, ...theirsTail];
  for (const section of mineTail) {
    const h = heading(section);
    if (h && replaced.has(h)) continue; // 模板有这一段 → 已被模板的替换
    out.push(section); // 它自己加的段 → 保留
  }
  return out.join("\n\n") + "\n";
}

export interface ApplyResult {
  name: string;
  applied: string[];
  skipped: boolean;
  reason?: string;
  /** 该升、但目标文件自身有未提交改动而被挡下的路径（先天也没法升的原因）。 */
  blocked?: string[];
}

/** 从 frontmatter（`---` 包裹的 YAML 头）里取 `version:`；没有就 undefined。只用于**报告**，不参与判据。 */
function frontmatterVersion(text: string): string | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (!block) return undefined;
  const value = /^version:\s*(.+)$/m.exec(block)?.[1]?.trim();
  return value ? value.replace(/^["']|["']$/g, "") : undefined;
}

/** 取 `## <name>` 那一段（已 trim 尾部空白）；没有就 undefined。 */
function sectionByName(text: string, name: string): string | undefined {
  return text.split(/\n(?=## )/)
    .map((s) => s.replace(/\s+$/, ""))
    .find((s) => (s.split("\n")[0] ?? "").trim() === `## ${name}`);
}

/**
 * 写后校验（P1-5）：`agent.md` 的 **H1 与 `## Identity` 是硬边界**，一字不能变；写进去的文件不能为空。
 * 返回问题描述，没问题返回 undefined。
 */
async function verifyUpgrade(agentRoot: string, applied: readonly string[], backups: Map<string, string | null>): Promise<string | undefined> {
  for (const rel of applied) {
    const now = await readFile(path.join(agentRoot, rel), "utf8").catch(() => null);
    if (now === null || now.trim() === "") return `${rel} 写后为空或读不到`;
    const before = backups.get(rel) ?? undefined;
    if (rel === "agent.md" && before) {
      const h1 = (text: string): string => /^# .+$/m.exec(text)?.[0] ?? "";
      if (h1(before) && h1(now) !== h1(before)) return "agent.md 的标题被改了（硬边界：H1 不可动）";
      const identity = sectionByName(before, "Identity");
      if (identity && sectionByName(now, "Identity") !== identity) return "agent.md 的 ## Identity 被改了（硬边界：不可动）";
    }
  }
  return undefined;
}

/**
 * 应用升级：只动**先天**的那部分。
 *
 * - 逐文件脏判定：只跳过"目标文件自身有未提交改动"的那些，**不再因无关文件脏而整块跳过**；
 * - 只覆盖/新增，**绝不删**；
 * - 写后跑 {@link verifyUpgrade}，不过就**整批回滚**，绝不把坏状态提交进去；
 * - 在**那个 agent 自己的仓库**里逐路径 `git add -- <path>` 提交，提交信息带版本（有的话）。
 */
export async function applyUpgrade(agentRoot: string, templateRoot: string, name = path.basename(agentRoot)): Promise<ApplyResult> {
  // 引用型 Agent 只升 `agent.md`：技能/知识/流程随池发版，对它们逐文件覆盖既是徒劳、又会盖掉本地覆盖
  // （本地同名副本是它的后天资产）。要固化自己一份走继承（fork），继承会把池落地成真副本。
  const manifest = await new AgentWorkspace(agentRoot).readManifest().catch(() => null);
  const reference = readReference(manifest);
  const audit = await auditAgent(agentRoot, templateRoot, name, reference ? { roots: REFERENCE_UPGRADE_ROOTS } : {});
  if (audit.upgradable.length === 0) {
    return {
      name, applied: [], skipped: true, blocked: audit.blocked,
      reason: audit.blocked.length
        ? `${audit.blocked.length} 个待升文件有未提交改动（先落盘或提交再升）`
        : reference
          ? "没有可升的（agent.md 已最新；技能 / 知识 / 流程随共享池发版，不在逐 Agent 升级里）"
          : "没有可升的（都已最新）",
    };
  }

  const applied: string[] = [];
  const backups = new Map<string, string | null>(); // rel → 原内容（null = 本来不存在），用于失败回滚
  const modes = new Map<string, number | null>(); // rel → 原 mode（null = 本来不存在），回滚时恢复权限位
  const versions = new Map<string, string>(); // rel → "旧→新" 或 "新"（模板文件有版本号才记）
  for (const item of audit.upgradable) {
    const rel = item.path;
    const target = path.join(agentRoot, rel);
    const hadFile = await exists(target);
    const before = hadFile ? await readFile(target, "utf8") : null;
    backups.set(rel, before);
    modes.set(rel, hadFile ? (await stat(target)).mode & 0o777 : null);
    const templatePath = path.join(templateRoot, rel);
    const templateText = await readFile(templatePath, "utf8");
    // 权限位（尤其可执行位）从模板继承：`writeFile` 落盘默认 644，会把模板里的 755 脚本降级成不可执行
    // （实测 `scripts/dispatch.sh` 从 755 变 644）。Windows 上 chmod 基本是空操作，不报错即可。
    const templateMode = (await stat(templatePath)).mode & 0o777;
    const next = frontmatterVersion(templateText);
    const prev = before ? frontmatterVersion(before) : undefined;
    if (next && next !== prev) versions.set(rel, prev ? `${prev}→${next}` : next);
    // agent.md 走"合并"（留身份、换通用段）—— 但它也可能是"补上"（这个 agent 手上根本没有），那就整份复制。
    // 资产一律原子落盘：直接 `writeFile` 有个"文件暂时是 0 字节"的窗口，读的人（`git add`、另一个进程）
    // 会拿到空文件（见 atomic-write.ts）。
    if (rel === "agent.md" && before !== null) await writeFileAtomic(target, mergeAgentMarkdown(before, templateText));
    else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFileAtomic(target, templateText);
    }
    await chmod(target, templateMode).catch(() => undefined);
    applied.push(rel);
  }

  const problem = await verifyUpgrade(agentRoot, applied, backups);
  if (problem) {
    for (const rel of applied) {
      const original = backups.get(rel) ?? null;
      const target = path.join(agentRoot, rel);
      if (original === null) await rm(target, { force: true }).catch(() => undefined);
      else {
        await writeFileAtomic(target, original);
        const mode = modes.get(rel) ?? null;
        if (mode !== null) await chmod(target, mode).catch(() => undefined);
      }
    }
    return { name, applied: [], skipped: true, blocked: audit.blocked, reason: `升级后校验失败，已回滚：${problem}` };
  }

  // 走统一入口（不在资产白名单里的路径会被拒），别用裸 `git add`——那是绕过校验的后门。
  if (applied.length) await new GitRepository(agentRoot).addPaths(applied);
  const list = applied.length <= 3
    ? applied.map((rel) => (versions.has(rel) ? `${rel} ${versions.get(rel)}` : rel)).join(" ")
    : `${applied.slice(0, 3).join(" ")} 等 ${applied.length} 个`;
  await git(agentRoot, ["-c", "user.name=proto-agent", "-c", "user.email=proto-agent@localhost", "commit", "-m", `upgrade: 从模板同步 ${list}`]);
  return { name, applied, skipped: false, blocked: audit.blocked };
}

export type MergeOutcome = "clean" | "conflict" | "no-base";

export interface MergeItem {
  path: string;
  /** clean = 三方合并无冲突；conflict = 有冲突（**不落盘**，交给人和用户决定）；no-base = 找不到共同基线，只能人工比对。 */
  outcome: MergeOutcome;
  /** 冲突块数（`git merge-file` 的退出码）。 */
  conflicts: number;
  /** 合并后的正文：clean = 要写入的内容；conflict = 带标记的版本，给人看。 */
  text?: string;
  /** 合并后与它现状**一样**（模板的改动它自己已经写过）→ 不用写盘。 */
  unchanged?: boolean;
}

export interface MergeReport {
  name: string;
  items: MergeItem[];
  /** 真正写盘并提交的路径（只有 dry-run=false 且 outcome=clean 且内容有变化）。 */
  applied: string[];
  /** 该合但被目标文件自身未提交改动挡住的路径（合并完就没法逐路径提交，会把它正写的东西混进我的提交）。 */
  blocked: string[];
}

/**
 * 找**共同基线**：这条路径上**最后一次由上游写入**的版本。
 *
 * 三方合并必须有 base —— 没有 base 就分不清"它改的"和"模板改的"，只能瞎猜。
 * base 的出处是 git 历史本身：谁写过这条路径是已知的（{@link isUpstreamCommit}），
 * 取最近一个上游提交的版本即可。返回 `null` 表示这条路径从没有过上游版本（双方各自新增）。
 */
async function upstreamBase(agentRoot: string, rel: string): Promise<string | null> {
  const log = await git(agentRoot, ["log", "--format=%H\u0001%s", "--", rel]).catch(() => "");
  for (const chunk of log.split("\n")) {
    const [sha, subject] = chunk.split("\u0001");
    if (!sha || !subject) continue;
    if (!isUpstreamCommit(subject)) continue;
    return (await git(agentRoot, ["show", `${sha}:${rel}`]).catch(() => null)) ?? null;
  }
  return null;
}

/** 三方合并：`git merge-file` 退出码 = 冲突块数（0 = 干净）。 */
async function threeWayMerge(ours: string, base: string, theirs: string): Promise<{ text: string; conflicts: number }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-merge-"));
  try {
    const files = { ours: path.join(dir, "ours"), base: path.join(dir, "base"), theirs: path.join(dir, "theirs") };
    await writeFile(files.ours, ours, "utf8");
    await writeFile(files.base, base, "utf8");
    await writeFile(files.theirs, theirs, "utf8");
    try {
      const { stdout } = await execFileAsync("git", ["merge-file", "-p", files.ours, files.base, files.theirs], { maxBuffer: 16 * 1024 * 1024 });
      return { text: stdout, conflicts: 0 };
    } catch (error) {
      // 有冲突时 git 用退出码报块数，并且**照样把合并结果写在 stdout** —— 这不是失败，是它的正常约定。
      const code = (error as { code?: unknown }).code;
      const stdout = (error as { stdout?: unknown }).stdout;
      if (typeof code === "number" && code > 0 && typeof stdout === "string") return { text: stdout, conflicts: code };
      throw error;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * 升级的**第二步**：把「它自己改过、模板也变了」的那些文件做三方合并。
 *
 * 第一步（{@link applyUpgrade}）只覆盖**先天**，遇到后天一律避开；那些文件就永远停在旧版本上。
 * 这一步补上「要不要合」的动作，但**不替人做决定**：
 * - **clean**：模板的改动和它的改动不重叠 → 直接合成，返回写好的正文（`apply` 时才落盘 + 提交）；
 * - **conflict**：同一处两边都改了 → **绝不落盘**，把带标记的正文交回去，由人和用户决定取舍；
 * - **no-base**：双方各自新增同一条路径，没有共同基线 → 不猜，交人工比对。
 */
export async function mergeUpgrade(
  agentRoot: string, templateRoot: string, name = path.basename(agentRoot),
  options: { paths?: readonly string[]; apply?: boolean } = {},
): Promise<MergeReport> {
  const audit = await auditAgent(agentRoot, templateRoot, name);
  const targets = audit.conflicted.filter((rel) => !options.paths?.length || options.paths.includes(rel));
  // 脏只看**目标文件自身**：合了却在提交时把它未提交的改动一起混进来，等于替它提交了它没写完的东西。
  const dirty = await dirtyPaths(agentRoot).catch(() => new Set<string>());
  const report: MergeReport = {
    name, items: [], applied: [],
    blocked: targets.filter((rel) => isDirty(dirty, rel)),
  };

  for (const rel of targets) {
    const ours = await readFile(path.join(agentRoot, rel), "utf8");
    const theirs = await readFile(path.join(templateRoot, rel), "utf8");
    const base = await upstreamBase(agentRoot, rel);
    if (base === null) {
      report.items.push({ path: rel, outcome: "no-base", conflicts: 0 });
      continue;
    }
    const { text, conflicts } = await threeWayMerge(ours, base, theirs);
    report.items.push({ path: rel, outcome: conflicts > 0 ? "conflict" : "clean", conflicts, text, unchanged: text === ours });
  }

  const writable = options.apply
    ? report.items.filter((item) => item.outcome === "clean" && !item.unchanged && !report.blocked.includes(item.path))
    : [];
  if (writable.length) {
    const backups = new Map<string, string | null>();
    const modes = new Map<string, number | null>();
    const versions = new Map<string, string>();
    for (const item of writable) {
      const target = path.join(agentRoot, item.path);
      const before = await readFile(target, "utf8");
      backups.set(item.path, before);
      modes.set(item.path, (await stat(target)).mode & 0o777);
      const next = frontmatterVersion(await readFile(path.join(templateRoot, item.path), "utf8"));
      const prev = frontmatterVersion(before);
      if (next && next !== prev) versions.set(item.path, prev ? `${prev}→${next}` : next);
      await writeFileAtomic(target, item.text ?? before);
    }
    // 与升级同一条门：写后校验不过就整批回滚（agent.md 的 H1 / Identity 是硬边界）。
    const problem = await verifyUpgrade(agentRoot, writable.map((item) => item.path), backups);
    if (problem) {
      for (const item of writable) {
        const original = backups.get(item.path) ?? null;
        const target = path.join(agentRoot, item.path);
        if (original === null) await rm(target, { force: true }).catch(() => undefined);
        else {
          await writeFileAtomic(target, original);
          const mode = modes.get(item.path) ?? null;
          if (mode !== null) await chmod(target, mode).catch(() => undefined);
        }
      }
      // 回滚后这些文件一个字节都没变，就别再报成「已合」；原因写进 blocked，调用方照实转达。
      report.applied = [];
      report.blocked = [...report.blocked, ...writable.map((item) => item.path)];
      return report;
    }
    await new GitRepository(agentRoot).addPaths(writable.map((item) => item.path));
    const list = writable.length <= 3
      ? writable.map((item) => (versions.has(item.path) ? `${item.path} ${versions.get(item.path)}` : item.path)).join(" ")
      : `${writable.slice(0, 3).map((item) => item.path).join(" ")} 等 ${writable.length} 个`;
    await git(agentRoot, ["-c", "user.name=proto-agent", "-c", "user.email=proto-agent@localhost", "commit", "-m", `merge: 合并模板更新 ${list}`]);
    report.applied = writable.map((item) => item.path);
  }
  return report;
}

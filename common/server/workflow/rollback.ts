import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

/**
 * 一轮失败后的「把这一轮改的东西撤干净」。
 *
 * 为什么必须有这一步：评审把坏改动判掉了，但改动仍留在工作区里——今天（2026-10-31）真跑的那一轮
 * 就是这样，评审 0/4 通过、run 判 FAIL，10 个文件带着一条错误删除躺在工作区，靠人下令才清掉。
 * 判定失败却不撤改动，等于把收拾现场的活外包给人类。
 *
 * 三条不动摇的边界（所以这里不叫 `git revert`，那是个反向提交，语义正好相反）：
 *
 *  1. **只回退本轮自己产生的路径**。基线在 run 开始时就记下来（{@link captureDirtyPaths}），
 *     回退只处理「现在脏、开跑时还干净」的差集。别人的半成品、开跑前就存在的脏文件一律不碰——
 *     没记基线就整个工作区回退，会把并发会话的未提交改动一起抹掉，那才是真正的不可逆。
 *  2. **不改写历史**。提交已经发生就留在历史里（越界提交由每步围栏报给人），这里只动工作区与索引。
 *  3. **不删数据**。新产生的文件不 `git clean`，而是**搬到隔离目录**（`<runDir>/rollback/<时间戳>/`）；
 *     已跟踪文件的改动先存一份补丁再恢复。撤错了还能捞回来。
 */

const execFileAsync = promisify(execFile);

export interface DirtyEntry {
  /** 仓库相对路径。rename 取**新名字**（与原路径在 `git status -z` 里成对出现）。 */
  path: string;
  /** `git status --porcelain` 的两列状态码，例如 ` M`、`??`、`A `。 */
  status: string;
}

/**
 * 解析 `git status --porcelain -z`。
 *
 * 不用人读的 `--short`：它把非 ASCII 名字转义成 `"\346\226\207…"`，那些转义不是路径，拿去
 * `git checkout` 会报「未匹配任何 Git 已知文件」——本仓库里有大量中文文档，这个坑一定会踩到。
 * rename/copy 记录后面紧跟**原路径**那条记录，这里跳过它：回退时原路径按 HEAD 恢复即可。
 */
export function parseStatusZ(raw: string): DirtyEntry[] {
  const parts = raw.split("\0");
  const entries: DirtyEntry[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const record = parts[index];
    if (!record || record.length < 4) continue;
    const status = record.slice(0, 2);
    const file = record.slice(3);
    entries.push({ path: file, status });
    if (status.includes("R") || status.includes("C")) index += 1; // 下一条是原路径
  }
  return entries;
}

/** 开跑那一刻的「已经脏了」的路径集合。它定义了回退的边界：这些路径永远不归本轮负责。 */
export async function captureDirtyPaths(gitRoot: string): Promise<string[]> {
  const raw = await git(gitRoot, ["status", "--porcelain", "-z"]).catch(() => "");
  return [...new Set(parseStatusZ(raw).map((entry) => entry.path))].sort();
}

/**
 * run 级基线：写进 `runDir`，续跑（resume）时读回原来那份。
 *
 * 不能用「现在再拍一次」代替：run 跑到一半失败后续跑，工作区里已经有本轮的改动了，重拍会把它们
 * 当成「开跑前就有」，于是永远回退不掉——回退在这一刻静默失效，而下一次失败会看起来「干净」。
 */
export async function loadRollbackBaseline(gitRoot: string, runDir: string): Promise<string[]> {
  const file = path.join(runDir, "rollback-baseline.json");
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { paths?: unknown };
    if (Array.isArray(parsed.paths) && parsed.paths.every((entry) => typeof entry === "string")) return parsed.paths as string[];
  } catch { /* 没有基线文件：按当前状态记一份 */ }
  const paths = await captureDirtyPaths(gitRoot);
  await mkdir(runDir, { recursive: true }).catch(() => undefined);
  await writeFile(file, `${JSON.stringify({ at: new Date().toISOString(), gitRoot, paths }, null, 2)}\n`, "utf8").catch(() => undefined);
  return paths;
}

/**
 * 只读地取回开跑时的基线，缺失时返回空数组（不落盘、不拍快照）。
 *
 * 给「评审团签写集」用：评审只该签**本轮自己改出来的**路径。基线里那些开跑前就脏的文件是别人的
 * 半成品，把它们算进写集，自动化提交就会顺手把别人没写完的东西一起提交掉。
 */
export async function readRollbackBaseline(runDir: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(await readFile(path.join(runDir, "rollback-baseline.json"), "utf8")) as { paths?: unknown };
    if (Array.isArray(parsed.paths) && parsed.paths.every((entry) => typeof entry === "string")) return parsed.paths as string[];
  } catch { /* 没有基线：按「没有既有脏文件」处理 */ }
  return [];
}

export interface RollbackOptions {
  /** 这一轮操作的仓库（平台自开发 run 是平台检出，否则是 Agent 工作区）。 */
  gitRoot: string;
  /** run 目录；隔离副本落在 `<runDir>/rollback/<时间戳>/`。 */
  runDir: string;
  /** 开跑时的脏路径基线。 */
  baseline: string[];
}

export interface RollbackOutcome {
  ok: boolean;
  detail: string;
  /** 从 HEAD 恢复的已跟踪路径。 */
  reverted: string[];
  /** 搬进隔离目录的新文件。 */
  quarantined: string[];
  /** 开跑前就脏、因此**没有**碰的路径。 */
  skipped: string[];
  /** 回退后仍然脏的本轮路径（回退不收敛时非空）。 */
  leftover: string[];
  dir?: string;
}

export async function rollbackChanges(options: RollbackOptions): Promise<RollbackOutcome> {
  const raw = await git(options.gitRoot, ["status", "--porcelain", "-z"]);
  const entries = parseStatusZ(raw);
  const baseline = new Set(options.baseline.map((entry) => entry.trim()).filter(Boolean));
  const skipped = entries.filter((entry) => baseline.has(entry.path)).map((entry) => entry.path);
  const delta = entries.filter((entry) => !baseline.has(entry.path));

  if (!delta.length) {
    return { ok: true, detail: "本轮没有产生仓库改动，无需回退", reverted: [], quarantined: [], skipped, leftover: [] };
  }

  const inHead = await headPaths(options.gitRoot);
  // run 目录常常就在仓库里面（Agent 工作区的 `sessions/workflow-runs/<session>`）：它是本轮的记录与
  // 隔离区，不是本轮要撤的改动。git 把未跟踪目录折叠成一条（`?? sessions/`），所以祖先也要一起排除——
  // 否则回退会把刚写下的评审记录、甚至隔离目录自己搬走。
  const keep = runDirPrefixes(options.gitRoot, options.runDir);
  const keepWhole = (file: string) => keep.some((prefix) => file === prefix || file.startsWith(`${prefix}/`));
  const ours = delta.filter((entry) => !keepWhole(entry.path));
  if (!ours.length) {
    return { ok: true, detail: "本轮没有产生需要回退的改动（只有 run 自己的记录）", reverted: [], quarantined: [], skipped, leftover: [] };
  }

  const dir = path.join(options.runDir, "rollback", stamp());
  await mkdir(dir, { recursive: true });
  const restore = ours.filter((entry) => entry.status !== "??" && inHead.has(entry.path)).map((entry) => entry.path);
  const fresh = ours.filter((entry) => !restore.includes(entry.path)).map((entry) => entry.path);

  // 先留证据再动手：恢复是不可逆的（内容只在补丁里），搬走至少还能搬回来。
  if (restore.length) {
    const patch = await git(options.gitRoot, ["diff", "HEAD", "--", ...restore]).catch(() => "");
    if (patch.trim()) await writeFile(path.join(dir, "changes.patch"), patch, "utf8").catch(() => undefined);
  }

  const reverted: string[] = [];
  const quarantined: string[] = [];
  for (const file of restore) {
    const restored = await git(options.gitRoot, ["checkout", "HEAD", "--", file]).then(() => true).catch(() => false);
    if (!restored) continue;
    reverted.push(file);
  }
  for (const file of fresh) {
    if (await quarantine(options.gitRoot, dir, file)) quarantined.push(file);
    // 暂存区里也还留着它（`A ` 状态）：文件搬走了，索引也要回到 HEAD。
    await git(options.gitRoot, ["rm", "--cached", "--ignore-unmatch", "-r", "--", file]).catch(() => undefined);
  }

  const after = new Set(parseStatusZ(await git(options.gitRoot, ["status", "--porcelain", "-z"]).catch(() => "")).map((entry) => entry.path));
  const leftover = ours.map((entry) => entry.path).filter((file) => after.has(file));
  const kept = delta.filter((entry) => keepWhole(entry.path)).map((entry) => entry.path);
  const parts = [`回退 ${reverted.length} 个已跟踪路径`, `隔离 ${quarantined.length} 个新路径到 ${dir}`];
  if (skipped.length) parts.push(`开跑前就已脏、未触碰 ${skipped.length} 个`);
  if (kept.length) parts.push(`run 目录内的记录保留 ${kept.length} 个`);
  if (leftover.length) parts.push(`仍有 ${leftover.length} 个路径没退干净：${leftover.slice(0, 8).join(", ")}`);
  return { ok: leftover.length === 0, detail: parts.join("；"), reverted, quarantined, skipped, leftover, dir };
}

/** `runDir` 在仓库内时，它自己与它的所有祖先目录（仓库相对路径）；仓库外返回空集。 */
export function runDirPrefixes(gitRoot: string, runDir: string): string[] {
  const relative = path.relative(gitRoot, runDir);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return [];
  const parts = relative.split(path.sep).filter(Boolean);
  return parts.map((_part, index) => parts.slice(0, index + 1).join("/")).reverse();
}

/** HEAD 里存在的路径。不在 HEAD 里的脏路径就是「本轮新造出来的」，只能隔离，没法 checkout。 */
async function headPaths(gitRoot: string): Promise<Set<string>> {
  const raw = await git(gitRoot, ["ls-tree", "-r", "-z", "--name-only", "HEAD"]).catch(() => "");
  return new Set(raw.split("\0").filter(Boolean));
}

/**
 * 把新文件搬进隔离目录，而不是删掉。
 *
 * 先 `rename`（同一文件系统内是原子的、瞬时）；跨挂载点会 `EXDEV`（隔离目录在 Agent 工作区，
 * 仓库可能在别处），那时退化成「复制成功再删原件」——复制失败就原样留着，绝不先删后拷。
 */
async function quarantine(gitRoot: string, dir: string, relative: string): Promise<boolean> {
  const from = path.join(gitRoot, relative);
  const to = path.join(dir, "files", relative);
  try {
    await mkdir(path.dirname(to), { recursive: true });
    await rename(from, to);
    return true;
  } catch {
    try {
      await cp(from, to, { recursive: true });
      await rm(from, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
}

/** 时间戳目录名：不带冒号，Windows 上冒号是非法文件名字符。 */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function git(gitRoot: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", gitRoot, ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

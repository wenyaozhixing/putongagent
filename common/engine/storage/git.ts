import { execFile } from "node:child_process";
import { chmod, cp, lstat, mkdtemp, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { extractTar } from "./tar.js";
import { platform } from "../../../platforms/index.js";
import { ASSET_PATHS, assetViolation, isAssetPath, readAssetSample } from "../agent/assets.js";

const execFileAsync = promisify(execFile);

/**
 * Identity for every git call this wrapper makes.
 *
 * The platform commits into repositories it owns — Agent workspaces and their evolution — so those
 * commits must not depend on the machine having a git identity configured. A fresh install and every
 * CI runner have none, and `data-home.ts` already sets one by hand for exactly this reason. Carried
 * on every command so no future caller has to remember it.
 */
const PLATFORM_IDENTITY = ["-c", "user.name=proto-agent", "-c", "user.email=proto-agent@localhost"];

/**
 * 打包时的内容改写钩子（见 {@link GitRepository.bundleSnapshot} 的 `rewrite` 参数）。
 * 返回 `null` 表示这个文件不进包；返回 Buffer 则用它替换原内容。
 */
export interface SnapshotRewrite {
  (relative: string, content: Buffer): Buffer | null;
}

/**
 * 这台机器上 git 能不能用。
 *
 * git 是硬依赖（Agent 仓库、fork 快照、自进化提交），但**不该是启动的前提**：Windows 用户机器上
 * 没装 git 是常态（实测一台全新 Windows 10 就没有），原来的行为是 `spawn git ENOENT` 一路冒到
 * `main()` 然后 `process.exit(1)`——用户看到的是"双击图标，什么都不发生"。现在先用它探一次，
 * 探不到就**降级运行**并把话说清楚（见 `data-home.ts` / `agent/repository.ts`）。
 *
 * `env` 是**覆盖层**（与 `resolveDataLayout` 同一约定）：不传就只看 `process.env`，传了就叠加上去。
 * 测试据此把 PATH 抹掉来模拟"没装 git"的机器。
 */
export async function gitAvailable(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    await execFileAsync("git", ["--version"], { env: { ...process.env, ...env }, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 没有 git 的机器上，凡是「要用 git 才能干」的功能该说的话。
 *
 * 这些路径原来把 `spawn git ENOENT` 一路冒成 500：用户和智能体看到的是一句面向 git 用户的原始报错，
 * 既不知道缺的是什么，也不知道该干什么（实测 Windows 一台全新机器就没有 git，双击「创建智能体」
 * 只会拿到 500）。git 缺席是**降级**（见 {@link gitAvailable}），不是故障，所以文案必须四件事齐全：
 * 缺哪个软件、怎么装、装完要不要重启、已有数据会不会被动。
 */
export function gitRequiredMessage(feature: string): string {
  const windows = platform.id === "win32";
  const what = windows ? "Git for Windows" : "git";
  const how = windows
    ? "装好 Git for Windows 后重启本程序即可恢复（一行命令：winget install --id Git.Git -e --source winget）"
    : "装好 git 后重启本程序即可恢复";
  return `这台电脑没有 ${what}，无法${feature}：智能体仓库、继承快照与版本历史都靠它。${how}，已有数据不受影响。`;
}

export interface GitStatus {
  branch: string;
  clean: boolean;
  output: string;
}

export class GitRepository {
  constructor(readonly root: string) {}

  async init(): Promise<void> {
    await this.run(["init"]);
    // Agent 会在自己的工作区里**自己**跑 `git commit`（自进化、evolve-*），而干净机器上没有全局身份，
    // 那些提交会直接 128 失败（`Author identity unknown`）——错误还是面向 git 用户的，Agent 只会当成
    // 普通命令失败反复重试。平台自己的提交有 `-c` 兜底（见 PLATFORM_IDENTITY），Agent 的没有；把身份写进
    // **仓库级** config，裸 `git commit` 才成，作者也和平台自己的提交一致。
    await this.run(["config", "user.name", "proto-agent"]);
    await this.run(["config", "user.email", "proto-agent@localhost"]);
  }

  async status(): Promise<GitStatus> {
    const branch = (await this.run(["branch", "--show-current"])).trim();
    const output = await this.run(["status", "--short"]);
    return { branch, clean: output.trim().length === 0, output };
  }

  /**
   * Machine-readable status, for anything that will use the paths as **paths**.
   *
   * `status --short` quotes and backslash-escapes non-ASCII names (`docs/详细设计/…` comes back as
   * `docs/\350\257\246…`), so those strings name no file that exists — and the workflow stages the
   * paths a review panel approved verbatim, which would fail on exactly the Chinese documents this
   * repo has. `-z` emits names byte-for-byte, NUL-separated (so a newline inside a name is safe too).
   */
  async statusPorcelain(): Promise<string> {
    return this.run(["status", "--porcelain", "-z"]);
  }

  /** Untracked paths, unquoted, newest `git` semantics (`-z`). */
  async untracked(): Promise<string[]> {
    const output = await this.run(["ls-files", "--others", "--exclude-standard", "-z"]);
    return output.split("\0").filter(Boolean);
  }

  /**
   * Every path a snapshot of the working tree should contain: index entries (including the ones deleted
   * on disk) + untracked-but-not-ignored files. Deduplicated — a path listed twice would just be copied
   * twice for nothing.
   */
  async snapshotPaths(): Promise<string[]> {
    const output = await this.run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    return [...new Set(output.split("\0").filter(Boolean))];
  }

  /**
   * Working tree vs HEAD for review: tracked changes as a unified diff, plus the content of every
   * untracked file (plain `git diff` omits those, and a brand-new file is exactly the kind of change
   * a reviewer must see). Capped so one huge file cannot flood a prompt.
   *
   * The budget is spent deliberately, not by joining everything and slicing the tail:
   *  - the tracked diff is capped first so it cannot crowd out the new files (`git diff` is the bulk
   *    of most changes; the new files are the least familiar to a reviewer and the easiest to lose);
   *  - each new file gets an even share of what is LEFT over the files still to come, and a file
   *    shorter than its share hands the remainder down the list;
   *  - every clipped file says so — its total size, how much is shown, and how much is not. A review
   *    panel that cannot see part of a change must be able to SAY it could not, not approve blind.
   */
  async reviewDiff(maxChars = 120_000): Promise<string> {
    const tracked = await this.run(["diff", "HEAD"]);
    const untracked = await this.untracked();
    const trackedBudget = maxChars - Math.min(4_000 * untracked.length, Math.floor(maxChars / 2));
    const trackedText = tracked.length > trackedBudget
      ? `${tracked.slice(0, trackedBudget)}\n…（git diff 超出上报上限被截断，共 ${tracked.length} 字符）\n`
      : tracked;
    const parts = [trackedText];
    let used = trackedText.length;
    for (let index = 0; index < untracked.length; index += 1) {
      const file = untracked[index]!;
      const budget = Math.floor(Math.max(0, maxChars - used) / (untracked.length - index));
      try {
        const content = await readFile(path.join(this.root, file), "utf8");
        const shown = content.slice(0, budget);
        const clipped = content.length > shown.length;
        const note = clipped ? `，显示前 ${shown.length}` : "，全部显示";
        parts.push(`\n--- 新文件（未跟踪）：${file}（共 ${content.length} 字符${note}）---\n${shown}${clipped ? `\n…（其余 ${content.length - shown.length} 字符未显示）\n` : ""}`);
        used += shown.length;
      } catch {
        parts.push(`\n--- 新文件（未跟踪）：${file} ---\n(无法以文本读取，可能是二进制或超大文件)`);
      }
    }
    return parts.join("").slice(0, maxChars);
  }

  /**
   * 把工作区的**资产**全部 stage（`fork` / 初始化 / 模板 overlay 用）。
   *
   * 以前是 `git add --all`：那意味着工作区里出现什么就提交什么——`代码动画` 的 98M 历史就是
   * 这么来的。现在只认 {@link ASSET_PATHS}，路径不存在就跳过（`git add` 对不存在的 pathspec 会 fatal）。
   */
  async addAll(): Promise<void> {
    const present: string[] = [];
    for (const entry of ASSET_PATHS) {
      if (await lstat(path.join(this.root, entry)).catch(() => undefined)) present.push(entry);
    }
    if (present.length) await this.addPaths(present);
  }

  /**
   * Stage exactly these paths. Evolution commits must name their paths explicitly (never `add --all`).
   *
   * 名字换成了 {@link stageAssets} 的校验：不在 {@link ASSET_PATHS} 里的路径直接抛错，**不静默跳过**——
   * 静默跳过会让调用方以为提交成功了。原来这里只有 `git add`，而忽略清单之外的一切都能进来。
   */
  async addPaths(paths: string[]): Promise<void> {
    if (!paths.length) return;
    await this.stageAssets(paths);
  }

  /**
   * 按白名单 stage + 加两道防产物判据（扩展名、体积）。
   *
   * 为什么要「先 add 再校验」而不是「先枚举再 add」：`git add <目录>` 会把目录里所有未忽略的文件收进来
   * （`skills/` 里跑出来的 `__pycache__/`、临时下载），枚举工作区等于自己实现一遍 git 的遍历规则；
   * 而 `diff --cached` 拿到的是**真正进了索引**的清单，校验它才算真校验。违规的路径用 `git reset`
   * 摘出去，然后一次性把原因说完。
   */
  private async stageAssets(paths: string[]): Promise<void> {
    for (const relative of paths) {
      // 传样本：目录会得到 `isFile: false`（放行，里面逐文件判），文件才能按内容判文本/二进制。
      const sample = await readAssetSample(path.join(this.root, relative));
      const violation = assetViolation(relative, sample);
      if (violation) throw new Error(violation);
    }
    await this.run(["add", "--", ...paths]);
    const staged = (await this.run(["diff", "--cached", "--name-only", "-z", "--", ...paths]))
      .split("\0").filter(Boolean);
    const rejected: string[] = [];
    for (const relative of staged) {
      const sample = await readAssetSample(path.join(this.root, relative));
      const violation = assetViolation(relative, sample);
      if (!violation) continue;
      // 已跟踪文件被改名/移动后旧路径不存在，`stat` 拿不到就是一次删除，按白名单放行。
      if (!sample.exists && isAssetPath(relative)) continue;
      await this.run(["reset", "--quiet", "--", relative]).catch(() => undefined);
      rejected.push(violation);
    }
    if (rejected.length) throw new Error(rejected.join("\n"));
  }

  /**
   * Stage exactly these paths in a repository that is NOT an Agent workspace (the platform checkout).
   *
   * 为什么单独一个入口：{@link addPaths} 的白名单是「Agent 资产只提交资产」的规则，平台源码树里
   * 全是 `common/**`，按资产白名单走会把每一次平台改造都拒收。平台自开发 run 的写集边界由人的批准
   * 决定（`approvedPaths`），这里只负责「不跳出仓库、不解释通配」，仍然一个一个文件 add。
   */
  async addSourcePaths(paths: string[]): Promise<void> {
    if (!paths.length) return;
    const bad = paths.filter((entry) => {
      const trimmed = entry.trim();
      return !trimmed || trimmed.startsWith("/") || trimmed.split("/").includes("..");
    });
    if (bad.length) throw new Error(`拒绝提交不在仓库内的路径：${bad.join(", ")}`);
    await this.run(["add", "--", ...paths]);
  }

  /**
   * 把路径从索引里摘掉、**文件留在磁盘上**（`git rm --cached`）。
   *
   * 用在哪：导入时擦掉历史遗留的 `.agent/local.json`——它不在白名单里，`addPaths` 会拒绝，
   * 但"删掉一个已跟踪的非资产"必须能提交，否则导入出来的工作区永远脏。
   */
  async removeFromIndex(paths: string[]): Promise<void> {
    if (!paths.length) return;
    await this.run(["rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...paths]);
  }

  async commit(message: string): Promise<string> {
    await this.run(["commit", "-m", message]);
    return (await this.run(["rev-parse", "HEAD"])).trim();
  }

  /**
   * Commit exactly these paths (working-tree content), leaving anything else staged untouched.
   *
   * Returns the new revision, or `undefined` when the paths already match HEAD — an unchanged
   * preference is not a failure, so callers that persist current state must not blow up on it.
   * Staging first is what lets a brand-new (untracked) file be committed, and what makes a staged
   * deletion visible to the "nothing changed" check below.
   */
  async commitPaths(message: string, paths: string[]): Promise<string | undefined> {
    if (!paths.length) return undefined;
    await this.stageAssets(paths);
    const staged = await this.run(["diff", "--cached", "--name-only", "--", ...paths]);
    if (!staged.trim()) return undefined;
    await this.run(["commit", "-m", message, "--", ...paths]);
    return (await this.run(["rev-parse", "HEAD"])).trim();
  }

  /** Restore the committed revision and remove all untracked changes. */
  async restore(revision: string): Promise<void> {
    await this.run(["restore", "--source", revision, "--staged", "--worktree", "."]);
    await this.run(["clean", "-fd"]);
  }

  /**
   * `HEAD` 现在指向哪个提交。
   *
   * 先按文件读（`.git/HEAD` → ref → 松散 ref / `packed-refs`），读不出来才退回 `git rev-parse`。
   * **不是缓存**：每次当场取证，提交后立刻可见——审计基线、fork 快照都依赖这一点，不能拿
   * 「N 秒缓存」换速度。动机是**起进程的开销**：列 Agent 列表时每个 Agent 都要问一次版本号，
   * 而 `git rev-parse` 的代价几乎全在 spawn（Windows 上被实时扫描放大到几百毫秒），读文件是微秒级。
   */
  async currentRevision(): Promise<string> {
    const fromFiles = await this.readHeadRef();
    if (fromFiles) return fromFiles;
    return (await this.run(["rev-parse", "HEAD"])).trim();
  }

  /**
   * 按 git 的文件布局直接算出 `HEAD` 的提交号；任何一种布局不认识就返回 `undefined`，交给
   * `git rev-parse` 兜底——**宁可慢，也不猜**。
   */
  private async readHeadRef(): Promise<string | undefined> {
    const isSha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
    const dotGit = path.join(this.root, ".git");
    try {
      const head = (await readFile(path.join(dotGit, "HEAD"), "utf8")).trim();
      // 分离 HEAD：HEAD 里直接就是提交号
      if (isSha.test(head)) return head;
      const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
      if (!ref) return undefined;
      // 松散 ref 是 git 自己维护的真相；只有它缺席（被 `git gc` 收进 packed-refs）时才查打包文件
      try {
        const loose = (await readFile(path.join(dotGit, ref), "utf8")).trim();
        if (isSha.test(loose)) return loose;
      } catch {}
      const packed = await readFile(path.join(dotGit, "packed-refs"), "utf8").catch(() => "");
      for (const line of packed.split("\n")) {
        const [hash, name] = line.split(" ");
        if (name === ref && hash && isSha.test(hash)) return hash;
      }
      return undefined;
    } catch {
      // `.git` 不是目录（worktree / submodule 的指针文件）、无权限、reftable 后端……都走兜底
      return undefined;
    }
  }

  /**
   * Write HEAD and every reachable object to a single-file bundle. Bundles carry only committed
   * history, which is exactly why an export is clean by construction.
   */
  async bundle(file: string): Promise<void> {
    await this.run(["bundle", "create", file, "HEAD"]);
  }

  /**
   * Bundle **one** commit containing exactly the given working-tree paths — no history at all.
   *
   * `git bundle` can only carry commits, and a commit *is* a snapshot, so the cheapest way to pack the
   * current assets without rewriting anybody's history is to build the snapshot in a throwaway
   * repository: `git init` → copy the listed paths → one commit → bundle. The caller's index, refs and
   * worktree are never touched, so this stays a read-only operation.
   *
   * Three details that would otherwise silently corrupt the pack:
   *  - `git add --all --force` — the copied `.gitignore` (the workspace's own!) would otherwise exclude
   *    files that ARE tracked upstream, and those assets would vanish from the pack;
   *  - file mode is copied explicitly — `git bundle` is used precisely because git records the
   *    executable bit, and an import that loses it leaves `scripts/*.sh` unusable;
   *  - paths that no longer exist on disk are simply not copied (a deleted asset must stay deleted).
   *
   * @param branch 源仓库的当前分支，写进临时仓库的 HEAD，导入方看到的分支名就和原来一样。
   * @param extra 工作区**之外**的文件（`{ from: 绝对路径, as: 工作区相对路径 }`）：资产引用的落地由
   *   调用方（`engine/agent/transfer.ts`）算好传进来。导出包必须自带被引用的资产，否则这个包到了
   *   没有元智能体的机器上就是个空壳。
   */
  async bundleSnapshot(file: string, paths: string[], message: string, branch?: string, extra: ReadonlyArray<{ from: string; as: string }> = [], rewrite?: SnapshotRewrite): Promise<void> {
    const staging = await mkdtemp(path.join(os.tmpdir(), "agent-asset-snapshot-"));
    try {
      await runGit(["init", "--quiet"], staging);
      if (branch) await runGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`], staging);
      for (const relative of paths) {
        if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes("..")) continue;
        const source = path.join(this.root, relative);
        const info = await lstat(source).catch(() => undefined);
        if (!info || info.isDirectory()) continue;
        const target = path.join(staging, relative);
        await mkdir(path.dirname(target), { recursive: true });
        if (info.isSymbolicLink()) {
          // 市场包不携带链接（{@link SnapshotRewrite} 的调用方另有过滤），这里保持通用导出的旧行为。
          await symlink(await readlink(source), target).catch(() => undefined);
        } else if (rewrite) {
          // 改写钩子：市场包要在**打包时**脱敏（`.agent/runtime.yaml` 只留 provider、manifest 去掉
          // 池指纹），而源工作区绝不能为了导出被改一次——所以改的是暂存区里的副本。
          const content = rewrite(relative, await readFile(source));
          if (content === null) continue;
          await cp(source, target, { force: true });
          await chmod(target, info.mode & 0o777);
          await writeFile(target, content);
        } else {
          await cp(source, target, { force: true });
          await chmod(target, info.mode & 0o777);
        }
      }
      for (const item of extra) {
        if (path.isAbsolute(item.as) || item.as.split(/[\\/]/).includes("..")) continue;
        const info = await lstat(item.from).catch(() => undefined);
        if (!info?.isFile()) continue;
        const target = path.join(staging, item.as);
        await mkdir(path.dirname(target), { recursive: true });
        await cp(item.from, target, { force: true });
        await chmod(target, info.mode & 0o777);
      }
      await runGit(["add", "--all", "--force"], staging);
      await runGit(["commit", "--quiet", "--allow-empty", "-m", message], staging);
      // 打**分支引用**而不是 `HEAD`：bundle 里只有 `HEAD` 时，`git clone` 出来是分离头指针（没有本地分支），
      // 导入方 `git branch --show-current` 一片空白。带上 refs/heads/<branch> 才保得住分支名。
      await runGit(["bundle", "create", file, branch ? `refs/heads/${branch}` : "HEAD"], staging);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Bundle HEAD **plus the working tree as it is right now**, as one extra snapshot commit.
   *
   * 注意：这个方法带**全部历史**，只有 `exportAgent({ withHistory: true })`（整机迁移）才用它；
   * 平时导资产走 {@link bundleSnapshot}。
   *
   * `git bundle` can only carry commits, so a dirty workspace used to be a dead end for export:
   * either refuse, or silently drop the user's uncommitted work. This builds the snapshot in a
   * temporary clone instead — the caller's index, refs and worktree are never touched, so an export
   * stays a read-only operation, and the pack carries the files the user actually sees.
   *
   * 只搬 `git status` 会列出来的那些路径（跟踪文件 + 未跟踪但未被 ignore 的文件），所以 `sessions/`、
   * `memory/`、`node_modules/` 这类被忽略的内容仍由导出方按自己的规则单独打包，不会被这里抄成两遍。
   */
  async bundleWithWorktree(file: string, extra: ReadonlyArray<{ from: string; as: string }> = []): Promise<void> {
    const staging = await mkdtemp(path.join(os.tmpdir(), "agent-snapshot-"));
    try {
      const snapshot = path.join(staging, "repo");
      await runGit(["clone", "--quiet", this.root, snapshot], process.cwd());
      // 索引里的路径（含已删除但仍在索引里的）+ 未跟踪且未被忽略的路径 = 快照应有的全部文件，
      // 再用资产白名单过一遍：`sessions/`、`memory/` 由导出方按自己的规则单独打包，
      // `artifacts/` 和机器本地设置绝不能跟着历史一起搬走。
      const listed = (await this.run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]))
        .split("\0").filter((entry) => entry && isAssetPath(entry));
      // 克隆带着**源仓库 HEAD** 的历史与工作树：历史上提交过、如今已不在白名单里的路径（存量工作区的
      // `tasks/` 最典型——它曾经是资产，`git rm --cached` 之后才退出索引）会跟着 clone 一起过来，
      // 只靠上面那个 filter 挡不住（filter 只决定「拷哪些」，不决定「删哪些」）。
      // 所以快照最后剪一遍：工作树里凡不是本次要装的资产，一律剪掉，快照就等于用户此刻看到的资产。
      await this.pruneSnapshot(snapshot, new Set(listed));
      for (const relative of listed) {
        const source = path.join(this.root, relative);
        const target = path.join(snapshot, relative);
        if (await exists(source)) {
          await mkdir(path.dirname(target), { recursive: true });
          await cp(source, target, { recursive: true, force: true });
        } else {
          // 工作区里已删除 → 克隆里也要删掉，快照才等于用户看到的目录。
          await rm(target, { recursive: true, force: true });
        }
      }
      await runGit(["add", "-A"], snapshot);
      // 被引用的资产不在这个仓库里（引用的本意就是不复制），但整机迁移的包必须在目标机器上没有元
      // 智能体裁能打开，所以它们也得进这次的快照提交。
      for (const item of extra) {
        if (path.isAbsolute(item.as) || item.as.split(/[\\/]/).includes("..")) continue;
        const info = await lstat(item.from).catch(() => undefined);
        if (!info?.isFile()) continue;
        const target = path.join(snapshot, item.as);
        await mkdir(path.dirname(target), { recursive: true });
        await cp(item.from, target, { force: true });
      }
      await runGit(["add", "-A"], snapshot);
      await runGit(["commit", "--quiet", "-m", "export: snapshot of uncommitted changes"], snapshot);
      await runGit(["bundle", "create", file, "HEAD"], snapshot);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * 把快照克隆的工作树剪成只剩 {@link keep} 里的路径（`extra` 引用的资产稍后补进来）。
   *
   * 为什么要剪：`git clone` 检出来的是**源仓库 HEAD** 的内容，而 `keep` 是由「索引 + 未跟踪 + 白名单」
   * 现算的。两者会不一致，最典型的存量情况是 `tasks/`——它曾经是资产被提交过，2026-11-12 移出白名单
   * 后作者用 `git rm --cached` 退出索引并忽略，但旧 HEAD 里的那份（59MB 渲染中间帧、48MB Chrome 临时
   * 目录）照样会随克隆进来。不剪的话「`tasks/` 不进包」只在默认的快照导出成立，`--with-history` 的
   * 整机迁移包仍然会把它搬走。
   *
   * 只删工作树里的文件，不动 `.git`：历史仍然完整（调用方要的就是历史），只是检出内容与资产口径一致。
   */
  private async pruneSnapshot(snapshot: string, keep: ReadonlySet<string>): Promise<void> {
    // 目录级前缀：`skills/a/SKILL.md` 意味着 `skills`、`skills/a` 都得留着，逐级算一次省得每个条目扫全表。
    const directories = new Set<string>();
    for (const entry of keep) {
      const parts = entry.split("/");
      for (let index = 1; index < parts.length; index += 1) directories.add(parts.slice(0, index).join("/"));
    }
    const walk = async (relative: string): Promise<boolean> => {
      const absolute = relative ? path.join(snapshot, relative) : snapshot;
      const entries = await readdir(absolute, { withFileTypes: true }).catch(() => []);
      let kept = false;
      for (const entry of entries) {
        if (!relative && entry.name === ".git") continue;
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        const keepIt = keep.has(child) || directories.has(child);
        if (!keepIt) {
          await rm(path.join(snapshot, child), { recursive: true, force: true });
          continue;
        }
        if (entry.isDirectory()) {
          const survived = await walk(child);
          if (!survived) await rm(path.join(snapshot, child), { recursive: true, force: true });
        }
        kept = true;
      }
      return kept;
    };
    await walk("");
  }

  /**
   * Clone a bundle into a fresh Agent workspace: same history, working tree checked out at HEAD.
   *
   * `git clone` leaves an `origin` pointing at the bundle path — meaningless on the target machine
   * and a trap for any later `git fetch` — so it is dropped. The repository-local identity is written
   * for the same reason {@link init} writes it: the Agent runs bare `git commit` itself.
   */
  static async cloneFromBundle(bundlePath: string, destination: string): Promise<void> {
    await runGit(["clone", "--quiet", bundlePath, destination], process.cwd());
    await runGit(["remote", "remove", "origin"], destination).catch(() => undefined);
    await runGit(["config", "user.name", "proto-agent"], destination);
    await runGit(["config", "user.email", "proto-agent@localhost"], destination);
  }

  /** Materialize exactly one committed revision into a clean external directory. */
  async exportRevisionToDirectory(revision: string, destination: string): Promise<void> {
    const tempArchiveDir = await mkdtemp(path.join(os.tmpdir(), "agent-git-archive-"));
    const archivePath = path.join(tempArchiveDir, "revision.tar");
    try {
      await mkdir(destination, { recursive: true });
      await this.run(["archive", "--format=tar", revision, "-o", archivePath]);
      await extractTar(archivePath, destination);
    } finally {
      await rm(tempArchiveDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Materialize the **working tree as it is right now** into a clean external directory.
   *
   * fork / 创建以前要求源工作区干净（`git archive` 只能导出提交）：脏的时候要么整个拒绝，要么把用户
   * 没提交的改动无声丢掉。现在跟导出的口径一致（{@link bundleWithWorktree}）：只搬 `git status` 会
   * 列出来的、且在资产白名单里的路径 —— 状态类（`sessions/`、`memory/`、`artifacts/`、机器本地设置）
   * 不搬，由调用方按自己的规则单独处理（记忆走 `copyMemoryState`）。
   *
   * 只读：不碰源仓库的 index / refs / worktree；工作区里已删除的文件在目标目录里也不存在，快照就等于
   * 用户此刻看到的目录。
   */
  async exportWorktreeToDirectory(destination: string): Promise<void> {
    await mkdir(destination, { recursive: true });
    const listed = (await this.run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]))
      .split("\0").filter((entry) => entry && isAssetPath(entry));
    for (const relative of listed) {
      const source = path.join(this.root, relative);
      const target = path.join(destination, relative);
      const info = await lstat(source).catch(() => undefined);
      // 目录（子模块的 gitlink）与已删除的文件都不搬。
      if (!info || info.isDirectory()) continue;
      await mkdir(path.dirname(target), { recursive: true });
      if (info.isSymbolicLink()) {
        await symlink(await readlink(source), target).catch(() => undefined);
      } else {
        // 文件模式显式拷贝：`scripts/*.sh` 丢了可执行位就用不了。
        await cp(source, target, { force: true });
        await chmod(target, info.mode & 0o777);
      }
    }
  }

  private async run(args: string[]): Promise<string> {
    return runGit(args, this.root);
  }
}

async function exists(target: string): Promise<boolean> {
  try { await stat(target); return true; } catch { return false; }
}

/** One git invocation with the platform identity, from an explicit working directory. */
async function runGit(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...PLATFORM_IDENTITY, ...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    return `${stdout}${stderr}`;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
}

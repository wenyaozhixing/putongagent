import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ASSET_PATHS } from "../engine/agent/assets.js";
import { installSharedPool, SHARED_POOL_NAME } from "../engine/agent/shared-pool.js";
import { installUpgradeGuides } from "../engine/agent/upgrade-guide.js";
import { AgentWorkspace, GITIGNORED_PATHS } from "../engine/agent/workspace.js";
import { gitAvailable } from "../engine/storage/git.js";
import { platform } from "../../platforms/index.js";
import { unsafeRootWarning } from "../engine/safe-path.js";

const execFileAsync = promisify(execFile);

export interface DataLayout {
  /** 数据根：agents / runtime / dsh 都挂在它下面。 */
  dataRoot: string;
  agentsRoot: string;
  runtimeRoot: string;
  /** 与 AgentRepository 一致：元智能体就在 `agents/` 里，是个普通 Agent。 */
  metaAgentRoot: string;
}

/**
 * 解析数据根在哪。优先级：
 *   `PROTO_AGENT_HOME` > 源码检出（开发态：数据就放在检出里）> 平台数据目录；
 *   `AGENTS_ROOT` / `RUNTIME_ROOT` 仍是显式覆盖（测试靠它们注入临时目录）。
 *
 * **代码在哪，数据就在哪。** 开发态用检出当数据根，同一个 Agent 才不会在检出和数据目录各留一份。
 * 打包产物没有构建配置（见 {@link isSourceCheckout}），落到平台数据目录——装到 Program Files /
 * Applications 那种地方时，安装目录可能不可写。
 */
export function resolveDataLayout(env: NodeJS.ProcessEnv = process.env, repoRoot: string): DataLayout {
  const home = env.PROTO_AGENT_HOME?.trim();
  const dataRoot = home ? path.resolve(home) : isSourceCheckout(repoRoot) ? repoRoot : platform.dataHome(env);
  const agentsRoot = env.AGENTS_ROOT?.trim() ? path.resolve(env.AGENTS_ROOT) : path.join(dataRoot, "agents");
  const runtimeRoot = env.RUNTIME_ROOT?.trim() ? path.resolve(env.RUNTIME_ROOT) : path.join(dataRoot, "runtime");
  const metaAgentRoot = path.join(agentsRoot, "meta-agent");
  return { dataRoot, agentsRoot, runtimeRoot, metaAgentRoot };
}

/**
 * 「你这个 CLI 读的是哪一份数据」——必须说出来的那句话。
 *
 * 数据根按「代码在哪，数据就在哪」解析（见 {@link resolveDataLayout}）：从**平台源码检出**里跑的 CLI 读的是
 * 检出自己的 `runtime/`，而正在运行的平台（payload，无 tsconfig.json）读的是平台数据目录。两边都合法，
 * 但输出长得一模一样：2026-11-01 实测检出里 `job.js list` 回 `no jobs`（EXIT=0），同一命令加上
 * `PROTO_AGENT_HOME` 回 92 条任务——拿到假答案的一方完全看不出自己读错了地方，而 add/update/remove 更会
 * 静默写进平台永不读的那份文件（任务永远不跑，删除也永远无效）。
 *
 * **只解释、不改行为**：解析顺序有测试钉着（`data-home.test.ts` 的「代码在哪，数据就在哪」），而且平台
 * 分不清检出与安装态两份数据谁权威，自动选边会静默丢数据。
 *
 * 每行以 `#` 开头（便于过滤），且必须短：stderr 在 POSIX 管道上是异步写，实测 ≥8KB 的写入会在紧随的
 * `process.exit()` 前丢掉尾部字节（8004 字节只到 8003，20/20 复现）；这几行只有一百来字节。
 */
export function dataRootNotice(layout: DataLayout, env: NodeJS.ProcessEnv = process.env): string[] {
  const lines = [`# data root: ${layout.dataRoot}`];
  if (isSourceCheckout(layout.dataRoot) && !env.PROTO_AGENT_HOME?.trim()) {
    lines.push("#   这是源码检出被当成数据根；正在运行的平台可能读的是另一份。要跟它对齐，带上同一个 PROTO_AGENT_HOME=<它的数据根> 再跑。");
  }
  // 不安全的根只提示、不拒绝启动：老用户把数据根设在盘符根/家目录是现实（2026-11-10 路径审计）。
  const warning = unsafeRootWarning(layout.agentsRoot, "Agent 目录根（AGENTS_ROOT）");
  if (warning) lines.push(`#   ${warning}`);
  return lines;
}

/** 源码检出（开发态）而不是打包产物：payload 只带 dist/ 与运行所需，绝不含构建配置。 */
function isSourceCheckout(root: string): boolean {
  return existsSync(path.join(root, "tsconfig.json"));
}

/**
 * 启动时的数据目录准备：把 meta-agent 种进 `agents/`；数据根是个独立目录时，再补它的身份与忽略项。
 * 只在 `main.ts` 里做实际准备（`createPlatform` 只解析布局），这样测试不受影响。
 *
 * 这里**不搬任何东西**：检出里的 `agents/`、`runtime/` 不会被复制到别处。开发态的数据根就是检出
 * 本身（见 {@link resolveDataLayout}），安装态是平台数据目录——两边各只有一份，不会出现同一个
 * Agent 同时存在两份、各自演化、互相看不见。
 *
 * **缺 git 不再挡启动**（{@link PrepareDataDirResult.gitAvailable}）：git 确实是硬依赖（Agent 仓库、
 * fork、自进化提交），但它不该是"能不能打开程序"的前提——实测一台全新 Windows 10 没装 git，
 * 原来的行为是 `spawn git ENOENT` → `main()` 的 catch → `process.exit(1)`，用户双击图标后
 * 什么都不发生，日志里只有一行 ENOENT。现在探不到 git 就跳过所有 git 步骤、把原因写清楚，
 * 平台照常起来（版本历史/派生/自进化提交不可用，界面另有明确提示）。
 */
export async function prepareDataDir(
  layout: DataLayout,
  repoRoot: string,
  log: (message: string) => void = () => {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<PrepareDataDirResult> {
  await warnIfDataRootMoved(layout, log, env);
  const gitReady = await gitAvailable(env);
  if (!gitReady) {
    // 名字按平台给对：Windows 上叫 Git for Windows，别让 Linux 用户去找它。
    const what = platform.id === "win32" ? "Git for Windows" : "git";
    log(`[warn] 这台机器上没有找到 git：Agent 的版本历史、派生（fork）与自进化提交将不可用。`
      + `装好 ${what} 后重启本程序即恢复——数据本身不受影响。`);
  }
  await syncMetaAgent(layout, repoRoot, log, gitReady);
  await seedSharedPool(layout, repoRoot, log);
  // 升级指南随安装包走（`<payload>/upgrade-guides/`），拷进数据根才能被元智能体看到并记账。
  // 只增不删：落后好几个版本的机器要能一次看到全部未做的迁移。
  await installUpgradeGuides(repoRoot, layout.dataRoot, log);
  await repairAgentsStateIgnored(layout, log, gitReady);
  await repairAgentsMemorySeed(layout, log);
  // 数据根是源码检出时，它并非平台建出来的数据目录：检出自己的 .gitignore 与 git 身份才是准的，
  // 平台再 init / 写身份 / 追加忽略项，只会弄脏一个源码仓库。
  if (!isSourceCheckout(layout.dataRoot) && gitReady) await ensureDataRootRepo(layout, log);
  return { gitAvailable: gitReady };
}

/**
 * 启动时扫一遍 `agents/`，给**已有但记忆还是空**的 Agent 补上 `memory/MEMORY.md` 的使用说明。
 *
 * 为什么 `ensure()` 不够：它只在建 / fork 时跑，发布前就存在的 Agent 不会再跑，于是它的
 * `memory/MEMORY.md` 永远是个空文件（实测 4 个既有 Agent 就是这样，`代码动画` 跑完一整轮长任务后
 * 仍然一条记忆都没有）——空记忆不注入任何可照抄的样本，Agent 就不知道「收尾前该自检什么」。
 *
 * 只补空 / 缺失：有内容的记忆一律不碰（那是用户的事实，覆盖不可接受）。不需要 git 提交：
 * `memory/` 在 {@link GITIGNORED_PATHS} 里，本来就是不版本化的状态，写它不会弄脏工作区，也不挡 fork。
 */
async function repairAgentsMemorySeed(layout: DataLayout, log: (message: string) => void): Promise<void> {
  const entries = await readdir(layout.agentsRoot, { withFileTypes: true }).catch(() => []);
  const seeded: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const workspace = new AgentWorkspace(path.join(layout.agentsRoot, entry.name));
    if (!(await workspace.exists())) continue;
    if (await workspace.ensureMemorySeed()) seeded.push(entry.name);
  }
  if (seeded.length) log(`给还没有记忆的 Agent 补上使用说明（memory/MEMORY.md）：${seeded.join("、")}`);
}

/** {@link prepareDataDir} 的产出：这台机器上 git 能不能用（`/api/platform` 会把它暴露给界面）。 */
export interface PrepareDataDirResult {
  /** false = 降级启动：只有 git 相关能力缺席，其余照常。 */
  gitAvailable: boolean;
}

/**
 * 启动时扫一遍 `agents/`，给老工作区补上后来新增的忽略项。
 *
 * 为什么需要：`AgentWorkspace.ensure()` 只在建/fork 时跑，发布前就存在的 Agent 永远不会再跑它，
 * 于是新加的忽略项（`memory/`，后来的 `artifacts/`）到不了它 —— 它写下的记忆会被 commit，随 fork/导出扩散；
 * 它渲染的产物会进 git 历史，而历史里的产物 blob 会让导出包体积只增不减；
 * 而且一份没被忽略的 `memory/MEMORY.md` 会让工作区显脏，`fork` 直接拒绝。
 * 只跑一次就够了：此后新 Agent 走 `ensure()`，已被补过的只读一次 `.gitignore`。
 */
async function repairAgentsStateIgnored(layout: DataLayout, log: (message: string) => void, gitReady = true): Promise<void> {
  const entries = await readdir(layout.agentsRoot, { withFileTypes: true }).catch(() => []);
  let patched = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const root = path.join(layout.agentsRoot, entry.name);
    const workspace = new AgentWorkspace(root);
    if (!(await workspace.exists())) continue;
    if (!(await workspace.ensureStateIgnored())) continue;
    // 规则照写（它是文件级的，不依赖 git）；只有登记成提交才需要 git。
    if (gitReady) await commitIgnoredState(root, log);
    patched += 1;
  }
  if (patched) log(`补上工作区忽略项（${GITIGNORED_PATHS.join("、")}）的 Agent：${patched} 个`);
}

/**
 * 平台给工作区补忽略项时写的提交主题。
 *
 * 为什么必须提交、不能只写文件：`fork` 要求源工作区干净（见 `AgentRepository.forkFromRoot`），一份
 * 未提交的 `.gitignore` 会把那个 Agent **永久挡在 fork 之外** —— 比“记忆被版本化”更糟。
 * 为什么必须登记进 {@link PLATFORM_META_AGENT_COMMITS}：否则元智能体会因为一条平台自己写的提交
 * 被判成“有人动过”，从此不再跟随模板。
 */
const STATE_IGNORE_COMMIT = "chore(platform): 补工作区忽略项";

/**
 * 只提交 `.gitignore` 一个文件——绠不能 `add -A`：工作区里可能躺着别人正在写的东西。
 * 不是 git 仓库（老数据 / 测试里的裸目录）时只警告：忽略项已经写进文件了，那才是重点。
 */
async function commitIgnoredState(root: string, log: (message: string) => void): Promise<void> {
  try {
    await gitIn(root, ["add", ".gitignore"]);
    await gitIn(root, ["-c", "user.name=proto-agent", "-c", "user.email=proto-agent@localhost", "commit", "-m", STATE_IGNORE_COMMIT]);
  } catch (error) {
    log(`[warn] ${root} 的 .gitignore 没能提交（${error instanceof Error ? error.message : String(error)}）；fork 它之前请先提交`);
  }
}

/** 目录里有东西吗（读不了 / 不存在都算没有）。 */
async function hasEntries(dir: string): Promise<boolean> {
  const entries = await readdir(dir).catch(() => undefined);
  return Boolean(entries && entries.length > 0);
}

/**
 * 数据根从"平台数据目录"改成"源码检出"之后（2026-09），老开发机那份数据还在旧目录里躺着、谁也不会再
 * 用它 —— **静默换根最坏的地方不是丢数据，是"你以为东西都还在"**。所以这里只说一句，**不自动搬**：
 * 两份都可能有数据，平台分不清该以谁为准，迁移得由人定。
 */
async function warnIfDataRootMoved(
  layout: DataLayout,
  log: (message: string) => void,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!isSourceCheckout(layout.dataRoot)) return; // 不是"检出当数据根"，没有这回事
  const previous = path.resolve(platform.dataHome(env));
  if (previous === path.resolve(layout.dataRoot)) return;
  const hasData = (await hasEntries(path.join(previous, "agents"))) || (await hasEntries(path.join(previous, "runtime")));
  if (!hasData) return;
  log(`[warn] 数据根现在是源码检出（${layout.dataRoot}）；旧平台数据目录（${previous}）里还有数据，它不再被使用 —— 要迁过来请手动拷，平台不会自动搬`);
}

/**
 * Commit subjects the PLATFORM writes into the meta-agent's repo. **Anything else means someone else has
 * been writing there** — a user editing by hand, or the Agent's own self-evolution — and from then on the
 * copy is theirs: the template must never overwrite it.
 */
const PLATFORM_META_AGENT_COMMITS = ["seed meta-agent", "update meta-agent from template", STATE_IGNORE_COMMIT];
/**
 * 搬家提交 —— 只在**搬来的内容与模板有差异**时才用。那种副本带着搬家前的手改/自进化，平台分不清
 * 哪些是模板的、哪些是它自己的，所以记成这个 subject（不在 {@link PLATFORM_META_AGENT_COMMITS} 里）
 * → 从此永不被模板覆盖。
 *
 * 反之，搬来的内容与模板**逐字节相同**就记成 `seed meta-agent`：它没有任何"自己的东西"，等于一次
 * 全新 seed，应当继续跟模板走 —— 否则老安装永远拿不到发布新增的 Skill（`runtime-ops` 就是这么丢的）。
 * 判据在 {@link syncMetaAgent} 里用 treeFingerprint 比对，见下。
 */
const MIGRATION_COMMIT = "adopt legacy meta-agent";

/**
 * Put the platform's meta-agent into `agents/` — as an Agent like any other — and keep it following the
 * shipped template **for as long as nobody has touched it**.
 *
 * The `meta-agent/` in the platform checkout is a **template**: platform code, never what the user runs.
 * That gives three states:
 *
 * - missing → seed from the template (or migrate the pre-`agents/` live copy, if there is one);
 * - present, untouched (clean worktree, and every commit is one the platform wrote) → refresh it from the
 *   template, so a release that adds a Skill actually reaches an install that already exists;
 * - present, touched → leave it alone, and say so. The template has moved on, but merging that is the
 *   Agent's business (it can read the diff and change itself), not the platform's.
 */
async function syncMetaAgent(layout: DataLayout, repoRoot: string, log: (message: string) => void, gitReady = true): Promise<void> {
  const target = layout.metaAgentRoot;
  const template = path.join(repoRoot, "meta-agent");
  if (!(await exists(path.join(template, "agent.md")))) return;

  if (!(await exists(path.join(target, "agent.md")))) {
    // An install from before the meta-agent moved into `agents/` keeps its live copy at `<dataRoot>/meta-agent`
    // — migrate THAT (it may carry its own evolution), not the pristine template.
    const legacy = path.join(layout.dataRoot, "meta-agent");
    const migrating = await exists(path.join(legacy, "agent.md"));
    const source = migrating ? legacy : template;
    await mkdir(path.dirname(target), { recursive: true });
    await copyAgent(source, target);
    await new AgentWorkspace(target).ensure(); // 补工作区忽略项的 .gitignore（sessions/、memory/）
    // 搬来的内容与模板逐字节相同 → 等于一次 seed（跟模板走）；有差异 → 是它自己的东西（永不覆盖）。
    const pristine = migrating && (await treeFingerprint(legacy)) === (await treeFingerprint(template));
    const subject = migrating && !pristine ? MIGRATION_COMMIT : PLATFORM_META_AGENT_COMMITS[0];
    if (gitReady) await initAgentRepo(target, subject);
    // 没有 git 时**照样把文件放过去**（内容是有用的、也省得下次再判断一遍），只是它还不是一个仓库。
    // 下面的 `Present` 分支会在下次（机器有 git 时）补建，不应该把一个没仓库的 meta-agent 卡死。
    else log(`[warn] meta-agent 已复制到 ${target}，但没建 git 仓库（这台机器没有 git）；装好 git 后重启会补上`);
    log(migrating
      ? pristine
        ? `Migrated the live meta-agent into agents/ (${legacy} → ${target})；内容与模板一致，继续跟随模板更新（旧目录保留未删）`
        : `Migrated the live meta-agent into agents/ (${legacy} → ${target})；它有自己的改动，从此不再被模板覆盖（旧目录保留未删）`
      : `Seeded meta-agent from the template (${template} → ${target})`);
    return;
  }

  // 上一次启动是在没有 git 的机器上：文件已经在，仓库从没建起来过。现在有 git 了就补建——
  // 不补的话它会永远停在"不是仓库"的状态（`AgentRepository` 读不了它，也就没有可用的元智能体）。
  if (!(await exists(path.join(target, ".git", "HEAD")))) {
    if (gitReady) {
      await initAgentRepo(target, PLATFORM_META_AGENT_COMMITS[0]);
      log(`补建 meta-agent 的 git 仓库：${target}`);
    }
    return;
  }

  // Present. Follow the template only while the copy is provably untouched.
  if (await treeFingerprint(template) === await treeFingerprint(target)) return;
  if (!gitReady) {
    log(`[warn] meta-agent 的模板有更新，但这台机器上没有 git，跳过这次同步（下次有 git 时再补）`);
    return;
  }
  if (!(await untouchedByOthers(target))) {
    log(`meta-agent 的模板有更新，但 ${target} 有本地改动（自进化或手改）——不自动覆盖；要合并请让它自己来`);
    return;
  }
  await overlayTemplate(template, target);
  await commitAgentRepo(target, PLATFORM_META_AGENT_COMMITS[1]);
  log(`Updated the meta-agent from the template (the copy had no local changes): ${template} → ${target}`);
}

/**
 * 把**发行包自带**的共享池（`<repoRoot>/shared-pool/`）拷到数据根——**只在还没有池的时候**。
 *
 * 刻意不做「比对指纹然后覆盖」：那是升级，得有版本判断和冲突处理，属于会用池的那个 Agent（元智能体）
 * 的判断，见 `agents.js pool upgrade`。启动过程只保证「这台机器有池可用」，不替它决定要不要换内容。
 *
 * 要改一条共享能力就去改仓库里的 `shared-pool/`（改了记得升 `shared-pool.yaml` 的 `version`），
 * 而不是改这台机器上的副本——否则下次升级就丢了。
 */
async function seedSharedPool(layout: DataLayout, repoRoot: string, log: (message: string) => void): Promise<void> {
  // 老版本装的池自带一份 `.git`：不删（那是别人机器上的历史，删了不可逆），也不搬（新池不拷它）。
  const result = await installSharedPool(repoRoot, layout.dataRoot, log);
  // `missing` = 这份安装包里根本没有池（打包清单漏了 `shared-pool/`）。它不挡启动（界面、已有 Agent 都能用），
  // 但建 Agent 会失败——所以在这里留一句人话，别让用户在「创建智能体」那一步才发现。
  if (result === "missing") {
    log(`[warn] 安装包里没有共享池（${path.join(repoRoot, SHARED_POOL_NAME)}）：本次安装缺资产文件，`
      + `创建智能体与会共享技能会失败。重装新版安装包（应自带 shared-pool/），`
      + `或从平台仓库拷一份到 ${path.join(layout.dataRoot, SHARED_POOL_NAME)}`);
  }
}


/** A fresh Agent repository whose first commit is `subject` — the shape `AgentRepository` requires. */
async function initAgentRepo(dir: string, subject: string): Promise<void> {
  await gitIn(dir, ["init"]);
  await commitAgentRepo(dir, subject);
}

async function commitAgentRepo(dir: string, subject: string): Promise<void> {
  // 只 stage 资产白名单（`git add --all` 会把工作区里出现的一切都提交——`代码动画` 的 98M 历史
  // 就是这么来的）。路径不存在就跳过：`git add` 对不存在的 pathspec 会直接 fatal。
  const present: string[] = [];
  for (const entry of ASSET_PATHS) {
    const info = await stat(path.join(dir, entry)).catch(() => undefined);
    if (info) present.push(entry);
  }
  if (present.length) await gitIn(dir, ["add", "--", ...present]);
  // 「模板变了」是从内容指纹判出来的，而 overlay 只增不删：当差异只是 target 独有的文件时，
  // 叠完其实无话可提交。空提交是 no-op 而非失败——曾把它当失败，直接让服务启动失败。
  const hasStaged = await gitIn(dir, ["diff", "--cached", "--quiet"]).then(() => false, () => true);
  if (!hasStaged) return;
  await gitIn(dir, ["-c", "user.name=proto-agent", "-c", "user.email=proto-agent@localhost", "commit", "-m", subject]);
}

async function gitIn(dir: string, args: string[]): Promise<{ stdout: string }> {
  return execFileAsync("git", args, { cwd: dir, maxBuffer: 10 * 1024 * 1024 });
}

/** Copy an Agent directory: never `.git` (rebuilt) and never `sessions/` (run traces) — the fork rule. */
async function copyAgent(source: string, target: string): Promise<void> {
  await cp(source, target, {
    recursive: true,
    filter: (src) => {
      const parts = path.relative(source, src).split(path.sep);
      return parts[0] === "" || (!parts.includes(".git") && !parts.includes("sessions"));
    },
  });
}

/**
 * True when nobody but the platform has written to this copy: the worktree is clean, and every commit
 * carries a subject the platform writes. Any hand edit or self-evolution commit makes it false — and
 * `git status` alone would be too weak (a clean tree can still sit on top of the Agent's own commits).
 */
async function untouchedByOthers(dir: string): Promise<boolean> {
  try {
    const status = await gitIn(dir, ["status", "--porcelain"]);
    if (status.stdout.trim()) return false;
    const history = await gitIn(dir, ["log", "--format=%s"]);
    const subjects = history.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    return subjects.length > 0 && subjects.every((subject) => PLATFORM_META_AGENT_COMMITS.includes(subject));
  } catch {
    // Not a repo (or no commits): we cannot prove it is untouched, and unprovable means "leave it be".
    return false;
  }
}

/**
 * Content hash over the Agent's tracked files, so "has the template changed?" is one comparison.
 *
 * 只算**普通文件**：符号链接不是文件。`dirent.isDirectory()` 为假 ≠ 可以 `readFile`——venv 里的
 * `lib64 -> lib`（或任何指向目录的链接）会让 `readFile` 抛 EISDIR，而这一步在启动路径上，
 * 抛出去就是整个平台起不来（2026-11-13 实测：元智能体在 tmp/ 下建了个 venv，watchdog 无限重启）。
 * socket / fifo 同理，它们也不是资产。
 */
async function treeFingerprint(root: string): Promise<string> {
  const files: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (relative === "" && (entry.name === ".git" || entry.name === "sessions")) continue;
      const next = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) files.push(next);
    }
  };
  await walk("");
  files.sort();
  const hash = createHash("sha256");
  for (const relative of files) {
    hash.update(relative);
    hash.update("\0");
    hash.update(await readFile(path.join(root, relative)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Lay the template's files over `target` (minus `.git` / `sessions`). **Purely additive**: files the
 * template no longer ships are left in place. A copy that is genuinely untouched has none, so a removal
 * would only ever fire on content somebody else put there — and deleting a user's file is exactly the
 * kind of damage this whole path is built to avoid.
 */
async function overlayTemplate(template: string, target: string): Promise<void> {
  await cp(template, target, {
    recursive: true,
    force: true,
    filter: (src) => {
      const parts = path.relative(template, src).split(path.sep);
      return parts[0] === "" || (!parts.includes(".git") && !parts.includes("sessions"));
    },
  });
}

/**
 * 数据根仍会被初始化成 git 仓库并补上 `.gitignore`：桌面版的数据根就是 Electron 的 userData 目录，
 * 旁边躺着 Chromium 的缓存/状态/锁文件与平台日志——一份 `git add -A` 就能把它们（可能含敏感信息）提交进去。
 *
 * 这个仓库**曾经**只有一个用途：元智能体的 revision 取自它的父目录，而元智能体原来就住在数据根下。
 * 现在元智能体在 `agents/` 里、自带 `.git`，这个仓库不再承载任何东西——保留它只是因为已有安装本来就有、
 * 忽略规则本身也还有用。**不再往它里面提交任何东西。**
 */
/**
 * 数据根 `.gitignore` 的内容。
 *
 * 桌面版的数据根就是 Electron 的 userData 目录，所以它旁边会同时躺着 Chromium 的缓存/状态/锁文件和
 * 平台的日志——这些都不该进版本库：一份 `git add -A` 就能把浏览器缓存和可能含敏感信息的日志提交进去。
 */
const DATA_ROOT_IGNORES = [
  "agents/",
  "runtime/",
  // 平台**以前**自带的 dsh home（`<dataRoot>/dsh`）：那时平台打包 dsh，还往它里面装扩展 profile。
  // 现在 dsh 运行时 spawn 的是用户自己那个 dsh、用它自己的 home，这里不再有写入——留着这行只是
  // 让从旧版本升级上来的安装不会把遗留目录提交进数据根的仓库。
  "dsh/",
  "*.log",
  "Cache/",
  "Code Cache/",
  "GPUCache/",
  "DawnGraphiteCache/",
  "DawnWebGPUCache/",
  "blob_storage/",
  "Local Storage/",
  "Session Storage/",
  "Shared Storage/",
  "Shared Dictionary/",
  "Network/",
  "Crashpad/",
  "Service Worker/",
  "WebStorage/",
  "IndexedDB/",
  "Local State",
  "DIPS",
  "DIPS-wal",
  "Preferences",
  "SharedStorage",
  "SharedStorage-wal",
  "lockfile",
];

async function ensureDataRootRepo(layout: DataLayout, log: (message: string) => void): Promise<void> {
  const dataRoot = layout.dataRoot;
  const run = (args: string[]) => execFileAsync("git", args, { cwd: dataRoot, maxBuffer: 10 * 1024 * 1024 });
  const fresh = !(await exists(path.join(dataRoot, ".git")));
  if (fresh) { await run(["init"]); log(`Initialized data root git repo at ${dataRoot}`); }
  // 身份与 .gitignore 是后加的，**已有数据根的升级路径同样要补**——放在 if 外面，否则老用户永远拿不到。
  await run(["config", "user.name", "proto-agent"]);
  await run(["config", "user.email", "proto-agent@localhost"]);
  const gitignore = path.join(dataRoot, ".gitignore");
  const current = await readFile(gitignore, "utf8").catch(() => "");
  const have = new Set(current.split("\n").map((line) => line.trim()));
  const missing = DATA_ROOT_IGNORES.filter((line) => !have.has(line));
  if (missing.length) {
    const separator = current && !current.endsWith("\n") ? "\n" : "";
    await writeFile(gitignore, `${current}${separator}${missing.join("\n")}\n`, "utf8");
  }
}

async function exists(target: string): Promise<boolean> {
  return Boolean(await stat(target).catch(() => undefined));
}

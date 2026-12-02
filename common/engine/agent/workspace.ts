import type { RuntimePermissionConfig } from "../runtime/types.js";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { writeFileAtomic } from "./atomic-write.js";
import type { AgentManifest, AgentRuntimeConfig } from "./types.js";

/** 新建 / fork 时预建的目录（`artifacts/`、`tmp/` 也在：规则说「写这里」，目录就必须先有）。 */
const DEFAULT_DIRS = ["skills", "knowledge", "workflows", "memory", "tasks", "artifacts", "tmp"];
const MEMORY_SEED_FILE = path.join("memory", "MEMORY.md");
/**
 * 新 Agent 的第一条 L1 记忆：不是用户事实，而是「这个文件怎么用」的一句说明。
 *
 * 为什么要有它：`memory/MEMORY.md` 为空时，注入给模型的只有平台那段通用说明，新 Agent 在短会话里
 * 往往整轮都不写一条记忆（实测：`代码动画` 跑完一整轮长任务后 memory 仍空）。给一个非空样本 +
 * 一个可执行的检查时点（收尾前自检），比再加一段说明更有效；而且它随 memory 每轮注入，不需要改平台注入文案。
 *
 * 只在新工作区（创建 / fork）写入，已存在的 Agent 不动 —— 覆盖别人的记忆是不可接受的。
 */
const MEMORY_SEED = [
  "- 【用法】收尾前自检：出现用户的稳定偏好、长期约定、或以后还要用的事实 → 在本文件追加一行；量大或低频的写 `memory/entries/<name>.md`，并在 `memory/INDEX.md` 留一行索引。改主意改写旧条目，别新旧并存。",
  "",
].join("\n");
const RUNTIME_CONFIG_FILE = path.join(".agent", "runtime.yaml");
/**
 * Workspace-local state that must never be versioned. Both are the Agent's private, continuously
 * changing state, not assets: `sessions/` is the user's transcript, `memory/` is what the Agent
 * remembered about the user. Keeping them out of git means an Agent is still forkable once it has
 * memory (a dirty worktree blocks `fork`), nothing personal ever enters a revision, and export / pack
 * stays state-free. `memory/` can still be *inherited* — but only by an explicit fork selection, which
 * reads this working tree directly (`AgentRepository.copyMemoryState`) instead of the revision.
 */
/** Exported so导入导出的打包侧能和这里用同一份忽略清单，不各写一份。 */
export const IGNORED_STATE = ["sessions/", "memory/"];

/**
 * 产物目录：Agent 渲染 / 生成的**结果**（mp4、gif、截图、导出的报告）。
 *
 * 它既不进 git，也**不进导出包** —— 这不是「状态」，是资产的输出。实测 `代码动画` 一个 Agent 的导出包
 * 26.9MB 里有 25.9MB 是 `artifacts/demos/` 下的 11 个 mp4/gif，真正的资产只有 0.49MB；而这些产物一旦
 * 被 commit，就永久留在导出包里，体积只增不减。
 *
 * **不要**把它塞进 {@link IGNORED_STATE}：那个清单的语义是「git 不管，但导出时另外单独打进去」
 * （`sessions/`、`memory/` 正是如此），产物恰恰相反 —— 导出绝不能带。两者都要写进 `.gitignore`，
 * 所以合并见 {@link GITIGNORED_PATHS}。
 */
export const UNVERSIONED_OUTPUT = ["artifacts/"];

/**
 * 过程记录目录：`tasks/` —— Agent 干活时的任务台账、草稿、截图、渲染中间件。
 *
 * 和 {@link UNVERSIONED_OUTPUT} 同样是「不进 git、也不进导出包」，但**理由不同**：产物是资产的输出，
 * 而 `tasks/` 是过程本身。它原来在白名单里（当成资产），代价实测很直接：`宣传运营` 的一支宣传片把
 * `tasks/<任务>/` 灌到 114MB（Chrome 渲染临时目录 48MB + 348 张中间帧 59MB + 成片 5.6MB），
 * 全部被算成「资产」进了导出包——用户看到的是「资产 116MB」，而真正的技能与知识只有几百 KB。
 *
 * 语义边界：`tasks/` 里的东西是**这台机器上这一轮工作**的记录，随时可以删，重做一次任务就能再生成；
 * 需要留给下一个 Agent 的结论要写进 `knowledge/`（事实）或 `skills/`（做法），不是留在台账里。
 *
 * `tmp/` 也在这一档：中间件（渲染帧、Chrome profile、解压下载、临时虚拟环境）比台账更短命，
 * 但它要能被删掉且不能进 git，所以同一个只管「进不进 git / 进不进包」的清单就够了。
 */
export const UNVERSIONED_WORK = ["tasks/", "tmp/"];

/**
 * 机器本地的**设置**（`.agent/local.json`，读写见 `engine/settings/agent-local.ts`）。
 *
 * 第三份清单，不塞进上面两份里的任何一份：
 * - 不是 {@link IGNORED_STATE}：那个清单的语义是「git 不管，但导出时另外单独打进去」（`sessions/`、
 *   `memory/` 正是如此，靠 `exportAgent` 的专门分支），本机设置绝不能进导出包；
 * - 也不是 {@link UNVERSIONED_OUTPUT}：那是「渲染产物」，混进来会让下一个人读到一个自相矛盾的清单；
 * - 但两者都要写进 `.gitignore`（{@link GITIGNORED_PATHS}），也都要排除出导出
 *   （`transfer.ts` 的 `EXCLUDED_FROM_PACK`）。
 *
 * 不进 git 还有个副作用收益：`fork` 走 `git archive` 只取提交内容，所以本机设置天然不继承，
 * 不需要在 fork / 导入路径上写任何清洗逻辑（`runtime.yaml` 里悬空的 connection 引用就得清洗）。
 */
export const MACHINE_LOCAL = [".agent/local.json"];

/**
 * 无论在**哪个层级**出现都不可能是资产的目录：装出来的依赖、虚拟环境、字节码缓存。
 *
 * 它们和上面三份清单的区别是「不是这个 Agent 的判断，而是运行环境的产物」——所以不靠 Agent 的
 * `.gitignore` 自觉（实测有 Agent 只在顶层忽略过 `__pycache__/`，子目录里的 `.pyc` 照样被算成资产），
 * 而是平台写进每个工作区的 `.gitignore`，导出侧再按路径段硬排除一次。
 */
export const NEVER_ASSET_DIRS = ["node_modules/", ".venv/", "__pycache__/"];

/**
 * 同一个东西的**其它叫法**：按名字模式兜，不靠枚举。
 *
 * 起因是实测漏了一个 387MB 的虚拟环境：`语音工作室/tools/chatterbox-venv` 是完整的 Python venv，
 * 只因为它不叫 `.venv/`，既没被忽略也没被排除，整个进了资产与导出包。同类泄漏还有 Chrome 渲染
 * 临时目录（`宣传运营` 的 `.chrome-render/` 48MB）——捕获脚本会清，渲染脚本不会。
 *
 * 只收「换哪个 Agent 都肯定不是资产」的形态，不碰 `build/`、`dist/` 这类看项目而定的名字。
 */
export const NEVER_ASSET_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "虚拟环境", pattern: /-(venv|env)$/ },
  { label: "虚拟环境", pattern: /^(venv|env|virtualenv)$/ },
  { label: "浏览器临时目录", pattern: /^\.?(chrome|chromium|puppeteer|playwright)[-.](render|profile|user-data|cache|data)/ },
];

/** 目录名（或它的某一级）是不是上面那类「换哪个 Agent 都不是资产」的东西。 */
export function isNeverAssetSegment(segment: string): boolean {
  if (NEVER_ASSET_DIRS.includes(`${segment}/`)) return true;
  return NEVER_ASSET_PATTERNS.some(({ pattern }) => pattern.test(segment));
}

/** 写进工作区 `.gitignore` 的全部条目：不版本化的状态 + 产物 + 过程记录 + 机器本地设置 + 环境产物。 */
export const GITIGNORED_PATHS = [
  ...IGNORED_STATE,
  ...UNVERSIONED_OUTPUT,
  ...UNVERSIONED_WORK,
  ...MACHINE_LOCAL,
  ...NEVER_ASSET_DIRS,
];

export class AgentWorkspace {
  constructor(readonly root: string) {}
  async exists(): Promise<boolean> { return this.fileExists("agent.md"); }

  async validate(requireGit = true): Promise<void> {
    if (!(await this.exists())) throw new Error(`Invalid Agent workspace: missing agent.md (${this.root})`);
    const manifestPath = path.join(this.root, ".agent", "manifest.yaml");
    if (!(await this.fileExists(path.relative(this.root, manifestPath)))) throw new Error(`Invalid Agent workspace: missing .agent/manifest.yaml (${this.root})`);
    try { const manifest = await this.readManifest(); if (!manifest.name?.trim()) throw new Error("manifest name is empty"); }
    catch (error) { throw new Error(`Invalid Agent workspace: invalid manifest (${manifestPath}): ${error instanceof Error ? error.message : String(error)}`); }
    if (requireGit && !(await this.fileExists(".git/HEAD"))) throw new Error(`Invalid Agent workspace: missing Git repository (${this.root})`);
  }

  async ensure(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await Promise.all([mkdir(path.join(this.root, ".agent"), { recursive: true }), ...DEFAULT_DIRS.map((dir) => mkdir(path.join(this.root, dir), { recursive: true }))]);
    await this.ensureStateIgnored();
    await this.ensureMemorySeed();
  }

  /**
   * Seed `memory/MEMORY.md` with the usage line when a workspace is created or forked.
   *
   * Additive only: a file that already holds anything is never overwritten — forked memory (when the
   * `memory` group is inherited) is copied after this call and wins, and an Agent that already
   * remembers something keeps it. A missing or blank file gets the seed: 「空」正是要补的状态。
   *
   * 两处调用：{@link ensure}（创建 / fork）和启动扫描（`server/data-home.ts` 的
   * `repairAgentsMemorySeed`）——后者补的是**已经存在、但记忆还是空的** Agent，`ensure()` 对它们
   * 再也不会跑。
   */
  async ensureMemorySeed(): Promise<boolean> {
    const file = path.join(this.root, MEMORY_SEED_FILE);
    const current = await readFile(file, "utf8").catch(() => undefined);
    // 空文件与不存在等价：这一步是给「还没有任何记忆」的 Agent 一个可照抄的样本，不是在守护一个空文件。
    if (current !== undefined && current.trim()) return false;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, MEMORY_SEED, "utf8");
    return true;
  }

  /**
   * Add any missing ignored-state entries without clobbering lines the Agent already put there.
   *
   * Public because {@link ensure} only runs when a workspace is **created or forked**: an Agent that
   * already exists never runs it again, so an entry the platform adds later (`memory/`, then
   * `artifacts/`) would never reach it — its memory would be versioned and committed (making the
   * worktree dirty, which blocks `fork`, and exposing personal state to export / pack), and its
   * rendered output would pile up in git history and therefore in every export pack.
   *
   * **只由平台启动扫描补**（`server/data-home.ts` 的 `repairAgentsStateIgnored`）；`loadRoot` 不调它
   * —— 这里以前写着「load path（startup sweep + loadRoot）都会补」，那是过期注释。不启动服务的入口
   * （`cli/agents.js export`）因此补不到老工作区，所以导出侧自己的排除清单不能只靠 `.gitignore`。
   *
   * @returns whether anything had to be written (already-ignored workspaces cost one read, no write).
   */
  async ensureStateIgnored(): Promise<boolean> {
    const file = path.join(this.root, ".gitignore");
    let current = "";
    try { current = await readFile(file, "utf8"); } catch { /* first write */ }
    const present = new Set(current.split(/\r?\n/).map((line) => line.trim()));
    const missing = GITIGNORED_PATHS.filter((entry) => !present.has(entry));
    if (!missing.length) return false;
    const body = current.replace(/\s*$/, "");
    await writeFile(file, `${body ? `${body}\n` : ""}${missing.join("\n")}\n`, "utf8");
    return true;
  }

  async readManifest(): Promise<AgentManifest> {
    const raw = await readFile(path.join(this.root, ".agent", "manifest.yaml"), "utf8");
    let manifest: unknown;
    try { manifest = parse(raw); } catch (error) { throw new Error(error instanceof Error ? error.message : String(error)); }
    if (!manifest || typeof manifest !== "object" || !(manifest as Partial<AgentManifest>).name) throw new Error("manifest name is required");
    return manifest as AgentManifest;
  }

  async writeManifest(manifest: AgentManifest): Promise<void> {
    await mkdir(path.join(this.root, ".agent"), { recursive: true });
    // 原子写：`writeFile` 是「先截断再写」，中间那段 0 字节窗口里任何一个读取者（list / 查重 / 注入）
    // 都拿不到 manifest —— 实测把一个 manifest 置成 0 字节后，那个 Agent 从列表里凭空消失，
    // 而它的名字被查重当成空闲，被别的 Agent 抢走（与 2026-10-15 把 agent.md 提交成空 blob 同一类坑）。
    await writeFileAtomic(path.join(this.root, ".agent", "manifest.yaml"), stringify(manifest));
  }

  /** Read only Agent-owned runtime preference. Credentials and connection details are platform-owned. */
  async readRuntimeConfig(): Promise<AgentRuntimeConfig | undefined> {
    if (!(await this.fileExists(RUNTIME_CONFIG_FILE))) return undefined;
    const raw = await readFile(path.join(this.root, RUNTIME_CONFIG_FILE), "utf8");
    const value = parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== "object" || typeof value.provider !== "string" || !value.provider.trim()) throw new Error("runtime config provider is required");
    const model = value.model === undefined || value.model === null ? undefined : String(value.model).trim() || undefined;
    const permissions = parseAgentPermissions(value.permissions);
    return { provider: value.provider.trim(), model, ...(permissions ? { permissions } : {}) };
  }

  async writeRuntimeConfig(config: AgentRuntimeConfig): Promise<void> {
    await mkdir(path.join(this.root, ".agent"), { recursive: true });
    await writeFile(path.join(this.root, RUNTIME_CONFIG_FILE), stringify({ provider: config.provider, ...(config.model ? { model: config.model } : {}), ...(config.permissions ? { permissions: config.permissions } : {}) }), "utf8");
  }

  async readAgentMarkdown(): Promise<string> { return readFile(path.join(this.root, "agent.md"), "utf8"); }

  private async fileExists(relative: string): Promise<boolean> { try { await access(path.join(this.root, relative)); return true; } catch { return false; } }
}


function parseAgentPermissions(value: unknown): RuntimePermissionConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") throw new Error("runtime permissions must be an object");
  const input = value as Record<string, unknown>;
  const allowed = ["read-only", "workspace-write", "danger-full-access"];
  if (typeof input.preset !== "string" || !allowed.includes(input.preset)) {
    throw new Error(`runtime permissions.preset must be one of: ${allowed.join(", ")}`);
  }
  const approval = input.approval === undefined ? "never" : input.approval;
  if (approval !== "ask" && approval !== "never") throw new Error("runtime permissions.approval must be ask or never");
  return { preset: input.preset as RuntimePermissionConfig["preset"], approval };
}

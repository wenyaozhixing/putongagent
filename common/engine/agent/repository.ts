import { access, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { withLockRetry } from "./atomic-write.js";
import { AgentWorkspace } from "./workspace.js";
import { pruneNonAssetFiles } from "./assets.js";
import { REFERENCE_GROUPS, materializeReference, resolveSkillDir, writeReferenceSkill } from "./reference.js";
import { poolExists, poolRevision, sharedPoolRoot, SHARED_POOL_NAME } from "./shared-pool.js";
import { GitRepository, gitAvailable, gitRequiredMessage } from "../storage/git.js";
import type { Agent, AgentAssetGroup, AgentManifest, AgentRuntimeConfig, CreateAgentOptions, ForkAgentOptions } from "./types.js";
import { acquireNameLock, assertNameAvailable, builtinDisplayNames, manifestDescription, manifestDisplayName, nameEntries, nameKey, normalizeDescription, normalizeDisplayName, validDisplayName } from "./names.js";
import { platform } from "../../../platforms/index.js";
import { NotFoundError, ConflictError, InvalidInputError } from "../errors.js";
import { assertUnderRoot } from "../safe-path.js";

/** The shared foundation Agent. Its name decides which `agent.md` paragraphs are inherited. */
const META_AGENT_NAME = "meta-agent";

/**
 * 「这个目录看起来是一个 Agent 工作区吗」——删除前的身份校验。
 *
 * 判据只用两样必然存在的身份文件：`.agent/manifest.yaml`（身份与配置）或 `agent.md`（身份文档）。
 * 为什么需要它：数据根允许设在家目录/盘符根，那里满地都是与 Agent 同名的普通目录（`Documents`、`Desktop`），
 * 光凭「名字拼起来在根之下」删不动这一层——认不出身份的目录不能删。
 */
export async function looksLikeAgentWorkspace(root: string): Promise<boolean> {
  for (const relative of [path.join(".agent", "manifest.yaml"), "agent.md"]) {
    const info = await stat(path.join(root, relative)).catch(() => null);
    if (info?.isFile()) return true;
  }
  return false;
}

/**
 * Top-level entries each selectable asset group owns.
 *
 * `memory` bundles what the Agent remembers about its user: the two-layer memory files (`memory/`,
 * see `docs/详细设计/20-记忆功能设计.md`) plus its own growth records.
 *
 * Careful: `memory/` is {@link IGNORED_STATE} and therefore **not in the exported revision** —
 * pruning it here is a no-op, and carrying it over is a separate working-tree copy
 * ({@link copyMemoryState}), done only when the caller explicitly selected the group.
 */
/**
 * 删工作区目录的退避表：5 次重试，最坏多等 ~3s。
 *
 * 比写文件用的 {@link LOCK_RETRY_DELAYS_MS}（~0.5s）宽一个量级，原因不同：写文件的占用是杀软扫描 /
 * 索引那种毫秒级抖动，而删目录撞的是**活着的进程**——平台刚 abort 掉的会话子进程在 Windows 上要
 * 几百毫秒到几秒才真正退出，期间它的 cwd 还在这个目录里。删除是幂等的，重试不会放大副作用。
 */
const REMOVE_RETRY_DELAYS_MS: readonly number[] = [100, 250, 500, 1000, 1500];

/** 这些错误码表示「被别人占着」，重试用尽后给用户可执行的提示，而不是把 EBUSY 原文抛上去。 */
const DELETE_LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

const ASSET_GROUP_ENTRIES: Record<AgentAssetGroup, string[]> = {
  skills: ["skills"],
  knowledge: ["knowledge"],
  workflows: ["workflows"],
  scripts: ["scripts"],
  // `tasks/` 不在里面：它已不是资产（2026-11-12 移出白名单），fork 本来就不会带它。
  memory: ["memory", "evolution", "experience", "evaluation"],
};

export class AgentRepository {
  /**
   * `metaAgentRoot` is where the shared foundation Agent lives. It sits **inside** `agents/` like every
   * other Agent — same resolution, same own git, same rules — and the platform only treats it specially
   * in two ways: it cannot be created or deleted, and every other Agent is forked from it. The shipped
   * template is a separate directory in the platform checkout (`<repo>/meta-agent`); it is code, not the
   * live Agent, and the platform copies it into `agents/` when the data dir is first prepared.
   *
   * `probeGit` is the machine-level "is git usable" check. Probed **once per repository object** (one
   * process spawn, not one per Agent) and injectable so tests can exercise the no-git machine without
   * uninstalling anything.
   */
  constructor(
    readonly agentsRoot: string,
    readonly metaAgentRoot = path.join(agentsRoot, "meta-agent"),
    private readonly probeGit: () => Promise<boolean> = gitAvailable,
  ) {}

  /**
   * git 能不能用，整台机器一个值（探一次缓存住）。
   *
   * 没装 git 的机器上不应该"一个 Agent 都看不见"：git 只决定 **revision / fork / 提交**，不决定
   * Agent 能不能被列出和对话。
   */
  private gitProbe?: Promise<boolean>;
  private warnedNoGit = false;

  private hasGit(): Promise<boolean> {
    return (this.gitProbe ??= this.probeGit().catch(() => false));
  }

  private warnNoGitOnce(): void {
    if (this.warnedNoGit) return;
    this.warnedNoGit = true;
    const what = platform.id === "win32" ? "Git for Windows" : "git";
    console.warn(`[warn] 没有找到 git：Agent 的版本历史为空，派生（fork）与自进化提交不可用（Agent 本身照常可用）。装好 ${what} 后重启即恢复。`);
  }

  /**
   * 只回答「有哪些 Agent、根目录在哪」——**不**读 manifest / runtime，也**不**问版本号。
   *
   * 会话列表只需要「Agent 名 → 工作区根」这一张映射，而走完整 {@link list} 会把每个 Agent 都
   * 加载一遍（每个 `.agent/manifest.yaml` 解析一次 + 一次 `git rev-parse`）。只需要根目录的
   * 调用方用这个（并发会话列表是定时轮询，那笔开销是纯浪费）。
   */
  async listRoots(): Promise<Array<{ name: string; root: string }>> {
    await mkdir(this.agentsRoot, { recursive: true });
    const entries = await readdir(this.agentsRoot, { withFileTypes: true });
    const roots: Array<{ name: string; root: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const root = path.join(this.agentsRoot, entry.name);
      if (!(await new AgentWorkspace(root).exists())) continue;
      roots.push({ name: entry.name, root });
    }
    return roots;
  }

  async list(): Promise<Agent[]> {
    const agents: Agent[] = [];
    for (const { name } of await this.listRoots()) {
      try {
        agents.push(await this.load(name));
      } catch (error) {
        console.warn(`Skipping Agent "${name}": ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // The foundation sorts first — every other Agent descends from it, and the UI leads with it.
    return agents.sort((a, b) => (a.name === "meta-agent" ? -1 : b.name === "meta-agent" ? 1 : a.name.localeCompare(b.name)));
  }

  async load(name: string): Promise<Agent> {
    this.assertName(name);
    // 直接叫身份名（目录名）是主路；不存在时才去认显示名——见 `resolveAlias`。
    const root = this.resolveRoot(name);
    if (await this.pathExists(root)) return this.loadRoot(root, name);
    const alias = await this.resolveAlias(name);
    if (alias) return this.loadRoot(this.resolveRoot(alias), alias);
    throw new NotFoundError(`Agent not found: ${name}`);
  }

  /**
   * 把**显示名**解析回身份名：人在口头叫的是显示名，老版本派发脚本也只会把它原样传给接口。
   *
   * 只认「唯一命中」：命名空间保证显示名不与任何身份名/别的显示名相撞，所以唯一命中就是确定的；
   * 脏数据里撞了多个就返回 `undefined`（宁可 404，也不替人猜要派给谁）。
   */
  private async resolveAlias(name: string): Promise<string | undefined> {
    const key = nameKey(name);
    const matches = (await nameEntries(this.agentsRoot)).filter((entry) => nameKey(entry.identity) === key || nameKey(entry.display) === key || builtinDisplayNames(entry.identity).some((alias) => nameKey(alias) === key));
    return matches.length === 1 ? matches[0]!.identity : undefined;
  }

  async currentRevision(name: string): Promise<string> {
    return (await this.load(name)).revision;
  }

  /** Set (or clear) an existing Agent's runtime/model preference. */
  async setRuntime(name: string, runtime?: AgentRuntimeConfig): Promise<Agent> {
    const agent = await this.load(name);
    const workspace = new AgentWorkspace(agent.root);
    if (runtime) await workspace.writeRuntimeConfig(runtime);
    else await rm(path.join(agent.root, ".agent", "runtime.yaml"), { force: true });
    // runtime.yaml 是版本化文件，而 fork / export 都拒绕脱脏工作区（`Cannot fork: workspace has
    // uncommitted changes`）。默认运行时/模型是通过会话头部随时改的当前选择，不提交就会让一个
    // 「刚换过模型」的 Agent 突然不能 fork / export——所以这里把这个文件单独提交，不动其它脏文件。
    const label = runtime ? `默认运行时/模型 ${runtime.provider}${runtime.model ? ` · ${runtime.model}` : ""}` : "清除默认运行时/模型";
    await new GitRepository(agent.root).commitPaths(`runtime: ${label}`, [path.join(".agent", "runtime.yaml")]);
    return this.load(name);
  }

  /**
   * Update an Agent's description in `manifest.yaml` and commit just that file.
   *
   * Description is the Agent's own information (it rides along with fork/export), so it lives with the
   * Agent rather than in the platform's display metadata. Committing only this path mirrors
   * {@link setRuntime}: a separate commit keeps an unrelated dirty worktree (the Agent mid-evolution)
   * forkable, and `commitPaths` never stages anything else.
   */
  async setDescription(name: string, description: string): Promise<Agent> {
    // 和 setDisplayName 拿同一把锁：两者都是「读整份 manifest → 写回」的读改写，并发时会互相
    // 抹掉对方刚写的字段（实测：同时保存描述与显示名，显示名被描述那次写回成旧值）。
    const release = await acquireNameLock(this.agentsRoot);
    try {
      const agent = await this.load(name);
      const workspace = new AgentWorkspace(agent.root);
      const manifest = await workspace.readManifest();
      // 说明是**裸插**进每轮身份段的一行（`- 说明：${description}`）：一个换行就能在里多出一条
      // 「- 事实：…」。而且 meta-agent 的说明会被每个新 Agent 继承，一次写入污染整条血统。
      await workspace.writeManifest({ ...manifest, description: normalizeDescription(description) });
      await this.commitManifest(agent, manifest, "agent: 更新描述");
      return this.load(agent.name);
    } finally {
      release();
    }
  }

  /**
   * Set an Agent's display name (`manifest.display_name`) and commit just that file.
   *
   * 显示名属于 Agent 自己的信息（“我叫什么”），所以写进 Agent 的 `manifest.yaml` 而不是平台的
   * 展示元数据：换机、导出、fork 都跟着走，Agent 每轮的身份段也能读到它。`null`/空串清空该字段，
   * 等价于「显示名 = 身份名」。
   *
   * 名字不允许重名——身份名与显示名共用一个命名空间（见 {@link assertNameAvailable}）；大小写不敏感。
   */
  async setDisplayName(name: string, displayName: string | null): Promise<Agent> {
    // 查重与落盘必须同一把锁：两路同时改成同一个名字，各自查重都会通过（见 names.ts）。
    const release = await acquireNameLock(this.agentsRoot);
    try {
      const agent = await this.load(name);
      // 空串/全空白也当「清空」：界面与脚本都按清空的直觉传 `""`，以前得到的是「显示名不能为空」，
      // 而文案从没说“想恢复身份名请传 null”。
      const value = displayName === null || !displayName.trim() ? "" : normalizeDisplayName(displayName);
      // 空值 = 清掉该字段（显示名回退身份名），不要写一个“等于身份名”的冗余值：
      // 字段存在与不存在在界面上看不出差别，但存量 Agent 就没有这个字段，保持同一种形态。
      // 早退条件只看「字段本身在不在」：`display_name: 123` 这类脏值读出来是 null，按旧条件会
      // 直接返回 200 却什么都没删，界面看着清空了、文件和导出包里那份脏值还在。
      if (!value && !("display_name" in agent.manifest)) return agent;
      if (value && value !== agent.name) await assertNameAvailable(this.agentsRoot, value, agent.name);
      const workspace = new AgentWorkspace(agent.root);
      const manifest = await workspace.readManifest();
      const updated = { ...manifest };
      if (value) updated.display_name = value; else delete updated.display_name;
      // 比**原始值**而不是比“校验后的名字”：`display_name: 123` 校验后是 null，与删除后的 null 相等，
      // 那就又回到了「返回 200 但什么都没写」。
      if (manifest.display_name === updated.display_name) return agent;
      await workspace.writeManifest(updated);
      await this.commitManifest(agent, manifest, `agent: 显示名 ${agent.displayName ?? agent.name} → ${value || `${agent.name}（回退身份名）`}`);
      // 用**身份名**重读：入参可能是显示名别名，而这次改名恰好把那个别名抹掉了——再按别名 `load`
      // 就是 404。用户看到的是「改名失败」，实际上已经改了、旧名同时失效（卡片还挂着旧名，前端报错）。
      return this.load(agent.name);
    } finally {
      release();
    }
  }

  /**
   * 提交一个已经写好的 manifest，失败时把原值写回去。
   *
   * 为什么必须回滚：manifest 已经落盘、commit 却没成时，接口报错而名字已经改了，工作区也脏了——
   * 而用户看到的却是「工作区有未提交改动」，既不知道是自己上一次改名没落地，也不知道该怎么清。
   * 更阴的是之后重试同一个名字会命中上面那条「值没变 → 早退」，脏就永远留着（实测：报错之后重试
   * 返回成功，那次改名从此没人再管）。
   *
   * 失败的典型原因：上一次 git 被杀留下 `.git/index.lock`、慢盘/网络盘、磁盘满。所以先退避重试一次
   * （index.lock 是几十毫秒级占用），还不行就写回原文件并把话说清楚：这次改动没生效。
   */
  private async commitManifest(agent: Agent, original: AgentManifest, message: string): Promise<void> {
    const file = path.join(".agent", "manifest.yaml");
    const git = new GitRepository(agent.root);
    try {
      await git.commitPaths(message, [file]);
      return;
    } catch {
      await new Promise((resolve) => { const timer = setTimeout(resolve, 300); timer.unref?.(); });
      try {
        await git.commitPaths(message, [file]);
        return;
      } catch (retried) {
        await new AgentWorkspace(agent.root).writeManifest(original).catch(() => undefined);
        const detail = retried instanceof Error ? retried.message : String(retried);
        throw new Error(`改动未生效（已回滚）：版本提交失败，请稍后重试。${detail}`);
      }
    }
  }

  /** Permanently delete an Agent. The meta-agent is the shared foundation and cannot be deleted. */
  async remove(name: string): Promise<void> {
    this.assertName(name);
    if (name.trim() === META_AGENT_NAME) throw new Error("Cannot delete the meta-agent");
    const root = this.resolveRoot(name);
    if (!(await this.pathExists(root))) throw new NotFoundError(`Agent not found: ${name}`);
    // 删整棵目录前先证明它在 agentsRoot 之下：`resolveRoot` 已挡住 `..` 与绝对路径，
    // 这一步挡的是「拼出来的落点其实在根外」（2026-11-10 路径审计 P0）。
    assertUnderRoot(root, this.agentsRoot, `Agent 目录（${name}）`);
    // 再认一次「这就是我们要删的东西」。数据根被设到家目录/盘符根是允许的（老用户就这么用），
    // 那时 `~/Documents`、`~/Desktop` 会被当成同名 Agent——只有带身份文件的目录才算 Agent 工作区，
    // 没有 `.agent/manifest.yaml` 也没有 `agent.md` 的一律拒绝（正常 Agent 两个都有，不受影响）。
    if (!(await looksLikeAgentWorkspace(root))) {
      throw new InvalidInputError(`这不是一个 Agent 工作区（缺 .agent/manifest.yaml 与 agent.md），已拒绝删除：${root}`);
    }
    // 删目录在 Windows 上不是一步到位的：`rmdir` 撞上还有句柄开着（该 Agent 的会话子进程刚被停掉、还没退完；
    // 资源管理器 / 编辑器 / 杀软实时扫描开着这个目录）就回 EBUSY，而这时**目录只删了一半**——不重试就把
    // 「删了半个 Agent」当成删除失败报给用户（2026-11-06 `EBUSY: resource busy or locked, rmdir
    // '…\agents\TEST2'`）。退避表比写文件那条宽：子进程退出是秒级的，写文件那 0.5s 不够。
    try {
      await withLockRetry(async () => { await rm(root, { recursive: true, force: true }); }, REMOVE_RETRY_DELAYS_MS);
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
      if (!DELETE_LOCK_CODES.has(code)) throw error;
      // 重试用尽说明占用是**持续的**（进程活着 / 目录被打开）：说清下一步，别只抛一句 EBUSY。
      throw new ConflictError(
        `删除未完成：Agent 目录仍被占用，通常是它的会话进程还没退出，或这个目录被资源管理器、编辑器打开着。` +
        `请先在该 Agent 里点「停止」并稍等几秒后重试；仍不行就关掉占用它的窗口（或重启平台）再删。目录：${root}`,
      );
    }
  }

  /**
   * Create 就一个引用：资产不复制，只拿元智能体的引用 + 那条 `meta-assets` Skill。
   *
   * 以前 `create` 走的是一条完整的 fork（导出 → 重建仓库 → 逐文件复制），于是 40 个 Agent 里躺着 1107 份
   * `SKILL.md` 副本，同一处修复要改 40 遍。现在新建的 Agent 里 `skills/` 只有 `meta-assets/`：
   * 能力来自平台共享池（`<数据根>/shared-pool/`），池发布一次，所有引用它的 Agent 下一轮就是新版
   * （解析在 `engine/agent/reference.ts`，池本体在 `engine/agent/shared-pool.ts`）。
   *
   * `agent.md` / `gene.md` / `memory/` 仍然是这个 Agent **自己的**一份：身份、基因、记忆不共享，
   * 新建时从元智能体的已提交快照复制进来，之后各走各的升级。
   *
   * **继承（fork）不变，仍然整份复制**：想固化成自己的东西就走继承，复制出来的副本里没有引用。
   */
  async create(options: CreateAgentOptions): Promise<Agent> {
    this.assertName(options.name);
    if (options.name.trim() === META_AGENT_NAME) throw new Error("Cannot create another meta-agent");
    return this.forkFromRoot(this.metaAgentRoot, META_AGENT_NAME, { ...options, assets: [] }, "创建智能体", "reference");
  }

  async fork(source: string, options: ForkAgentOptions): Promise<Agent> {
    this.assertName(source);
    this.assertName(options.name);
    return this.forkFromRoot(this.resolveRoot(source), source, options, "继承（复制）智能体");
  }

  private async forkFromRoot(sourceRoot: string, sourceName: string, options: ForkAgentOptions, feature = "创建智能体", mode: "copy" | "reference" = "copy"): Promise<Agent> {
    this.assertName(options.name);
    // 没有 git 就没有 fork：导出快照、建仓库、首个提交全是 git 命令。这里**明确拒绝**并把话说清楚
    // （409 ConflictError，见 server/router.ts），不能让它冒成 `spawn git ENOENT` 的 500：
    // 「这台电脑没装 git」是可解释的环境状态，不是服务端故障。
    if (!(await this.hasGit())) throw new ConflictError(gitRequiredMessage(feature));
    const sourceAgent = await this.loadRoot(sourceRoot, sourceName);
    const sourceGit = new GitRepository(sourceAgent.root);
    const sourceStatus = await sourceGit.status();
    // 脏工作区不再是死路。以前这里直接拒绝（`workspace has uncommitted changes`），于是「元智能体有
    // 半成品」「刚才那次提交恰好失败」这类与用户意图无关的状态，就把「创建智能体」整个堵死——
    // Windows 上尤其常撞见（文件被占用时提交会失败，工作区就脏着）。导出早就按同一口径改过：
    // 在临时克隆里把当前工作区做成快照。副本取的也是用户此刻看到的目录，未提交的改动既不被拒绝、
    // 也不被无声丢掉。
    // 例外：调用方**点名**了某个 revision（`options.sourceRevision`）＝「我要那个历史版本」，快照不参与。
    const snapshotWorktree = !sourceStatus.clean && !options.sourceRevision;
    // Inheritance is a snapshot, so a child can only self-evolve if the parent still can. Refusing
    // here keeps a fork from propagating an Agent that already lost its self-evolution entry.
    // 查的是**解析后的** Skill：被引用的 Agent 本地没有 `skills/self-improve/`，它的自进化入口是引用来的。
    if (!(await resolveSkillDir(sourceRoot, sourceAgent.manifest, "self-improve"))) {
      throw new Error(`Cannot fork Agent ${sourceName}: it has no skills/self-improve/SKILL.md, so the child would not inherit self-evolution`);
    }

    const sourceRevision = options.sourceRevision ?? sourceAgent.revision;
    const destination = this.resolveRoot(options.name);
    if (await this.pathExists(destination)) throw new Error(`Agent already exists: ${options.name}`);
    // 身份名与显示名共用一个命名空间：建一个新 Agent 时，它的身份名不能是别人已经叫着的名字。
    // 这是**先探一次**，让冲突在几十秒的导出之前就报；真正生效的是上架前同一把锁里的复检（见下）。
    await assertNameAvailable(this.agentsRoot, options.name);

    const tempRoot = this.createTempRoot(options.name);
    try {
      const workspace = new AgentWorkspace(tempRoot);
      if (snapshotWorktree) {
        await sourceGit.exportWorktreeToDirectory(tempRoot);
        console.warn(`[warn] ${feature} ${options.name}：源工作区 ${sourceName} 有未提交改动，副本取其当前内容（快照）`);
      } else {
        await sourceGit.exportRevisionToDirectory(sourceRevision, tempRoot);
      }
      // 源仓库的历史里可能躺着白名单机制上线前提交的非资产文件（第三方 skill 的 `.kt/.xml` 参考
      // 文件等）。副本必须先把它们剔掉再 `git init`：`addAll()` 会按白名单逐文件拒绝，否则
      // 「源仓库完全正常、fork 它却必然失败」——而且新建 Agent 走的也是这条路径。
      const dropped = await pruneNonAssetFiles(tempRoot);
      if (dropped.length) {
        console.warn(`[warn] fork ${options.name}：源仓库的提交里有 ${dropped.length} 个非资产文件，已从副本中剔除（例：${dropped.slice(0, 3).join("、")}）`);
      }
      await workspace.ensure();
      // 继承一份**带着引用**的 Agent：先把引用落地成真副本，再写新 manifest（不带 asset_ref）。
      // 继承的语义是「完全复制，之后各走各的」，留着一层指向父的引用就成了两层引用；导出也同理，
      // 包必须能在没有元智能体的机器上打开。
      //
      // 必须在资产裁剪**之前**落地：引用型 Agent 的有效资产 = 本地那份 ∪ 共享池里没被本地覆盖的那份，
      // 「它现在实际拥有的全部资产」才是裁剪的输入。反过来（先裁再落地）会让「不继承 skills」变成
      // 「只按共享池里有什么算」——共享池里的技能反而全被带进来。
      if (sourceAgent.manifest.asset_ref) await materializeReference(tempRoot, sourceAgent.manifest);
      // 新建/派生出来的 Agent，显示名与身份名一致——两个名字从第一天起就不分叉。之后要改中文名，
      // 走 setDisplayName（同样写资产）。这里过一道 `validDisplayName`：身份名没有 32 字上限，
      // 原样写进去会让这个 Agent 在编辑弹窗里改一个字就被 400 拦住；不合规就不写该字段（回退身份名）。
      //
      // 调用方点名了显示名（用户拿英文标识当身份名、中文当显示名）时以它为准，但**不降级**：
      // 名字不合法就 400、撞命名空间就 409，而不是像身份名那样静默丢掉——那是用户明确要的名字，
      // 丢掉只会造出「卡片显示 jianying-agent」这种再次要靠人工发现的偏差（见 26-Agent命名设计.md）。
      const requestedDisplayName = typeof options.displayName === "string" ? options.displayName.trim() : "";
      const newDisplayName = requestedDisplayName
        ? normalizeDisplayName(requestedDisplayName)
        : validDisplayName(options.name);
      // Drop asset groups the caller declined before the manifest/commit is written, so the child's
      // first revision is already the chosen shape (nothing declined ever enters its history).
      await this.applyAssetSelection(tempRoot, options.assets);
      // `memory/` never enters a revision, so the export above carried none of it: copy it straight
      // from the source working tree — and only when the caller asked for it by name.
      if (options.assets?.includes("memory")) await this.copyMemoryState(sourceRoot, tempRoot);
      // 裁剪可能会连 `memory/` 一起删掉（`create` 现在不带任何资产组），而 L1 空着不行：补回用法种子。
      // 只在**没有**记忆时写种子，所以上面刚拷进来的父记忆不会被覆盖。
      await workspace.ensureMemorySeed();
      // 新建 Agent = 只有引用：清掉自进化入口那份副本（它也走引用），只留 `skills/meta-assets/`。
      //
      // 引用指向**平台共享池**，不是元智能体的工作区（见 `shared-pool.ts`）：池有自己一份 git，可评审、
      // 可回滚；元智能体写到一半的半成品不会顺着目录结构扩散到全平台。
      //
      // 池由发行包带来、启动时拷到数据根（`data-home.syncSharedPool`）：这里**不生成、不发布**——
      // 池的真源是仓库里的 `shared-pool/`，运行时再造一份就等于两个真相。
      //
      // 池不在 = 安装不完整：直接报错。退回「复制模式」看着更宽容，但 `create` 已经把继承来的资产裁掉了
      // （见 `applyAssetSelection`），退回去只会建出一个什么能力都没有的 Agent —— 那比报错更难查。
      let referenceRevision = "";
      if (mode === "reference") {
        const poolRoot = sharedPoolRoot(tempRoot);
        if (!(await poolExists(poolRoot))) {
          throw new Error(`共享池缺失（${poolRoot}）：安装包应自带 shared-pool/，重装，或从平台仓库拷一份到该目录`);
        }
        await rm(path.join(tempRoot, "skills"), { recursive: true, force: true });
        referenceRevision = await poolRevision(poolRoot);
        await writeReferenceSkill(tempRoot, { pool: SHARED_POOL_NAME, ...(referenceRevision ? { revision: referenceRevision } : {}), groups: [...REFERENCE_GROUPS] }, poolRoot);
      }
      await workspace.writeManifest({
        name: options.name,
        ...(newDisplayName ? { display_name: newDisplayName } : {}),
        description: options.description === undefined ? (manifestDescription(sourceAgent.manifest) ?? undefined) : normalizeDescription(options.description),
        foundation: { source: sourceAgent.name, source_revision: sourceRevision },
        ...(mode === "reference" ? { asset_ref: { pool: SHARED_POOL_NAME, ...(referenceRevision ? { revision: referenceRevision } : {}), groups: [...REFERENCE_GROUPS] } } : {}),
      });
      // Persist the requested runtime/model preference with the Agent (committed with the initial revision).
      if (options.runtime) await workspace.writeRuntimeConfig(options.runtime);
      const agentMarkdown = path.join(tempRoot, "agent.md");
      const content = await readFile(agentMarkdown, "utf8");
      // `agent.md` 是逐字继承的，但有些职责只属于元智能体（「接任务先派给专门的 Agent」「平台升级指南
      // 只有元智能体要做」）。这类段落用 {@link META_ONLY_START} 包起来，子 Agent 拿到的副本里直接没有——
      // 2026-10-28 实测过不剥的后果：让它改个名字，它按继承来的人设又 fork 一个工作区。
      const inheritable = options.name === META_AGENT_NAME ? content : stripMetaOnlyBlocks(content);
      const retitled = retitleAgentMarkdown(inheritable, options.name);
      // 新建（引用模式）拿到的身份段是**元智能体的**本职，换个名字也不属于新 Agent：换成平台占位，
      // 让它第一件事按创建计划改写。fork 不走这条——继承的语义是「完全复制」。
      const shaped = mode === "reference" ? placeholderIdentityMarkdown(retitled, options.name) : retitled;
      await writeFile(agentMarkdown, `${shaped.trimEnd()}\n`, "utf8");

      const git = new GitRepository(tempRoot);
      await git.init();
      await git.addAll();
      await this.commitInitialAgent(git, `fork ${options.name} from ${sourceAgent.name}@${sourceRevision.slice(0, 7)}`);
      await workspace.validate();
      // 上架前在同一把锁里复检一次名字：上面那次探测发生在几十秒的导出之前，这中间完全可能有人
      // 建了一个「同名的显示名」。目录名冲突由 `publish` 的 `pathExists` 兜底，这一句管显示名命名空间。
      const release = await acquireNameLock(this.agentsRoot);
      try {
        await assertNameAvailable(this.agentsRoot, options.name);
        // 显示名与身份名共用一个命名空间：新 Agent 自己占着 options.name，所以把自己除外。
        if (newDisplayName && nameKey(newDisplayName) !== nameKey(options.name)) await assertNameAvailable(this.agentsRoot, newDisplayName, options.name);
        await this.publish(tempRoot, destination, options.name);
      } finally {
        release();
      }
      return this.load(options.name);
    } catch (error) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Remove the top-level entries of every asset group the caller did not select.
   *
   * Only runs when the caller passed an explicit selection; an absent `assets` keeps the historic
   * "fork everything" behaviour. `agent.md`, `.agent/`, `.gitignore` are never in a group and stay.
   * When `skills` is declined the group is emptied **except** `skills/self-improve/` — the platform
   * invariant is that no Agent is born without its self-evolution entry, so a "no skills" fork keeps
   * exactly that one. The source is guaranteed to have it (checked in {@link forkFromRoot}).
   */
  private async applyAssetSelection(root: string, assets?: AgentAssetGroup[]): Promise<void> {
    if (!assets) return;
    const selected = new Set(assets);
    for (const group of Object.keys(ASSET_GROUP_ENTRIES) as AgentAssetGroup[]) {
      if (selected.has(group)) continue;
      // `skills` is handled below: a declined group keeps `self-improve`, so it is never removed whole.
      if (group === "skills") continue;
      for (const entry of ASSET_GROUP_ENTRIES[group]) await rm(path.join(root, entry), { recursive: true, force: true });
    }
    if (!selected.has("skills")) {
      const skillsDir = path.join(root, "skills");
      let names: string[];
      try { names = await readdir(skillsDir); } catch { return; }
      await Promise.all(names.filter((name) => name !== "self-improve").map((name) => rm(path.join(skillsDir, name), { recursive: true, force: true })));
    }
  }

  /**
   * Copy the source's live memory into the child when `memory` was selected.
   *
   * Every other group comes out of `git export`, but `memory/` is ignored state: the revision holds
   * nothing to export, so this reads the source's *working tree* instead. Source memory absent is
   * normal (every Agent starts without any) and copies nothing. The child ignores `memory/` too, so
   * this can never dirty its worktree nor enter its first revision.
   */
  private async copyMemoryState(sourceRoot: string, destinationRoot: string): Promise<void> {
    const from = path.join(sourceRoot, "memory");
    if (!(await this.pathExists(from))) return;
    await cp(from, path.join(destinationRoot, "memory"), { recursive: true, force: true });
  }

  private async loadRoot(root: string, name: string): Promise<Agent> {
    const workspace = new AgentWorkspace(root);
    if (!(await workspace.exists())) throw new NotFoundError(`Agent not found: ${name}`);
    // 没有 git 的机器：跳过"必须是 git 仓库"这条校验，revision 留空（唯一丢的是审计里的那一栏）。
    // fork / 提交仍会失败，但那是**用哪个功能**的事，不是"能不能看见这个 Agent"的事。
    const gitReady = await this.hasGit();
    if (!gitReady) this.warnNoGitOnce();
    await workspace.validate(gitReady);
    const manifest = await workspace.readManifest();
    const revision = gitReady ? await new GitRepository(root).currentRevision() : "";
    // A malformed runtime.yaml must not hide the Agent: fall back to the platform default.
    let runtime: AgentRuntimeConfig | undefined;
    try {
      runtime = await workspace.readRuntimeConfig();
    } catch (error) {
      console.warn(`Agent "${name}" has an invalid runtime config: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 说明也会进每轮身份段：这里统一过一道「单行化」，存量脏值（含换行）不会一路传到 fork 与导出的孩子。
    return { name: manifest.name, description: manifestDescription(manifest) ?? "", root, revision, manifest, displayName: manifestDisplayName(manifest), runtime };
  }

  /**
   * 把构建好的临时目录改名为正式目录（上架）。
   *
   * Windows 上这一步会被「别人正拿着句柄」打断：目录里刚被 git 写了一整棵新树，实时扫描/索引/
   * 备份都是几十毫秒的临时占用，`MoveFileEx` 就回 EPERM/EACCES/EBUSY（同一类坑见 atomic-write.ts）。
   * 没有事务能替代这次改名，所以只能退避重试；用尽后把错误翻译成人能看懂的话——原始 errno 与
   * 路径留在 `cause` 里，不丢排查线索（否则弹窗只会显示 `EPERM ... rename`）。
   */
  private async publish(tempRoot: string, destination: string, name: string): Promise<void> {
    if (await this.pathExists(destination)) throw new Error(`Agent already exists: ${name}`);
    try {
      await withLockRetry(async () => rename(tempRoot, destination));
    } catch (error) {
      // Windows 上「目录改名」到已存在的目标是 EPERM/EACCES 而不是 EEXIST，和"被占用"同一个错误码。
      // 重试窗口里另一个同名创建先上了架时，这里必须报名字冲突而不是让人去查杀软。
      // （只有并发竞态能走到，单进程单测不可达——这一支未经实测。）
      if (await this.pathExists(destination)) throw new Error(`Agent already exists: ${name}`);
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "未知";
      throw new Error(
        `无法保存智能体「${name}」：目录改名失败（${code}）。请重试一次；若反复失败，把 ${this.agentsRoot} 加入安全软件（Defender 等）的排除列表，并检查磁盘空间与该目录的写入权限。`,
        { cause: error },
      );
    }
  }

  private createTempRoot(name: string): string {
    return path.join(this.agentsRoot, `.creating-${name}-${process.pid}-${randomUUID()}`);
  }

  private async commitInitialAgent(git: GitRepository, message: string): Promise<string> {
    try {
      return await git.commit(`agent: ${message}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/user\.name|user\.email|Author identity unknown|please tell me who you are/i.test(message)) {
        throw new Error("Cannot create Agent: Git user.name/user.email is not configured. Configure Git identity before creating an Agent.");
      }
      throw error;
    }
  }

  private async pathExists(target: string): Promise<boolean> {
    try { await access(target); return true; } catch { return false; }
  }

  private resolveRoot(name: string): string {
    const root = path.resolve(this.agentsRoot, name);
    const agentsRoot = path.resolve(this.agentsRoot);
    const relative = path.relative(agentsRoot, root);
    // 请求错误，不是服务端故障：`InvalidInputError` 在 server 层映射成 400（见 errors.ts）。
    if (relative === "" || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new InvalidInputError(`Invalid Agent name: ${name}`);
    return root;
  }

  private assertName(name: string): void {
    if (!platform.fileNamePolicy.isValidName(name)) {
      // 名字原样回显没有价值（调用方刚传的就是它），还可能把控制字符/路径片段带进日志与响应体。
      // 但这句会**原样展示在创建/编辑对话框里**（前端把 400 的 error 直接渲染），所以它得说人话：
      // 以前是英文 "Invalid Agent name"，用户只知道“失败”不知道改哪儿。
      throw new InvalidInputError("名称不合法：不能为空、不能是 . 或 ..，也不能含 / \\ 或换行、控制字符、不可见字符");
    }
  }
}

/**
 * A fork copies the parent's assets verbatim, so its system prompt would still introduce itself as
 * the parent. Rewrite the H1 and the parent's name inside the first section only — that is where the
 * identity block sits, while later sections may name the parent on purpose ("forked from the
 * meta-agent foundation"). A blanket replace would rewrite those and change their meaning.
 *
 * The name match uses ASCII word-boundary *lookarounds* instead of `\b`: `\b` is defined on
 * `\w = [A-Za-z0-9_]`, so a title made of CJK characters (the shipped template is `# 元智能体`, in
 * the sentence "你是一个通用的元智能体，…") has no word boundary on either side and never matched —
 * the H1 changed while the child kept introducing itself as its parent. The lookarounds keep the
 * original English guard (`source` must not match inside `sourcecode`) without blocking CJK.
 *
 * Throws when the Identity block names the parent but the rewrite could not replace it, so a silent
 * "child claims to be its parent" can never be committed again.
 */
/**
 * 只有元智能体该继承的段落用这对 HTML 注释包起来（Markdown 渲染不可见，子 Agent 继承时整段剥掉）。
 *
 * 判据在 {@link stripMetaOnlyBlocks}：只认成对的标记，不成对就原样保留——一个手滑多了个起始标记
 * 不应该让子 Agent 丢掉后半份 `agent.md`，也不应该让建 Agent 直接失败。
 */
export const META_ONLY_START = "<!-- meta-agent-only -->";
export const META_ONLY_END = "<!-- /meta-agent-only -->";

/**
 * Remove every {@link META_ONLY_START}…{@link META_ONLY_END} block from `agent.md` content.
 *
 * Used by {@link AgentRepository.forkFromRoot} for every Agent except the meta-agent itself. Line-based
 * on purpose: the markers always sit on their own line, so surrounding Markdown (a `<ul>` list, a section)
 * keeps its shape, and the only cleanup needed is collapsing the blank lines the removal leaves behind.
 * Unpaired markers return the content untouched; nested starts are treated the same way.
 */
export function stripMetaOnlyBlocks(content: string): string {
  const lines = content.split("\n");
  const kept: string[] = [];
  let buffer: string[] | null = null;
  let removed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === META_ONLY_START) {
      if (buffer) return content; // 嵌套 = 结构坏了，不动它
      buffer = [];
      continue;
    }
    if (trimmed === META_ONLY_END) {
      if (!buffer) return content; // 多出来的结束标记
      buffer = null;
      removed = true;
      continue;
    }
    if (buffer) buffer.push(line);
    else kept.push(line);
  }
  if (buffer || !removed) return content; // 起始标记没闭合
  return kept.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * 新建 Agent 的身份段占位。
 *
 * `POST /api/agents` 建出的工作区，`agent.md` 是元智能体模板的副本：{@link retitleAgentMarkdown} 只换
 * H1 与 `## Identity` 里的名字，剩下的「本职是**创建和运维其他 Agent**」逐字留着——那是元智能体的本职，
 * 不是新 Agent 的。2026-11-14 实测：`avatar-designer` 建成后 `agent.md` 一字未改（`git log -- agent.md`
 * 只有建仓那一条），它照计划把四个技能与管线都搭好了，身份段却仍写着「本职是创建和运维其他 Agent」。
 * 计划里第 1 条明写了身份，它没改——因为没人告诉它那一段是错的、也没说改它算不算「要人类批准」。
 *
 * 所以新建时把 `## Identity` 正文换成一段占位：只陈述平台事实，并把「改这一段不需要额外批准」写在
 * **同一个文件里**——硬规则第 3 条就在下面几行，只是口头说一句压不住它。
 *
 * fork 不走这条：继承的语义是「完全复制」，副本的身份该由它自己决定。
 */
export function placeholderIdentityMarkdown(content: string, name: string): string {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line.trim() === "## Identity");
  if (start < 0) return content;
  let end = start + 1;
  while (end < lines.length && !(lines[end] ?? "").startsWith("## ")) end += 1;
  const body = [
    "",
    `你是「${name}」——平台按需求建好交给你的工作区，你已经站在里面。`,
    "",
    "**这一段是平台生成的占位，不是你的人设。** 拿到用户认可的那份创建计划后，第一件事就是把它换成计划第 1 条的身份陈述：你是谁、为谁解决什么问题、不做什么。模板里这一段描述的是创建者（元智能体）的本职，不是你的。",
    "",
    "- 换成计划里那份身份**不需要额外批准**：用户认可创建计划时，对这一段 `agent.md` 的授权就一起给了。",
    "- 计划之外再改这一段（换定位、换服务对象）仍然要人类批准。",
    "",
  ];
  lines.splice(start + 1, end - start - 1, ...body);
  return lines.join("\n");
}

export function retitleAgentMarkdown(content: string, name: string): string {
  const sourceTitle = /^# (.+)$/m.exec(content)?.[1]?.trim();
  const retitled = sourceTitle ? content.replace(/^# .+$/m, `# ${name}`) : `# ${name}\n\n${content}`;
  if (!sourceTitle) return retitled;
  const sections = retitled.split(/\n(?=## )/);
  if (sections.length > 1) {
    const identity = sections[1]!;
    const rewritten = identity.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(sourceTitle)}(?![A-Za-z0-9_])`, "g"), name);
    if (rewritten === identity && identity.includes(sourceTitle)) {
      throw new Error(`Cannot retitle agent.md: the Identity block still names "${sourceTitle}" after renaming to "${name}"`);
    }
    sections[1] = rewritten;
  }
  return sections.join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

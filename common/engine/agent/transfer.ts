import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { randomUUID } from "node:crypto";
import { platform } from "../../../platforms/index.js";
import { ConflictError, InvalidInputError } from "../errors.js";
import { assertUnderRoot } from "../safe-path.js";
import { GitRepository, gitAvailable, gitRequiredMessage, type SnapshotRewrite } from "../storage/git.js";
import { createZip, extractZip, type ZipItem } from "../storage/zip.js";
import { parseConnectionModelId } from "../runtime/model-catalog.js";
import { withLockRetry, writeFileAtomic } from "./atomic-write.js";
import { retitleAgentMarkdown } from "./repository.js";
import { isSessionFile } from "../session/store.js";
import { acquireNameLock, assertNameAvailable, isNameFree, manifestDescription, manifestDisplayName, validDisplayName } from "./names.js";
import { inheritedAssetFiles, resolveSkillDir } from "./reference.js";
import { poolExists, sharedPoolRoot } from "./shared-pool.js";
import { AgentWorkspace, IGNORED_STATE, MACHINE_LOCAL, isNeverAssetSegment, UNVERSIONED_OUTPUT, UNVERSIONED_WORK } from "./workspace.js";
import type { AgentManifest } from "./types.js";

/**
 * Move one Agent between machines as a **single file**: a `.zip` package.
 *
 * 包里两样东西：
 *
 * - `repo.bundle` —— **资产快照**：工作区当前的全部资产，压成**一个提交**（见
 *   {@link GitRepository.bundleSnapshot}）。不再打全部历史。
 *   为什么用 bundle 而不是直接拷目录：git 自己负责文件内容、分支尖端和**文件模式**（可执行位）—— zip
 *   不保证保留权限位，直接拷出来会把 `dispatch.sh` 之类的可执行文件弄脏工作区，导入后无法 fork。
 * - `sessions/` 的**对话文本**（`<id>.json` 会话快照、`<id>.<exec>.ndjson` 轮日志）与 `memory/` —— `.gitignore`
 *   排除的运行时状态，git 带不走，单独打进去。它们仍是被忽略的文件，导入后工作区照样干净、可 fork。
 *   `sessions/` 下的**目录**不是对话记录：`attachments/` 由 {@link includeAttachments} 单独控制，
 *   `env/`（依赖 / venv / node_modules）与 `workflow-runs/`（运行记录）是可重建的运行时数据，任何情况下都不进包。
 *
 * 导出边界是**资产**，不是「仓库历史 + 运行时状态」：以前导出 = `git bundle create out HEAD`（全历史），
 * 于是 Agent 渲染出的成片（mp4/gif）一旦 commit 就**永久**留在包里，体积只增不减 —— 实测 `代码动画`
 * 26.9MB 的包里 25.9MB 是 11 个 mp4/gif，真正的资产只有 0.49MB。现在改成单提交快照：产物天然进不了包，
 * 而且**不需要重写任何 Agent 的 git 历史**。真需要历史的场景（整机迁移）用 `withHistory: true`
 * （CLI `--with-history`）回到旧行为。
 *
 * 与旧版 `.agentpack`（裸 bundle）的区别就是多了后两样；导入侧能识别两种格式（旧包照常可用）。
 *
 * 后两样可以**分开选**：会话正文（`sessions/*.json` 等）、附件原件（`sessions/attachments/`）、`memory/`。
 * 附件是唯一会失控的一类（几百 MB 的 PDF/图片/视频都在这儿），所以单独一个开关，并在
 * {@link estimateExport} 里先给体积估算 —— 用户勾之前就知道这一勾要付多少 MB。
 * 旧的粗粒度开关仍然保留：`includeState: false`（CLI `--no-state`）= 三样全不带；导入侧 `restoreState: false` 同理。
 *
 * 工作区脏时**不拒绝导出**：快照本来就是「当前工作区的样子」，未提交与未跟踪的文件都在里面，
 * 用户看到什么就导出什么，同时不弄脏本地仓库的索引与历史。
 *
 * 唯一无法携带的是「本机」的承诺：`.agent/runtime.yaml` 可能指向只存在于来源机的模型连接。
 * {@link importAgentPack} 会丢掉这种引用，让导入结果干净可用，而不是指向一个本机没有的连接。
 */
export interface ExportOptions {
  /**
   * 打不打包资产（`repo.bundle`）。默认 `true`。
   *
   * 关掉只在「我只想备份会话与附件」时成立：这样的 zip **没有资产、无法导入成智能体**（导入侧要求
   * `repo.bundle`），所以 UI 上这一项是必选，只有 CLI 的 `--no-assets` 能关。
   */
  includeAssets?: boolean;
  /**
   * 打不打包会话正文。**只取 `sessions/` 顶层的对话文本**：`<id>.json`（会话快照）、
   * `<id>.<exec>.ndjson`（轮日志）。默认 `true`。
   *
   * `sessions/` 下的目录一律不算会话正文：附件由 {@link includeAttachments} 单独控制，
   * `env/`、`workflow-runs/` 等运行时数据从不进包（实测某 Agent 把 906MB 的 node_modules / venv
   * 装在了 `sessions/env/` 里，当成「会话」导出就是灾难）。
   */
  includeSessions?: boolean;
  /**
   * 打不打包附件原件（`sessions/attachments/`）。默认 `true`（与历史行为一致：以前整个 `sessions/` 一起打）。
   *
   * 单独拆出来是因为它是**唯一会失控**的一类：几百 MB 的 PDF / 图片 / 视频都在这里，
   * 用户想带会话接着聊、但不想把附件一起搬走。UI 默认不勾（勾了会现场估算体积，见 {@link estimateExport}）。
   */
  includeAttachments?: boolean;
  /** 打不打包 `memory/`（用户偏好与长期记忆）。默认跟随会话：{@link includeSessions} 为假时也不带。 */
  includeMemory?: boolean;
  /**
   * 旧口径：`false` 等价于「会话、附件、记忆全都不带」（CLI `--no-state`、HTTP `?includeState=0`）。
   * 默认 `true`。三个细分开关都在它之下再各管一段。
   */
  includeState?: boolean;
  /**
   * Pack the **whole git history** instead of a single-commit asset snapshot. Defaults to `false`.
   *
   * 只有真需要历史的场景（整机迁移、保留演进轨迹）才开：开了包体积会随历史增长，历史里的产物也跟着走。
   */
  withHistory?: boolean;
  /**
   * 把**共享池（系统）资产**一起装进包里。默认 `false`（2026-11-05 用户要求：导出默认不带共享资源）。
   *
   * 池资产本来就不在 Agent 工作区里（本地没有副本，运行时直接读池，见 `reference.ts`）。
   * 不装进包，包就是「只有这个 Agent 自己的东西」：在**没有共享池**的机器上导入后，那些能力是缺的。
   * 勾上才会把本地没有的那部分实打实落地成副本（`inheritedAssetFiles`），包变为完全独立。
   */
  includeSystemAssets?: boolean;
  /**
   * 市场模式（上架/提交）：包是**交给别人、装到别人机器上**的商品，所以隔离是强制的，不是可选项。
   *
   * 打开后本函数做四件事（设计 29 §3.2，全部在打包时完成，源工作区一个字节都不动）：
   * 1. 出包内容改用**归属正列表**（R8）：只带这个 Agent 自己的领域资产，`gene.md`、运营记录、
   *    历史遗留路径一律不带——通用导出里「已跟踪即资产」的宽容在这里是有害的；
   * 2. 与本机共享池同名的 `skills/`/`workflows/`/`scripts/` 条目剥掉（R3）：买家已有属于他的那一份；
   * 3. 符号链接一律不带（R7）：链接可以指向作者家目录或任意本机路径；
   * 4. `.agent/runtime.yaml` 白名单重写为只留 `provider`（R1：模型连接、权限预设、历史遗留凭据全部不带），
   *    `.agent/manifest.yaml` 去掉池 `revision` 与 `foundation.source_revision`（R6）。
   *
   * `withHistory: true` 与它互斥：历史里的产物、旧路径、凭据无法逐条隔离。
   */
  marketSafe?: boolean;
  /**
   * 市场模式下的运营记录（`experience/`、`evolution/`、`evaluation/`）是否随包走。默认 `false`。
   *
   * `tasks/` 不受它控制：它已不是资产，任何包都不带。其它三个目录要带，必须作者显式勾选
   * （它们可能是买家想看的「这个 Agent 干过什么」，但默认带上就是把作者的运营数据当商品发出去）。
   */
  includeOperational?: boolean;
}

export interface ExportResult {
  file: string;
  bytes: number;
  revision: string;
  warnings: string[];
}

/**
 * 导出体积护栏：超过这个量就在 `warnings` 里点名最大的几个文件。
 *
 * 意义是**当场告诉用户是哪个文件把包撑大的**，而不是让他拿到一个 27MB 的 zip 再来问。
 */
export const EXPORT_SIZE_WARN_BYTES = 20 * 1024 * 1024;
/** 体积告警里最多点名几个路径。 */
const EXPORT_SIZE_WARN_TOP = 5;

export interface ImportOptions {
  /** Import under a different name than the one inside the pack. */
  name?: string;
  /** What to do when an Agent of that name already exists. Defaults to `abort`. */
  /**
   * 撞名怎么办。`merge` = **更新**：把包里的资产合并进已有的工作区（新增/覆盖），本机的会话、记忆、
   * 自己加的文件全部保留——市场装新版本就走这条（不换目录、不藏旧目录）。其余三个是「撞了别人的名字」
   * 时的处置：`abort` / `rename` / `replace`。
   */
  onConflict?: "abort" | "replace" | "rename" | "merge";
  /** Model connection ids that exist on this machine; a pack's machine-local model is dropped when absent. */
  knownConnectionIds?: Iterable<string>;
  /**
   * Restore `sessions/`, `memory/` from the pack. Defaults to `true`. `false` keeps the imported
   * workspace's runtime state empty even when the package carries it — assets only.
   */
  restoreState?: boolean;
  /**
   * 市场安装模式：包是**别人给的，不可信**。
   *
   * 打开后在提交前（不是装完以后，否则工作区天生是脏的、无法 fork）再清洗一遍（设计 29 §4.2）：
   * 清空 `sessions/`、`memory/`（补回种子）、`artifacts/`、`.agent/local.json`（I1）；丢弃包内所有符号链接
   * （I1b）；与买家本机共享池同名的平台资产不留副本（I3）；`.agent/runtime.yaml` 白名单重写只留 `provider`（I2）。
   */
  marketSafe?: boolean;
  /**
   * 解包用的临时目录（默认 `os.tmpdir()`）。
   *
   * 市场安装传 `runtime/market/tmp`：包动辄几百 MB，落到系统临时目录等于交给另一个
   * 清理器去扫，而它常常在**另一个盘**（03#4）。
   */
  unpackRoot?: string;
  /**
   * 升级时删掉「旧版本给过、新版本不再给」的文件。
   *
   * 合并模式原来只新增/覆盖，从不删——作者在新版本里去掉一个 skill，老用户的目录里会永久留着
   * 那一份（04#4）。传上一版的 `MarketInstall.files` 即可。
   */
  previousFiles?: readonly string[];
  /** 覆盖本机改过的文件前，先把旧内容备份到这个目录（04#9）。 */
  backupDir?: string;
}

export interface ImportResult {
  name: string;
  revision: string;
  renamed: boolean;
  /** 落进 manifest 的显示名（导入时可能被改成新身份名，见 `displayName` 的规则）。 */
  displayName: string;
  /** Where a replaced Agent was moved aside, when `onConflict: "replace"` overwrote one. */
  replaced?: string;
  /** 这次真正写进工作区的资产相对路径（成功安装时存进 `installs.json`，升级时用来算该删什么）。 */
  files?: string[];
  /** 新版本已经不再提供、本次被删掉的旧文件。 */
  removed?: string[];
  /** 包里的 `upgrade.md`（作者写的升级须知），装完直接展示，而不是丢掉（04#8）。 */
  upgradeNote?: string;
  warnings: string[];
}

/**
 * Export `root` to `file`: 资产快照（+ 可选的 `sessions/`、`memory/`）。
 *
 * 导出永远成功，脏工作区最多多一条 warning 说明包里含未提交的改动（它们本来就在快照里）。
 */
/** Committed history plus the ignored runtime state that git cannot carry. */
const BUNDLE_ENTRY = "repo.bundle";
/** 快照提交的主题（导入方 `git log` 会看到它，所以得说人话）。 */
const EXPORT_SNAPSHOT_COMMIT = "agent: 导出快照（仅资产）";

/** 包里的内容永不包含这些目录：运行时状态交给 `includeState` 单独打，产物与过程记录则无论如何都不带。
 *  `MACHINE_LOCAL`（`.agent/local.json`）也在这里：它指向**这台机器**的连接/调参，搬到另一台就是悬空引用。
 *  注意它同时也进了 `.gitignore`，`assetPaths` 的 `ls-files --exclude-standard` 就已能藏住它；这里再排一次是
 *  **兜底**：`--with-history` 走 `bundleWithWorktree`，那条路径只看 `.gitignore`，而老工作区可能还没被启动扫描补上。
 *  `UNVERSIONED_WORK`（`tasks/`）同理：过程记录不是资产，任何导出形式都不带。 */
const EXCLUDED_FROM_PACK = [...IGNORED_STATE, ...UNVERSIONED_OUTPUT, ...UNVERSIONED_WORK, ...MACHINE_LOCAL];

/**
 * 路径段级别的硬排除：靠目录名匹配，所以子目录里的 `node_modules/` 也躲不掉。
 *
 * 判断本身在 `workspace.ts` 的 {@link isNeverAssetSegment}（枚举 + 模式两条路），导出与打包共用同一份，
 * 免得「忽略清单拦住了、导出还带着」或者反过来。
 */
function isNeverAssetPath(relative: string): boolean {
  return relative.split("/").some((segment) => isNeverAssetSegment(segment));
}

/**
 * **未跟踪**文件算资产的白名单：只有落在这些目录里才算（顶层另见 {@link isRootAssetFile}）。
 *
 * 为什么需要它：未跟踪 = 「工作区里有，但没人认领」。里面既有还没 commit 的真资产（`新技术调研Agent`
 * 的 `knowledge/tech-radar/` 简报就是），也有大量过程文件。实测 `代码动画` 的 `work/` 下 295 个动画
 * 过程文件（样张 PNG、mock 帧 HTML、4.4MB 地图数据包）全部未跟踪，把导出包从 ~1MB 撜到 33MB。
 *
 * 这 8 个目录不是拍脑袋列的：量产 10 个 Agent 的顶层**全部**都有它们（`workflows/ skills/
 * knowledge/ scripts/ experience/ evolution/ evaluation/` + `.agent/`）。不在名单里的（`work/`、`tasks/`、
 * `.runtime-test/`、`tmp/` …）就是过程目录 —— 被这条路排除的文件**会写进导出的 warnings**，不静默消失。
 *
 * `tasks/` 于 2026-11-12 从名单里移除（用户要求）：它是任务台账与过程件，不是资产。
 */
const UNTRACKED_ASSET_DIRS = [
  "skills/", "knowledge/", "workflows/", "scripts/", "panels/",
  "evaluation/", "evolution/", "experience/", ".agent/",
];

/**
 * 顶层（工作区根目录那一层）的**未跟踪**文件只认这些：Markdown 文档与两个 git 配置。
 *
 * 依据：实测 10 个 Agent 的顶层文件只有 `agent.md`、`gene.md`、`.gitignore`（各 10/10）与
 * `upgrade.md`（8/10），没有一个是非 Markdown 资产。所以规则写成「`*.md` + `.gitignore` +
 * `.gitattributes`」，而不是「顶层文件全收」—— 后者会把你随手 `curl` 下来的 `model.zip` 也算成资产。
 */
const ROOT_ASSET_SUFFIXES = [".md"];
const ROOT_ASSET_FILES = [".gitignore", ".gitattributes"];

export async function exportAgent(root: string, file: string, options: ExportOptions = {}): Promise<ExportResult> {
  // 包的主体就是 `git bundle`（见文件头），没 git 就没得导 —— 和创建/继承一样，说人话而不是 500。
  if (!(await gitAvailable())) throw new ConflictError(gitRequiredMessage("导出智能体"));
  const git = new GitRepository(root);
  const status = await git.status();
  const state = options.includeState !== false;
  const includeAssets = options.includeAssets !== false;
  const includeSessions = state && options.includeSessions !== false;
  const includeAttachments = state && options.includeAttachments !== false;
  const includeMemory = state && options.includeMemory !== false;
  const withHistory = options.withHistory === true;
  const marketSafe = options.marketSafe === true;
  if (marketSafe && withHistory) {
    throw new ConflictError("市场包不能用完整历史导出：历史里的产物、旧路径与凭据无法逐条隔离，只能导出「仅资产」的单提交快照。");
  }
  const warnings: string[] = [];
  if (!status.clean) {
    warnings.push("工作区有未提交改动：已连同这些改动一起打包（导出时做成快照，不动你本地的改动与历史）。");
  }
  if (!includeAssets) {
    warnings.push("没有打包资产（repo.bundle）：这份包只能当数据备份，导入不到别处。");
  }
  const stateBits = [includeSessions ? "会话" : "", includeAttachments ? "附件" : "", includeMemory ? "记忆" : ""].filter(Boolean);
  if (!stateBits.length) warnings.push("已选择只导出资产：包内不含会话、附件与记忆。");
  else warnings.push(`包内还会带上：${stateBits.join("、")}（这些是 git 不管的运行时数据）。`);
  if (withHistory) {
    warnings.push("已包含全部 git 历史（整机迁移用）：包体积会随历史增长，历史里的产物也会跟着走。");
  } else {
    warnings.push("包内是资产快照：只有 1 个提交，不含 git 历史；artifacts/ 等产物目录不进包。");
  }

  const revision = await git.currentRevision();
  const staging = await mkdtemp(path.join(os.tmpdir(), "agent-export-"));
  try {
    const items: ZipItem[] = [];
    const selection = includeAssets && !withHistory ? await selectAssets(git) : undefined;
    let assets = selection?.paths ?? [];
    if (selection?.dropped.length) warnings.push(untrackedNotice(selection.dropped));
    if (marketSafe) {
      const market = await marketSelection(root, assets, options.includeOperational === true);
      assets = market.kept;
      if (market.platform.length) {
        warnings.push(`已剥掉 ${market.platform.length} 项与本机共享池同名的平台资源（装的人用他自己那版，随平台更新）：${listNames(market.platform)}。想把改动带出去，请把它改名成本地独有的名字。`);
      }
      if (market.links.length) warnings.push(`市场包不携带符号链接：已剥掉 ${market.links.length} 个（${listNames(market.links)}）。`);
      if (market.foreign.length) {
        warnings.push(`按市场规则没带 ${market.foreign.length} 个文件（不属于这个 Agent 的资产，如运营记录与历史遗留）：${listNames(market.foreign)}。`);
      }
      warnings.push("包内 .agent/runtime.yaml 只保留 provider（模型连接、权限预设、凭据按买家本机设置）；.agent/manifest.yaml 已去掉池 revision 与来源提交。");
    }
    /**
     * 资产引用：本地没有的那些 Skill / 知识 / 流程**必须跟着包走**。
     *
     * 引用的本意是「运行时共用一份」，但包是**给另一台机器**的：那边没有元智能体，留着一条悬空引用
     * 的包导入后在那边是个空壳（连 `self-improve` 都没有，导入自己的门禁就会拒掉）。所以导出时把它们
     * 落地成真副本，包内是一个完全独立的 Agent。
     */
    const inherited = includeAssets ? await inheritedAssetFiles(root, await new AgentWorkspace(root).readManifest().catch(() => null)) : [];
    const referenced = options.includeSystemAssets === true && !marketSafe ? inherited : [];
    if (referenced.length) {
      warnings.push(`已把共享池里本地没有的 ${referenced.length} 个文件一并装进包（导入后是完全独立的副本，不再跟随共享池更新）。`);
    } else if (inherited.length) {
      warnings.push(`没有带上共享池（系统）的 ${inherited.length} 个资产：这个包只含它自己的资产，导入到没有共享池的机器上会缺这些能力。`);
    }
    if (includeAssets) {
      const bundle = path.join(staging, BUNDLE_ENTRY);
      if (withHistory) {
        // 干净且没有引用资产 → 只要能带提交的 `git bundle`；否则走临时克隆快照（能把引用资产补进包里）。
        if (status.clean && !referenced.length) await git.bundle(bundle);
        else await git.bundleWithWorktree(bundle, referenced);
      } else {
        if (!assets.length && !referenced.length) throw new ConflictError("这个工作区里没有可导出的资产（agent.md / skills / knowledge / workflows 都是空的），导出没有意义。");
        await git.bundleSnapshot(bundle, assets, EXPORT_SNAPSHOT_COMMIT, status.branch || undefined, referenced, marketSafe ? marketSnapshotRewrite() : undefined);
      }
      items.push({ from: bundle, as: BUNDLE_ENTRY });
    }
    if (includeSessions || includeAttachments) items.push(...(await sessionItems(root, includeSessions, includeAttachments)));
    if (includeMemory) {
      const source = path.join(root, "memory");
      if (await pathExists(source)) items.push({ from: source, as: "memory" });
    }
    if (!items.length) throw new ConflictError("什么都没选：资产、会话、附件、记忆全是空的，没有可导出的内容。");
    await createZip(file, items);
    const { size } = await stat(file);
    if (size > EXPORT_SIZE_WARN_BYTES) {
      warnings.push(await oversizeWarning({ root, bytes: size, assets, withHistory }));
    }
    return { file, bytes: size, revision, warnings };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 包里要装哪些路径，以及哪些**没**装（后者要写进 `warnings`，不能静默）。
 *
 * 规则分两半，因为「已跟踪」与「未跟踪」的可信度完全不同：
 *
 * - **已跟踪**（`git add` 过）→ 全算资产。git 索引本身就是一份由作者亲手维护的白名单：文件进了提交，
 *   就说明有人明确认为它是这个 Agent 的一部分。所以 `evaluation/`、`evolution/`、`experience/`、
 *   `scripts/`、`upgrade.md` 这些最初没料到的目录照样带走 —— 以前担心的「白名单静默丢资产」，
 *   对已跟踪文件根本不成立。（`tasks/` 是个例外：它已不是资产，**曾经提交过也不带走**，见
 *   {@link EXCLUDED_FROM_PACK}。）
 * - **未跟踪**（`ls-files --others`）→ 只认 {@link UNTRACKED_ASSET_DIRS} 里的目录与
 *   {@link isRootAssetFile} 认可的顶层文件；其余不进包，**但会被 {@link untrackedNotice} 点名**。
 *
 * 两半都先过两个硬排除：{@link EXCLUDED_FROM_PACK}（运行时状态 / 产物 / 过程记录 / 本机设置）与
 * {@link isNeverAssetPath}（依赖、虚拟环境、字节码缓存、浏览器临时目录，任意层级）。
 */
async function selectAssets(git: GitRepository): Promise<{ paths: string[]; dropped: string[] }> {
  const listed = await git.snapshotPaths();
  // git 输出的永远是 `/` 分隔的仓内相对路径，所以下面直接按 `/` 切。
  const untracked = new Set(await git.untracked().catch(() => [] as string[]));
  const paths: string[] = [];
  const dropped: string[] = [];
  for (const relative of listed) {
    if (isExcludedFromPack(relative)) continue;
    if (untracked.has(relative) && !isUntrackedAsset(relative)) {
      dropped.push(relative);
      continue;
    }
    paths.push(relative);
  }
  return { paths, dropped };
}

/** 运行时状态 / 产物 / 本机设置 / 环境产物：永远不进包。 */
function isExcludedFromPack(relative: string): boolean {
  if (EXCLUDED_FROM_PACK.some((entry) => isUnder(relative, entry))) return true;
  return isNeverAssetPath(relative);
}

/** 未跟踪文件要进包：落在 {@link UNTRACKED_ASSET_DIRS} 的目录里，或者本身是 {@link isRootAssetFile}。 */
function isUntrackedAsset(relative: string): boolean {
  if (UNTRACKED_ASSET_DIRS.some((entry) => isUnder(relative, entry))) return true;
  // 带 `/` 说明不在顶层，顶层文件规则不适用。
  return !relative.includes("/") && isRootAssetFile(relative);
}

/** 顶层未跟踪文件的明确名单：`*.md` 文档，或 `.gitignore` / `.gitattributes`。 */
function isRootAssetFile(name: string): boolean {
  if (ROOT_ASSET_FILES.includes(name)) return true;
  const lower = name.toLowerCase();
  return ROOT_ASSET_SUFFIXES.some((suffix) => lower.endsWith(suffix) && lower.length > suffix.length);
}

/** 没进包的未跟踪文件得说出来：体积异常时用户要能一眼看出「是我的过程目录没进包」。 */
function untrackedNotice(dropped: string[]): string {
  const sample = dropped.slice(0, EXPORT_SIZE_WARN_TOP).join("、");
  const total = dropped.length > EXPORT_SIZE_WARN_TOP ? ` 等共 ${dropped.length} 个文件` : "";
  return `有 ${dropped.length} 个未跟踪文件不算资产、没有进包（${sample}${total}）：未跟踪意味着还没人认领。`
    + "真要带走，请 `git add` 提交，或把它们放进 skills/ knowledge/ scripts/ 等资产目录。";
}

/** `relative` 是不是在 `dir/`（带尾斜杠的忽略项）里，含 `dir` 本身。 */
function isUnder(relative: string, entry: string): boolean {
  const normalized = relative.split("\\").join("/");
  const prefix = entry.replace(/\/+$/, "");
  return normalized === prefix || normalized.startsWith(`${prefix}/`);
}

/**
 * 包超过 {@link EXPORT_SIZE_WARN_BYTES} 时说的话：体积、大头在哪、下一步怎么办。
 * 只点名**包内**的路径（资产），用户才能照着它去搬东西 —— 说不出是哪個文件把包撑大的告警没有意义。
 */
async function oversizeWarning(input: { root: string; bytes: number; assets: string[]; withHistory: boolean }): Promise<string> {
  const head = `导出包 ${megabytes(input.bytes)}MB，超过 ${megabytes(EXPORT_SIZE_WARN_BYTES)}MB 阈值`;
  if (input.withHistory) return `${head}：开了 --with-history，历史本身就会把包撑大（历史里的产物也一起带走了）。`;
  const sizes: Array<{ path: string; bytes: number }> = [];
  for (const relative of input.assets) {
    const info = await stat(path.join(input.root, relative)).catch(() => undefined);
    if (info?.isFile()) sizes.push({ path: relative, bytes: info.size });
  }
  sizes.sort((left, right) => right.bytes - left.bytes);
  const top = sizes.slice(0, EXPORT_SIZE_WARN_TOP).filter((item) => item.bytes > 0)
    .map((item) => `${item.path} ${megabytes(item.bytes)}MB`);
  const detail = top.length ? `：主要来自 ${top.join("、")}` : "";
  return `${head}${detail}。artifacts/ 等产物目录已经不在包里；把上面这些资产搬出工作区（或用 --no-state 去掉会话与记忆）能减小它。`;
}

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** 会话正文与附件都在 `sessions/` 下，附件是它唯一的子目录（`attachments/<sessionId>/<文件>`）。 */
const ATTACHMENTS_DIR = "attachments";

/**
 * 会话正文：`<id>.json`（会话快照，判定与 FileSessionStore 共用 {@link isSessionFile}）与
 * `<id>.<exec>.ndjson`（轮日志）。同目录的 `<id>.inbox.json` 是收件箱旁路，**不是**会话正文。
 */
async function sessionTextFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && (entry.name.endsWith(".ndjson") || isSessionFile(entry.name)))
    .map((entry) => entry.name)
    .sort();
}

/**
 * `sessions/` 要打进 zip 的条目。
 *
 * 会话正文只取**对话文本文件**：`sessions/` 下的目录一律不进包 —— `attachments/` 是另一类数据（由
 * `includeAttachments` 单独控制，且只在勾选时作为**一个**条目加进来），`env/`（依赖 / venv / node_modules）、
 * `workflow-runs/`（运行记录）是可重建的运行时环境，打包毫无意义、还会把包撑成几百 MB。
 */
async function sessionItems(root: string, includeSessions: boolean, includeAttachments: boolean): Promise<ZipItem[]> {
  const dir = path.join(root, "sessions");
  const items: ZipItem[] = [];
  if (includeSessions) {
    for (const name of await sessionTextFiles(dir)) items.push({ from: path.join(dir, name), as: `sessions/${name}` });
  }
  if (includeAttachments) {
    const attachments = path.join(dir, ATTACHMENTS_DIR);
    if (await pathExists(attachments)) items.push({ from: attachments, as: `sessions/${ATTACHMENTS_DIR}` });
  }
  return items;
}

/** 导出前给用户看的体积预估（单位字节）：资产 / 会话 / 附件 / 记忆各占多少。 */
export interface ExportEstimate {
  /** 资产（git 里那些文件）的原始大小；打成 bundle 后通常更小（git 会压缩），所以 UI 上写「约」。 */
  assets: number;
  /** 共享池（系统）里本地没有的那部分：勾上「共享资源」才会装进包，不勾就是 0 字节。 */
  system: number;
  /** 会话正文（`sessions/` 顶层的对话文本；不含 `attachments/`、`env/`、`workflow-runs/`）。 */
  sessions: number;
  /** 附件原件（`sessions/attachments/`）。 */
  attachments: number;
  /** 记忆（`memory/`）。 */
  memory: number;
}

/**
 * 估算「各勾选项各有多大」，供导出弹窗当场显示。
 *
 * 为什么不算成「精确的 zip 体积」：那得真打一遍包（几百 MB 的附件等于让用户多点一次还要等）。
 * 用户要的只是「勾上附件值不值」，所以给的是**原始体积**，宁可偏大不可偏小 —— 附件在 zip 里还会被
 * deflate 压一点，绝对值小于这里报的数。
 */
export async function estimateExport(root: string): Promise<ExportEstimate> {
  let assets = 0;
  if (await gitAvailable()) {
    // 估算必须用和打包同一套规则，否则「估算 1MB」和「包 33MB」会各说各话。
    const selection = await selectAssets(new GitRepository(root)).catch(() => undefined);
    for (const relative of selection?.paths ?? []) {
      const info = await stat(path.join(root, relative)).catch(() => undefined);
      if (info?.isFile()) assets += info.size;
    }
  }
  const sessionsDir = path.join(root, "sessions");
  let sessions = 0;
  for (const name of await sessionTextFiles(sessionsDir)) {
    const info = await stat(path.join(sessionsDir, name)).catch(() => undefined);
    if (info?.isFile()) sessions += info.size;
  }
  const attachments = await directorySize(path.join(sessionsDir, ATTACHMENTS_DIR));
  // 系统资产：与打包同一份来源（`inheritedAssetFiles`），否则「估算 0」和「包多出 3MB」会各说各话。
  let system = 0;
  for (const item of await inheritedAssetFiles(root, await new AgentWorkspace(root).readManifest().catch(() => null)).catch(() => [])) {
    system += (await stat(item.from).catch(() => undefined))?.size ?? 0;
  }
  return { assets, system, sessions, attachments, memory: await directorySize(path.join(root, "memory")) };
}

/** 目录树的总字节数（不跟随符号链接、忽略读不到的子目录：估算不该让导出弹窗报错）。 */
async function directorySize(target: string): Promise<number> {
  const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    const child = path.join(target, entry.name);
    if (entry.isDirectory()) total += await directorySize(child);
    else if (entry.isFile()) total += (await stat(child).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

/**
 * Import `packFile` under `agentsRoot`. Never touches `agentsRoot` until the pack has been fully validated.
 *
 * `restoreState: false` restores assets only: the pack's `sessions/` and `memory/` are ignored, so the
 * imported Agent starts with an empty transcript even though the package carries one.
 */
export async function importAgentPack(agentsRoot: string, packFile: string, options: ImportOptions = {}): Promise<ImportResult> {
  // 导入靠 `git clone` 把包里的 bundle 展开，没 git 直接说清楚（同上）。
  if (!(await gitAvailable())) throw new ConflictError(gitRequiredMessage("导入智能体"));
  await mkdir(agentsRoot, { recursive: true });
  await sweepStalePackDirs();
  const temp = path.join(agentsRoot, `.importing-${randomUUID()}`);
  const staging = await mkdtemp(path.join(options.unpackRoot ?? os.tmpdir(), "agent-unpack-"));
  let published = false;
  // 名字锁在 try 里才拿到（包可能先就校验失败）：这里先给一个空释放器，`finally` 才能无条件调用。
  let releaseNameLock: () => void = () => undefined;
  try {
    await GitRepository.cloneFromBundle(await materializeBundle(packFile, staging), temp);
    const parked: string[] = [];
    // 包里不是运行态的顶层条目（`.git/` 之类）：丢弃并告诉用户，别静默。
    const droppedPackEntries: string[] = [];
    if (options.restoreState !== false) {
      droppedPackEntries.push(...(await restoreRuntimeState(staging, temp)));
      // 会话快照原样搬过来，会连「导出时正在跑的那一轮」一起搬（见 parkInterruptedSessions）。
      parked.push(...(await parkInterruptedSessions(temp)));
    }
    const workspace = new AgentWorkspace(temp);
    await workspace.validate();
    const manifest = await workspace.readManifest();

    /**
     * 自进化是**共享池**的能力，不是每个 Agent 自带的资产。
     *
     * 市场包只装这个 Agent 自己的领域资源（它的 skills / knowledge / agent.md），平台能力
     * （`self-improve` 等元资产）到本机后由共享池补上（隐式引用，见 `reference.ts`）。所以判据与
     * `forkFromRoot` 一致：看**解析后**拿不拿得到，而不是看包里有没有那份物理副本。
     */
    if (!(await resolveSkillDir(temp, manifest, "self-improve"))) {
      throw new Error(`这个包没带自进化技能（skills/self-improve），本机共享池里也没有（${sharedPoolRoot(temp)}），导入后无法自进化，已拒绝。`);
    }
    const wanted = (options.name?.trim() || manifest.name).trim();
    assertName(wanted);
    const mode = options.onConflict ?? "abort";    // 名字是全局唯一资源（身份名与显示名共用命名空间，见 names.ts）：从查重到上架全程拿锁，
    // 否则两路并发导入都能通过查重，落地成两张同名卡。锁在下面的 `finally` 里释放。
    const releaseNames = await acquireNameLock(agentsRoot);
    let releaseDone = false;
    releaseNameLock = () => { if (!releaseDone) { releaseDone = true; releaseNames(); } };
    const { target, replace, merge } = await planDestination(agentsRoot, wanted, mode);
    // 身份名同样不能是别的 Agent 正在用的**显示名**（`replace`/`merge` 时排除被覆盖的那个自己）。
    await assertNameAvailable(agentsRoot, target, replace || merge ? target : undefined);
    /**
     * 显示名跟着身份走，并且再造一张同名卡是不允许的：
     *
     * - 名字没变：保留包里的显示名（这就是用户的叫法）；撞了别人就 409，不默默改——用户要的正是这个名字。
     * - 名字变了（`?name=` 或自动 `-2`）：显示名默认跟着新身份名走，否则「同一个包导两遍」会出现
     *   两张都叫「小助手」的卡（正是显示名唯一性要消灭的东西）。包里那个自定义名本机没被占用时留着它，
     *   那是用户起的名字，丢掉不礼貌。
     */
    const packRaw = manifestDisplayName(manifest);
    const packDisplay = validDisplayName(packRaw);
    const renamed = target !== manifest.name;
    let displayName: string;
    if (!renamed) {
      displayName = packDisplay ?? target;
      await assertNameAvailable(agentsRoot, displayName, target);
    } else {
      displayName = packDisplay && packDisplay !== manifest.name && (await isNameFree(agentsRoot, packDisplay, target)) ? packDisplay : target;
    }
    const warnings: string[] = [];
    if (droppedPackEntries.length) {
      warnings.push(`包里有 ${droppedPackEntries.length} 样东西不是运行态（只认 sessions/、attachments/、memory/），已丢弃未导入：${droppedPackEntries.join("、")}。`);
    }
    if (parked.length) {
      warnings.push(`包里有 ${parked.length} 个会话是导出时中途没跑完的，导入后已标成「已取消」，不会自己开跑（要接着聊就发一句话）。`);
    }
    if (packDisplay && displayName !== packDisplay) {
      warnings.push(`显示名「${packDisplay}」在本机已被占用或与新身份名冲突，已回退为「${displayName}」。`);
    } else if (manifestDisplayName(manifest) && !packDisplay) {
      warnings.push(`包里的显示名不合法（含换行/过长），已回退为「${displayName}」。`);
    }
    const git = new GitRepository(temp);
    const changed: string[] = [];

    /**
     * 机器本地设置**不进**导入结果。
     *
     * `EXCLUDED_FROM_PACK` 只能过滤"要写进包里的文件清单"，挡不住**已经躺在提交历史里**的
     * `.agent/local.json`（快照是用 `git archive HEAD` 出来的）：存量工作区在启动期
     * `repairAgentsStateIgnored` 补上 `.gitignore` 之前被 `git add -A` 过一次，这个文件就进历史了。
     * 而它装着**这台机器**的调参（记忆上限之类），搬到另一台只会变成没人看得懂的悬空设置，
     * 所以导入侧再擦一遍——幂等，文件不在就跳过。
     */
    const removed: string[] = [];
    for (const relative of MACHINE_LOCAL) {
      if (!(await pathExists(path.join(temp, relative)))) continue;
      await rm(path.join(temp, relative), { force: true });
      removed.push(relative);
    }

    // 市场安装：状态、链接、机器本地配置、与池同名的平台资产，都在**提交前**清掉（设计 29 §4.2）。
    if (options.marketSafe === true) {
      const cleaned = await cleanMarketStaging(temp, git, workspace);
      removed.push(...cleaned.removed);
      changed.push(...cleaned.changed);
      warnings.push(...cleaned.warnings);
    }

    // 只在真的需要时重写 manifest：什么都没变就写一遍会白白多出一个提交，包里那唯一的快照也就不再是
    // “原样搬过来”了（测试盯着 `rev-list --count` 与“克隆后 revision 不变”）。
    // 包里的说明同样会进每轮身份段：别的机器上可能写成带换行的裸插值，导入侧压成一行再落盘。
    const packDescription = manifestDescription(manifest);
    if (manifest.description !== undefined && packDescription !== manifest.description) {
      warnings.push("包里的说明含换行或控制字符，已压成一行。");
    }
    /**
     * 包里的 `asset_ref` **保留**。
     *
     * 市场包的语义是「只带自己的领域资产，平台能力到本地靠共享池补」——引用正是这件事的记录。
     * 删掉它只会丢掉「引用了哪个池、当时池是什么版本」这条信息，落地行为一点不变（引用是隐式的，
     * 见 `effectiveReference`：没写 `asset_ref` 也照样引用本机池）。
     */
    if (renamed || packRaw !== (packDisplay ?? null) || packDescription !== (manifest.description ?? null)) {
      const nextManifest = { ...manifest, name: target };
      if (packDescription === null) delete nextManifest.description;
      else nextManifest.description = packDescription;
      if (renamed) nextManifest.display_name = displayName;
      else if (packDisplay) nextManifest.display_name = packDisplay;
      else delete nextManifest.display_name; // 包里的值不合法：删掉它，显示名自然回退到身份名
      await workspace.writeManifest(nextManifest);
      changed.push(".agent/manifest.yaml");
    }

    if (renamed) {
      const agentMarkdown = path.join(temp, "agent.md");
      const content = await readFile(agentMarkdown, "utf8");
      // 原子写：这个工作区紧接着就要 `git add` 提交，直接 `writeFile` 的空窗会被提交成空文件。
      await writeFileAtomic(agentMarkdown, `${retitleAgentMarkdown(content, target).trimEnd()}\n`);
      changed.push("agent.md");
    }

    if (await dropUnresolvableModel(workspace, options.knownConnectionIds)) {
      warnings.push("该智能体原来的模型在本机不存在，已回退为默认；请在「Agent 设置」里重选一次。");
      changed.push(path.join(".agent", "runtime.yaml"));
    }

    // Rewrites must be committed, or the imported workspace is born dirty and cannot be forked.
    if (changed.length) await git.addPaths(changed);
    if (removed.length) await git.removeFromIndex(removed);
    if (changed.length || removed.length) await git.commit(`agent: import ${target}`);
    const revision = await git.currentRevision();

    // The pack is fully validated and committed; only now do we touch the live fleet. 上架只剩改名，
    // 也正是 Windows 最容易被「实时扫描正拿着句柄」打断的一步（EPERM/EACCES/EBUSY）：退避重试
    // 顶掉瞬时占用，别让一次扫描把导入整份回滚掉（同 repository.ts 的 publish）。
    const destination = path.join(agentsRoot, target);

    /**
     * 包里到底给了哪些资产（完整清单，不是「这次改了哪些」）：
     * 1. 存进 `installs.json`，下次升级才能算出「旧版本给过、新版本不给了」要删的文件（04#4）；
     * 2. 升级时与新清单做差集。
     */
    const packFiles = await listAssetFiles(temp);

    /**
     * 更新 = 合并（`onConflict: "merge"`）：新版本的资产盖到已有工作区上，**本机的会话、记忆、
     * 自己加的文件全部原地保留**。
     *
     * 为什么不用「换目录、把旧的藏起来」：那不是更新，是把用户的对话搬进一个界面上看不见的目录——
     * 用户看到的是「更新完记忆没了」。合并路径不动目录、不藏东西，历史还在同一个仓里。
     */
    if (merge) {
      const existing = await new AgentWorkspace(destination).readManifest().catch(() => undefined);
      if (!existing) throw new ConflictError(`没有可更新的「${target}」：它不在这台机器上。`, { existing: target });
      const applied = await overlayWorkspace(temp, destination, options);
      const packManifest = await workspace.readManifest();
      const nextManifest: AgentManifest = { ...packManifest, name: existing.name };
      if (existing.display_name) nextManifest.display_name = existing.display_name;
      else delete nextManifest.display_name;
      await new AgentWorkspace(destination).writeManifest(nextManifest);
      const removed = await removeRetiredFiles(destination, options.previousFiles, packFiles, applied.changed);
      const targetGit = new GitRepository(destination);
      const touched = [...new Set([...applied.changed, path.join(".agent", "manifest.yaml")])];
      await targetGit.addPaths(touched);
      const mergedRevision = await targetGit.commit(`agent: 更新 ${existing.name}`).catch(async () => targetGit.currentRevision());
      published = true;
      if (removed.length) {
        warnings.push(`新版本不再提供这 ${removed.length} 个文件，已从工作区删掉（旧内容在 git 历史里）：${listNames(removed)}。`);
      }
      if (applied.overwritten.length) {
        warnings.push(`新版本覆盖了 ${applied.overwritten.length} 个你本地也改过的文件（旧内容在 git 历史里可找回${applied.backupDir ? `，也备份在 ${applied.backupDir}` : ""}）：${listNames(applied.overwritten)}。`);
      }
      if (applied.skippedMachineLocal.length) {
        warnings.push(`本机的 ${applied.skippedMachineLocal.join("、")} 保持原样（那是这台机器的运行配置，升级不覆盖）。`);
      }
      warnings.push("已合并新版本：本机的会话、记忆与你自己的资产都原地保留。");
      const upgradeNote = await readUpgradeNote(destination);
      return { name: existing.name, revision: mergedRevision, renamed: false, displayName: existing.display_name ?? existing.name, files: packFiles, removed, ...(upgradeNote ? { upgradeNote } : {}), warnings };
    }

    // `const` 而不是 `let`：`string | undefined` 的收窄要能进下面的闭包（`let` 会退回去）。
    const replaced = replace ? path.join(agentsRoot, `.replaced-${target}-${Date.now()}`) : undefined;
    if (replaced) await withLockRetry(async () => rename(destination, replaced));
    try {
      await withLockRetry(async () => rename(temp, destination));
    } catch (error) {
      if (!replaced) throw error;
      try {
        await withLockRetry(async () => rename(replaced, destination));
      } catch (rollback) {
        // 回滚也失败：旧目录已不在原位，而 `list()` 跳过 `.` 开头的目录——吞掉这个错误就等于
        // 「导入失败 + 智能体凭空消失 + 没人知道它在哪」。把位置写进错误里，让人能手动救回。
        throw new Error(
          `导入失败，且回滚也失败：原智能体「${target}」的目录现在在 ${replaced}。请把它改名回 ${destination} 恢复使用。`,
          { cause: rollback },
        );
      }
      throw error;
    }
    published = true;
    if (replaced) {
      // 旧目录不自动删：里面是被覆盖那个 Agent 的会话与记忆，删掉不可逆。但要让人知道它在哪、
      // 列表里为什么看不见（`list()` 跳过 `.` 开头的目录）——否则它就是一个永远占着磁盘、
      // 界面上找不到入口的“幽灵工作区”。
      warnings.push(`被覆盖的旧智能体已挪到 ${path.basename(replaced)}（含它原来的会话与记忆，确认不需要后可手动删除）。`);
    }
    const upgradeNote = await readUpgradeNote(destination);
    return { name: target, revision, renamed, displayName, files: packFiles, ...(replaced ? { replaced } : {}), ...(upgradeNote ? { upgradeNote } : {}), warnings };
  } finally {
    releaseNameLock();
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (!published) await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 导入/导出会在系统临时目录下解包、组包（`agent-import-*`、`agent-unpack-*`、`agent-export-*`）。
 * 正常路径由 `finally` 清掉，但进程被重启/杀掉时清不到——一个大包的残留就是几百 MB（实测一个 Agent 的
 * 包 80MB，四次失败留下 320MB）。这里只在**导入开始时**顺手扫一遍，且只动 24 小时之前的目录：
 * 正在进行的导入/导出一定有新的 mtime，不会被误删。
 */
async function sweepStalePackDirs(): Promise<void> {
  const root = os.tmpdir();
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => PACK_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix)))
      .map(async (name) => {
        const full = path.join(root, name);
        try {
          if ((await stat(full)).mtimeMs >= cutoff) return;
          assertUnderRoot(full, root, "过期导入临时目录");
          await rm(full, { recursive: true, force: true });
        } catch {
          // 别人（另一个进程的导入）正在用、权限不够、已经没了：都不影响本次导入。
        }
      }),
  );
}

const PACK_TEMP_PREFIXES = ["agent-import-", "agent-unpack-", "agent-export-"];

/**
 * 包里装的可能是 zip（新格式），也可能是裸 `git bundle`（旧 `.agentpack`）。按魔数识别，两种都能导。
 *
 * @returns 可以交给 `git clone` 的 bundle 路径。
 */
async function materializeBundle(packFile: string, staging: string): Promise<string> {
  if (!(await isZip(packFile))) return packFile;
  await extractZip(packFile, staging);
  const bundle = path.join(staging, BUNDLE_ENTRY);
  if (!(await pathExists(bundle))) throw new Error(`智能体包里没有 ${BUNDLE_ENTRY}，不是有效的包。`);
  return bundle;
}

/** 包里允许铺回工作区的运行态条目（白名单，见 `restoreRuntimeState`）。 */
const RUNTIME_STATE_ENTRIES = ["sessions", "attachments", "memory"] as const;

/** zip 里这个条目该不该铺回克隆出来的工作区。 */
export function isRuntimeStateEntry(name: string): boolean {
  return (RUNTIME_STATE_ENTRIES as readonly string[]).includes(name);
}

/**
 * 把 zip 里的运行态条目（`sessions/`、`attachments/`、`memory/`）铺回克隆出来的工作区；它们本就被 gitignore。
 *
 * **白名单，不是「除 bundle 外全拷」**：包是外部输入。旧写法把里面的 `.git/hooks/pre-commit` 也铺到
 * 刚克隆的仓库上，而这次导入紧接着自己跑 `git add` + `git commit`（`applyImport`）——钩子一跑，
 * 导入一个包就等于以平台身份执行包作者写的脚本。只认这三样，其余条目丢弃并回报调用方
 * （2026-11-10 路径审计 P0）。
 *
 * @returns 被丢弃的顶层条目名（调用方写进导入警告，不静默吞）。
 */
async function restoreRuntimeState(staging: string, workspace: string): Promise<string[]> {
  const skipped: string[] = [];
  for (const entry of await readdir(staging)) {
    if (entry === BUNDLE_ENTRY) continue;
    if (!isRuntimeStateEntry(entry)) { skipped.push(entry); continue; }
    await cp(path.join(staging, entry), path.join(workspace, entry), { recursive: true, force: true });
  }
  return skipped;
}

/** 导入侧给「导出时正在跑、导入后没人接着跑」的那一轮留下的说明（见 {@link parkInterruptedSessions}）。 */
const PARKED_TURN_ERROR = "This turn never finished on the machine that exported the pack; after import it is marked cancelled, not resumed.";

/**
 * 把包里「导出那一刻还在跑」的会话落回**已结束**状态。
 *
 * 会话快照里的 `executionStatus: "running"` 与 `activeExecutionId` 描述的是**来源机上正在跑的一轮**。
 * 原样搬过来，本机并没有任何进程在跑它，可界面照样按「运行中」画（`/api/events` 的 snapshot 直接读
 * 盘上的 `executionStatus`），表现就是「刚导入，两个会话自己开跑了」。启动恢复
 * （`recoverStaleExecutions`）只在开机时扫一遍，导入发生在开机之后，扫不到它们——2026-11-08 实测：
 * 导入 computer-use-agent 后两个会话一直顶着「运行中」，用户点两次停止才安静下来。
 *
 * `runtimeSessionId` 一并清掉：那是来源机上的运行时句柄，本机永远拿不到（`resumeSession` 只会报
 * "... is not resumable across restarts"，随后那条取消日志会把人引向错误的方向）。
 */
async function parkInterruptedSessions(root: string): Promise<string[]> {
  const dir = path.join(root, "sessions");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const parked: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() || !isSessionFile(entry.name)) continue;
    const file = path.join(dir, entry.name);
    let snapshot: { executionStatus?: string; activeExecutionId?: string; runtimeSessionId?: string; lastError?: string; messages?: { status?: string }[] };
    try {
      snapshot = JSON.parse(await readFile(file, "utf8")) as typeof snapshot;
    } catch {
      continue; // 坏快照留给读取侧按「不是会话」跳过：这里不该顺手改一份看不懂的文件。
    }
    const wasRunning = snapshot.executionStatus === "running";
    if (!wasRunning && snapshot.runtimeSessionId === undefined) continue;
    delete snapshot.runtimeSessionId;
    if (wasRunning) {
      snapshot.executionStatus = "cancelled";
      delete snapshot.activeExecutionId;
      snapshot.lastError = PARKED_TURN_ERROR;
      for (const message of snapshot.messages ?? []) if (message.status === "running" || message.status === "pending") message.status = "cancelled";
      parked.push(entry.name.replace(/\.json$/, ""));
    }
    await writeFileAtomic(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  return parked;
}

/** zip 以 `PK\x03\x04` 开头（空档为 `PK\x05\x06`，分卷为 `PK\x07\x08`）；git bundle 以 `# v2 git` 开头。 */
async function isZip(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    return head[0] === 0x50 && head[1] === 0x4b && [0x03, 0x05, 0x07].includes(head[2]!) && [0x04, 0x06, 0x08].includes(head[3]!);
  } finally {
    await handle.close();
  }
}

/**
 * Decide the final name and whether an existing Agent must be moved aside. Reads only — the actual
 * move happens in the caller once the pack has been validated and committed, so a bad pack can never
 * cost the existing Agent.
 */
async function planDestination(
  agentsRoot: string,
  wanted: string,
  mode: "abort" | "replace" | "rename" | "merge",
): Promise<{ target: string; replace: boolean; merge: boolean }> {
  if (!(await pathExists(path.join(agentsRoot, wanted)))) return { target: wanted, replace: false, merge: false };

  if (mode === "abort") {
    throw new ConflictError(`同名智能体已存在：${wanted}（更新，或自动改名）`, { existing: wanted });
  }
  if (mode === "replace") return { target: wanted, replace: true, merge: false };
  // 更新：同一个 Agent 的新版本——不换目录，新版本合并进已有的那份。
  if (mode === "merge") return { target: wanted, replace: false, merge: true };

  let suffix = 2;
  while (await pathExists(path.join(agentsRoot, `${wanted}-${suffix}`))) suffix += 1;
  return { target: `${wanted}-${suffix}`, replace: false, merge: false };
}

/** Drop a `connection:<id>:…` model whose connection does not exist here. Returns whether it changed. */
async function dropUnresolvableModel(workspace: AgentWorkspace, knownConnectionIds?: Iterable<string>): Promise<boolean> {
  const runtime = await workspace.readRuntimeConfig().catch(() => undefined);
  if (!runtime?.model) return false;
  const ref = parseConnectionModelId(runtime.model);
  if (!ref || new Set(knownConnectionIds ?? []).has(ref.connectionId)) return false;
  await workspace.writeRuntimeConfig({ ...runtime, model: undefined });
  return true;
}

function assertName(name: string): void {
  if (name === "meta-agent") throw new Error("不能把包导入覆盖 meta-agent。");
  // 输入不合法 → 400（见 errors.ts / server/router.ts）：名字含路径分隔符时不能冒成 500。
  if (!platform.fileNamePolicy.isValidName(name)) throw new InvalidInputError(`非法的智能体名称：${name}`);
}

async function pathExists(target: string): Promise<boolean> {
  try { await stat(target); return true; } catch { return false; }
}

/* ────────────────────── 市场包：提交端隔离（设计 29 §3.2） ────────────────────── */

/**
 * 市场包允许携带的顶层文件（R8 的归属正列表）。
 *
 * 授权文件在列，是因为许可义务跟着被分发的东西一起走：元数据页面会改价、会下架，
 * 只有包内那一份能保证买家手里的声明是完整的（产品侧口径，2026-11-06）。
 */
const MARKET_ROOT_FILES = new Set([
  "agent.md",
  "gene.local.md",
  "upgrade.md",
  ".gitignore",
  ".gitattributes",
  ".agent/manifest.yaml",
  // 运行配置只带 `provider`（R1 重写后），模型连接与权限预设属买家本机。
  ".agent/runtime.yaml",
  "LICENSE.md",
  "THIRD-PARTY-NOTICES.md",
]);
/** 市场包允许携带的目录：只有这个 Agent 自己的领域资产。 */
const MARKET_GROUPS = ["skills/", "knowledge/", "workflows/", "scripts/"];
/** 运营记录：默认不带，作者显式勾选才带（`tasks/` 不在其中——勾了也不带）。 */
const MARKET_OPERATIONAL = ["experience/", "evolution/", "evaluation/"];

function isMarketAsset(relative: string, includeOperational: boolean): boolean {
  if (MARKET_ROOT_FILES.has(relative)) return true;
  if (relative.startsWith("LICENSES/")) return true;
  const group = `${relative.split("/")[0]}/`;
  if (MARKET_GROUPS.includes(group)) return true;
  return includeOperational && MARKET_OPERATIONAL.includes(group);
}

interface MarketSelection { kept: string[]; platform: string[]; links: string[]; foreign: string[] }

/**
 * 把「工作区里算资产的文件」收成「市场包允许出门的文件」。
 *
 * 与通用导出的取舍正好相反：通用导出宁可多带（少带会丢用户的资产），市场包宁可少带
 * （多带就是泄露、侵权或者替买家做决定）。
 */
async function marketSelection(root: string, paths: string[], includeOperational: boolean): Promise<MarketSelection> {
  const poolRoot = sharedPoolRoot(root);
  const pool = await poolExists(poolRoot);
  const selection: MarketSelection = { kept: [], platform: [], links: [], foreign: [] };
  for (const relative of paths) {
    if (!isMarketAsset(relative, includeOperational)) { selection.foreign.push(relative); continue; }
    const info = await lstat(path.join(root, relative)).catch(() => undefined);
    if (!info) continue;
    // R7：链接可以指向作者家目录或任意本机路径，落地到买家机器就是一个越界读写入口。
    if (info.isSymbolicLink()) { selection.links.push(relative); continue; }
    // R3：与本机池同名的平台资源不进包——买家已经有一份，而且是随平台更新的那一份。
    if (pool && (await poolHas(poolRoot, relative))) { selection.platform.push(relative); continue; }
    selection.kept.push(relative);
  }
  return selection;
}

/** `skills/<name>/…` 的 `<name>` 在池里也有 → 这是平台能力，不是这个 Agent 自己的。 */
async function poolHas(poolRoot: string, relative: string): Promise<boolean> {
  const [group, name] = relative.split("/");
  if (group !== "skills" && group !== "workflows" && group !== "scripts") return false;
  if (!name) return false;
  return pathExists(path.join(poolRoot, group, name));
}

/**
 * 打包时的脱敏（R1/R6）：改的是暂存区里的副本，源工作区一个字节都不动。
 *
 * 为什么用**白名单重写**而不是按字段删：`readRuntimeConfig` 缺 `provider` 直接抛错，黑名单式删除
 * 很容易把 `provider` 一起删掉；而且历史遗留字段（`apiKey`/`baseUrl`/`endpoints`）本来就该自然消失。
 */
function marketSnapshotRewrite(): SnapshotRewrite {
  const runtimeFile = path.join(".agent", "runtime.yaml");
  const manifestFile = path.join(".agent", "manifest.yaml");
  return (relative, content) => {
    if (relative === runtimeFile) {
      const parsed = parse(content.toString("utf8")) as Record<string, unknown> | null;
      const provider = typeof parsed?.provider === "string" ? parsed.provider.trim() : "";
      // 没有 provider 的 runtime.yaml 本来就不可用（`readRuntimeConfig` 会抛）：原样带走，由导入侧兜底。
      if (!provider) return content;
      return Buffer.from(stringify({ provider }), "utf8");
    }
    if (relative === manifestFile) {
      const parsed = parse(content.toString("utf8")) as AgentManifest | null;
      if (!parsed || typeof parsed !== "object") return content;
      const next: AgentManifest = { ...parsed };
      // 保留「引用了哪个池、哪些组」（这是包的真实语义），去掉作者池的 revision（买家无从校验）。
      if (next.asset_ref) next.asset_ref = { pool: next.asset_ref.pool, groups: next.asset_ref.groups };
      // `source_revision` 会暴露作者私有 Agent 的名字与提交哈希。
      if (next.foundation) next.foundation = { source: next.foundation.source };
      return Buffer.from(stringify(next), "utf8");
    }
    return content;
  };
}

/** 点名清单：最多列 `max` 个，剩下的用总数收尾（警告不是清单文件）。 */
function listNames(items: string[], max = 5): string {
  const head = items.slice(0, max).join("、");
  return items.length > max ? `${head} 等 ${items.length} 项` : head;
}

/* ────────────────────── 市场包：安装端清洗（设计 29 §4.2） ────────────────────── */

/**
 * 装进来的包同样不可信：状态、链接、机器本地配置、与池同名的平台资产都要在**提交前**清掉。
 *
 * 「提交前」不是风格问题：导入的约定是「改写都在落地前提交」，装完再删会让工作区天生是脏的、
 * 而且永远无法被 fork（`forkFromRoot` 复制的是提交里的内容）。
 */
async function cleanMarketStaging(root: string, git: GitRepository, workspace: AgentWorkspace): Promise<{ removed: string[]; changed: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const tracked = new Set(await git.snapshotPaths());
  const stateEntries = [...IGNORED_STATE, ...UNVERSIONED_OUTPUT, ...MACHINE_LOCAL];
  const isState = (relative: string) => stateEntries.some((entry) => isUnder(relative, entry));

  // I1：会话、附件、记忆、产物、机器本地设置绝不留下来——包里带了也不认。
  for (const relative of tracked) if (isState(relative)) removed.push(relative);
  for (const dir of [...IGNORED_STATE, ...UNVERSIONED_OUTPUT]) {
    const full = path.join(root, dir);
    if (!(await pathExists(full))) continue;
    for (const entry of await readdir(full).catch(() => [] as string[])) {
      await rm(path.join(full, entry), { recursive: true, force: true });
    }
  }
  // 记忆被清空后补回种子：否则装来的 Agent 连「这个文件怎么用」都没有（同新工作区）。
  // 不提交：`memory/` 是被 `.gitignore` 的运行时状态，`git.addPaths` 也不会收它（见 `assetViolation`）。
  await workspace.ensureMemorySeed().catch(() => false);

  // I1b：包里的符号链接一律不落地（R7 管新包，存量包还会带）。
  const links = await findSymlinks(root);
  for (const relative of links) {
    await rm(path.join(root, relative), { force: true });
    removed.push(relative);
  }
  if (links.length) warnings.push(`包里有 ${links.length} 个符号链接，已全部丢弃（市场包不携带链接）：${listNames(links)}。`);

  // I3：与买家本机池同名的平台资产不留副本——它们该跟着本机的池走、随平台更新。
  const poolRoot = sharedPoolRoot(root);
  if (await poolExists(poolRoot)) {
    const inheritedNames: string[] = [];
    for (const group of ["skills", "workflows", "scripts"]) {
      for (const name of await readdir(path.join(root, group)).catch(() => [] as string[])) {
        if (!(await pathExists(path.join(poolRoot, group, name)))) continue;
        const relative = `${group}/${name}`;
        inheritedNames.push(relative);
        for (const item of tracked) if (item === relative || item.startsWith(`${relative}/`)) removed.push(item);
        await rm(path.join(root, group, name), { recursive: true, force: true });
      }
    }
    if (inheritedNames.length) {
      warnings.push(`${inheritedNames.length} 项平台资源已改用你本机的共享池版本（不留副本，随平台更新）：${listNames(inheritedNames)}。`);
    }
  }

  // I2：机器本地配置再剥一遍——不信包。
  try {
    const runtime = await workspace.readRuntimeConfig();
    if (runtime && (runtime.model || runtime.permissions)) {
      await workspace.writeRuntimeConfig({ provider: runtime.provider });
      changed.push(path.join(".agent", "runtime.yaml"));
      warnings.push("包里的模型与权限设置已按你的本机默认值重写：模型需要你在「Agent 设置」里重选一次。");
    }
  } catch {
    await rm(path.join(root, ".agent", "runtime.yaml"), { force: true });
    removed.push(path.join(".agent", "runtime.yaml"));
    warnings.push("包里的运行配置不合法，已丢弃；这个 Agent 会用本机默认设置。");
  }
  return { removed: [...new Set(removed)], changed, warnings };
}

/** 递归列出工作区里的符号链接（跳过 `.git`）。 */
async function findSymlinks(root: string, prefix = ""): Promise<string[]> {  const found: string[] = [];
  for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true }).catch(() => [])) {
    if (entry.name === ".git") continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const info = await lstat(path.join(root, relative)).catch(() => undefined);
    if (!info) continue;
    if (info.isSymbolicLink()) found.push(relative);
    else if (info.isDirectory()) found.push(...(await findSymlinks(root, relative)));
  }
  return found;
}

/**
 * 把包里（已清洗过）的内容合并进已有工作区。
 *
 * 规则只有一条：**包的资产覆盖上来，本机的东西不删**。会话、记忆、产物、机器本地设置本来就不在包里，
 * 自然保留；本机自己加的资产包没提，就原地不动。返回实际改动的文件，供调用方提交与点名。
 */
async function overlayWorkspace(
  source: string,
  destination: string,
  options: { backupDir?: string } = {},
): Promise<{ changed: string[]; overwritten: string[]; skippedMachineLocal: string[]; backupDir?: string }> {
  const changed: string[] = [];
  const overwritten: string[] = [];
  const skippedMachineLocal: string[] = [];
  const backupDir = options.backupDir ? path.join(options.backupDir, `previous-${Date.now()}`) : undefined;
  const skipTop = new Set([...IGNORED_STATE, ...UNVERSIONED_OUTPUT].map((entry) => entry.replace(/\/+$/, "")));
  const skipExact = new Set(MACHINE_LOCAL);
  const visit = async (prefix: string): Promise<void> => {
    for (const entry of await readdir(path.join(source, prefix), { withFileTypes: true }).catch(() => [])) {
      if (entry.name === ".git") continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!prefix && skipTop.has(relative)) continue;
      if (skipExact.has(relative)) continue;
      if (entry.isDirectory()) { await visit(relative); continue; }
      const info = await lstat(path.join(source, relative)).catch(() => undefined);
      // 只覆盖普通文件：链接已在导入侧清洗掉，这里再兜一次（不能靠 lstat 的目标写进别人家目录）。
      if (!info || !info.isFile()) continue;
      const from = path.join(source, relative);
      const to = path.join(destination, relative);
      const before = await readFile(to).catch(() => undefined);
      const after = await readFile(from);
      if (before && before.equals(after)) continue;
      if (before) {
        /**
         * `.agent/runtime.yaml` 是**这台机器**的运行配置（模型连接、权限预设）。
         * 包里那份是作者机器上的（导出时已白名单重写成只剩 provider），直接盖会把买家选好的
         * 模型连接冲掉（04#5）。工作区里没有它时才拷（新装）。
         */
        if (relative === ".agent/runtime.yaml") { skippedMachineLocal.push(relative); continue; }
        overwritten.push(relative);
        // 备份被覆盖的本地改动：git 里能找回，但用户不一定知道去那里找（04#9）。
        if (backupDir) {
          const copy = path.join(backupDir, relative);
          await mkdir(path.dirname(copy), { recursive: true });
          await cp(to, copy, { force: true }).catch(() => undefined);
        }
      }
      await mkdir(path.dirname(to), { recursive: true });
      // `cp` + `chmod`：`scripts/*.sh` 的可执行位必须一起过来，否则更新后脚本跑不了。
      await cp(from, to, { force: true });
      await chmod(to, info.mode & 0o777);
      changed.push(relative);
    }
  };
  await visit("");
  return { changed: [...new Set(changed)], overwritten: [...new Set(overwritten)], skippedMachineLocal, ...(backupDir && overwritten.length ? { backupDir } : {}) };
}

/** 包里提供的资产相对路径（不含 `.git`、运行态、机器本地、产物目录）。 */
async function listAssetFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const skipTop = new Set([...IGNORED_STATE, ...UNVERSIONED_OUTPUT].map((entry) => entry.replace(/\/+$/, "")));
  const visit = async (prefix: string): Promise<void> => {
    for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true }).catch(() => [])) {
      if (entry.name === ".git") continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!prefix && skipTop.has(relative)) continue;
      if (isNeverAssetPath(relative)) continue;
      if (entry.isDirectory()) { await visit(relative); continue; }
      const info = await lstat(path.join(root, relative)).catch(() => undefined);
      if (info?.isFile() && !MACHINE_LOCAL.includes(relative)) files.push(relative);
    }
  };
  await visit("");
  return files.sort();
}

/**
 * 删掉「上一版给过、这一版不再给」的文件。
 *
 * 只删上一版**自己写进来的**那些（`previousFiles`），并且不碰这次新写/本机改过的（`keep`）——
 * 用户自己加的文件从来不在清单里，所以不会被误删。返回真正删掉的路径。
 */
async function removeRetiredFiles(root: string, previous: readonly string[] | undefined, packFiles: readonly string[], keep: readonly string[]): Promise<string[]> {
  if (!previous?.length) return [];
  const provided = new Set(packFiles);
  const touched = new Set(keep);
  const removed: string[] = [];
  for (const relative of previous) {
    if (provided.has(relative) || touched.has(relative)) continue;
    if (MACHINE_LOCAL.includes(relative)) continue;
    if (isNeverAssetPath(relative)) continue;
    const target = path.join(root, relative);
    if (!path.resolve(target).startsWith(path.resolve(root) + path.sep)) continue;
    const info = await lstat(target).catch(() => undefined);
    if (!info?.isFile()) continue;
    await rm(target, { force: true }).catch(() => undefined);
    removed.push(relative);
  }
  return removed;
}

/** 包里的 `upgrade.md`：作者写给「从旧版升上来的人」看的话（截断 4000 字，别把界面撑爆）。 */
async function readUpgradeNote(root: string): Promise<string | undefined> {
  const content = await readFile(path.join(root, "upgrade.md"), "utf8").catch(() => undefined);
  const trimmed = content?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 4000 ? `${trimmed.slice(0, 4000)}\n…` : trimmed;
}

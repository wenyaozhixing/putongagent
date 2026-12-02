import { createHash } from "node:crypto";
import { access, cp, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { assertUnderRoot } from "../safe-path.js";

/**
 * 平台共享资产池（`<数据根>/shared-pool/`）：所有 Agent 共用的一份能力资产。
 *
 * **唯一真源是仓库里的 `shared-pool/` 目录**（跟平台代码一起提交、评审、发布，带 `version`）。
 * 平台**只在池缺失时**（首次安装）把它整份拷到数据根；之后新版池怎么落到数据根，由元智能体用
 * {@link upgradeSharedPool} 决定——平台不替它做「要不要覆盖」的判断。
 *
 * **升级是 merge，不是覆盖**：池里可能有用户自己加的能力，那份必须留住（{@link upgradeSharedPool}）。
 * 版本号（`shared-pool.yaml` 的 `version`）只用于显示与「忘了 +1」的提醒，判断一律按内容：
 * 版本号是人手写的，忘一次就永远不落地；内容比对不会。
 *
 * 为什么不在运行时生成（2026-11-03 改，前一版是「启动/建 Agent 时扫描元智能体 + 发布」）：
 *
 * - 生成 = 多一份真源。池的内容要么由目录决定、要么由代码/名单决定，两条都留着就必然漂移：名单里漏一个
 *   新的、删掉的还留在池里；连「扫描 → 排除 → 迁移旧格式 → git 提交」这一整套逻辑，都是为了补救这种
 *   双真源，本身不产生任何能力。
 * - 池本来就要跟平台一起发版：它是**能力**，不是运行数据。让它跟着 release 走，评审、回滚、灰度全部复用
 *   仓库那套（PR + tag），不必再造一个带 git 的运行时目录。
 *
 * 三条边界不变：
 *
 * 1. **只有一份**：`agent.md` / `memory/` 永远是每个 Agent 自己的；基因反过来——`gene.md` 就在池里，
 *    全平台一份（2026-11-03 从「每个 Agent 一份」改过来：真源一份，改公理才不用改 N 个仓库）。
 * 2. **所有 Agent 只读**：本地同名优先（copy-on-write），要改某条就复制到自己工作区改，缓存不写池。
 *    `gene.md` 是唯一例外：它**不 copy-on-write**，本地的 `gene.md` 只是迁移前的遗留副本（见
 *    `session/injection.ts` 的读取顺序），领域差异写 `gene.local.md`。
 * 3. **memory 不共享**：共享记忆等于把一个人的偏好灌给全平台。
 */

/** 池目录名（数据根下、仓库根下同名）。引用写它，路径文案也用它。 */
export const SHARED_POOL_NAME = "shared-pool";

/** 池的标记文件：它存在 = 池已就位（半残的目录不算）。 */
export const SHARED_POOL_MANIFEST = "shared-pool.yaml";

/** 池能收的资产组。`memory` 永远不在内。 */
export const POOL_GROUPS = ["skills", "knowledge", "workflows", "scripts"] as const;
export type PoolGroup = (typeof POOL_GROUPS)[number];

/**
 * 平台基因：池根下的 `gene.md`，**全平台唯一一份**，每轮注入到任何动作之前。
 *
 * 它不是资产组：没有目录、没有 `SKILL.md` 那种标记文件，就是池根的一个文件，跟 `shared-pool.yaml`
 * 平级。放进池而不是每个 Agent 各存一份，是因为基因是**平台公理**：改一条要全平台同一版、同一轮生效，
 * 而不是拷进 N 个仓库各改一遍（实测 15 个 Agent 里 14 份还是旧版副本）。
 *
 * 领域落地层仍然每 Agent 一份，叫 `gene.local.md`，在工作区里（见 `session/injection.ts`）。
 */
export const POOL_GENE_FILE = "gene.md";

/** 平台基因文件路径（按工作区推导池根，所以拿到 agentRoot 就能读，不需要调用方知道数据根） */
export function poolGenePath(agentRoot: string): string {
  return path.join(sharedPoolRoot(agentRoot), POOL_GENE_FILE);
}

/**
 * 池根：**数据根**下的 `shared-pool/`。
 *
 * Agent 工作区是 `<数据根>/agents/<name>`，所以往上两级就是数据根。不用配置项：池只有一份，位置
 * 必须是推导出来的——写进 manifest 的话，包搬到别的机器上就成了悬空绝对路径。
 */
export function sharedPoolRoot(agentRoot: string): string {
  return path.join(path.dirname(path.dirname(path.resolve(agentRoot))), SHARED_POOL_NAME);
}

async function exists(target: string): Promise<boolean> {
  return Boolean(await access(target).then(() => true, () => false));
}

/** 池就位了吗（看标记文件，不看目录在不在：半残的目录等于没有）。 */
export async function poolExists(root: string): Promise<boolean> {
  return exists(path.join(root, SHARED_POOL_MANIFEST));
}

/** 目录下所有带标记文件的资产名（skill 看 `SKILL.md`，workflow 看 `workflow.yaml`）。 */
async function assetNames(dir: string, marker: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (await exists(path.join(dir, entry.name, marker))) out.push(entry.name);
  }
  return out.sort();
}

/** 池里有、但没被任何人引用的能力也在池里——列出池内容（界面与注入共用）。 */
export async function listPool(root: string): Promise<{ skills: string[]; workflows: string[] }> {
  return {
    skills: await assetNames(path.join(root, "skills"), "SKILL.md"),
    workflows: await assetNames(path.join(root, "workflows"), "workflow.yaml"),
  };
}

/** 池内容：相对路径 → 内容 sha256（`.git` / `.DS_Store` 之类与内容无关的跳过）。 */
async function poolFiles(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (ignored(entry.name)) continue;
      const next = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(next);
      else out[next] = createHash("sha256").update(await readFile(path.join(root, next))).digest("hex");
    }
  };
  await walk("");
  return out;
}

/** 池内容的指纹：逐文件按内容算一份 sha256（排序后拼起来，换机器/换顺序都稳定）。 */
export async function poolFingerprint(root: string): Promise<string> {
  const files = await poolFiles(root);
  const hash = createHash("sha256");
  for (const relative of Object.keys(files).sort()) {
    hash.update(relative);
    hash.update("\0");
    hash.update(files[relative]);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** 池当前内容的短标识（写进 `asset_ref.revision`，也显示在 `agents.js pool` 里）。 */
export async function poolRevision(root: string): Promise<string> {
  return (await poolFingerprint(root)).slice(0, 12);
}

/**
 * 注入真正读到的那部分池的指纹：技能名 + 每个 `SKILL.md` 正文、workflow 名、`knowledge/` 与 `scripts/`
 * 在不在。
 *
 * 为什么要它（2026-11-04）：每轮的能力清单与「池里这些已经更新」那段是从池算出来的，但稳定块只在
 * `fingerprintInjectedAssets` 变了才重发。不把池内容算进去，池一改模型最长要等一个稳定周期才知道。
 * 不用 {@link poolFingerprint}（整池逐文件）：那会把 `knowledge/raw/` 里的大文件也算进来，每次建会话
 * 白花一遍 IO，而它们不进注入。
 */
export async function poolInjectionSignature(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const name of await assetNames(path.join(root, "skills"), "SKILL.md")) {
    hash.update(`skill\u0000${name}\u0000`);
    hash.update(await readFile(path.join(root, "skills", name, "SKILL.md")).catch(() => Buffer.from("")));
    hash.update("\u0000");
  }
  for (const id of await assetNames(path.join(root, "workflows"), "workflow.yaml")) hash.update(`workflow\u0000${id}\u0000`);
  for (const group of ["knowledge", "scripts"] as const) {
    hash.update(`${group}\u0000${await exists(path.join(root, group)) ? "1" : "0"}\u0000`);
  }
  return hash.digest("hex");
}

/** 池声明的版本（`shared-pool.yaml` 的 `version: N`）。读不到当 0——老池没有这个字段。 */
export async function readPoolVersion(root: string): Promise<number> {
  const text = await readFile(path.join(root, SHARED_POOL_MANIFEST), "utf8").catch(() => "");
  const matched = /^version:\s*(\d+)\s*$/m.exec(text);
  return matched ? Number(matched[1]) : 0;
}

/**
 * 基线：**最后一次出厂内容**（版本 + 逐文件 sha256），不是磁盘现状。
 *
 * 记磁盘现状是错的：用户改过的文件升一次就会进基线，下一轮被判成「没改过」而被静默覆盖。
 * 记出厂内容，才能每一轮都问出同一个问题：这个文件，现在和出厂不一样吗？
 *
 * 文件放在池目录里（{@link POOL_STATE_FILE}），跟着池一起原子替换——放数据根 `runtime/` 会与池
 * 各写一次而脱钩（崩在两次写之间后，「本地改过」的判定全部失真）。
 */
export interface PoolState {
  version: number;
  files: Record<string, string>;
}

const POOL_STATE_FILE = ".pool-state.json";

/** 数据根下的池目录。 */
function poolDir(dataRoot: string): string {
  return path.join(dataRoot, SHARED_POOL_NAME);
}

/** 读基线。传池目录或数据根都行（老的调用点习惯传数据根）。损坏 = 没有基线，不崩。 */
export async function readPoolState(target: string): Promise<PoolState | null> {
  for (const root of [target, path.join(target, SHARED_POOL_NAME)]) {
    const text = await readFile(path.join(root, POOL_STATE_FILE), "utf8").catch(() => "");
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as Partial<PoolState>;
      return { version: Number(parsed.version ?? 0), files: parsed.files ?? {} };
    } catch {
      return null;
    }
  }
  return null;
}

/** 与内容无关、不该进池也不该进基线的名字：老的池自带一下 `.git`，编辑器的 `.DS_Store`，基线自己。 */
function ignored(name: string): boolean {
  return name === ".git" || name === ".DS_Store" || name === POOL_STATE_FILE;
}

/** 逐文件把 `from` 拷进 `to`（有意不用整目录 `cp`：那会把 `.git`、空壳目录一起搬）。 */
async function copyTree(from: string, to: string): Promise<void> {
  for (const relative of Object.keys(await poolFiles(from)).sort()) {
    const destination = path.join(to, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(from, relative), destination, { force: true });
  }
}

/** 目录空了就删（升级删文件后不留 `skills/gone/` 这种空壳）。 */
async function pruneEmptyDirs(root: string, relative: string): Promise<void> {
  let current = relative;
  while (current && current !== ".") {
    const absolute = path.join(root, current);
    const entries = await readdir(absolute).catch(() => null);
    if (entries === null || entries.length > 0) return;
    assertUnderRoot(absolute, root, "待清理的空目录");
    await rm(absolute, { recursive: true, force: true });
    current = path.dirname(current);
  }
}

/**
 * 原子上架：先把整棵新池写进同级临时目录，再用 rename 换上去。
 *
 * 原地逐文件写会让引用型 Agent 读到「半新半旧」的池；`rm -rf` 再 `cp` 中途崩则留下「有清单、缺文件」的
 * 池——`poolExists` 永远为真、install 永远说 `kept`，没有任何修复入口。
 */
async function swapIn(staging: string, target: string): Promise<void> {
  const trash = `${target}.old-${Date.now()}`;
  const existed = await exists(target);
  if (existed) await rename(target, trash);
  try {
    await rename(staging, target);
  } catch (error) {
    if (existed) await rename(trash, target);
    throw error;
  }
  // 换上去之后删旧池：目标必须是同一个父目录下的兄弟（`…/pool.old-*`），不是根/父目录。
  if (existed) {
    assertUnderRoot(trash, path.dirname(target), "旧池备份");
    await rm(trash, { recursive: true, force: true });
  }
}

/** 基线写进 staging 目录，跟着 {@link swapIn} 一起上架。 */
async function writeState(root: string, state: PoolState): Promise<void> {
  await writeFile(path.join(root, POOL_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/** 升级互斥：两个 `pool upgrade` 并发会交错写、双份备份、互相覆盖基线。 */
async function withUpgradeLock<T>(dataRoot: string, run: () => Promise<T>): Promise<T> {
  const lock = path.join(dataRoot, "runtime", "shared-pool.lock");
  await mkdir(path.dirname(lock), { recursive: true });
  let handle: FileHandle;
  try {
    handle = await open(lock, "wx");
  } catch {
    throw new Error(`另一个共享池升级正在进行（锁文件 ${lock}）。确认没有别的进程在跑后删掉它再试。`);
  }
  try {
    return await run();
  } finally {
    await handle.close().catch(() => {});
    await rm(lock, { force: true });
  }
}

/** 安装包里自带的那份池在哪：`<程序目录>/shared-pool`。 */
export function sharedPoolSource(programRoot: string): string {
  return path.join(programRoot, SHARED_POOL_NAME);
}

export type PoolInstallResult = "seeded" | "kept" | "missing";

/**
 * **安装时**做的事：数据根还没有池就整份拷过去，有就一个字节都不碰。
 *
 * 不比较版本、不覆盖：版本差异是元智能体的事（见 {@link upgradeSharedPool}）。安装脚本/首次启动
 * 只负责「让这台机器有池可用」，判断权留给会用池的那个 Agent。
 */
export async function installSharedPool(
  programRoot: string,
  dataRoot: string,
  log?: (message: string) => void,
): Promise<PoolInstallResult> {
  const source = sharedPoolSource(programRoot);
  if (!(await poolExists(source))) return "missing";
  const target = poolDir(dataRoot);
  if (await poolExists(target)) return "kept";
  const version = await readPoolVersion(source);
  const staging = `${target}.staging-${process.pid}-${Date.now()}`;
  assertUnderRoot(staging, path.dirname(target), "池暂存目录");
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  await copyTree(source, staging);
  // 出厂快照就是基线：装完池里的内容 = 发行包内容，一个改动都没有。
  await writeState(staging, { version, files: releaseFiles(await poolFiles(source)) });
  await swapIn(staging, target);
  log?.(`Seeded the shared pool (v${version}): ${source} → ${target}`);
  return "seeded";
}

/** 升级报告。`kept` 是**冲突**：本机这份与出厂不同（用户改过／自己加的东西），原样保留，等用户决定。 */
export interface PoolUpgradeReport {
  mode: "seeded" | "up-to-date" | "upgraded" | "conflicts-only";
  from: number;
  to: number;
  /** 新版新增的文件（本机原来没有）。 */
  added: string[];
  /** 新版覆盖的文件（本机没改过）。 */
  updated: string[];
  /** 新版删掉的文件（本机没改过）。 */
  deleted: string[];
  /** 冲突：本机这份与出厂不同，**没动**，等用户决定留哪份。 */
  kept: string[];
  /** 旧池的备份目录（这次没动文件就没有）。回滚 = 把它整份盖回去。 */
  backup?: string;
  dryRun?: boolean;
  /** 版本号没变但内容变了（改池的人忘了 +1）。本次照内容升，版本号只是显示用。 */
  versionDrift?: boolean;
  /** 本机池没有基线：分不清「用户自己加的」与「上游更新」，一律保留。 */
  baselineMissing?: boolean;
  /** 池就是安装包那份（源码检出）：没有「本机 vs 安装包」这回事。 */
  samePath?: boolean;
}

/** 备份留最近几份：每次升级整份一份，池不小，无限留着迟早吃掉磁盘。 */
const BACKUP_KEEP = 3;

/** 出厂快照：去掉清单文件（它只装版本号，每次升级都变，拿它比内容只会误判）。 */
function releaseFiles(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [relative, hash] of Object.entries(files)) if (relative !== SHARED_POOL_MANIFEST) out[relative] = hash;
  return out;
}

function sameFiles(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left).sort();
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => left[key] === right[key]);
}

async function pruneBackups(dir: string): Promise<void> {
  const names = (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of names.slice(0, Math.max(0, names.length - BACKUP_KEEP))) {
    await rm(path.join(dir, name), { recursive: true, force: true });
  }
}

/**
 * 把安装包里的新版池升到数据根，由元智能体触发（不是平台启动流程）。
 *
 * **这是 merge，不是覆盖**：池里可能有用户自己加的能力，所以他那份必须留住。
 * 逐文件比较「基线（最后一次出厂内容） / 现在的本机内容 / 新版内容」：
 *
 * - 本机没改过 → 用新版覆盖、新增、删除（常态：池对所有 Agent 只读）；
 * - 本机改过或本机独有 → **原样保留**，列进 `kept`（冲突），由用户决定留哪份；
 * - 没有基线（状态文件丢了）→ 任何与新版不同的文件都按「可能被改过」处理，一律保留，不猜；
 *   确认本机没手改过时用 `preferShipped`（CLI 的 `--theirs`）显式选择以新版为准。
 *
 * 判据是**内容**不是版本号：`version` 是人手写的，会忘（忘 +1 就永远不落地），内容比对不会。
 * 版本号只用于显示与 `versionDrift` 提示。
 */
export async function upgradeSharedPool(
  programRoot: string,
  dataRoot: string,
  options: { dryRun?: boolean; preferShipped?: boolean } = {},
): Promise<PoolUpgradeReport> {
  const source = sharedPoolSource(programRoot);
  const target = poolDir(dataRoot);
  const empty = { added: [] as string[], updated: [] as string[], deleted: [] as string[], kept: [] as string[] };
  if (!(await poolExists(source))) {
    throw new Error(`安装包里没有共享池（${source}）：池应随发行包一起发布。`);
  }
  // 源码检出：dataRoot 就是程序目录，池的「安装包那份」与「本机那份」是同一个目录。
  if (path.resolve(source) === path.resolve(target)) {
    const version = await readPoolVersion(source);
    return { mode: "up-to-date", from: version, to: version, ...empty, samePath: true };
  }

  const incoming = await poolFiles(source);
  const to = await readPoolVersion(source);

  if (!(await poolExists(target))) {
    // 缺池：dry-run 只报告，绝不落盘。
    if (options.dryRun) return { mode: "seeded", from: 0, to, ...empty, dryRun: true };
    const seeded = await installSharedPool(programRoot, dataRoot);
    if (seeded !== "seeded") throw new Error(`共享池安装失败：${source} → ${target}`);
    return { mode: "seeded", from: 0, to, ...empty, added: Object.keys(incoming).sort() };
  }

  return withUpgradeLock(dataRoot, async () => {
    const from = await readPoolVersion(target);
    const current = await poolFiles(target);
    const baseline = releaseFiles((await readPoolState(target))?.files ?? {});

    // 内容没变就什么都不做——版本号写了几都一样。
    if (sameFiles(releaseFiles(incoming), Object.keys(baseline).length ? baseline : releaseFiles(current))) {
      return { mode: "up-to-date", from, to, ...empty, versionDrift: to !== from ? true : undefined };
    }

    const added: string[] = [];
    const updated: string[] = [];
    const deleted: string[] = [];
    const kept: string[] = [];
    const writes: string[] = [];
    const removals: string[] = [];

    for (const relative of [...new Set([...Object.keys(incoming), ...Object.keys(current)])].sort()) {
      // 清单只装版本号，每次升级都变，列进差异清单只是噪音（覆盖照做）。
      if (relative === SHARED_POOL_MANIFEST) continue;
      const next = incoming[relative];
      const now = current[relative];
      // 本机内容已经等于新版 → 无论基线怎么记都不存在冲突可谈。旧基线常把这种算成「本机改过」：
      // 池停在 v33、出厂已 v36，本机手动同步过就等于新版，却被旧基线判成改过（2026-11-20 实测 8 个冲突里 6 个是这种误报）。
      const localChanged = next !== now && (Object.keys(baseline).length
        ? (baseline[relative] ?? null) !== (now ?? null)
        : !options.preferShipped && now !== undefined);
      if (localChanged) {
        kept.push(relative);
        continue;
      }
      if (next === undefined) {
        removals.push(relative);
        deleted.push(relative);
      } else if (next !== now) {
        writes.push(relative);
        (now === undefined ? added : updated).push(relative);
      }
    }

    const report: PoolUpgradeReport = {
      mode: "upgraded",
      from,
      to,
      added,
      updated,
      deleted,
      kept,
      dryRun: options.dryRun || undefined,
      versionDrift: to === from ? true : undefined,
      baselineMissing: Object.keys(baseline).length ? undefined : true,
    };
    // 只有冲突、没有要写的：不备份也不动盘，否则每次 pool upgrade 都白留一份备份。
    if (!writes.length && !removals.length) {
      // 一个冲突也没有：本机内容已经等于新版，只是版本号/基线滞后 → 按「已最新」报，别制造假冲突。
      return { ...report, mode: kept.length ? "conflicts-only" : "up-to-date" };
    }
    if (options.dryRun) return report;

    const backups = path.join(dataRoot, "runtime", "pool-backups");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(backups, `v${from}-${stamp}`);
    await mkdir(backups, { recursive: true });
    // 整份备份（含老池残留的 .git 与基线）：回滚就是把备份整份盖回来。
    await cp(target, backup, { recursive: true, force: true });
    await pruneBackups(backups);

    // 在临时目录里把「现况 + 更新」拼好，再一次 rename 换上——读的人看不到半新半旧。
    const staging = `${target}.staging-${process.pid}-${Date.now()}`;
    assertUnderRoot(staging, path.dirname(target), "池升级暂存目录");
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    await copyTree(target, staging);
    for (const relative of removals) {
      await rm(path.join(staging, relative), { force: true });
      await pruneEmptyDirs(staging, path.dirname(relative));
    }
    for (const relative of writes) {
      const destination = path.join(staging, relative);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(path.join(source, relative), destination, { force: true });
    }
    await cp(path.join(source, SHARED_POOL_MANIFEST), path.join(staging, SHARED_POOL_MANIFEST), { force: true });
    // 基线记「新版的出厂内容」而不是磁盘现状：kept 的那几个下一轮仍然认得出来。
    await writeState(staging, { version: to, files: releaseFiles(incoming) });
    await swapIn(staging, target);
    return { ...report, backup };
  });
}

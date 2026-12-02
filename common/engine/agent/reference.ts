import { access, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentManifest, AssetReference } from "./types.js";
import { poolExists, poolRevision, SHARED_POOL_NAME, sharedPoolRoot } from "./shared-pool.js";
import { AgentWorkspace } from "./workspace.js";
import { assertUnderRoot } from "../safe-path.js";

/**
 * 资产引用（asset reference）：新建的 Agent **不再复制**元资产，只留一份指向平台共享池的引用。
 *
 * 为什么要有它（2026-11-03 实测）：40 个落地的 Agent 里 `SKILL.md` 副本共 1107 份、去重后只有 186
 * 份——同一处修复要改 40 遍，`self-upgrade` 那一整套「把模板副本同步给每个 Agent」就是为了给复制
 * 模型擦屁股。改成引用后，池发布一次，所有引用它的 Agent 下一轮就是新版。
 *
 * **引用的是平台共享池，不是某个 Agent 的目录**（2026-11-03 二次改，见 `shared-pool.ts`）：把「能力
 * 归谁」绑到「元智能体的目录」上，它的 `agent.md` / `gene.md` / `memory/` 就成了需要逐处排除的邻居，
 * 而且它写到一半的半成品会立刻广播给全平台。池有自己一份 git，可评审、可回滚。
 *
 * 三条边界，缺一条这个机制就变成新坑：
 *
 * 1. **只有一层**：引用恒指向池（池里没有引用），所以不存在 A→B→C 的链式解析，也不会出现循环。
 *    继承（fork）仍然**整份复制**——想固化成自己的东西就走继承，复制出来的副本里没有引用。
 *    引用是**隐式的**（2026-11-04 改）：池里有、本地没有的能力，任何 Agent 都直接拿，不要求 manifest
 *    里先挂 `asset_ref`。挂着引用的只在导出打包时多一层「把池资产实打实装进包」的语义。
 * 2. **本地优先**：同名 Skill / Workflow 以本地为准。要改某个共享 Skill，就把它复制到本地改
 *    （copy-on-write），从此这一个由本地负责；不提供「就地改共享池」的通路，否则 A 的领域习惯会顺着
 *    共享池流进 B 的提示词。
 * 3. **memory 不共享**：记忆是「关于这个用户的事实」，共享等于把一个人的用户偏好灌给每个新 Agent。
 *    每轮注入的记忆段只读自己的 `memory/`（见 `session/injection.ts`），与这里的引用无关。
 *
 * 引用写在 `.agent/manifest.yaml` 的 `asset_ref`，随导出/fork 走；读侧（清单、正文、运行、列表）
 * 统一走本文件的解析，不各自去 `path.join(root, "skills")`。
 */

/** 引用覆盖的资产组。`memory` 故意不在内（见文件头第 3 条）。 */
export const REFERENCE_GROUPS = ["skills", "knowledge", "workflows", "scripts"] as const;
export type ReferenceGroup = (typeof REFERENCE_GROUPS)[number];

/** 引用在本地落地的那一条 Skill：既是给人看的说明，也是「我引用了谁」的可读证据。 */
export const REFERENCE_SKILL = "meta-assets";

/** `manifest.asset_ref` 的规整读取：脏值不算引用（宁可按「没有引用」处理，也不去猜一个路径）。 */
export function readReference(manifest: AgentManifest | null | undefined): AssetReference | null {
  const raw = manifest?.asset_ref;
  if (!raw || typeof raw !== "object") return null;
  const pool = typeof raw.pool === "string" ? raw.pool.trim() : "";
  // 池名只认目录名，不允许路径片段：`asset_ref` 是资产、会随包和 fork 走，一个 `../..` 就等于让外来包
  // 决定读哪台机器上的哪个目录。池的实际位置由数据根推导（{@link sharedPoolRoot}），不存进 manifest。
  if (!pool || pool === "." || pool === ".." || /[\\/\u0000]/.test(pool)) return null;
  const groups = Array.isArray(raw.groups)
    ? REFERENCE_GROUPS.filter((group) => raw.groups!.includes(group))
    : [...REFERENCE_GROUPS];
  if (!groups.length) return null;
  return { pool, groups, ...(typeof raw.revision === "string" && raw.revision.trim() ? { revision: raw.revision.trim() } : {}) };
}

/**
 * 生效的引用：显式 `asset_ref` 优先，**缺省就是整组引用平台共享池**。
 *
 * 为什么不再拿 `asset_ref` 当开关（2026-11-04 用户要求）：池是全平台的能力底座，任何一个 Agent 往池里
 * 更新了能力，所有 Agent 下一轮都该看到。以前只有「建引用型 Agent 时写过 asset_ref」的那些能拿到池，
 * 存量复制型 Agent（fork 出来的、池上线前落地的）看不到——于是每家都得自己写脚本盯池、再把结论塞进
 * 记忆（我干过，那是补丁）。隐式引用把「池 → 每个 Agent」这条路无条件接通：池里有的能力本地没有就用
 * 池的，本地有的则**本地优先**（同名即覆盖，本地化定制仍然不需要开关）。
 *
 * 显式 `asset_ref` 还剩两个作用：记录收回引用时的池版本（展示用），以及导出打包时把池资产实打实装进包
 * （{@link inheritedAssetFiles}）。
 */
export function effectiveReference(manifest: AgentManifest | null | undefined): AssetReference {
  return readReference(manifest) ?? { pool: SHARED_POOL_NAME, groups: [...REFERENCE_GROUPS] };
}

/**
 * 引用源的绝对路径（数据根下的 `shared-pool/`），池不存在时返回 null。
 *
 * **不在这里初始化池**：解析发生在每一轮注入和每次读 Skill 上，路径里的写盘副作用会让「读一个 Agent」
 * 变成「改这台机器的数据」。池的创建只发生在新建 Agent 时（`repository.create`）。池不在 = 悬空引用
 * （包搬到别的机器上就是这个状态），此时本地那份照常工作。
 *
 * 池在，就是**每个** Agent 的引用源（{@link effectiveReference}）：池一变，所有 Agent 下一轮都读到。
 */
export async function referenceRoot(agentRoot: string, manifest: AgentManifest | null | undefined): Promise<string | null> {
  const ref = effectiveReference(manifest);
  if (!ref) return null;
  const root = sharedPoolRoot(agentRoot);
  if (path.resolve(root) === path.resolve(agentRoot)) return null;
  return (await poolExists(root)) ? root : null;
}

/** 目录下所有「有 SKILL.md」的子目录名。 */
async function skillNames(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const names = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    try { await access(path.join(dir, entry.name, "SKILL.md")); return entry.name; } catch { return null; }
  }));
  return names.filter((name): name is string => name !== null).sort();
}

/** 目录下所有「有 workflow.yaml」的子目录名。 */
async function workflowIds(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const names = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    try { await access(path.join(dir, entry.name, "workflow.yaml")); return entry.name; } catch { return null; }
  }));
  return names.filter((name): name is string => name !== null).sort();
}

/** 一个 Skill 的落点：在哪、是本地还是继承来的。 */
export interface SkillLocation {
  name: string;
  dir: string;
  inherited: boolean;
}

/**
 * 这个 Agent 能用的全部 Skill：本地优先，未命中的从引用源补齐。
 *
 * 「本地优先」是整套机制的分叉规则：同名 = 本地覆盖，所以给某个 Skill 做本地化定制不需要任何开关，
 * 复制过去就生效。
 */
export async function resolveSkillDirs(agentRoot: string, manifest: AgentManifest | null | undefined): Promise<SkillLocation[]> {
  const localDir = path.join(agentRoot, "skills");
  const local = new Set(await skillNames(localDir));
  const result: SkillLocation[] = [...local].sort().map((name) => ({ name, dir: path.join(localDir, name), inherited: false }));
  const root = await referenceRoot(agentRoot, manifest);
  const groups = effectiveReference(manifest).groups;
  if (!root || !groups.includes("skills")) return result;
  const inheritedDir = path.join(root, "skills");
  for (const name of await skillNames(inheritedDir)) {
    if (local.has(name)) continue;
    result.push({ name, dir: path.join(inheritedDir, name), inherited: true });
  }
  return result.sort((left, right) => left.name.localeCompare(right.name));
}

/** 一个 Skill 的目录（本地优先），没有就是 null。 */
export async function resolveSkillDir(agentRoot: string, manifest: AgentManifest | null | undefined, name: string): Promise<string | null> {
  return (await resolveSkillDirs(agentRoot, manifest)).find((skill) => skill.name === name)?.dir ?? null;
}

/** 一个 Workflow 的目录（本地优先），没有就是 null。 */
export async function resolveWorkflowDir(agentRoot: string, manifest: AgentManifest | null | undefined, id: string): Promise<string | null> {
  const localDir = path.join(agentRoot, "workflows", id);
  try { await access(path.join(localDir, "workflow.yaml")); return localDir; } catch { /* 落在引用源 */ }
  const root = await referenceRoot(agentRoot, manifest);
  if (!root || !effectiveReference(manifest).groups.includes("workflows")) return null;
  const inheritedDir = path.join(root, "workflows", id);
  try { await access(path.join(inheritedDir, "workflow.yaml")); return inheritedDir; } catch { return null; }
}

/** Knowledge 的根目录：本地一份，引用源一份（同一套 `knowledge/` 布局）。 */
export async function resolveKnowledgeRoots(agentRoot: string, manifest: AgentManifest | null | undefined): Promise<Array<{ root: string; inherited: boolean }>> {
  const roots = [{ root: agentRoot, inherited: false }];
  const ref = effectiveReference(manifest);
  if (!ref?.groups.includes("knowledge")) return roots;
  const root = await referenceRoot(agentRoot, manifest);
  if (root) roots.push({ root, inherited: true });
  return roots;
}

/** 注入与界面共用的一份「我引用了什么」。`skills`/`workflows` 只列**没被本地覆盖**的那些。 */
export interface ReferenceView {
  /** 池名（`shared-pool`）。 */
  pool: string;
  sourceRoot: string;
  revision?: string;
  skills: string[];
  workflows: string[];
  knowledge: boolean;
  scripts: boolean;
  /**
   * 没有 `asset_ref`、引用是**缺省生效**的（存量复制型 Agent 走这条）。
   *
   * 两种引用解析行为一样，只有一个区别在文案：显式引用记着收回时的池版本，隐式引用没有版本号。
   *
   * **导出打包对两者一样**：都是把本地没有的那些池资产实打实装进包（见 {@link inheritedAssetFiles}）。
   * 不装的话包在另一台机器上就是个空壳——`pool adopt` 之后本地那份 `self-improve` 已经删了，
   * 包一落地就被导入的自进化门禁拒掉（实测过：隐式引用 Agent 导出自己的包，导不回来）。
   */
  implicit: boolean;
  /**
   * 本地有同名副本、但内容已经和池里那份不同。
   *
   * 本地优先不是「本地有就不用管了」：本地副本会自己往前走，池也会。两边分开后 Agent 默认一直用它那份
   * 旧版，而又看不到池已经变了——「要不要跟」是它自己的决定，但决定的前提是知道有这回事。这里只报告
   * 差异、不改任何文件；跟随走 {@link followSharedPool}。
   */
  outdated: string[];
}

export async function describeReference(agentRoot: string, manifest: AgentManifest | null | undefined): Promise<ReferenceView | null> {
  const explicit = readReference(manifest);
  const ref = effectiveReference(manifest);
  const root = await referenceRoot(agentRoot, manifest);
  if (!root) return null;
  const localSkills = new Set(await skillNames(path.join(agentRoot, "skills")));
  const localWorkflows = new Set(await workflowIds(path.join(agentRoot, "workflows")));
  const skills = ref.groups.includes("skills") ? (await skillNames(path.join(root, "skills"))).filter((name) => !localSkills.has(name)) : [];
  const workflows = ref.groups.includes("workflows") ? (await workflowIds(path.join(root, "workflows"))).filter((id) => !localWorkflows.has(id)) : [];
  // 差异只看 SKILL.md 正文：元资产基本是单文件，读几个小文件的成本远低于整目录 hash，
  // 也不会因为一个临时文件就误报「本地改过」。
  const poolSkills = ref.groups.includes("skills") ? new Set(await skillNames(path.join(root, "skills"))) : new Set<string>();
  const outdated: string[] = [];
  for (const name of localSkills) {
    if (!poolSkills.has(name)) continue;
    const local = await readFile(path.join(agentRoot, "skills", name, "SKILL.md"), "utf8").catch(() => null);
    const shared = await readFile(path.join(root, "skills", name, "SKILL.md"), "utf8").catch(() => null);
    if (local !== null && shared !== null && local !== shared) outdated.push(name);
  }
  /**
   * 「本地有同名副本、但池里那份已经变了」必须对**四组资产**一视同仁。
   *
   * 以前只算 skills：本地优先对 workflow / knowledge / scripts 一样生效，于是 `cp` 过一个
   * `workflow.yaml` 之后，池里那份修了什么它永远读不到，而平台恰恰承诺过「决定的前提是知道有这回事」
   * （2026-11-07 review P2）。这里只**报告**，不改盘；跟随走 {@link followSharedPool}。
   *
   * 成本：workflow 比对 `workflow.yaml` 正文（小文件）；knowledge / scripts 可能很大，
   * 只比「相对路径 + 字节数」——两边同名同大小就算一致。宁可漏报一次改了字数相同的编辑，
   * 也不要为了这个提示每轮把整个知识库读一遍（`describeReference` 每轮注入都会调）。
   */
  if (ref.groups.includes("workflows")) {
    const poolWorkflows = new Set(await workflowIds(path.join(root, "workflows")));
    for (const id of localWorkflows) {
      if (!poolWorkflows.has(id)) continue;
      const local = await readFile(path.join(agentRoot, "workflows", id, "workflow.yaml"), "utf8").catch(() => null);
      const shared = await readFile(path.join(root, "workflows", id, "workflow.yaml"), "utf8").catch(() => null);
      if (local !== null && shared !== null && local !== shared) outdated.push(`workflows/${id}`);
    }
  }
  for (const group of ["knowledge", "scripts"] as const) {
    if (!ref.groups.includes(group)) continue;
    if (!(await has2(agentRoot, group)) || !(await has2(root, group))) continue;
    if ((await treeSizes(path.join(agentRoot, group))) !== (await treeSizes(path.join(root, group)))) outdated.push(group);
  }
  const has = async (rel: string): Promise<boolean> => { try { await access(path.join(root, rel)); return true; } catch { return false; } };
  return {
    pool: ref.pool,
    sourceRoot: root,
    ...(ref.revision ? { revision: ref.revision } : {}),
    skills,
    workflows,
    knowledge: ref.groups.includes("knowledge") && await has("knowledge"),
    scripts: ref.groups.includes("scripts") && await has("scripts"),
    implicit: explicit === null,
    outdated: outdated.sort(),
  };
}

/** 把一个目录树里**本地没有**的文件补进来：已有的文件一律不覆盖（本地优先）。返回补了几份。 */
async function copyMissing(from: string, to: string): Promise<number> {
  const entries = await readdir(from, { withFileTypes: true }).catch(() => []);
  let copied = 0;
  for (const entry of entries) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copied += await copyMissing(source, target);
      continue;
    }
    if (!entry.isFile()) continue;
    try { await access(target); continue; } catch { /* 缺失才补 */ }
    await mkdir(path.dirname(target), { recursive: true });
    await cp(source, target, { force: false });
    copied += 1;
  }
  return copied;
}

/**
 * 把引用**落地成真副本**：继承（fork）与导出（打包）用这一条。
 *
 * 继承的语义是「完全复制，之后各走各的」，所以子 Agent 里不能留着指向父的引用——那就成两层引用了，
 * 而整套机制的边界正是「引用只有一层」。导出同理：包要能在没有元智能体的机器上打开，所以被引用的
 * 资产必须实打实地进包。
 */
export async function materializeReference(agentRoot: string, manifest: AgentManifest | null | undefined): Promise<number> {
  const root = await referenceRoot(agentRoot, manifest);
  // 只对**显式**引用落地：隐式引用是「本地没有就用池的」，不是「把这台机器的所有能力都塞进副本」。
  // 继承（fork）本来就整份复制源目录，导出也只读得到存量的本地文件。
  const ref = readReference(manifest);
  if (!root || !ref) return 0;
  let copied = 0;
  for (const group of ref.groups) {
    if (group === "skills" || group === "workflows") {
      // 按条目整份复制：同名 = 本地已经有这个 Skill/Workflow，整条跳过（不把文件混进别人的目录里）。
      const names = group === "skills" ? await skillNames(path.join(root, group)) : await workflowIds(path.join(root, group));
      const localNames = group === "skills" ? await skillNames(path.join(agentRoot, group)) : await workflowIds(path.join(agentRoot, group));
      for (const name of names) {
        if (localNames.includes(name)) continue;
        await cp(path.join(root, group, name), path.join(agentRoot, group, name), { recursive: true, force: true });
        copied += 1;
      }
      continue;
    }
    copied += await copyMissing(path.join(root, group), path.join(agentRoot, group));
  }
  return copied;
}

/** 导出时要额外装进包的文件：`{ from: 绝对路径, as: 工作区相对路径 }`，只给本地还没有的那些。 */
export async function inheritedAssetFiles(agentRoot: string, manifest: AgentManifest | null | undefined): Promise<Array<{ from: string; as: string }>> {
  const root = await referenceRoot(agentRoot, manifest);
  // 用**生效**的引用（显式优先，缺省整组）：导出只看 `asset_ref` 就漏掉隐式引用 Agent 的池资产，
  // 而这种 Agent 正是 `pool adopt` 之后的主流形态——它们的 `self-improve` 只在池里。
  const ref = effectiveReference(manifest);
  if (!root || !ref) return [];
  const out: Array<{ from: string; as: string }> = [];
  const walk = async (dir: string, relative: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const source = path.join(dir, entry.name);
      const as = `${relative}/${entry.name}`;
      if (entry.isDirectory()) { await walk(source, as); continue; }
      if (!entry.isFile()) continue;
      try { await access(path.join(agentRoot, as)); continue; } catch { /* 本地没有才算引用来的 */ }
      out.push({ from: source, as });
    }
  };
  for (const group of ref.groups) {
    if (group === "skills" || group === "workflows") {
      const names = group === "skills" ? await skillNames(path.join(root, group)) : await workflowIds(path.join(root, group));
      const localNames = group === "skills" ? await skillNames(path.join(agentRoot, group)) : await workflowIds(path.join(agentRoot, group));
      for (const name of names.filter((item) => !localNames.includes(item))) await walk(path.join(root, group, name), `${group}/${name}`);
      continue;
    }
    await walk(path.join(root, group), group);
  }
  return out;
}

/**
 * 引用落在本地的那一条 Skill 的正文。
 *
 * 只写**机制**，不写绝对路径：这份 SKILL.md 是 git 资产，会随 fork / 导出走到另一台机器，写死路径
 * 到那边就是悬空引用。Agent 在数据根的 `agents/` 下、池在同级，所以 `../../<pool>/` 在哪台机器上都
 * 成立；每轮注入的「元资产引用」段还会给出当前机器的绝对路径，两处互相印证。
 */
export function referenceSkillMarkdown(ref: Required<Pick<AssetReference, "pool">> & { groups: readonly ReferenceGroup[] }): string {
  const at = `../../${ref.pool}`;
  const listing = [
    ref.groups.includes("skills") ? `- \`${at}/skills/\` — 元能力（平台功能、自进化、发布、排查等做到位的做法）` : "",
    ref.groups.includes("knowledge") ? `- \`${at}/knowledge/\` — 通用知识（wiki 为结构化条目，raw 为原始资料）` : "",
    ref.groups.includes("workflows") ? `- \`${at}/workflows/\` — 流程（澄清→设计→编码→验证→复核这类固定链路）` : "",
    ref.groups.includes("scripts") ? `- \`${at}/scripts/\` — 平台脚本` : "",
  ].filter(Boolean);
  return `---
name: ${REFERENCE_SKILL}
description: 你的技能、知识、流程来自平台共享池（${ref.pool}）的元资产，本地只留这份引用；要改其中某一项就复制到本地改。
---

# 资产引用：${ref.pool}

你的 \`skills/\` 里只有这一条 Skill，其余能力都在平台共享池（${ref.pool}）里**共用同一份**：

${listing.join("\n")}

## 怎么用

1. **先看目录再读正文**：\`ls ${at}/skills\` 拿到清单，再 \`read ${at}/skills/<name>/SKILL.md\`。
   清单只有名字，别凭名字猜做法。
2. **跑池里的脚本要用池路径**：\`node ${at}/skills/<name>/scripts/<脚本>.mjs\`。
   池技能的正文里可能写成 \`node skills/<name>/scripts/…\`——那是相对**工作区**解析的，池技能没有副本
   在工作区里，照抄必报 \`MODULE_NOT_FOUND\`（2026-11-12 实测）。
3. **知识按需读**：\`${at}/knowledge/\` 下是散文与结构化条目并存，命中主题再读，不要整库通读。
4. **流程从这里起**：\`bash\` 里用工作流 CLI 跑，\`--agent\` 填你自己的名字；定义在
   \`${at}/workflows/<id>/workflow.yaml\`。
5. **记忆是你自己的**：\`memory/\` 不共享，也永远不读别人的。用户说「记住 X」照常写自己的 \`memory/\`。

## 要改共享能力时

先想清楚这是**你的领域习惯**还是**所有人都该改的平台能力**：

- 你的领域习惯 → 复制到本地：\`cp -R ${at}/skills/<name> skills/<name>\`，然后改本地这份。
  本地同名优先，从此这一个由你负责；元智能体那边再更新也**不会**覆盖你的版本。
- 平台能力（所有人都该改）→ 不要就地改池，把问题与证据交回元智能体（池的作者），由它发布进池。

## 什么时候该变成完全独立的副本

继承（fork）会**整份复制**并在副本里去掉这条引用。如果你需要在一台没有元智能体的机器上用（导出成包
带走）、或者要长期偏离共享版本，走继承，而不是在共享资产上打补丁。
`;
}

/** 在新建 Agent 的工作区里写下那条引用 Skill。 */
export async function writeReferenceSkill(agentRoot: string, ref: AssetReference, poolRoot: string): Promise<void> {
  const dir = path.join(agentRoot, "skills", REFERENCE_SKILL);
  await mkdir(dir, { recursive: true });
  // 正文里给的是 `../../<pool>/` 相对路径（见 {@link referenceSkillMarkdown}）；池确认存在才写，
  // 免得建出一个指向不存在目录的引用。
  if (!poolRoot) throw new Error("共享池不存在，无法生成资产引用");
  await writeFile(path.join(dir, "SKILL.md"), referenceSkillMarkdown({ pool: ref.pool, groups: ref.groups }), "utf8");
}

/**
 * 「跟随池」：把本地同名副本换成池里的那一版。
 *
 * 本地优先是刻意的默认，但它不该变成陷阱：Agent 想用池的新版时，必须有一个**显式动作**，而不是靠它
 * 自己 `cp`（那样既没有审计，也容易把本地改过的内容无声覆盖）。调用方负责提交——这是资产变更，必须能
 * 回滚。
 */
export async function followSharedPool(agentRoot: string, manifest: AgentManifest | null | undefined, names: string[]): Promise<string[]> {
  const root = await referenceRoot(agentRoot, manifest);
  if (!root) return [];
  const followed: string[] = [];
  for (const name of names) {
    // `workflows/<id>`：池里的同名 workflow 整目录换成本地那份（本地优先的另一半——本地覆盖之后
    // 要有一个「跟回池里新版」的显式动作，否则 workflow 一旦本地化就永远停在那一版）。
    if (name.startsWith("workflows/")) {
      const id = name.slice("workflows/".length);
      if (!id || id === "." || id === ".." || /[\\/\u0000]/.test(id)) continue;
      const sharedDir = path.join(root, "workflows", id);
      if (!(await readFile(path.join(sharedDir, "workflow.yaml"), "utf8").catch(() => null))) continue;
      const localDir = path.join(agentRoot, "workflows", id);
      assertUnderRoot(localDir, agentRoot, `本地 workflow（${id}）`);
      await rm(localDir, { recursive: true, force: true });
      await mkdir(path.dirname(localDir), { recursive: true });
      await cp(sharedDir, localDir, { recursive: true, force: true });
      followed.push(name);
      continue;
    }
    // 名字来自界面/CLI，绝不拼出 `../` 逃出 `skills/`。
    if (!name || name === "." || name === ".." || /[\\/\u0000]/.test(name)) continue;
    const from = path.join(root, "skills", name);
    if (!(await readFile(path.join(from, "SKILL.md"), "utf8").catch(() => null))) continue;
    const to = path.join(agentRoot, "skills", name);
    assertUnderRoot(to, agentRoot, `本地 skill（${name}）`);
    await rm(to, { recursive: true, force: true });
    await mkdir(path.dirname(to), { recursive: true });
    await cp(from, to, { recursive: true, force: true });
    followed.push(name);
  }
  return followed.sort();
}

/**
 * 一棵树的「相对路径 + 字节数」清单，拼成一个可比较的字符串。
 *
 * 只 `stat` 不读正文：knowledge/ 可能有几 MB，而这段判断每轮注入都要跑一遍。
 */
async function treeSizes(dir: string): Promise<string> {
  const files = await relativeFiles(dir);
  const sizes = await Promise.all(files.map(async (rel) => `${rel}:${(await stat(path.join(dir, rel)).catch(() => ({ size: -1 }))).size}`));
  return sizes.join("\n");
}

async function has2(root: string, rel: string): Promise<boolean> {
  try { await access(path.join(root, rel)); return true; } catch { return false; }
}

/** 目录里所有文件的相对路径（排序后），用于「两棵树是否一模一样」的比对。 */
async function relativeFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === ".git") continue;
    const rel = prefix ? path.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...(await relativeFiles(root, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

/** 两棵树逐文件同字节。用来判断「本地这份就是池里那份」——一样的才能删。 */
async function sameTree(left: string, right: string): Promise<boolean> {
  const a = await relativeFiles(left);
  const b = await relativeFiles(right);
  if (a.length !== b.length || a.join("\n") !== b.join("\n")) return false;
  for (const rel of a) {
    const [x, y] = await Promise.all([readFile(path.join(left, rel)), readFile(path.join(right, rel))]);
    if (!x.equals(y)) return false;
  }
  return true;
}

/** `SKILL.md` frontmatter 里的 `version:`，没有就是空串。 */
async function skillVersion(dir: string): Promise<string> {
  const body = await readFile(path.join(dir, "SKILL.md"), "utf8").catch(() => "");
  return /^version:\s*(\S+)\s*$/m.exec(body)?.[1] ?? "";
}

/**
 * 数字段比较（`2.1.3` > `2.1.2`）。拿不准就返回 0：宁可把本地那份留着，也不猜「池更新」然后删掉别人的改动。
 */
function compareVersion(left: string, right: string): number {
  const parse = (value: string): number[] | null => {
    const parts = value.split(".");
    if (!parts.length || parts.some((part) => !/^\d+$/.test(part))) return null;
    return parts.map(Number);
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return 0;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 一组资产在「收回引用」时发生了什么。 */
export interface AdoptReport {
  /** 已删除、改为从池继承的条目。 */
  removed: Record<ReferenceGroup, string[]>;
  /** 保留在本地（与池不同，或池里没有）的条目：它们是本地覆盖。 */
  kept: Record<ReferenceGroup, string[]>;
  /**
   * `kept` 里那些「池里也有、但两边不同」的 Skill：可能是本地改过，也可能是本地是旧版。
   * **不自动处理**：想用池里的新版就显式跑 `pool follow`（覆盖前会看见名字）。
   */
  diverged: string[];
  /** `diverged` 里池的版本号不低于本地的那些：更像是「本地停在旧版」。 */
  stale: string[];
  /** 写的引用（dry run 时只是将要写的内容）。 */
  reference: AssetReference;
}

/**
 * 把现有的**复制型** Agent 收回成引用型：本地与池一致的副本删掉、改从池继承，剩下的留在本地做覆盖。
 *
 * 为什么需要它（2026-11-03）：池上线前落地的 Agent 每个都躺在 20~40 份副本里，同一处修复要改 35 遍；
 * 而「本地优先」意味着**不删副本就永远用不到池里的更新**——留着旧副本等于改造对新 Agent 生效、对老
 * Agent 无效。
 *
 * 判据只有一条，因为它是唯一**不丢任何人的改动**的一条：与池逐文件同字节 → 删（删了不丢信息，读的
 * 时候从池拿）。
 *
 * 不一样的**一律留在本地**，并归为 `diverged`：里面混着两种东西——「本地是旧版」与「本地真改过」，
 * 光看文件分不出来（实测同一个版本号两边内容也能不同）。所以不猜：想用池里的新版就走
 * `pool follow <agent> <name>`，那是显式覆盖，覆盖之前名字先写在屏上。
 *
 * `scripts` 按文件粒度处理（脚本目录常常是「池里有几个 + 自己加了几个」的混合体）。
 */
export async function adoptSharedPool(
  agentRoot: string,
  manifest: AgentManifest | null | undefined,
  options: { dryRun?: boolean } = {},
): Promise<AdoptReport> {
  const root = sharedPoolRoot(agentRoot);
  if (!(await poolExists(root))) throw new Error(`共享池缺失（${root}）：安装包应自带 shared-pool/，重装，或从平台仓库拷一份到该目录`);
  const existing = readReference(manifest);
  const reference: AssetReference = {
    pool: existing?.pool ?? SHARED_POOL_NAME,
    groups: [...REFERENCE_GROUPS],
  };
  const removed: Record<ReferenceGroup, string[]> = { skills: [], knowledge: [], workflows: [], scripts: [] };
  const kept: Record<ReferenceGroup, string[]> = { skills: [], knowledge: [], workflows: [], scripts: [] };
  const diverged: string[] = [];
  const stale: string[] = [];

  // skills / workflows：以「一个目录 = 一份资产」为单位，整份删。
  for (const group of ["skills", "workflows"] as const) {
    const marker = group === "skills" ? "SKILL.md" : "workflow.yaml";
    const localDir = path.join(agentRoot, group);
    const poolDir = path.join(root, group);
    for (const entry of await readdir(localDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      // 引用本身那条（`meta-assets`）不是资产，重写时覆盖。
      if (group === "skills" && name === REFERENCE_SKILL) continue;
      const local = path.join(localDir, name);
      const shared = path.join(poolDir, name);
      if (!(await access(path.join(shared, marker)).then(() => true, () => false))) continue;
      if (!(await sameTree(local, shared))) {
        kept[group].push(name);
        if (group === "skills") {
          diverged.push(name);
          // 池的版本号不比本地低 → 更像「本地停在旧版」（同版本号也可能两边不同，所以用 >=）。
          const [mine, theirs] = await Promise.all([skillVersion(local), skillVersion(shared)]);
          if (mine && theirs && compareVersion(theirs, mine) >= 0) stale.push(name);
        }
        continue;
      }
      removed[group].push(name);
      if (!options.dryRun) await rm(local, { recursive: true, force: true });
    }
  }

  // knowledge / scripts：以「一个文件 = 一份资产」为单位，逐个文件删（混合体不能被整目录带走）。
  for (const group of ["knowledge", "scripts"] as const) {
    const localRoot = path.join(agentRoot, group);
    const poolRoot = path.join(root, group);
    for (const rel of await relativeFiles(localRoot)) {
      const shared = path.join(poolRoot, rel);
      const same = await readFile(shared).then((body) => readFile(path.join(localRoot, rel)).then((mine) => mine.equals(body)), () => false);
      if (!same) {
        kept[group].push(rel);
        continue;
      }
      removed[group].push(rel);
      if (!options.dryRun) await rm(path.join(localRoot, rel), { force: true });
    }
    if (!options.dryRun) await pruneEmptyDirs(localRoot);
  }

  for (const group of REFERENCE_GROUPS) {
    removed[group].sort();
    kept[group].sort();
  }
  const revision = await poolRevision(root);
  if (revision) reference.revision = revision;
  if (!options.dryRun) {
    await writeReferenceSkill(agentRoot, reference, root);
    // 引用要写进 manifest：只删文件不写引用 = 那些能力凭空消失（不再是「继承」，而是「没有」）。
    // 其余字段原样保留——这里只补一条 `asset_ref`，不动身份、foundation、runtime。
    const workspace = new AgentWorkspace(agentRoot);
    const current = manifest ?? (await workspace.readManifest());
    await workspace.writeManifest({ ...current, asset_ref: reference });
  }
  return { removed, kept, diverged: diverged.sort(), stale: stale.sort(), reference };
}

/** 删完文件后清掉空目录（`knowledge/wiki/` 全被继承时不该留个空壳）。 */
async function pruneEmptyDirs(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    await pruneEmptyDirs(dir);
    if (!(await readdir(dir).catch(() => ["x"])).length) {
      assertUnderRoot(dir, root, "待清理的空目录");
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** 一个被引用 Skill 的正文（清单里列出、但本地没有的那些）。 */
export async function readInheritedSkill(agentRoot: string, manifest: AgentManifest | null | undefined, name: string): Promise<string | null> {
  const dir = await resolveSkillDir(agentRoot, manifest, name);
  if (!dir) return null;
  return readFile(path.join(dir, "SKILL.md"), "utf8").catch(() => null);
}

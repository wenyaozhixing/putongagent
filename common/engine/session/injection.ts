import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { platform, type PlatformId } from "../../../platforms/index.js";
import { localParts } from "../time/display.js";
import { MEMORY_HOT_BUDGET, MEMORY_HOT_FILE, MEMORY_INDEX_BUDGET, MEMORY_INDEX_FILE } from "../agent/memory.js";
import { AgentWorkspace } from "../agent/workspace.js";
import { describeReference } from "../agent/reference.js";
import { readSkillFrontmatter } from "./skill-frontmatter.js";
import { poolExists, poolGenePath, sharedPoolRoot } from "../agent/shared-pool.js";
import { manifestDescription, manifestDisplayName } from "../agent/names.js";
import { listPanels, type PanelSummary } from "../agent/panels.js";
import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from "../settings/spec.js";

/**
 * Every-turn injection.
 *
 * Three sources, each with a single owner:
 *   - the Agent's own `agent.md`, whose marked sections carry its BEHAVIOUR (the self-evolution
 *     directive, and whatever else it wants restated every turn);
 *   - the `skills/` directory, whose contents are a FACT the platform can simply report;
 *   - the Agent's `memory/`, whose L1 (`MEMORY.md`) and L2 index (`INDEX.md`) are what the Agent
 *     chose to remember. The L2 bodies (`memory/entries/`) are NOT read here — they stay on disk
 *     and are read on demand once the index points at them.
 *
 * The platform never authors any of them. It extracts what the Agent marked, lists what is on
 * disk, and reads back what the Agent chose to keep, then prefixes it to the turn's prompt.
 * Reading fresh each turn means an Evolution commit or a memory edit is live on the very next turn;
 * the memory + capability blocks are only re-sent when their content changed (see
 * {@link TurnPrefixOptions}) so a long session does not accumulate N copies of the same rules.
 *
 * This is a PROMPT-level prefix, not the Runtime's native system prompt — `agent.md` keeps that
 * role in full. Nothing here is written back to `session.messages`, so the stored transcript
 * stays the user's own words.
 */

/**
 * 基因文件名。**全平台一份，在共享池里**：`<数据根>/shared-pool/gene.md`（{@link platformGenePath}）。
 *
 * 2026-11-03 从「每个 Agent 工作区一份」改成平台级：基因是公理，本来就该是平台唯一真源。留在每个工作区
 * 里的时候，改一条公理要改 N 个仓库、发 N 次评审，而且会漂移（当时 15 个 Agent 里 14 份还是旧版副本）。
 *
 * 每个 Agent 仍有一层自己的话要说，那是 `gene.local.md`（{@link GENE_LOCAL_FILE}）：只写本领域怎么落地，
 * 不复述、不放宽、不新增跨领域公理。核心与本地层分离后，二者的归属才说得清：核心随平台发版，本地层随
 * Agent 自走。
 */
export const GENE_FILE = "gene.md";

/** 平台基因的绝对路径：池根下的 `gene.md`（池根按工作区推导，见 `agent/shared-pool.ts`）。 */
export function platformGenePath(agentRoot: string): string {
  return poolGenePath(agentRoot);
}
/**
 * Optional per-Agent layer, injected right after the core.
 *
 * It has exactly one job: say how the shared axioms LAND in this Agent's own domain. It may not
 * restate the core and it may not carve out exceptions — the header below the core says so every
 * turn, and core-first ordering is what makes "the core wins" true in practice rather than in prose.
 *
 * The platform never authors it and `self-upgrade` never touches it (absent from UPGRADE_ROOTS),
 * so it is 后天 by construction: an Agent that has not written one simply pays nothing for it.
 */
export const GENE_LOCAL_FILE = "gene.local.md";
/**
 * Budgets, counted on what actually SHIPS (the injected body, markers stripped) — never on file
 * bytes: a `gene.md` may carry notes around its marked region and those never reach the model.
 */
export const GENE_BUDGET = 700;
export const GENE_LOCAL_BUDGET = 300;
/** Matches one `<!-- gene:start --> … <!-- gene:end -->` region; a file may mark several. */
const GENE_SECTION = /<!--\s*gene:start\s*-->([\s\S]*?)<!--\s*gene:end\s*-->/g;

/**
 * The gene injected into this turn, or null when there is none.
 *
 * 读取顺序（先命中先用，**不合并**）：
 *
 * 1. 平台基因 `<数据根>/shared-pool/gene.md` —— 唯一真源。只有池就位（`shared-pool.yaml` 在）时才认，
 *    半残的目录、临时工作区里的同名文件都不算；
 * 2. 工作区根的 `gene.md` —— **迁移前的遗留副本**，只为「池里还没有 gene.md」的老安装留的兜底：
 *    升级平台后它们的公理不能一夜之间消失。池里有了平台基因，旧副本就自动失效（这正是我们要的：
 *    不然「同一个 Agent 读到两份公理」比没有更坏）；
 * 3. `agent.md` 里的 `<!-- gene:start/end -->` —— 更早的格式，只认前两者都没有的工作区。
 *
 * 三个来源都支持 `<!-- gene:start/end -->` 标记：文件可以带注释、维护记录，只有标记区进上下文。
 */
export async function readGeneSections(agentRoot: string): Promise<string | null> {
  const poolRoot = sharedPoolRoot(agentRoot);
  if (await poolExists(poolRoot)) {
    const platform = await readGeneFile(platformGenePath(agentRoot));
    if (platform) return platform;
  }
  const own = await readGeneFile(path.join(agentRoot, GENE_FILE));
  if (own) return own;
  let content: string;
  try { content = await readFile(path.join(agentRoot, "agent.md"), "utf8"); }
  catch { return null; }
  const parts = [...content.matchAll(GENE_SECTION)].map((match) => match[1]?.trim()).filter((part): part is string => !!part);
  return parts.length ? parts.join("\n\n") : null;
}

/** The optional local layer, or null when the Agent has none (the common case). */
export async function readGeneLocal(agentRoot: string): Promise<string | null> {
  return readGeneFile(path.join(agentRoot, GENE_LOCAL_FILE));
}

/** One gene file's injected body: its marked regions when it has any, the whole file otherwise. */
async function readGeneFile(file: string): Promise<string | null> {
  const own = (await readFile(file, "utf8").catch(() => null))?.trim();
  if (!own) return null;
  const marked = [...own.matchAll(GENE_SECTION)].map((match) => match[1]?.trim()).filter((part): part is string => !!part);
  return marked.length ? marked.join("\n\n") : own;
}

/**
 * What the local layer is allowed to be, restated every turn it ships.
 *
 * The admission rule cannot be enforced by a length check, so it ships next to the content itself:
 * a domain may specialise the axioms, never exempt itself from them.
 */
const GENE_LOCAL_RULES = "只写本领域的公理：把上面的公理具体化到本领域，不写数字、阈值、工具名、命令或步骤。不得复述核心、不得声明核心不适用、不得新增跨领域公理；比核心更严可以，更松不行。与核心冲突时一律以核心为准。";

/** `（本地层 320/300 字符…）` when over budget, empty otherwise. Never truncates: dropping a rule silently is worse. */
function budgetNote(label: string, body: string, budget: number): string {
  const used = [...body].length;
  return used <= budget ? "" : `（${label} ${used}/${budget} 字符，超出 ${used - budget}，请压缩或删掉最不重要的一条）`;
}

/**
 * The `[Self-Evolution Gene]` block: the shared core, then — only when one exists — the local layer.
 *
 * Order is the contract: core first, local second, and the local header says the core wins on any
 * conflict. Absent local file, this returns byte-for-byte what it returned before the layer existed.
 */
export function geneBlock(core: string, local: string | null): string {
  const parts = ["[Self-Evolution Gene]", core, budgetNote("核心", core, GENE_BUDGET)];
  if (local) {
    parts.push(
      `### 本地层 \`${GENE_LOCAL_FILE}\`（本 agent 自加）`,
      GENE_LOCAL_RULES,
      local,
      budgetNote("本地层", local, GENE_LOCAL_BUDGET),
    );
  }
  return parts.filter(Boolean).join("\n\n");
}

/**
 * One-line brief of a Skill description for the every-turn list.
 *
 * 清单是**发现索引**，不是说明书：写得越长，每轮都重新付一次，而它真正要干的只有一件事——让 Agent
 * 认出「这条技能可能归我用」。所以砍的是后半段（URL、版本、①②③ 步骤），保住触发词。
 *
 * 触发词是「当用户说「让 X 做 Y」」「Trigger: /ponytail-review」这类句子，往往**不在**开头几个字里，
 * 而是跟在「这条技能干什么」之后。按固定长度截断正好把它切掉：36 个 Skill 实测 31 个的清单行以
 * 悬空的「、，：—」结尾，`dispatch-agent` / `schedule-ops` / `platform-windows-release` 这些整段
 * 触发场景消失（2026-10-27 review）。切掉触发词比多带几十个字符贵得多——认不出的技能等于不存在，
 * 模型还得整篇读一遍 SKILL.md 才能确定，那才是真正的浪费。
 */
/** 无触发词时的上限：清单只是索引，一行 60 字符足够认出「归不归我用」。 */
const BRIEF_MAX = 60;
/** 带触发词时放宽到这里，够装完一整句「当用户说「…」「…」」而不切到一半。 */
const BRIEF_TRIGGER_MAX = 150;
/** 太早切会把句子切成半个词，所以任何切点都不许落在前 30 个字符里。 */
const BRIEF_MIN = 30;
/** 句末：切在这里最干净，标点可以留着。 */
const BRIEF_SENTENCE = "。！？";
/** 从句边界：切在这里必须丢掉尾巴上的标点，否则清单里就是「…先看已知根目录，」。 */
const BRIEF_CLAUSE = "；;：:，,、—";
/** 触发词的样子：这几处决定模型能不能把技能和任务对上。 */
const BRIEF_TRIGGER = /当用户|Trigger[:：]|whenever the user says|use when the user/i;
function brief(text: string): string {
  // `Use when …` 是跨平台约定的前缀，占 9 个字符却不带任何信息。
  const flat = text.replace(/^use when\s+/i, "").replace(/\s+/g, " ").trim();
  const limit = briefLimit(flat);
  if (flat.length <= limit) return flat;
  const body = flat.slice(0, limit);
  for (let i = body.length - 1; i >= BRIEF_MIN; i--) if (BRIEF_SENTENCE.includes(body[i])) return flat.slice(0, i + 1);
  // 切在从句边界上要补一个省略号：否则「…形成 Evolution Plan」读起来像说完了，其实后面还有话。
  for (let i = body.length - 1; i >= BRIEF_MIN; i--) if (BRIEF_CLAUSE.includes(body[i])) return `${flat.slice(0, i)}…`;
  // 没有边界可用就硬切，但不能把一个英文单词（`inconclusiv…`）切成半个。
  const spaced = /[A-Za-z0-9]/.test(body.at(-1) ?? "") ? body.slice(0, Math.max(body.lastIndexOf(" "), BRIEF_MIN)) : body;
  return `${spaced.replace(/[\s/、，,;；:：\-—]+$/, "")}…`;
}
/** 这一行最多能有多长：触发词在近处时放宽到它之后，否则就是固定上限。 */
function briefLimit(flat: string): number {
  const at = BRIEF_TRIGGER.exec(flat)?.index ?? -1;
  if (at < 0 || at >= BRIEF_TRIGGER_MAX) return BRIEF_MAX;
  // 从触发词往后找句末：触发句常是「当用户说「A」「B」、或…时用。」，切在句末才完整。
  for (let i = at; i < flat.length; i++) if (BRIEF_SENTENCE.includes(flat[i])) return Math.min(i + 1, BRIEF_TRIGGER_MAX);
  return BRIEF_TRIGGER_MAX;
}

/**
 * `## 元资产引用`：共用平台共享池说的能力清单。
 *
 * **两种 Agent 都走这一条**（2026-11-04 改）：写了 `asset_ref` 的引用型，与根本没写过、池缺省就是它的
 * 底座的那些复制型（fork 出来的、池上线前落地的）。池里新增/更新的能力对所有人体同一轮生效，不靠谁
 * 先跑一次迁移命令、也不靠 Agent 自己写脚本盯池。
 *
 * 为什么每条只带一段短摘要（默认 60 字符，含触发词时放宽到 150）：清单是**发现索引**，而池里多数名字
 * 不自解释——`peer-collab`、`backup-ops` 只看名字看不出干什么，模型还得先读一遍 SKILL.md 才知道该不该用
 * （等于白注入）。但整段 description 全带也不划算（30 条 ≈ 3600 字符），所以截到「认得出归我用」为止。
 * 截断策略与本地清单**同一套**（`brief()`）：先前池路径单独用 20 字硬切，把 9/9 条触发句全切掉了
 * （2026-11-06 review）——同一条评审结论不该只落到一半清单上。
 *
 * 路径直接写绝对路径，不写 `../meta-agent/`：模型拿到真实路径才能一读就中；相对路径要靠它自己拼，
 * 而它的 cwd 不一定就是工作区根。
 */
async function referenceSection(agentRoot: string): Promise<string | null> {
  const manifest = await new AgentWorkspace(agentRoot).readManifest().catch(() => null);
  const view = await describeReference(agentRoot, manifest);
  if (!view) return null;
  const skills = view.skills;
  const lines: string[] = [
    view.implicit
      ? `## 平台共享池（\`${view.pool}\`）：本地没有的能力直接从这里取，池一变下一轮就是新版`
      : `## 元资产引用（共用平台共享池 \`${view.pool}\` 的那一份，没有复制成本地）`,
    "",
    `- 位置：\`${view.sourceRoot}\`（池发布后你下一轮看到的就是新版${view.revision ? `；这里记的是收回引用时的 \`${view.revision.slice(0, 7)}\`` : ""}）。`,
    // 池资产的 SKILL.md 里常写 `node skills/<name>/scripts/x.mjs`：那是**相对工作区**解析的，
    // 而池技能没有副本在工作区里，跑一次必然 MODULE_NOT_FOUND（2026-11-12 实测 peer-collab / code-index）。
    // 一次失败 + 一次改正 = 两次往返，所以这条规则直接写在路径旁边，不让模型自己试。
    `- 跑池资产自带的脚本一律用**池根绝对路径**：\`node ${path.join(view.sourceRoot, "skills")}/<name>/scripts/<脚本>.mjs\`；\`node skills/<name>/scripts/…\` 是相对工作区解析的，池技能里没有那份，必失败。`,
  ];
  if (view.outdated.length) {
    lines.push(`- 池里这些已经更新，你本地那份仍是旧版：${view.outdated.map((name) => `\`${name}\``).join("、")}。要继续用本地版就不用管；要跟随时把它从本地删掉（池那份自动补上），或跑 \`agents.js pool follow <agent> <name…>\`（只挑这几条时用）。`);
  }
  if (skills.length) {
    const entries = await Promise.all(skills.map(async (name) => {
      const { description } = await readSkillFrontmatter(path.join(view.sourceRoot, "skills", name, "SKILL.md"));
      return description ? `\`${name}\`（${brief(description)}）` : `\`${name}\``;
    }));
    lines.push(`- skills（${entries.length}）：${entries.join("、")}；说明读 \`${path.join(view.sourceRoot, "skills")}/<name>/SKILL.md\`（仅池技能）`);
  }
  if (view.knowledge) {
    // 引用型 Agent 的 `sourceRoot` 是共享池，只报池路径会让 Agent 以为知识只有那一份——
    // 而它自己工作区里的 `knowledge/` 才是本地优先、平台写入/技能入库都写在那里（11-knowledge P2）。
    const local = path.join(agentRoot, "knowledge");
    const shared = path.join(view.sourceRoot, "knowledge");
    const both = path.resolve(local) === path.resolve(shared);
    lines.push(both
      ? `- knowledge：\`${local}/\`（wiki 是结构化条目，raw 是原始资料，命中主题再读）`
      : `- knowledge：\`${local}/\`（**你自己的，同名条目优先**，技能入库与平台写入都落这里）与 \`${shared}/\`（共享池，只读参考；wiki 是结构化条目，raw 是原始资料，命中主题再读）`);
  }
  if (view.workflows.length) lines.push(`- workflows（${view.workflows.length}）：${view.workflows.map((id) => `\`${id}\``).join("、")}；定义在 \`${path.join(view.sourceRoot, "workflows")}/<id>/workflow.yaml\``);
  if (view.scripts) lines.push(`- scripts：\`${path.join(view.sourceRoot, "scripts")}/\``);
  lines.push("- 本地优先：`skills/`、`workflows/`、`knowledge/` 里放同名条目即覆盖共享池那份（要改某个共享能力就复制到本地改，别就地改共享目录，否则全平台跟着变）；`memory/` 不共享，只写自己的。");
  return lines.join("\n");
}

/**
 * `## 你的面板`：这个 Agent 自己做过的面板（设计 32）。
 *
 * 为什么进**每轮注入**而不是只写进 Skill：Skill 只在该 Agent 主动去读时才有用，而「这一轮要不要开面板、
 * 开哪一个」是每轮都要判断的事。Agent 手写了一个面板、过两轮自己忘了它叫什么——那是这个功能最容易
 * 死掉的地方（面板写好了没人用）。所以面板清单当作**事实**报出来，与 `skills/` 目录同一分工
 * （见本文件开头「`skills/` 目录的内容是平台能直接报的事实」）。
 *
 * **没有面板就返回 `null`**，一行都不注入：绝大多数 Agent 没有面板，不能让它们为这个功能付上下文钱。
 *
 * `description` 过 `brief()` 截断，与能力清单同一策略——同一条评审结论不该只落到一半清单上。
 */
export async function panelSection(agentRoot: string): Promise<string | null> {
  const { panels } = await listPanels(agentRoot).catch(() => ({ panels: [] as PanelSummary[] }));
  // 坏掉的面板也列：Agent 更需要知道「你有个面板打不开」——那正是它该去修的东西。
  const usable = panels.slice(0, PANEL_INJECT_LIMIT);
  if (!usable.length) return null;
  const lines = usable.map((panel) => {
    const label = panel.title && panel.title !== panel.id ? `${panel.title}` : panel.id;
    const detail = panel.broken ? `（打不开：${panel.broken}）` : panel.description ? `：${brief(panel.description)}` : "";
    return `- \`${panel.id}\` — ${label}${detail}`;
  });
  const more = panels.length > usable.length ? `\n（另有 ${panels.length - usable.length} 个，太多了没列）` : "";
  return [
    "## 你的面板（给人看的第二块屏）",
    "",
    lines.join("\n") + more,
    "",
    "判据：人需要「看」而不是「读」——清单/表格/对比/进度/图形/可点选的东西——就做面板；一句话结论、一段解释留在回答里。",
    "读 `skills/panel-authoring/SKILL.md` 学怎么写与怎么改；面板在右侧抽屉里渲染，你改文件它就跟着变，它不与对话交互。",
  ].join("\n");
}

/** 注入清单里最多列几个面板（其余只报个数）：清单是发现索引，不是目录树。 */
const PANEL_INJECT_LIMIT = 12;

/**
 * 面板清单的指纹：清单变了，稳定块才该重发。
 *
 * 为什么需要它：稳定块（记忆 + 能力 + 面板）只在指纹变化时重发，而面板是 Agent 在**回合中间**新建的
 * ——不重算指纹的话，它写完面板的那一轮自己知道，但下一轮注入里仍然没有这个面板，要等最多
 * `STABLE_AGE_LIMIT` 轮才出现。而这正是「写了但想不起来用」的死法。
 *
 * 只算清单（id/title/description/entry/mtime），不算面板内的文件正文：改 `index.html` 一个字不需要
 * 重发清单，那属于抽屉自己的刷新（设计 32 §6）。
 */
export function panelSignature(panels: PanelSummary[]): string {
  return createHash("sha256")
    .update(panels.map((panel) => [panel.id, panel.title, panel.description, panel.entry, panel.updatedAt, panel.broken ?? ""].join("\u0000")).join("\n"))
    .digest("hex");
}

/** One line per Skill found under `skills/`, with its frontmatter description when it has one. */
export async function buildCapabilityList(agentRoot: string): Promise<string | null> {
  const dir = path.join(agentRoot, "skills");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const lines: string[] = [];
  for (const name of entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
    const { present, description } = await readSkillFrontmatter(path.join(dir, name, "SKILL.md"));
    if (!present) continue; // a directory without SKILL.md is not a Skill
    lines.push(description ? `- \`${name}\` — ${brief(description)}` : `- \`${name}\``);
  }
  const reference = await referenceSection(agentRoot);
  const panels = await panelSection(agentRoot);
  if (!lines.length && !reference && !panels) return null;
  const parts = ["## 当前可用能力（运行时自动生成）"];
  if (lines.length) parts.push("", lines.join("\n"));
  if (reference) parts.push("", reference);
  // 被引用的 Skill 正文不在 `skills/` 下，所以旧提示「读取 `skills/<name>/SKILL.md`」会把模型带错地方。
  parts.push("", reference
    ? "本地的读 `skills/<name>/SKILL.md`，共用的按上面给的路径读；不要只凭名称假设详细行为，也不要用 `ls` / `find` / `grep` 重新发现自己有什么能力。"
    : "需要时读取 `skills/<name>/SKILL.md`；不要只凭名称假设详细行为，也不要用 `ls` / `find` / `grep` 重新发现自己有什么能力。");
  // 面板单独一段：它跟「能力」并列但不同类（能力是「我会什么」，面板是「我已经做好摆在屏幕上的是什么」）。
  if (panels) parts.push("", panels);
  return parts.join("\n");
}

// ---- memory ----------------------------------------------------------------------------
// The layout and the ceilings are owned by `engine/agent/memory.ts` (the same files are what the
// Overview's 记忆 tab lists); re-exported here so the injection tests keep one import site.
export { MEMORY_HOT_BUDGET, MEMORY_HOT_FILE, MEMORY_INDEX_BUDGET, MEMORY_INDEX_FILE };

async function readOptional(file: string): Promise<string | null> {
  try { return await readFile(file, "utf8"); } catch { return null; }
}

/**
 * Cut `text` to `budget` characters **on a line boundary**, reporting what was left out.
 *
 * 为什么按行边界：从中间切会把一条 bullet 切成半句，而半句读起来仍然像一条完整规则 ——
 * 模型不会知道“这条被削过”，人也不会。
 *
 * 为什么砍尾部（而不是像“保留最新”那样砍头部）：`memory/MEMORY.md` 是按小节组织的（开发环境 /
 * 边界 / 安全…），末尾并不等于最新 —— 本 agent 自己的 L1 最后一段就是「安全」（禁止 `pkill -f
 * chrome/node` 这类硬约束）。“保留最新”会先把它丢掉，这个反例足以否掉那个方向。
 */
function truncateAtLine(text: string, budget: number): { text: string; omitted: number; total: number } {
  if (text.length <= budget) return { text, omitted: 0, total: text.length };
  const slice = text.slice(0, budget);
  const boundary = slice.lastIndexOf("\n");
  const kept = boundary > 0 ? slice.slice(0, boundary) : slice;
  // kept 常小于 budget（行边界），所以 total 必须整份回传：用 budget + omitted 反推会虚报文件长度。
  return { text: kept, omitted: text.length - kept.length, total: text.length };
}

/** 截断说了什么：放在记忆段的**开头**，模型在读第一条规则之前就知道它不完整。 */
function truncationNote(label: string, file: string, budget: number, cut: { omitted: number; total: number }): string {
  return `（注意：\`memory/${file}\` 现有 ${cut.total} 字符，超过上限 ${budget}，末尾 ${cut.omitted} 字符**未**进入本轮对话。请精简 ${label}，或把内容下沉到 \`memory/entries/\`。）`;
}

/**
 * The Agent's own long-term memory, read back every turn.
 *
 * Two layers, both authored by the Agent (the platform only reads):
 *   - L1 `memory/MEMORY.md`   — important + high-frequency facts, injected in full.
 *   - L2 `memory/INDEX.md`    — one short line per entry, injected in full; the entry body itself
 *                               sits in `memory/entries/` and is never injected.
 * The write/forget rules ship **inside** the section — including when nothing is remembered yet —
 * because the Agent can only start remembering if it is told the mechanism exists. They therefore
 * travel with the block, not with every turn: the block is re-sent on the first turn, whenever the
 * memory or the injectable assets changed, after a Runtime compaction, and every
 * `STABLE_AGE_LIMIT` turns as a backstop (see `service.ts`). That is deliberate — re-sending the
 * mechanism every turn costs ~4K characters for a rule the Agent read once and can re-read from
 * `memory/MEMORY.md` on disk (the environment block names the path). An empty memory reads
 * `（暂无记忆）`, never silence.
 *
 * 上限（`budgets`）由调用方传入，本文件**不**自己读设置：注入与概览页必须共用同一份解析结果，
 * 两处各读一次 `.agent/local.json` 就会出现“界面显示 2400、注入用 1600”这种没人查得出来的不一致
 * （解析在 `engine/settings/service.ts` 的 `AgentSettingsService`）。
 *
 * 产出**依赖 `budgets`**：截断点与「超限多少字符」的提示都随上限变。所以按需注入的失效判据里必须
 * 把 budgets 算进去（`service.ts` 的 `stableKey`），否则改了上限模型还在看旧截断版本，最长要等
 * `STABLE_AGE_LIMIT` 轮才生效。
 */
export async function buildMemorySection(agentRoot: string, budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS): Promise<string> {
  const dir = path.join(agentRoot, "memory");
  const [hot, index] = await Promise.all([
    readOptional(path.join(dir, MEMORY_HOT_FILE)),
    readOptional(path.join(dir, MEMORY_INDEX_FILE)),
  ]);
  const hotText = hot?.trim();
  const indexText = index?.trim();
  const parts: string[] = [
    "## 长期记忆",
    "",
    "两层，都在 `memory/` 下：",
    `- **L1 热记忆** \`memory/${MEMORY_HOT_FILE}\` — 重要且高频的事实/偏好，一行一条，注入时带长度上限（长会话里按需重发：某几轮可能看不到，看不到就 read 它）。`,
    `- **L2 大量记忆** \`memory/entries/<name>.md\` — 低频或量大的内容，正文**不注入**；只在 \`memory/${MEMORY_INDEX_FILE}\` 留一行短索引 \`- <标题> — <一句话> — entries/<name>.md\`，命中后 read 该文件。`,
    "",
    "写入（用户说「记住 X」，或出现稳定偏好/长期约定时）：高频重要 → 追加到 L1；量大/低频 → 写入 `memory/entries/<name>.md`，并在 L2 索引追加一行。",
    "忘掉（用户说「忘掉 X」，或事实已失效）：删除对应行（L1 或索引）；改主意时**改写**旧条目，不要新旧并存。",
    "两个文件都要保持简短，超限先精简或下沉到 `entries/`。用户偏好只写 `memory/`，不要写进 `agent.md` / `knowledge/`。",
  ];
  if (hotText) {
    const hot = truncateAtLine(hotText, budgets.hot);
    parts.push("", `### L1 热记忆`, "");
    if (hot.omitted) parts.push(truncationNote("L1", MEMORY_HOT_FILE, budgets.hot, hot), "");
    parts.push(hot.text);
  }
  if (indexText) {
    const index = truncateAtLine(indexText, budgets.index);
    parts.push("", `### L2 索引（正文在 memory/entries/，按需 read）`, "");
    if (index.omitted) parts.push(truncationNote("L2 索引", MEMORY_INDEX_FILE, budgets.index, index), "");
    parts.push(index.text);
  }
  if (!hotText && !indexText) parts.push("", "_（暂无记忆）_");
  return parts.join("\n");
}

// ---- identity -------------------------------------------------------------------------
/**
 * 「我是谁」——平台每轮读工作区事实生成，**不由模板继承**。
 *
 * 为什么需要它（2026-10-28 实测）：`POST /api/agents` 建出新 Agent 后，它的 `agent.md` 是从模板逐字
 * 继承的**元智能体人设**（「创建 Agent 是我的本职 → 调 fork 接口建工作区」），而它自己的 cwd 就是平台
 * 刚建好的那个工作区。于是用户说「名字改一下」，它照人设又 fork 了一个——一次创建意图产出两个工作区。
 * 它不是判断错，是**没人告诉它它是谁**：身份只存在于继承来的模板资产里，与它的实际处境矛盾。
 *
 * 所以这里只陈述平台读得到的事实：名字、工作区、来源、建新 Agent 的入口、改名的正规通道。
 * 不写「禁止 fork」这类禁令——禁令要求模型记住并遵守，事实则让它自己推出该做什么；同一个 bug 用
 * 事实表达，换任何触发点（改目标、改资产、改运行时）都仍然成立。
 *
 * `foundation` 是 fork 时由平台写入的（`{source, source_revision}`），所以「我是被谁建出来的」是
 * 可验证的事实而不是猜测；`meta-agent` 自己没有 foundation（它就是源），走另一条陈述。
 * 工作区没有 manifest 时返回 null（测试用的空目录、半成品工作区），不编造身份。
 */
export async function identitySection(agentRoot: string): Promise<string | null> {
  const root = path.resolve(agentRoot);
  const manifest = await new AgentWorkspace(root).readManifest().catch(() => null);
  if (!manifest?.name) return null;
  const name = manifest.name;
  const foundation = manifest.foundation;
  const revision = foundation?.source_revision?.slice(0, 7);
  const origin = name === "meta-agent"
    ? `- 事实：你是创建源本身——\`POST /api/agents\`（新 Agent）与 \`POST /api/agents/<源>/fork\`（复制）都以你为源，建出新工作区是你的本职。`
    : foundation
      ? `- 事实：这个工作区是平台按需求建好交给你的（\`${foundation.source}\`${revision ? `@\`${revision}\`` : ""} 的副本），你已经站在里面——落地 = 在这个工作区里改资产，不是再造一个。`
      : `- 事实：这是本机原生工作区（没有 \`foundation\`），你不需要再建第二个。`;
  const displayName = manifestDisplayName(manifest) ?? name;
  return [
    "## 你是谁（平台事实，每轮读工作区生成）",
    `- 名字：\`${name}\`；工作区：\`${root}\`——就是你的 cwd，git 仓库也在这里。`,
    // 显示名是「我叫什么」，身份名是「我是谁」：前者给人看、可改，后者决定路径、派发与所有接口。
    // 两个名字都告诉它，它才不会在用户喊显示名时以为自己不叫这个。
    displayName === name
      ? `- 显示名：与身份名相同（\`${name}\`）；别的 Agent 找你、所有接口和路径也都用这个名字。`
      : `- 显示名：\`${displayName}\`（人看到的就是这个）；别的 Agent 派活、接口与路径仍用身份名 \`${name}\`。`,
    manifestDescription(manifest) ? `- 说明：${manifestDescription(manifest)}` : "",
    origin,
    // 身份名允许空格等字符（POSIX 只禁路径分隔符），裸插进 URL 会让 agent 照抄的 curl 直接失败。
    `- 改名只改显示名：\`POST /api/agent-ui/agents/${encodeURIComponent(name)}\`，body 是 \`{"displayName":"新名字"}\`（写进你自己的 \`manifest.yaml\`，随导出/派生走）；目录名 = 身份，不随显示名变，也别为改名再建一个工作区。`,
  ].filter(Boolean).join("\n");
}

// ---- environment -----------------------------------------------------------------------
/**
 * 「我在什么环境里」——每轮三行：现在几点、什么机器、用什么语言。
 *
 * 这三行是**每轮都可能变、且不知道就会出错**的那一类，所以每轮带；`agent.md` 里那些不变量（身份、
 * 端口、路径）由 system prompt 一次性带上，不在这里重说一遍。
 *
 * - 时间：Agent 拿到的时间全是机器口径 —— 接口与任务日志给 `…Z`（UTC），工具事件给毫秒时间戳。
 *   没有时区锚点就只能自己换算，于是把 UTC 当本地时间报给用户（2026-10-26 实测：本地 13:01 报成
 *   05:01；2026-11-17 又把 `04:23:04Z` 原样报成「从 04:23 跑到 04:28」）。只给锚点还不够——
 *   每轮都要算、每轮都有算错的机会，所以产出端也附本地写法（`engine/time/display.ts`，`job.js` /
 *   `schedule.js` / `GET /api/jobs` 输出的 `…Local` 字段），这里负责把「锚点」说清楚、并明确要求照抄。
 *   会话可以开几个小时，钟点必须是**这一轮**的。
 * - 机器：同一份资产要在 Linux / Windows 上跑，`&&`、路径分隔符、`sh` 与 `cmd` 的差别写在提示里比
 *   让 Agent 从工具报错里反推便宜。
 * - 语言：没有任何一处告诉过模型该用什么语言，于是它只能从用户输入里猜，长会话里还会被文件内容和
 *   工具输出带偏（中途换语言是真实发生过的）。
 *
 * 为什么不写进 `agent.md`：那是每个 agent 自己的资产，而这三项跟 agent 无关，改一次要改全部。
 * 平台判断一律走 `platforms/index.js`（边界测试禁止 core 自己判断平台）。
 */
export function envSection(now: Date = new Date(), platformId: PlatformId = platform.id): string {
  // 与产出端的 `…Local` 字段同一个函数：两处各算一次就会出现「注入说 12:23、任务说 12:24」这种
  // 自己跟自己矛盾的钟点。`localParts` 只在解析失败时给 undefined，而 `now` 永远可解析；
  // 那两条 `??` 是给「时区名坏了」留的兜底，正常走不到。
  const parts = localParts(now);
  const zone = parts?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offset = parts?.offsetLabel ?? "UTC+0";
  const stamp = parts?.minuteStamp ?? now.toISOString().slice(0, 16).replace("T", " ");
  const machine = platformId === "win32" ? "Windows（shell 是 `cmd`，路径用 `\\`）" : "Linux/macOS（shell 是 `sh`，路径用 `/`）";
  return [
    "## 环境（每轮）",
    `- 时间：本地 ${stamp}（${zone}，${offset}）。接口与日志里的时间多为 UTC（\`…Z\`）或毫秒时间戳；报给用户前**不要自己换算**——任务类数据（\`job.js list\` / \`schedule.js list\` / \`GET /api/jobs\`）已经有现成的 \`…Local\` 字段，照抄它；没有那份字段的（日志、原始 JSON）才按上面这个锚点换算。`,
    `- 本机：${machine}；命令与路径按这个写。`,
    // 两条都是"点了就在右侧抽屉里打开"。本机文件必须写成 Markdown 链接：GFM 的裸链接只认 http(s)，
    // `file:///…` 裸写出来不会被链接化，用户点不到——那行提示就成了空话。
    "- 给用户看东西：网页链接直接写 `https://…`（会变成可点的链接）；本机文件写成 `[名字](file:///绝对路径)`。用户点一下就在右侧抽屉里打开预览，不用新标签，也不用下载。",
    "- 上面的本机文件链接只在这台电脑的浏览器里有效（服务端只接受本机请求）；要给别人看就放进交付目录当附件。",
    "- 语言：必须从第一句起就用用户这一轮的语言；用户用中文，你的第一句就是中文（看附件、查文件之前的开场白也算），附件、截图、路径、代码、日志、工具输出是英文都不改这一点。",
    // 最后一层兜底：压缩/重建都可能把注入正文弄丢，而模型能自救的唯一前提是知道东西在盘上。
    // 写成「需要却找不到」而不是「每轮都读」——后者会在清单被条件跳过时骗模型每轮白读一遍。
    "- 失忆自救：如果需要记忆或技能清单、本轮却找不到，直接 read `memory/MEMORY.md`、`skills/<name>/SKILL.md`（共用的按「元资产引用」给的路径），别凭印象。",
  ].join("\n");
}

/**
 * 稳定块（记忆 + 能力清单）这一轮要不要带。
 *
 * 默认带：首轮、资产或记忆变了、Runtime 会话重建、以及每轮都重建上下文的 Runtime（codex /
 * `*-headless`）——那些场合上一轮的块不在模型眼前，省下就是丢。
 *
 * 关掉时只省这两块（约 4K 字符）；**gene 不在此列**——它是公理唯一真源，哪一轮都不能缺。
 */
/** 基因贴在哪：`task`（默认，紧贴在任务正文前，当成本任务的规则）或 `head`（整段前缀的最前面）。 */
export type GenePlacement = "task" | "head";

/**
 * 基因贴在任务正文前时，那条把基因变成「本任务规则」的引导语（2026-11-04 用户要求）。
 *
 * 为什么不是「放在系统前缀里」：同一句「用尽量少的请求次数」放进整段前缀实测是 WEAK（删掉几乎不掉请求，
 * 118→103），作为用户任务开场的前缀却是 EFFECTIVE（93→82）。差别不在文字，在它是不是**这个任务**的规格：
 * 常驻在 9K 字符之外的文本会被当成背景，紧贴正文的句子才被当成验收条件。加引导语则给出指称与作用域。
 */
export const GENE_TASK_LEAD = "本任务要遵守以下每条规则：";

export interface TurnPrefixOptions {
  /** Defaults to `true`. `false` = 上一轮的稳定块还在 Runtime 自己的上下文里。 */
  stable?: boolean;
  /**
   * 附在前缀**最后**的一段临时说明（{@link COMPACTION_NOTICE} 或 {@link STALE_NOTICE}）。放在末尾，
   * 是因为它描述的正是“此刻的对话状态”，而这恰好也是变化频率最高的一端。
   */
  notice?: string;
  /** 基因的位置，缺省 `task`（见 {@link GENE_TASK_LEAD}）。`head` = 改回整段前缀的最前面，用于 A/B。 */
  genePlacement?: GenePlacement;
  /** 回答语言指令块（{@link languageDirective}），贴在规则块末尾、任务正文正前方。 */
  language?: string | null;
}

/**
 * 上下文被 Runtime 压缩之后那一轮附上的一句。
 *
 * 压缩只留下摘要，此前的对话（包括平台注入的规则正文）可能已经不在模型眼前，而这件事是静默的。
 * 所以这一轮除了把稳定块补回去（代码见 `service.ts`），还要**告诉它为什么**——不然模型会把「记不
 * 清前面说过什么」归因到自己身上，继续凭印象续做。只在补发那一轮出现，不是每轮都付。
 */
export const COMPACTION_NOTICE = [
  "## 上下文已压缩",
  "",
  "本会话的上下文被 Runtime 压缩成了摘要：此前对话的内容可能已不在你眼前。上面的规则、记忆与能力清单是刚补发的最新版；继续之前先确认任务现场（会话日志、`git status`、相关文件），不确定就 read，别凭印象续做。",
].join("\n");

/**
 * 压缩后那一轮接在 {@link COMPACTION_NOTICE} 后面的一句：告诉模型**它自己那份状态文件在哪**。
 *
 * 为什么不能把「目标」每轮注入：目标本身会变（这次会话就从「省 token」漂到「改行为」再漂到「防漂移」），
 * 每轮重发一段固定文本等于把变化抹掉，反而制造新的漂移。状态文件是反过来的：**它由 Agent 自己维护**，
 * 目标变了就改它，平时零成本（不注入），只在「可能已经丢了」的这一刻指个路。
 *
 * 路径由调用方算（见 `attachments.ts` 的 `sessionStatePath`），这里只负责措辞——它不该知道目录怎么拼。
 */
export function sessionStateNotice(statePath: string): string {
  return [
    "### 你自己的状态文件",
    "",
    `\`${statePath}\`\n\n`,
    "如果它存在，里面有你自己写的当前目标、已确认的事实、已排除的路、下一步——比摘要可靠，先读它再续做。",
    "如果你读过之后发现它过期了（目标变了、结论被推翻了），**就地改它**：它不注入、不进上下文，只在你需要时读，所以隔多久都很便宜。",
  ].join("");
}

/**
 * 连续多轮没重发稳定块之后的兜底补发，附上的那一句。
 *
 * 这条路径的存在理由与压缩不同：不是「确定丢了」，而是「可能悄悄丢了」——ACP 系 Runtime 自己裁剪
 * 历史时不会告诉平台。既然不知道丢没丢，就得让模型自己去核一眼，而不是假设它还记得。
 */
export const STALE_NOTICE = [
  "## 定期补发",
  "",
  "前面若干轮没有重发记忆与能力清单（那是按需注入的）。上面这份是最新版：如果本轮依赖它们，以这里为准；对任务现场有疑问就直接 read，别凭印象。",
].join("\n");

/**
 * The full every-turn prefix: the gene, the memory, the capability list, then the environment.
 *
 * 顺序按**变化频率**排：稳定的（gene / 记忆 / 能力）在前，每轮都会变的（时间 / 语言）压到最后。
 * 这样将来给这段前缀加缓存断点、或只重发会变的那一截时，前面那 9KB 不用动；反过来把钟点放最前，
 * 整段前缀每轮都是新的。环境照样在 `[Current Task Context]` 之前，推理开始前仍然知道现在几点。
 *
 * `options.stable` 关掉时只留 gene + 环境（见 {@link TurnPrefixOptions}）。
 */
export async function buildTurnPrefix(agentRoot: string, budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS, options: TurnPrefixOptions = {}): Promise<string | null> {
  return (await turnPrefixParts(agentRoot, budgets, options)).prefix;
}

/** 装配结果：`prefix` = 任务标题之前那整段，`gene` = 要贴到任务正文前的那一块（已含本地层）。 */
interface TurnPrefixParts {
  prefix: string | null;
  gene: string | null;
}

async function turnPrefixParts(agentRoot: string, budgets: MemoryBudgets, options: TurnPrefixOptions): Promise<TurnPrefixParts> {
  const stable = options.stable !== false;
  const [gene, local, identity, capabilities, memory] = await Promise.all([
    readGeneSections(agentRoot),
    readGeneLocal(agentRoot),
    identitySection(agentRoot),
    stable ? buildCapabilityList(agentRoot) : null,
    stable ? buildMemorySection(agentRoot, budgets) : "",
  ]);
  const parts: string[] = [];
  // A local layer with no core has nothing to specialise, so it is dropped rather than shown alone.
  const geneText = gene ? geneBlock(gene, local) : null;
  const atHead = options.genePlacement === "head";
  if (geneText && atHead) parts.push(geneText);
  // 身份紧跟公理：先知道「我是谁、我在哪个工作区」，再谈记住什么、会什么。它不进 `stable`——
  // 稳定块会被跳过，而一个不知道自己是谁的 Agent 恰恰是最贵的错（见 {@link identitySection}）。
  if (identity) parts.push(identity);
  // 升级指南**不再每轮注入**（2026-11-05 用户要求）：它是元智能体一个角色的待办，别的 Agent 看了只会重复执行
  // 同一批迁移；现在改由元智能体的 `agent.md` 留一条引用 + `agents.js guide` 现查，只花一次 read 的钱。
  // 内容侧仍是 `upgradeGuideSection()`（CLI 与单测在用），只是不进前缀。
  // 工具使用规则**不在这里**：它已归入平台基因（共享池 `gene.md` 第 6 条），随基因每轮注入；
  // 2026-11-04 用户要求删除独立段落，避免同一句话在上下文里出现两遍。基因本身的位置则见
  // {@link GENE_TASK_LEAD}：默认贴到任务正文前，`genePlacement: "head"` 时才回到这段前缀里。
  if (memory) parts.push(memory);
  if (capabilities) parts.push(capabilities);
  parts.push(envSection());
  if (options.notice) parts.push(options.notice);
  return { prefix: parts.length ? parts.join("\n\n") : null, gene: atHead ? null : geneText };
}

// 「工具使用（必须遵守）」这一段已经删掉（2026-11-04，用户要求）：它的两句都进了平台基因
// `shared-pool/gene.md` 第 6 条（最少请求次数在第 1 条，专用工具偏好在第 6 条），
// 同一句话在上下文里只留一份，位置也从「任务正文正前方」改成「整段注入的最前面」。
// 原有实测记录留在 `knowledge/wiki/platform/context-injection.md`，别据此再把段落加回来。

/**
 * 工作区目录规则：**每轮**注入，规定「什么文件写到哪个目录」。
 *
 * 为什么不是只写进各 Agent 的 `agent.md`：那是每个 Agent 自己的资产，改一次要改全部（102 个），
 * 而这条规则与领域无关——`代码画师` 的画稿和 `公众号运营` 的稿子遵守同一套落盘规矩。实测的代价
 * 很硬：102 个 Agent 里 86 个自己造了顶层目录（`art/`、`productions/`、`motion-graphics/`、`tools/`…），
 * 合计 1.18GB，其中 439MB 被提交进 git 当成了「资产」；平台自带的 `artifacts/` 只有 8 个 Agent 在用。
 * 没有统一规则时，每个 Agent 都按自己的直觉新开一个目录，而「新开的目录」天生不在任何忽略清单里。
 *
 * 为什么每轮重发：与能力清单同因——上下文被重建或被裁剪时，这一段必须不依赖历史还在。
 * 为什么捆在一起发而不是拆成多段：这五档是**一个**决策（这件东西归哪档），拆开就会被分别遗忘。
 *
 * @param deliverableDir 本轮会话的交付目录（`sessions/attachments/<会话 id>`）。
 */
export function workspaceContract(deliverableDir: string): string {
  return [
    "## 工作区目录规则（每轮）",
    "",
    "工作区顶层只认这五档；要写文件前先判定归哪档，别为这一单新开目录。",
    "",
    "- **交付** → 写进 `" + deliverableDir + "`：给用户看的成品（成片、报告、图、压缩包）。该目录下一轮新出现的文件会作为附件出现在对话里。",
    "- **产物** → `artifacts/`：这一单的产出但不直接交付（多份草稿、比对图、导出中间稿）。不进 git、不进导出包，**不自动删**（丢了用户会心疼的放这里）。",
    "- **中间件** → `tmp/`：渲染帧、Chrome/浏览器 profile、解压与下载、临时虚拟环境、编译缓存。不进 git、不进导出包，可以随时整目录删掉。",
    "- **过程记录** → `tasks/`：台账、计划、草稿、日志、给下一轮自己看的检查点。不进 git、不进导出包。",
    "- **长期能力** → `skills/` `knowledge/` `workflows/` `scripts/` 与 `agent.md`、`gene.local.md`：真资产，进 git、随导出走。要留给下一个 Agent 的结论写这里（事实进 `knowledge/`，做法进 `skills/`），不要留在台账或中间件里。",
    "",
    "判据两句话：**丢了要重做的是中间件（`tmp/`），丢了会心疼的是产物（`artifacts/`），要立刻给人看的是交付（附件目录）。** 三者都不进 git；进 git 的只有能力资产。",
  ].join("\n");
}

/**
 * The platform-control contract: how the Agent asks the platform to restart itself.
 *
 * A restart used to be a mid-turn suicide: the process holding the session was SIGTERM'd while the
 * turn was still running, so the next boot flagged the turn as "interrupted". Instead the Agent now
 * REQUESTS a restart (this contract), the platform performs it **after the turn has settled**, and
 * a fresh boot resumes the same conversation to verify the deployment. The Agent is told to say so
 * in its reply first, so the user reads "restarting" instead of a red failure.
 *
 * Returns null outside a running server (tests, CLI) where no base URL is published.
 */
export function controlContract(sessionId: string): string | null {
  const base = process.env.PROTO_AGENT_API_BASE?.trim();
  if (!base) return null;
  return [
    "## 平台控制",
    "",
    "部署或改动需要重启平台服务时，**不要**直接杀死服务进程。正确做法：**先在本轮回复里告诉用户「正在重启」**，再调用下面的接口——平台会在**本轮对话结束之后**重启，并在重启完成后自动回到本会话继续（检测部署并汇报）。",
    "",
    `当前会话 id：\`${sessionId}\``,
    "",
    "```bash",
    `curl -s -X POST -H 'content-type: application/json' -d '{"reason":"部署"}' ${base}/api/sessions/${sessionId}/restart`,
    "```",
  ].join("\n");
}

/**
 * 后台任务契约：跨回合任务**先登记，再承诺**。
 *
 * 为什么要有它：一轮结束后执行槽就释放，Agent 失去发言权；它自己 `nohup` 起的长任务平台看不见。
 * 于是「完成后通知你」这句承诺在过去永远无主——用户一直等，没人记得。这个契约把那句话绑到一个
 * 可在平台对账的登记项上（`runtime/jobs.json`），到点由等待器把本会话叫起来。
 *
 * 用 `curl` 而不是 CLI 路径：`PROTO_AGENT_API_BASE` 已经在进程环境里（同 controlContract），
 * 而桌面版 `API_PORT=0` 时 CLI 还得去读 `listen.json`——对 Agent 来说 HTTP 更短、更不容易写错。
 *
 * Returns null outside a running server (tests, CLI) where no base URL is published.
 */
export function jobContract(sessionId: string, agent: string): string | null {
  const base = process.env.PROTO_AGENT_API_BASE?.trim();
  if (!base) return null;
  // 用当前运行的 node 与平台自带的 CLI：Windows 上没有 curl，也不一定 PATH 里有 node，
  // 这两个绝对路径是唯一一份「一定存在」的组合。
  const cli = fileURLToPath(new URL("../../server/cli/job.js", import.meta.url));
  const add = `"${process.execPath}" "${cli}" add --agent ${agent} --session ${sessionId} --command "<命令>" --cwd "<工作目录>" --title "<一句话>"`;
  return [
    "## 后台任务与回调",
    "",
    "跨回合才出结果的任务（构建/打包/部署/下载/长测试）先登记托管任务，再说「后台跑着、跑完我回来说」——它一退出，平台就把本会话叫起来，你读日志汇报；不要自己 `nohup`/`&`。",
    "",
    "```sh",
    add,
    "```",
    "",
    "- 返回里有 `job=<id>` 才算登记成功；id 是你自己的凭据，不要写进回复、不要念给用户（界面会显示「后台 N 条」）。",
    "- 日志在 `runtime/jobs/<id>.log`；结果回来说一句就够，别重跑、别为它另开任务。用自己的话讲，别套话术。",
    "- `--file`（产物出现）/`--pid`（进程消失）/`--after`（等一段时长）/`--hook`（等别人打钩）/`--expires-in`（兜底）的语义与反例见 `skills/job-ops/SKILL.md`「登记」；几秒钟能做完的、用户说不用通知的、周期性的（归 schedule）不登记。",
  ].join("\n");
}

/**
 * 回答语言：只从用户**自己打的字**判断，不看附件路径、工具输出与代码。
 *
 * 为什么要有它：语言规则原本只有 `envSection` 里一句「跟随用户当轮使用的语言」，位置在整段前缀里、
 * 离任务正文还隔着一整段基因。实测 3192 轮中文提问里有 37 轮（1.2%）助手**第一句**是英文、
 * 同一段后半句才转回中文（例：会话 506fbafa 开头 `I'll start by looking at the attached screenshot…`）。
 * 缺口不在「不知道要中文」，而在生成第一句时它不在眼前——所以把这一句贴到任务正文正前方。
 */
export type ReplyLanguage = "zh" | "ja" | "ko" | "en";

const KANA = /[\u3040-\u30ff\u31f0-\u31ff]/;
const HANGUL = /[\u1100-\u11ff\uac00-\ud7af]/;
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/g;
const LATIN = /[A-Za-z]/g;
/** 路径与 URL 不算语言信号：截图那一轮的原话是中文，只看全路径就会判成英文。 */
const PATH_OR_URL = /\S*[\/\\]\S*|[A-Za-z]+:\/\/\S+/g;

/**
 * 英文优先于「有中文就中文」的直觉：英文句子里夹几个中文词很常见，反过来却少见；而判错方向的
 * 代价是让英文用户收到中文回答——正是这次要修的那个错的镜像。判不出（`ok`、纯数字）就返回 null，
 * 由调用方向更早的消息回溯，别为了「总要有点东西」去猜。
 */
export function detectReplyLanguage(text: string): ReplyLanguage | null {
  if (!text.trim()) return null;
  const prose = text.replace(PATH_OR_URL, " ");
  if (KANA.test(prose)) return "ja";
  if (HANGUL.test(prose)) return "ko";
  const cjk = (prose.match(CJK) ?? []).length;
  const latin = (prose.match(LATIN) ?? []).length;
  if (cjk >= 2 && cjk * 2 >= latin) return "zh";
  if (cjk === 0 && latin >= 4) return "en";
  return null;
}

/** 语言指令块；只有中文要额外说一句——模型默认就是英文，给英文再加一条只是多花钱。 */
export function languageDirective(language: ReplyLanguage | null): string | null {
  if (language !== "zh") return null;
  return [
    "## 回答语言",
    "",
    "用中文回答，从第一句起就是中文——看附件、查文件、动手之前的开场白也算。附件、截图、路径、代码、日志是英文，也不改这一点。",
  ].join("\n");
}

/**
 * Prefixes the turn with the Agent's core directives and current capabilities, ahead of the task
 * context. Returns the context unchanged when the Agent has neither an `agent.md` nor any Skill.
 */
export async function injectCore(agentRoot: string, context: string, extraSections: string[] = [], budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS, options: TurnPrefixOptions = {}): Promise<string> {
  const { prefix, gene } = await turnPrefixParts(agentRoot, budgets, options);
  const head = [prefix, ...extraSections.filter((section) => section.trim())].filter(Boolean).join("\n\n");
  // 四段结构：前缀 → 标题 → 本任务规则（基因） → 任务正文。规则放在标题之后、正文之前，
  // 这样它属于「这个任务要遵守什么」而不是「系统的背景设定」（见 {@link GENE_TASK_LEAD}）。
  // 回答语言排在规则块**最后一行**：既紧贴任务正文（离生成点最近），又不把用户原话挤出末尾——
  // 「用户的话在最后」是既定设计（`session.test.ts` 断言过），不能被语言提示顶掉。
  const rules = [gene ? [GENE_TASK_LEAD, gene].join("\n\n") : null, options.language ?? null].filter(Boolean).join("\n\n") || null;
  return [head, "[Current Task Context]", rules, context].filter(Boolean).join("\n\n");
}

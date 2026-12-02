import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentRepository } from "../../engine/agent/repository.js";
import type { ModelConnection } from "../../engine/model-connections/types.js";
import type { ActionContext, ActionResult, GateDefinition, GateResult } from "../../engine/workflow/index.js";
import { runToResult } from "../../engine/runtime/index.js";
import type { RuntimeAdapter } from "../../engine/runtime/index.js";
import { GitRepository } from "../../engine/storage/git.js";
import { stepArtifactPath } from "./artifacts.js";
import { writeApproval } from "./approvals.js";
import { readRollbackBaseline } from "./rollback.js";

/**
 * Multi-Agent review approval, replacing the `type: human` gate for runs that must not stop for a
 * person (platform self-development, scheduled evolution).
 *
 * Why a panel and not one judge: a single judge call is easy to satisfy accidentally and hard to
 * audit. A panel of independent reviewers, each with a NAMED focus, plus an explicit quorum, makes
 * "approved" mean something checkable — and every reviewer's verdict is written to disk, so the
 * decision can be re-read long after the run.
 *
 * The panel is platform-side, like every other Gate (workflow design §5): the Agent that did the
 * work must never be the one certifying it. Each reviewer runs in its OWN session with the same
 * Agent context, so reviewers do not see or sway each other's reasoning.
 */

/** 评审员用的 Runtime 环境。跨 Agent 评审也用它——换的是 Agent 的工作区与身份，不换模型链。 */
export interface ReviewEnvironment {
  agentRoot: string;
  /** 接受评审的那个 Agent 的名字。同 Agent 的评审员只能算「自评」。 */
  agentName: string;
  /** 用来把评审员派给别的 Agent：每个 Agent 有自己的工作区、身份与 Skill。 */
  agents: AgentRepository;
  sessionId: string;
  gitRoot: string;
  baseRevision: string;
  runtime: RuntimeAdapter;
  model?: string;
  connections: ModelConnection[];
  /** 批准密钥：评审团的署名必须由平台签，否则这条记录和 Agent 自己写的一条没有区别。 */
  secret?: string;
}

export interface ReviewerSpec {
  name: string;
  focus: string;
  /** 指定由哪个 Agent 担任这名评审员；缺省 = 本 Agent（自己评审）。 */
  agent?: string;
}

export interface ReviewerVerdict {
  name: string;
  verdict: "approve" | "reject";
  reason: string;
  /** 投这一票的 Agent；缺省 = 本 Agent。审计时要能看出这几票是真独立还是一家人。 */
  agent?: string;
}

/**
 * Default panel when the workflow names none. Three independent angles: correctness of the change,
 * regression/scope, and evidence/tests. Distinct focuses matter more than the count — three
 * reviewers asked the same question agree by construction and catch nothing.
 */
export const DEFAULT_REVIEWERS: ReviewerSpec[] = [
  { name: "正确性评审", focus: "改动/方案是否真的实现目标；逻辑、边界与失败路径是否正确" },
  { name: "回归与范围评审", focus: "是否引入回归或删弱既有能力；改动是否超出已声明的范围" },
  { name: "证据与测试评审", focus: "验证是否真实、充分、可复现；结论是否有证据支撑，而非一厢情愿" },
];

/** What one review panel decided, written to `runDir/reviews/<unit>.json` for audit. */
interface ReviewRecord {
  unit: string;
  at: string;
  required: number;
  approvals: number;
  approved: boolean;
  /** 参与评审的 Agent（去重）；只有一个时就是自评。 */
  agents: string[];
  reviewers: ReviewerVerdict[];
}

/**
 * 跑评审团，返回 PASS/FAIL；通过时同步签下**评审员刚看过的那份写集**。
 *
 * 为什么评审团可以签写集（ 2026-10-31 用户决定，工作流的意义在于自动化）：以前评审团把整份
 * `git status` 照抄成写集，而那里面包含开跑前就在的、别人的未完成改动 —— 那才是真正的问题。
 * 现在写集有两个边界：
 *
 *  1. 只能是评审员**实际看过**的 diff（同一个 `changedPaths`，同一个截断上限）；
 *  2. 剔除开跑基线里已经脏的路径（`readRollbackBaseline`）—— 别人的半成品不归本轮。
 *
 * 提交环节仍然后平台每步围栏按仓库真实状态再核一次：签了不等于就能提交，越界会被拦住。
 */
export async function runReviewPanel(
  gate: GateDefinition | undefined,
  action: ActionResult,
  context: ActionContext,
  env: ReviewEnvironment,
  runDir: string,
): Promise<GateResult> {
  let reviewers: ReviewerSpec[];
  try {
    reviewers = await panelReviewers(gate, env);
  } catch (error) {
    // 凑不齐评审团就是没过，不是把 run 撞挂：没评审却当成通过，比停下来更贵。
    return { verdict: "FAIL", detail: error instanceof Error ? error.message : String(error) };
  }
  const required = quorum(gate, reviewers.length);
  const diffLimit = maxDiffChars(gate);
  const status = await new GitRepository(env.gitRoot).statusPorcelain().catch(() => "");
  const paths = await expandUntracked(env.gitRoot, changedPaths(status));
  const diff = paths.length ? await new GitRepository(env.gitRoot).reviewDiff(diffLimit).catch(() => "") : "";
  const own = await stepArtifact(env, context);
  const prompt = buildReviewPrompt(context, action, diff, Boolean(paths.length), diffLimit, own, await runEvidence(own));

  const verdicts = await Promise.all(reviewers.map((reviewer) => reviewOne(reviewer, prompt, env)));
  const approvals = verdicts.filter((entry) => entry.verdict === "approve").length;
  const approved = approvals >= required;
  const at = new Date().toISOString();
  const agents = [...new Set(reviewers.map((reviewer) => reviewer.agent ?? env.agentName))];

  await writeReviewRecord(runDir, context.unit.id, { unit: context.unit.id, at, required, approvals, approved, agents, reviewers: verdicts });
  // 评审员看过的 diff 就是本轮可以提交的范围（剔除开跑前就脏的路径，那些不归这一轮）。
  const baseline = new Set(await readRollbackBaseline(runDir));
  const signed = paths.filter((entry) => !baseline.has(entry));
  await writeApproval(runDir, context.unit.id, {
    decision: approved ? "approve" : "reject",
    at,
    by: `review-panel(${agents.join(",")}:${approvals}/${reviewers.length})`,
    subject: "panel",
    paths: signed,
    reason: approved ? `评审通过 ${approvals}/${reviewers.length}，可提交 ${signed.length} 个路径` : `评审未通过 ${approvals}/${reviewers.length}`,
  }, env.secret).catch(() => undefined);

  if (!approved) {
    const reasons = verdicts.filter((entry) => entry.verdict === "reject").map((entry) => `${entry.name}: ${entry.reason}`).join("；");
    return { verdict: "FAIL", detail: `评审未通过（${approvals}/${reviewers.length} 赞成，需 ${required}）${reasons ? ` — ${reasons}` : ""}` };
  }
  const who = agents.length > 1 ? `，跨 ${agents.length} 个 Agent` : "";
  return { verdict: "PASS", detail: `多 Agent 评审通过（${approvals}/${reviewers.length}，需 ${required}${who}）` };
}

/**
 * How much of the diff reviewers get. Big enough to cover a real platform change (this run's diff is
 * ~130k chars) while staying inside one prompt; a workflow can raise it with `gate.max_diff_chars`.
 * Truncation is not silent — {@link buildReviewPrompt} says so in the prompt.
 */
export function maxDiffChars(gate: GateDefinition | undefined): number {
  const raw = (gate as Record<string, unknown> | undefined)?.max_diff_chars;
  const numeric = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 120_000;
}

/** The workflow may name reviewers; anything malformed falls back to the default panel rather than
 *  running a one-member panel that can never disagree. */
export function reviewerSpecs(gate: GateDefinition | undefined): ReviewerSpec[] {
  const raw = (gate as Record<string, unknown> | undefined)?.reviewers;
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_REVIEWERS;
  const parsed = raw.map((entry, index) => {
    if (typeof entry === "string" && entry.trim()) return { name: `评审员${index + 1}`, focus: entry.trim() };
    const object = (entry ?? {}) as { name?: unknown; focus?: unknown; agent?: unknown };
    const focus = typeof object.focus === "string" && object.focus.trim() ? object.focus.trim() : "全面评审：正确性、回归、证据";
    const name = typeof object.name === "string" && object.name.trim() ? object.name.trim() : `评审员${index + 1}`;
    const agent = typeof object.agent === "string" && object.agent.trim() ? object.agent.trim() : undefined;
    return agent ? { name, focus, agent } : { name, focus };
  });
  return parsed.length ? parsed : DEFAULT_REVIEWERS;
}

/**
 * 这一轮到底谁在评审。
 *
 * `cross_agent` 开了就要真的跨界：`cross_agent: <Agent 名>` 就用那个 Agent；`cross_agent: true`
 * 就在其他 Agent 里挑一个。挑不到就 **FAIL**——没有跨 Agent 评审员却当成「跨 Agent 评审通过了」，
 * 是比自评更贵的假象（它的意见会被人当成外部声音）。
 */
export async function panelReviewers(gate: GateDefinition | undefined, env: ReviewEnvironment): Promise<ReviewerSpec[]> {
  const reviewers = reviewerSpecs(gate);
  const wanted = (gate as Record<string, unknown> | undefined)?.cross_agent;
  const already = reviewers.some((reviewer) => reviewer.agent && reviewer.agent !== env.agentName);
  if (!wanted || already) return reviewers;
  const picked = typeof wanted === "string" && wanted.trim() ? wanted.trim() : await pickCrossAgent(env);
  if (!picked) {
    throw new Error(`这条流程要求跨 Agent 评审，但本平台找不到除 ${env.agentName} 以外的可用 Agent`);
  }
  return [...reviewers, { name: `跨 Agent 评审（${picked}）`, focus: "从一个与执行方无关的 Agent 视角，审查改动是否真的成立、是否越界", agent: picked }];
}

/** 在除自己的 Agent 里挑一个能用的；挑不到返回 undefined。 */
export async function pickCrossAgent(env: ReviewEnvironment): Promise<string | undefined> {
  const all = await env.agents.list().catch(() => []);
  const candidates = all.map((agent) => agent.name).filter((name) => name && name !== env.agentName).sort();
  return candidates[0];
}

/** Votes needed to approve. Explicit `min_approvals` / `quorum` wins; otherwise a strict majority,
 *  so no single reviewer can approve alone and one dissenter cannot veto a clear majority. */
export function quorum(gate: GateDefinition | undefined, count: number): number {
  const raw = (gate as Record<string, unknown> | undefined)?.min_approvals ?? (gate as Record<string, unknown> | undefined)?.quorum;
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (Number.isFinite(numeric) && numeric >= 1) return Math.min(Math.floor(numeric), count);
  return Math.floor(count / 2) + 1;
}

async function reviewOne(reviewer: ReviewerSpec, prompt: string, env: ReviewEnvironment): Promise<ReviewerVerdict> {
  const target = await reviewerTarget(reviewer, env);
  if ("error" in target) return { name: reviewer.name, verdict: "reject", reason: target.error, ...(reviewer.agent ? { agent: reviewer.agent } : {}) };
  const session = await env.runtime.createSession({ agentPath: target.root, agentRevision: target.revision, connections: env.connections, model: env.model });
  try {
    const result = await runToResult(env.runtime, session, { prompt: `${prompt}\n\n你的评审视角：${reviewer.focus}`, timeoutSeconds: 600 });
    if (result.status !== "success") return { name: reviewer.name, verdict: "reject", reason: `评审未完成（${result.status}）`, ...(reviewer.agent ? { agent: reviewer.agent } : {}) };
    return { name: reviewer.name, ...parseReviewVerdict(result.content), ...(reviewer.agent ? { agent: reviewer.agent } : {}) };
  } catch (error) {
    return { name: reviewer.name, verdict: "reject", reason: error instanceof Error ? error.message : String(error), ...(reviewer.agent ? { agent: reviewer.agent } : {}) };
  } finally {
    try { await env.runtime.disposeSession?.(session.id); } catch { /* best-effort */ }
  }
}

/** 这名评审员在哪跑：本 Agent 就是当前工作区；跨 Agent 就是那个 Agent 自己的工作区与版本。 */
async function reviewerTarget(reviewer: ReviewerSpec, env: ReviewEnvironment): Promise<{ root: string; revision: string } | { error: string }> {
  if (!reviewer.agent || reviewer.agent === env.agentName) return { root: env.agentRoot, revision: env.baseRevision };
  const agent = await env.agents.load(reviewer.agent).catch(() => undefined);
  if (!agent) return { error: `指定的评审 Agent 不存在：${reviewer.agent}` };
  return { root: agent.root, revision: agent.revision };
}

/** Parse a reviewer's reply. Missing/garbled output is a REJECT, never an accidental approve. */
export function parseReviewVerdict(text: string): { verdict: "approve" | "reject"; reason: string } {
  let verdict = "";
  let reason = "";
  const json = /\{[\s\S]*\}/.exec(text);
  if (json) {
    try {
      const parsed = JSON.parse(json[0]) as { verdict?: unknown; reason?: unknown };
      verdict = String(parsed.verdict ?? "").trim().toLowerCase();
      reason = String(parsed.reason ?? "").trim();
    } catch { /* fall through to token scan */ }
  }
  if (!verdict) verdict = (/\b(approve|reject)\b/i.exec(text)?.[1] ?? "").trim().toLowerCase();
  if (verdict === "approve") return { verdict: "approve", reason: reason || "无理由" };
  if (verdict === "reject") return { verdict: "reject", reason: reason || "无理由" };
  return { verdict: "reject", reason: reason || "评审未给出明确结论" };
}

/**
 * 本步落盘的结构化产出。
 *
 * 评审员以前只看得到 `action.output`，而 `stepPrompt` 明确要求「对话里只回 1–3 句结论，结构化产出写文件」
 * ——于是评审员手里只有三句话。对「方案评审」这种没有 diff 的步骤，这等于让他们盲评一个看不见的方案。
 */
async function stepArtifact(env: ReviewEnvironment, context: ActionContext): Promise<{ file: string; text: string }> {
  const workflowId = context.workflow.id ?? context.workflow.name;
  const file = stepArtifactPath(env.agentRoot, env.sessionId, workflowId, context.unit.id);
  const text = (await readFile(file, "utf8").catch(() => "")).trim();
  return { file, text: text.slice(0, MAX_ARTIFACT_CHARS) };
}

/** 工件进 prompt 的上限：一个方案的正文远用不到这么多，但不能让一份超长记录把 diff 挤掉。 */
const MAX_ARTIFACT_CHARS = 30_000;

/** 产出清单最多列这么多条：再多就不像「一轮的交付物」，而像在倒目录。 */
const MAX_EVIDENCE_FILES = 20;

/** 超过这个大小的文件不直接内联（可能是附件、二进制、大日志），只列在清单里等评审员自己 read。 */
const MAX_INLINE_BYTES = 2_000_000;

/**
 * 给评审员一份「本轮到底产出了什么」。
 *
 * 为什么要这个：`stepArtifact` 只拿**当前节点自己**的工件，而纯判定节点（方案评审、改动评审）没有动作，
 * 这个文件必然不存在。提示词于是告诉他们「本步没有落盘产出，证据不足就 reject」——评审员照做，
 * 就是 0/4 全否；肯自己去翻盘的那个才会给出有意义的票。过不过变成了取决于评审员勤不勤奋。
 *
 * 现在改成：列出本轮产出目录 + 直接内联最近落盘的那份正文（流程里通常就是上一步的交付物）。
 * 评审员既不用猜文件在哪，也不必非得自己会翻盘才能评。
 */
export async function runEvidence(own: { file: string; text: string }): Promise<string | undefined> {
  const dir = path.dirname(own.file);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: { name: string; full: string; size: number; mtime: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    const info = await stat(full).catch(() => undefined);
    if (!info) continue;
    files.push({ name: entry.name, full, size: info.size, mtime: info.mtimeMs });
  }
  if (!files.length) return undefined;
  files.sort((a, b) => b.mtime - a.mtime);
  const lines = [`本轮已落盘的产出（目录 ${dir}，需要核对正文时直接 read）：`];
  for (const file of files.slice(0, MAX_EVIDENCE_FILES)) lines.push(`- ${file.name}（${formatBytes(file.size)}）`);
  if (files.length > MAX_EVIDENCE_FILES) lines.push(`- ……另有 ${files.length - MAX_EVIDENCE_FILES} 个文件未列出`);
  const latest = files[0]!;
  if (latest.full !== own.file && latest.size <= MAX_INLINE_BYTES) {
    const text = (await readFile(latest.full, "utf8").catch(() => "")).trim();
    if (text) lines.push("", `最近落盘的产出正文（${latest.name}；没别的证据时以它为准）：`, text.slice(0, MAX_ARTIFACT_CHARS));
  }
  return lines.join("\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function buildReviewPrompt(context: ActionContext, action: ActionResult, diff: string, hasChanges: boolean, diffLimit: number, artifact?: { file: string; text: string }, evidence?: string): string {
  const goal = typeof context.variables.goal === "string" ? context.variables.goal : "(未提供)";
  const criteria = Array.isArray(context.variables.success_criteria) ? context.variables.success_criteria.filter((item): item is string => typeof item === "string") : [];
  const lines = [
    "你是工作流评审委员会的一名独立评审员（多 Agent 评审），代替「人工批准」这一步。你不执行任务，只判断下面这一步的产出能不能被批准。",
    "",
    `工作流：${context.workflow.name}`,
    `步骤：${context.unit.id}`,
    `目标：${goal}`,
  ];
  if (criteria.length) lines.push(`成功标准：${criteria.join("；")}`);
  lines.push("", "本步回复：", (action.output ?? "").trim() || "(无输出)");
  if (artifact?.text) {
    lines.push("", `本步落盘的结构化产出（${artifact.file}，以此为准）：`, artifact.text);
  } else if (evidence) {
    // 判定步骤自己没有产出，不等于这一轮没有证据：以前那句话直接引导评审员一律 reject。
    lines.push("", "本步是判定步骤，自身不产出文件——但本轮已有产出（见下），判定必须基于它们，先读再判。");
  } else {
    lines.push("", "本步没有落盘结构化产出，本轮也没有别的产出——只有上面那段回复可供判断，证据不足就 reject。");
  }
  if (evidence) lines.push("", evidence);
  if (hasChanges) {
    // Truncation is stated, not silent: a reviewer that cannot see part of the change must say so
    // (or reject) rather than approve what it happened to be allowed to read.
    const clipped = diff.length >= diffLimit;
    lines.push(
      "",
      `本步在仓库里产生的改动（git diff，以此为准${clipped ? `；因超出 ${diffLimit} 字符上限，下面是**被截断**的内容，看不到的部分不得凭空假设` : ""}）：`,
      diff || "(改动内容为空)",
    );
  } else {
    lines.push("", "本步没有产生仓库改动——请判断上面的方案/产出本身是否可批准（方案评审就是这一步）。");
  }
  lines.push(
    "",
    "判定原则：证据不足、有回归风险、超出目标范围、或无法证伪的乐观结论 → reject；",
    "不要因为「看起来没问题」就 approve；只有你能说清楚它为什么成立的，才 approve。",
    "",
    "只输出一行 JSON，不要任何额外文字：",
    '{"verdict":"approve|reject","reason":"<不超过 30 字的理由>"}',
  );
  return lines.join("\n");
}

/**
 * 把未跟踪目录展开成具体文件。
 *
 * `git status` 把一整个新建目录收敛成一条 `?? common/`；直接拿它当写集，等于「评审通过了一个目录」，
 * 之后 `git add common/` 会把目录里**新增的任意文件**一起提交——那些文件评审员从没见过。
 * 展开成文件后，写集才真的是「评审员看过的那份」。
 */
async function expandUntracked(root: string, paths: string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const entry of paths) {
    if (!entry.endsWith("/")) {
      out.add(entry);
      continue;
    }
    const nested = await readdir(path.join(root, entry), { recursive: true, withFileTypes: true }).catch(() => []);
    for (const item of nested) {
      if (!item.isFile()) continue;
      const parent = (item as unknown as { parentPath?: string; path?: string }).parentPath ?? (item as unknown as { path?: string }).path ?? path.join(root, entry);
      out.add(`${path.relative(root, path.join(parent, item.name)).split(path.sep).join("/")}`);
    }
  }
  return [...out];
}

/**
 * Changed paths from `git status --porcelain -z`, renames included.
 *
 * `-z` records are NUL-separated (`XY<space>path`), and a rename/copy carries the ORIGINAL name as
 * the next record — the destination is the one we commit. This deliberately does not use the human
 * `--short` output: it backslash-escapes non-ASCII names, and those escapes are not paths (the panel
 * decides what `git_commit` stages, so guessing around a mangled name would be the wrong kind of
 * forgiving). A name containing ` -> ` is a legal filename, which is the other reason to parse `-z`.
 */
export function changedPaths(statusOutput: string): string[] {
  const paths = new Set<string>();
  // 只丢**空**记录：改名/复制的来源是一条裸路径（没有 `XY<space>` 前缀），长度 ≤3 的短名来源
  // （根级 `db`/`a`）必须留在数组里，否则它后面那条真实改动会顶上来源的位置、被下面的 R/C 配对跳过。
  const records = statusOutput.split("\0").filter((record) => record.length > 0);
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    // 裸路径记录只可能由 R/C 配对消费，绝不当路径读：`slice(3)` 会把 `db` 读成 `""`。
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    paths.add(record.slice(3));
    if (code[0] === "R" || code[0] === "C") index += 1;
  }
  return [...paths];
}

async function writeReviewRecord(runDir: string, unitId: string, record: ReviewRecord): Promise<void> {
  try {
    const dir = path.join(runDir, "reviews");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${unitId}.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  } catch { /* the record is for audit; losing it must not change the verdict */ }
}

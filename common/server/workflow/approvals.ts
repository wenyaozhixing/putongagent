import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assetViolation } from "../../engine/agent/assets.js";

/**
 * Human decisions on a workflow's `type: human` gate, stored beside the run's `state.json` so
 * they survive a restart — the same durability the blocked run itself has.
 *
 * The run's `runDir` is keyed by Session id, so re-running the same Session finds both the paused
 * state and whatever a human has since decided.
 */

export interface Approval {
  decision: "approve" | "reject";
  at: string;
  by?: string;
  reason?: string;
  /** Paths this decision authorises for the commit that follows. The commit stages only these. */
  paths?: string[];
  /**
   * 谁签的。`human` 和 `panel` 产生写集，`ai` 不产生。
   *
   * 评审团（panel）签的写集不是「整份 git status 照抄」：它写的正好是评审员看过的那份 diff
   * （见 `review.ts`），脏树上开跑前就存在的路径会被剔除；提交时还要过每步围栏再核一次。
   * 旧记录没有这个字段，由 {@link approvalSubject} 按历史写法推定。
   */
  subject?: ApprovalSubject;
  /** 决定是从哪条入口进来的（ui / chat / api / cli），排障与审计用。 */
  via?: string;
  /** 这条记录属于哪个节点（读时从文件名取，不参与签名；仅用于核对作用域）。 */
  unit?: string;
  /**
   * 平台对这一条记录的署名（HMAC，见 {@link signApproval}）。
   *
   * 为什么需要它：这些文件躺在 Agent 自己写得进去的目录里（`sessions/workflow-runs/<session>/approvals/`），
   * 所以「有没有 `by`」根本不能证明有人真的签过——Agent 自己写一条 `{decision:"approve", paths:[...]}` 就能
   * 给自己放行提交。密钥在 Agent 的写入范围之外，签名把「记录内容」和「平台确认过的那次决定」绑在一起：
   * 内容改一个字就验不过。
   */
  attestation?: string;
}

export type ApprovalSubject = "human" | "panel" | "ai";

/**
 * 一条决定的签署主体。
 *
 * 显式写了的以显式为准；旧记录按历史写法推：评审团的记录一律带 `review-panel(...)` 的署名，
 * 没有署名的就是人自己批的（那条入口只写 human 决定）。认不出的一律归到 `ai`——宁可少提交，
 * 也不让一条来路不明的记录把提交范围放开。
 */
export function approvalSubject(approval: Approval): ApprovalSubject {
  if (approval.subject) return approval.subject;
  if (!approval.by) return "human";
  return approval.by.startsWith("review-panel") ? "panel" : "ai";
}

/**
 * 这次 run 提交的是平台源码，而不是本 Agent 的工作区吗？
 *
 * `repoRoot` 与 Agent 工作区不同 = 平台自开发 run。那里的写集边界由人的批准划定（`approvedPaths`），
 * 再加上每步围栏按仓库真实状态再核一次；再套一层「只收 Agent 资产」的白名单，只会让每一次平台改造都
 * 批不下来——今天的人真碰得到：批准接口直接 400，`git_commit` 也整单拒收。
 */
export function platformRepoRun(run: { repoRoot?: string }, agentRoot: string): boolean {
  if (!run.repoRoot) return false;
  return path.resolve(run.repoRoot) !== path.resolve(agentRoot);
}

const approvalsDir = (runDir: string): string => path.join(runDir, "approvals");
const scopeOf = (runDir: string, unitId: string): ApprovalScope => ({ run: path.basename(runDir), unit: unitId });
const fileOf = (runDir: string, unitId: string): string => path.join(approvalsDir(runDir), `${unitId}.json`);

/** The decision recorded for one unit, or null when nobody has decided yet. */
export async function readApproval(runDir: string, unitId: string, secret?: string): Promise<Approval | null> {
  try {
    const parsed = JSON.parse(await readFile(fileOf(runDir, unitId), "utf8")) as Approval;
    if (parsed?.decision !== "approve" && parsed?.decision !== "reject") return null;
    // 没有平台署名的记录不算数：这个目录 Agent 写得进，光有一条 approve 不能证明有人批过。
    // 署名还必须属于**这一条 run 的这一个节点**——从别的 run 拷来的文件验不过。
    if (!verifyApproval(parsed, secret ?? (await approvalSecret()), scopeOf(runDir, unitId))) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 批准密钥：**Agent 写不到的地方**。
 *
 * 给了 `runtimeRoot` 就用它的 `workflow-approval.key`（首次运行生成，0600）；没给（单元测试、
 * 临时引擎）就用本进程的内存密钥——那种场合没有跨进程恢复的需求，签名照样能拦手改。
 */
export async function approvalSecret(runtimeRoot?: string): Promise<string> {
  if (!runtimeRoot) return memorySecret();
  const file = path.join(runtimeRoot, "workflow-approval.key");
  const existing = (await readFile(file, "utf8").catch(() => "")).trim();
  if (existing) return existing;
  const fresh = randomBytes(32).toString("hex");
  await mkdir(runtimeRoot, { recursive: true });
  try {
    const handle = await open(file, "wx", 0o600);
    await handle.writeFile(`${fresh}\n`, "utf8");
    await handle.close();
    return fresh;
  } catch {
    // 并发首启：谁先建成文件就用谁的，绝不各用各的（那样一半的签名会验不过）。
    const raced = (await readFile(file, "utf8").catch(() => "")).trim();
    if (raced) return raced;
    throw new Error(`无法创建批准密钥：${file}`);
  }
}

let cachedMemorySecret: string | undefined;
function memorySecret(): string {
  cachedMemorySecret ??= randomBytes(32).toString("hex");
  return cachedMemorySecret;
}

/**
 * 签名覆盖的「作用域」：**哪条 run、哪个节点**。
 *
 * 不含它的后果是实测过的：把 runA 的 `approvals/git_commit.json` 拷进 runB 的同名目录，
 * 验签照样通过——于是「人看过这份产出再放行」这条唯一语义可以被一条旧签名重放绕过。
 * Agent 拿不到密钥，但它**读得到**以前 run 的批准文件、也**写得到**新 run 的 runDir，
 * 这正是 HMAC 当初要拦的那个方向（2026-11-07 review P2）。
 */
export interface ApprovalScope {
  /** run 的身份（`runDir` 的末段 = Session id）。 */
  run?: string;
  /** 决定的那个节点。 */
  unit?: string;
}

/** 签名的内容：只覆盖「这次决定说了什么」+ 作用域，不含签名本身。 */
function attestedPayload(approval: Approval, scope: ApprovalScope = {}): string {
  return JSON.stringify([
    approval.decision, approval.at, approval.by ?? "", approval.subject ?? "", approval.reason ?? "", approval.paths ?? [],
    scope.run ?? "", scope.unit ?? "",
  ]);
}

export function signApproval(approval: Approval, secret: string, scope: ApprovalScope = {}): string {
  return createHmac("sha256", secret).update(attestedPayload(approval, scope)).digest("hex");
}

/** 这条记录是不是平台自己签过的（且签的就是这条 run 的这个节点）。手写、手改、拷贝来的记录一律 false。 */
export function verifyApproval(approval: Approval, secret: string, scope: ApprovalScope = {}): boolean {
  if (!approval.attestation) return false;
  const expected = Buffer.from(signApproval(approval, secret, scope), "hex");
  const actual = Buffer.from(approval.attestation, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Records a decision, overwriting any earlier one (a re-approval after a backtrack).
 *
 * 写之前先签名：所有入口（界面、聊天、CLI）都必须走这里，否则写出来的记录不算数。
 */
export async function writeApproval(runDir: string, unitId: string, approval: Approval, secret?: string): Promise<void> {
  const key = secret ?? (await approvalSecret());
  const signed: Approval = { ...approval, attestation: signApproval(approval, key, scopeOf(runDir, unitId)) };
  await mkdir(approvalsDir(runDir), { recursive: true });
  await writeFile(fileOf(runDir, unitId), `${JSON.stringify(signed, null, 2)}\n`, "utf8");
}

/**
 * 批准范围里的非资产路径。
 *
 * `git_commit` 遇到一个非资产就把**整单**拒收（不静默跳过），而那个失败发生在批准之后的下一步、
 * 人通常看不见——所以判定要提前到人做决定的那一刻：调用方拿到这份名单就当场退回让人改，
 * 而不是先记下批准、再让运行在下一步死掉。
 */
export function nonAssetPaths(paths: string[]): string[] {
  return paths.filter((entry) => assetViolation(entry) !== undefined);
}

/**
 * Paths this run may commit, across every gate: whoever signed the decision (`human` or `panel`),
 * minus everything that was already dirty when the run started.
 *
 * 两条规则：
 *
 *  - **人签和评审团签都算**（2026-10-31 用户决定：工作流的目的是自动化，不能让每一轮都停在人面前）。
 *    评审团签的写集不是"随便签"：{@link runReviewPanel} 写的路径正好是评审员**看过的那份 diff**，
 *    没评审过的东西进不了写集；后续提交还要过每步围栏（`perimeter.ts`）按仓库真实状态再核一次。
 *  - **来路不明的记录不算**。AI 判定与认不出署名的记录都不产出写集——那是「模型给自己签字」，与
 *    评审团「三个独立评审员看过并投票」不是一回事。
 */
export interface ApprovedPathsOptions {
  /** 流程定义里的 `writeset`：human = 只有人签算数；panel = 评审团通过即签写集。 */
  writeset?: "human" | "panel";
  /** 批准密钥；不给则用进程内密钥。 */
  secret?: string;
}

export async function approvedPaths(runDir: string, options: ApprovedPathsOptions = {}): Promise<string[]> {
  return (await inspectApprovals(runDir, options)).paths;
}

/**
 * 写集，以及**哪些记录被拒收、为什么**。
 *
 * 拒收不能静默：提交范围少一条的后果是「这一步什么都没提交」或「提交了一半」，两者都要
 * 立刻在运行日志里看到原因，而不是等人去猜为什么写集是空的。
 */
export async function inspectApprovals(runDir: string, options: ApprovedPathsOptions = {}): Promise<{ paths: string[]; unusable: string[] }> {
  const secret = options.secret ?? (await approvalSecret());
  const unusable: string[] = [];
  const paths = new Set<string>();
  for (const approval of await readApprovals(runDir)) {
    if (approval.decision !== "approve") continue;
    if (!verifyApproval(approval, secret, scopeOf(runDir, approval.unit ?? ""))) {
      unusable.push(`有一条批准记录没有平台署名（手写或改过）：${approval.by ?? "无署名"} @ ${approval.at}`);
      continue;
    }
    const subject = approvalSubject(approval);
    if (!subjectAllowed(subject, options.writeset)) {
      unusable.push(`这条批准的主体是 ${subject}，而本流程声明的 writeset 是 ${options.writeset ?? "human/panel 皆可"}`);
      continue;
    }
    for (const entry of approval.paths ?? []) if (entry.trim()) paths.add(entry.trim());
  }
  return { paths: [...paths], unusable };
}

/**
 * 哪个主体有权划定提交范围。
 *
 * 缺省是 `human`，不是「人签和评审团签都算」。原因很硬：评审团的三票可以全由**同一个 Agent** 的
 * 三个会话投出来（那叫自评），所以「评审团通过」本身不构成独立同意。要让评审团签写集，必须在流程
 * 定义里显式写 `writeset: panel`——那一行就是作者声明「这个流程不进人的门槛」，也是审计时要看的
 * 那一行。反过来，旧流程（没写这一行）行为不变：提交范围仍然只有人能划。
 */
function subjectAllowed(subject: ApprovalSubject, writeset?: "human" | "panel"): boolean {
  if (subject === "ai") return false;
  if (writeset === "panel") return true;
  return subject === "human";
}

/** Every decision recorded in this run, oldest first. */
export async function readApprovals(runDir: string): Promise<Approval[]> {
  const files = await readdir(approvalsDir(runDir)).catch(() => [] as string[]);
  const approvals: Approval[] = [];
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    try {
      const parsed = JSON.parse(await readFile(path.join(approvalsDir(runDir), file), "utf8")) as Approval;
      // `unit` 不参与签名，它是「这个文件是哪个节点的」——验签的 scope 从文件名取，
      // 于是把 A 的批准拷到 B 的目录里，无论文件名对不对都验不过。
      if (parsed?.decision === "approve" || parsed?.decision === "reject") approvals.push({ ...parsed, unit: path.basename(file, ".json") });
    } catch { /* ignore an unreadable decision file */ }
  }
  return approvals.sort((left, right) => String(left.at).localeCompare(String(right.at)));
}

/**
 * 人最近一次亲自写下的补充（回答澄清问题时的解释、批准时附加的条件）。
 *
 * 它必须回到下一步的提示里：人在聊天里或 CLI 里回答了一个澄清问题，那个答案除了这里没有
 * 别的地方会把它带给下一个步骤，于是流程会反复问同一个问题，或者自己编一个答案。
 */
export async function latestHumanNote(runDir: string, secret?: string): Promise<string | undefined> {
  const key = secret ?? (await approvalSecret());
  const approvals = (await readApprovals(runDir))
    .filter((approval) => approvalSubject(approval) === "human" && approval.decision === "approve" && verifyApproval(approval, key, scopeOf(runDir, approval.unit ?? "")));
  const note = approvals.reverse().find((approval) => typeof approval.reason === "string" && approval.reason.trim().length > 0);
  return note?.reason?.trim() || undefined;
}

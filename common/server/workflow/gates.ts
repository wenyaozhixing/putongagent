import { readFile } from "node:fs/promises";
import type { ModelConnection } from "../../engine/model-connections/types.js";
import { runToResult } from "../../engine/runtime/index.js";
import type { RuntimeAdapter } from "../../engine/runtime/index.js";
import type { CheckContext, Criteria, GateResult, GateVerdict, WorkflowDefinition, WorkflowUnit } from "../../engine/workflow/index.js";
import { runPlatformCheck, PLATFORM_CHECKS, verificationScripts } from "../../engine/workflow/index.js";
import { runArtifactDir, stepArtifactPath } from "./artifacts.js";

/**
 * Gate evaluation is platform-side by design (workflow design §5): the Agent decides how to
 * perform an Action, but must not certify whether its own work passed a Gate. So the platform
 * either runs a deterministic check it can verify itself, or runs a SEPARATE judge call — never
 * a flag the Agent writes into its own output.
 */

export interface GateContext {
  /** The `check` name the workflow author wrote, e.g. `goal_clear` or `agent_assets_changed`. */
  check: string;
  /** For BRANCH gates: the token set the judge may choose from. */
  branches?: string[];
  unit: WorkflowUnit;
  workflow: WorkflowDefinition;
  /** The output the step produced (what the Agent said/did in this unit). */
  actionOutput: string;
  variables: Record<string, unknown>;
  /** spec 3 `judge: ai`：判据库条目（通过条件 + 必读证据）。 */
  criteria?: Criteria;
}

export interface GateEnvironment {
  agentRoot: string;
  /** The Session the run owns — the step artifacts (and the reply) belong to it. */
  sessionId: string;
  /** The Agent's own git work tree — every Agent has one, the meta-agent included (it lives in `agents/`). */
  gitRoot: string;
  /** Agent revision when the run started — the baseline for `revision_created`. */
  baseRevision: string;
  runtime: RuntimeAdapter;
  model?: string;
  connections: ModelConnection[];
}

export type DeterministicCheck = (context: GateContext, env: GateEnvironment) => Promise<GateResult>;

/** 平台检查器要的上下文：这一步在哪个仓库、产出目录在哪、本步声明了哪些文件。 */
export function checkContext(context: GateContext, env: GateEnvironment): CheckContext {
  const workflowId = context.workflow.id ?? context.workflow.name;
  return {
    gitRoot: env.gitRoot,
    agentRoot: env.agentRoot,
    baseRevision: env.baseRevision,
    stepArtifact: stepArtifactPath(env.agentRoot, env.sessionId, workflowId, context.unit.id),
    artifactDir: runArtifactDir(env.agentRoot, env.sessionId),
    outputs: context.unit.outputs,
  };
}

/**
 * Checks the platform can answer from its own state, without asking a model.
 *
 * 真实现全部在 `engine/workflow/checks.ts`（`platform check <name>` 与旧方言的 `check: <name>` 走同一段
 * 代码）。这里只是把「旧方言的 check 名」接到那批检查器上——迁移期两种写法必须给出同一个答案，
 * 否则迁移本身就改变了行为。
 */
export const DETERMINISTIC_CHECKS: Record<string, DeterministicCheck> = Object.fromEntries(
  Object.keys(PLATFORM_CHECKS).map((name) => [
    name,
    async (context: GateContext, env: GateEnvironment): Promise<GateResult> => {
      const outcome = await runPlatformCheck(name, checkContext(context, env));
      return { verdict: outcome.ok ? "PASS" : "FAIL", detail: outcome.output };
    },
  ]),
);

export { verificationScripts };

/** Evaluate one Gate. Deterministic checks win; everything else is judged by a separate call. */
export async function evaluateGate(context: GateContext, env: GateEnvironment): Promise<GateResult> {
  const deterministic = DETERMINISTIC_CHECKS[context.check];
  if (deterministic) {
    try {
      return await deterministic(context, env);
    } catch (error) {
      return { verdict: "FAIL", detail: `check '${context.check}' errored: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (!context.check && !context.criteria) return { verdict: "FAIL", detail: "gate has no check name and no criteria" };
  return judge(context, env);
}

async function judge(context: GateContext, env: GateEnvironment): Promise<GateResult> {
  const prompt = await buildJudgePrompt(context, env);
  const session = await env.runtime.createSession({
    agentPath: env.agentRoot,
    agentRevision: env.baseRevision,
    connections: env.connections,
    model: env.model,
  });
  try {
    const result = await runToResult(env.runtime, session, { prompt, timeoutSeconds: 600 });
    if (result.status !== "success") return { verdict: "FAIL", detail: `gate judge did not complete (${result.status}): ${result.content.slice(0, 200)}` };
    return parseVerdict(result.content, context.branches);
  } finally {
    try { await env.runtime.disposeSession?.(session.id); } catch { /* best-effort */ }
  }
}

/** A step's structured record can be long; cap it so one runaway file cannot flood the judge. */
const MAX_ARTIFACT_CHARS = 20_000;

/**
 * The step's structured output, read from the file the step was told to write. Missing or empty
 * means the step did not (or could not) write one — the judge then falls back to the reply alone,
 * exactly as it behaved before artifacts existed, so an uncooperative step is never judged on nothing.
 */
export async function readStepArtifact(context: GateContext, env: GateEnvironment): Promise<{ file: string; text: string }> {
  const workflowId = context.workflow.id ?? context.workflow.name;
  const file = stepArtifactPath(env.agentRoot, env.sessionId, workflowId, context.unit.id);
  const text = await readFile(file, "utf8").catch(() => "");
  return { file, text: text.trim().slice(0, MAX_ARTIFACT_CHARS) };
}

/**
 * 证据必须先存在，才谈得上判定。
 *
 * `judge: ai` 的节点声明了 `evidence`，那是「判定器必须看到的材料」。材料没交就判定，等于让判定器
 * 凭空相信一段自述——所以这里先核文件，缺一个就直接 FAIL，连模型都不叫。
 */
export async function missingEvidence(context: GateContext, env: GateEnvironment): Promise<string[]> {
  const declared = context.unit.gate?.evidence ?? context.criteria?.evidence ?? [];
  if (!declared.length) return [];
  const dir = runArtifactDir(env.agentRoot, env.sessionId);
  const missing: string[] = [];
  for (const name of declared) {
    const text = await readFile(`${dir}/${name}`, "utf8").catch(() => "");
    if (!text.trim()) missing.push(name);
  }
  return missing;
}

async function buildJudgePrompt(context: GateContext, env: GateEnvironment): Promise<string> {
  const branches = context.branches?.length
    ? `这次判定是一个分支 Gate：verdict 必须从这些结论里选一个：${context.branches.join(" | ")}`
    : `verdict 只能是 PASS 或 FAIL。`;
  const variables = Object.keys(context.variables).length ? JSON.stringify(context.variables, null, 2) : "(无)";
  const artifact = await readStepArtifact(context, env);
  // The reply is the step's own words; the artifact is the record it was told to write. The judge
  // treats the record as authoritative but keeps the reply, which is all there is for a step that
  // ignored the file convention (or wrote nothing).
  const record = artifact.text
    ? [`本步的结构化产出（落盘工件 ${artifact.file}，以此为准）：`, artifact.text]
    : ["本步的结构化产出工件：未落盘（以下只依据回复判断）。"];
  const criteria = context.criteria
    ? [
        `判据（${context.criteria.name}${context.criteria.description ? `：${context.criteria.description}` : ""}），逐条核对：`,
        ...context.criteria.pass_when.map((line, index) => `${index + 1}. ${line}`),
        "",
      ]
    : [];
  return [
    "你是工作流 Gate 的独立判定器。你不执行任务，只判断下面某一步的产出是否满足验收条件。",
    "",
    `工作流：${context.workflow.name}`,
    `步骤：${context.unit.id}`,
    ...(context.criteria ? [] : [`验收条件（check）：${context.check}`]),
    ...criteria,
    branches,
    "",
    "当前上下文变量：",
    variables,
    "",
    "本步的回复：",
    context.actionOutput.trim() || "(无输出)",
    "",
    ...record,
    "",
    "只输出一行 JSON，不要任何额外文字：",
    '{"verdict":"<结论>","reason":"<不超过 20 字的理由>"}',
  ].join("\n");
}

/** Parse the judge's reply, tolerating a bare JSON object or a lone PASS/FAIL token. */
export function parseVerdict(text: string, branches?: string[]): GateResult {
  let verdict = "";
  let reason = "";
  const json = /\{[\s\S]*\}/.exec(text);
  if (json) {
    try {
      const parsed = JSON.parse(json[0]) as { verdict?: unknown; reason?: unknown };
      verdict = String(parsed.verdict ?? "").trim();
      reason = String(parsed.reason ?? "").trim();
    } catch { /* fall through to token scan */ }
  }
  if (!verdict) verdict = (/\b(PASS|FAIL)\b/i.exec(text)?.[1] ?? "").toUpperCase();
  if (!verdict) return { verdict: "FAIL", detail: "gate judge returned no verdict" };

  if (branches?.length) {
    const hit = branches.find((branch) => branch.toLowerCase() === verdict.toLowerCase());
    if (hit) return { verdict: hit as GateVerdict, detail: reason || undefined };
    // 判定器说 fail / reject 是一个**正常的否定结论**，不是答非所问：必须保留它的理由。
    // 以前这里把 reason 丢掉，日志只剩 `judge returned 'fail', not one of: pass` —— 既像崩溃，
    // 又恰好删掉了唯一有用的信息（为什么不过）。
    if (/^(fail|failed|reject|rejected|deny|denied|no|false)$/i.test(verdict)) {
      return { verdict: "FAIL", detail: reason || undefined };
    }
    return { verdict: "FAIL", detail: `judge returned '${verdict}', not one of: ${branches.join(", ")}${reason ? `：${reason}` : ""}` };
  }
  const upper = verdict.toUpperCase();
  if (upper === "PASS" || upper === "FAIL") return { verdict: upper, detail: reason || undefined };
  // 判定器给了一个这个节点不认识的结论（如 abort）：不能当成 PASS，也要把那个词写进理由里，
  // 否则排障时只能看到一句「没通过」，看不出是模型答非所问还是流程写错了。
  return { verdict: "FAIL", detail: `判定给出 ${verdict}（这个节点只接受 PASS / FAIL）${reason ? `：${reason}` : ""}` };
}

export type { WorkflowDefinition, WorkflowUnit };

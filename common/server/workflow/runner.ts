import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Agent } from "../../engine/agent/types.js";
import { resolveWorkflowDir } from "../../engine/agent/reference.js";
import type { AgentRepository } from "../../engine/agent/repository.js";
import type { ModelConnectionStore } from "../../engine/model-connections/store.js";
import type { PermissionPreset, RuntimePermissionConfig, RuntimeProfile, RuntimeRegistry } from "../../engine/runtime/index.js";
import { clampPermissionPreset, DEFAULT_PERMISSION_PRESET } from "../../engine/runtime/index.js";
import { ApiError } from "../http.js";
import type { SessionService } from "../../engine/session/service.js";
import { GitRepository } from "../../engine/storage/git.js";
import { loadCriteria, loadWorkflow, runPlatformCheck, WorkflowEngine } from "../../engine/workflow/index.js";
import type {
  ActionContext,
  ActionDefinition,
  ActionResult,
  GateDefinition,
  GateHandler,
  GateResult,
  RunStatus,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowUnit,
} from "../../engine/workflow/index.js";
import { approvalSecret, approvedPaths, approvalSubject, latestHumanNote, readApproval } from "./approvals.js";
import type { ApprovedPathsOptions } from "./approvals.js";
import { runArtifactDir, stepArtifactPath } from "./artifacts.js";
import { isYamlArtifact, YAML_ARTIFACT_MAX_BYTES, yamlProblem } from "../../engine/workflow/yaml-artifact.js";
import { checkContext, evaluateGate, missingEvidence, type GateContext, type GateEnvironment } from "./gates.js";
import { createUnitPerimeter } from "./perimeter.js";
import { acquireRunLock } from "./lock.js";
import { runReviewPanel } from "./review.js";
import { loadRollbackBaseline, rollbackChanges } from "./rollback.js";

/**
 * Runs one Workflow as ONE Session of ONE Agent.
 *
 * This is the bridge the design always assumed but never had: the Agent (or a human, or a
 * schedule) decides to run a Workflow, and the platform executes it — driving every model step
 * through the SAME Session so the conversation stays continuous. A step is never a throwaway
 * side session; the Agent already owns its Skills and uses them in its own context.
 */

export interface WorkflowRunnerDeps {
  agents: AgentRepository;
  sessions: SessionService;
  runtimes: RuntimeRegistry;
  modelConnections: ModelConnectionStore;
  runtimeProfile: RuntimeProfile;
  /**
   * 平台数据根（`runtime/`）。批准密钥存在这里，所以**它必须在 Agent 写不到的地方**：
   * 密钥要是能被 Agent 读到，Agent 就能给自己的批准记录签名，那层签名就白加了。
   */
  runtimeRoot?: string;
}

export interface RunWorkflowOptions {
  agent: string;
  workflow: string;
  goal: string;
  successCriteria?: string[];
  /** Reuse an existing Session instead of starting a fresh one. */
  sessionId?: string;
  runDir?: string;
  maxSteps?: number;
  onEvent?: (event: WorkflowEvent) => void;
  /** Continue a run that stopped on a human gate instead of starting from the beginning. */
  resume?: boolean;
  /**
   * Repository/working dir this run operates on. Defaults to the Agent's own workspace. A platform
   * self-development run points it at the platform source checkout, so the Git the run commits to
   * and the cwd its `command` actions run in are that repo — not the Agent workspace.
   */
  repoRoot?: string;
  /**
   * Unit to start at on a FRESH run (ignored when resuming). Lets a caller re-run the tail of a long
   * workflow — verification → review → commit — without repeating the analysis/implementation units.
   */
  from?: string;
  /**
   * Runtime/model/permissions for the Session this run starts. Omitted values fall back to the
   * Agent's `runtime.yaml`, then the platform default. Never consulted when `sessionId` reuses a
   * Session — that one already owns its Runtime and model, and the run route refuses the two
   * together rather than dropping the override without saying so.
   */
  sessionConfig?: WorkflowSessionOverride;
}

/**
 * Explicit Session settings for a Workflow run, overriding the Agent's own `runtime.yaml`.
 *
 * `permissions` is a request rather than a command: it may narrow the new Session but never widen it
 * past what the Agent already has, and it can never touch `approval`.
 */
export interface WorkflowSessionOverride {
  runtime?: string;
  model?: string;
  permissions?: PermissionPreset;
}

export interface WorkflowRunResult {
  status: RunStatus;
  sessionId: string;
  currentUnit: string | null;
  variables: Record<string, unknown>;
  runDir: string;
  lastError?: string;
}

export async function runWorkflow(deps: WorkflowRunnerDeps, options: RunWorkflowOptions): Promise<WorkflowRunResult> {
  const agent = await deps.agents.load(options.agent);
  // 仓库级互斥：两个 run 落在同一个仓库上会改同一批文件，且一方的回退会撤掉另一方的改动
  // （实测：两个 self-evolve 并行，B 的提交让 A 被判越界）。这里拿不到锁就直接失败，不排队。
  const lock = await acquireRunLock({ gitRoot: options.repoRoot ?? agent.root, sessionId: options.sessionId ?? "-", workflow: options.workflow });
  try {
    return await executeWorkflow(deps, options, agent);
  } finally {
    await lock.release();
  }
}

async function executeWorkflow(deps: WorkflowRunnerDeps, options: RunWorkflowOptions, agent: Agent): Promise<WorkflowRunResult> {
  // 流程定义可能来自资产引用（新建的 Agent 不复制元智能体的 workflows）：先解析真实落点再加载。
  const workflowDir = await resolveWorkflowDir(agent.root, agent.manifest, options.workflow) ?? path.join(agent.root, "workflows", options.workflow);
  const workflow = await loadWorkflow(workflowDir);

  const session = options.sessionId ? await deps.sessions.get(options.sessionId) : await createSessionFor(deps, agent, options.sessionConfig);
  const runtime = deps.runtimes.has(session.runtime) ? deps.runtimes.get(session.runtime) : deps.runtimes.get(deps.runtimeProfile.provider);
  const connections = await deps.modelConnections.listForRuntime();
  // One root for both Git and command actions. Run state (`runDir`) still lives with the Agent, so a
  // platform-dev run's journal travels with the Agent while its commits land in the platform repo.
  const repoRoot = options.repoRoot ?? agent.root;
  // `revision_created` has to compare against the repo this run actually commits to. For a
  // platform-dev run that is the platform checkout, whose HEAD has nothing to do with the Agent
  // workspace revision — comparing them would make the check pass every time.
  const baseRevision = repoRoot === agent.root ? agent.revision : await new GitRepository(repoRoot).currentRevision().catch(() => agent.revision);
  const env: GateEnvironment = {
    agentRoot: agent.root,
    sessionId: session.id,
    gitRoot: repoRoot,
    baseRevision,
    runtime,
    model: session.model,
    connections,
  };
  // 批准签名密钥与「谁能签写集」都定在这里：前者出平台数据根（Agent 写不到），后者出流程定义。
  const secret = await approvalSecret(deps.runtimeRoot);
  const approvalOptions: ApprovedPathsOptions = { secret, ...(workflow.writeset ? { writeset: workflow.writeset } : {}) };

  // Keyed by Session id, so a resume finds the paused state.json and any approval recorded since.
  const runDir = options.runDir ?? path.join(agent.root, "sessions", "workflow-runs", session.id);
  // 一份极小的 run 元数据：`state.json` 里只有 workflow 名与状态，没有 agent / sessionId / repoRoot，
  // 而平台重启后要靠这几项把停在人工门的 run 认回来（`WorkflowRunService.hydrate`）。
  // 写失败不影响开跑：缺它最坏是重启后那条 run 认不回来（与没有 hydrate 之前一样）。
  await mkdir(runDir, { recursive: true })
    .then(() => writeFile(path.join(runDir, "run.json"), `${JSON.stringify({ agent: agent.name, workflow: workflow.id, sessionId: session.id, repoRoot, startedAt: new Date().toISOString() }, null, 2)}\n`, "utf8"))
    .catch(() => undefined);
  // 每步之后的围栏：写集越界、定义被改。基线在这里取（续跑时重新取，自然对上当前状态）。
  // 本轮自己提交出的 revision：围栏拿它判归属，别的进程的提交不再算到本轮头上。
  const ownCommits = new Set<string>();
  const perimeter = await createUnitPerimeter({
    gitRoot: repoRoot,
    workflowFile: path.join(workflowDir, "workflow.yaml"),
    approvedPaths: () => approvedPaths(runDir, approvalOptions),
    ownCommits: () => ownCommits,
  }).catch(() => undefined);
  // 回退的边界：开跑那一刻已经脏的路径不归本轮负责。续跑读回原来那份（重拍会把本轮的改动当成「本来就有」）。
  const rollbackBaseline = await loadRollbackBaseline(repoRoot, runDir).catch(() => [] as string[]);
  const actionHandlers = {
    skill: (action: ActionDefinition, context: ActionContext): Promise<ActionResult> => runStep(deps, session.id, agent.root, workflow, action, context, options.goal),
    platform: (action: ActionDefinition, context: ActionContext): Promise<ActionResult> => runPlatformAction(action, context, env.gitRoot, runDir, approvalOptions, agent.root, () => rollbackBaseline, (sha) => ownCommits.add(sha)),
  };
  /**
   * `platform <子命令>`：平台内置命令的执行器。
   *
   * 它是「一条命令」，所以照样用退出码判定；区别是执行者是平台自己——不拼 shell、不走 PATH、
   * Windows 上行为一样，模型也没法伪造它的退出码。
   */
  const platformCommand = async (name: string, args: string[], unit: WorkflowUnit): Promise<ActionResult> => {
    if (name === "check") {
      const checkName = args[0] ?? "";
      const outcome = await runPlatformCheck(checkName, checkContext({ check: checkName, unit, workflow, actionOutput: "", variables: {} }, env));
      return { ok: outcome.ok, output: outcome.output };
    }
    if (name === "commit") {
      const message = flagsOf(args).message;
      return runPlatformAction({ target: "git_commit", input: message ? { message } : {} }, { unit, workflow, variables: {} } as ActionContext, env.gitRoot, runDir, approvalOptions, agent.root, () => rollbackBaseline, (sha) => ownCommits.add(sha));
    }
    if (name === "rollback") {
      return runPlatformAction({ target: "git_rollback" }, { unit, workflow, variables: {} } as ActionContext, env.gitRoot, runDir, approvalOptions, agent.root, () => rollbackBaseline);
    }
    return { ok: false, output: `未知的平台命令：platform ${name}（可用：check / commit / rollback）` };
  };
  const gateHandlers: Record<string, GateHandler> = {
    result: (gate: GateDefinition | undefined, action: ActionResult, context: ActionContext) => evaluateGate(toGateContext(gate, action, context), env),
    // spec 3 `judge: ai`：判据来自判据库，判定由一个独立会话做，证据文件缺了就直接失败。
    ai: async (gate: GateDefinition | undefined, action: ActionResult, context: ActionContext): Promise<GateResult> => {
      const criteriaName = typeof gate?.criteria === "string" ? gate.criteria : "";
      if (!criteriaName) return { verdict: "FAIL", detail: "judge: ai 没有 criteria" };
      let criteria;
      try {
        criteria = await loadCriteria(criteriaName, agent.root);
      } catch (error) {
        return { verdict: "FAIL", detail: error instanceof Error ? error.message : String(error) };
      }
      const gateContext: GateContext = { ...toGateContext(gate, action, context), criteria };
      const missing = await missingEvidence(gateContext, env);
      // 证据没交就不判：让判定器凭空相信一段自述，等于没有判定。
      if (missing.length) return { verdict: "FAIL", detail: `判定前缺少证据文件：${missing.join(", ")}（目录 ${runArtifactDir(agent.root, session.id)}）` };
      return evaluateGate(gateContext, env);
    },
    // spec 3 `judge: panel`：配置在节点的 `panel:` 里，摊平后交给同一个评审团实现。
    panel: (gate: GateDefinition | undefined, action: ActionResult, context: ActionContext): Promise<GateResult> =>
      runReviewPanel({ ...(gate ?? {}), ...((gate?.panel ?? {}) as Record<string, unknown>) } as unknown as GateDefinition, action, context, reviewEnv, runDir),
    review: (gate: GateDefinition | undefined, action: ActionResult, context: ActionContext): Promise<GateResult> => runReviewPanel(gate, action, context, reviewEnv, runDir),
  };
  // Multi-Agent review approval: `type: review` gates, replacing a human decision for platform
  // self-development and scheduled runs.
  const reviewEnv = { ...env, agentName: agent.name, agents: deps.agents, secret };
  const reviewGate: GateHandler = (gate: GateDefinition | undefined, action: ActionResult, context: ActionContext) => runReviewPanel(gate, action, context, reviewEnv, runDir);
  // Injected unconditionally: the engine defaults an unhandled `type: human` gate to PASS, which
  // would silently let a run through without any human decision.
  const humanGate: GateHandler = async (_gate, _action, context) => {
    const approval = await readApproval(runDir, context.unit.id, secret);
    if (!approval) return { verdict: "BLOCKED", detail: `waiting for human approval: ${context.unit.id}` };
    // 只有人签的决定能过人工门。评审团 / AI 的意见只表示「这一步可以过」，不表示「人可以不必看」。
    if (approvalSubject(approval) !== "human") {
      return { verdict: "BLOCKED", detail: `waiting for HUMAN approval: ${context.unit.id}（${approvalSubject(approval)} 签的不算）` };
    }
    if (approval.decision === "reject") return { verdict: "ABORT", detail: approval.reason ?? "rejected by human" };
    return { verdict: "PASS", detail: "approved by human" };
  };

  const engine = new WorkflowEngine({ runDir, workdir: repoRoot, // 子流程按 `workflowRoot` 相对解析，所以它必须跟着流程定义走（被引用时在元智能体那边）。
    workflowRoot: path.dirname(workflowDir), maxSteps: options.maxSteps ?? 500, actionHandlers, gateHandlers, humanGate, reviewGate, platformCommand, artifactDir: runArtifactDir(agent.root, session.id), resume: options.resume, from: options.from, onEvent: options.onEvent, ...(perimeter ? { unitPerimeter: (unit) => perimeter.check(unit.id) } : {}) });
  const input: Record<string, unknown> = { goal: options.goal, ...(options.successCriteria ? { success_criteria: options.successCriteria } : {}) };
  // 人刚做的决定（CLI 的 `--reason`、聊天里那句补充）只落在 approvals 文件里；不带进上下文，
  // 下一个步骤就看不到它——流程会反复问同一个问题，或自己编一个答案填空。
  const humanNote = options.resume ? await latestHumanNote(runDir, secret) : undefined;
  if (humanNote) input.human_note = humanNote;
  const state = await engine.run(workflow, input);

  // 失败即回退：这是 run 级的保证，不是某条边上的选择。评审没过只是失败的一种——fix 重试用尽、
  // verify 回退耗尽、动作报错、maxSteps 超限，全都会留下一个脏工作区；只挂评审这一条边，等于
  // 把「撤干净」交给流程作者按边去拼。`blocked`（等人批）不回退：那些改动正是要给人看的。
  // 两种来源：旧方言流程用 `action.set` 写进 context 的标记（保留兼容），以及平台回退动作自己声明的
  // `state.rolledBack`（spec 3 删掉 set 之后唯一可行的表达方式）。
  const rolledBackByFlow = state.context.rolled_back === true || state.rolledBack === true;
  let lastError = state.lastError;
  let status: RunStatus = state.status;
  if (!rolledBackByFlow && (status === "failed" || status === "aborted")) {
    const outcome = await rollbackChanges({ gitRoot: repoRoot, runDir, baseline: rollbackBaseline }).catch((error: unknown) => ({
      ok: false,
      detail: `回退失败：${error instanceof Error ? error.message : String(error)}`,
      reverted: [],
      quarantined: [],
      skipped: [],
      leftover: [],
    }));
    await writeFile(path.join(runDir, "rollback.json"), `${JSON.stringify({ at: new Date().toISOString(), auto: true, ...outcome }, null, 2)}\n`, "utf8").catch(() => undefined);
    if (outcome.reverted.length || outcome.quarantined.length || outcome.leftover.length) lastError = `${lastError ?? "run failed"}；改动已回退：${outcome.detail}`;
  }
  // 流程自己走了回退单元（review 没过 → rollback → report）：终态不能报 passed，那会被读成「成功交付」。
  if (rolledBackByFlow && status === "passed") {
    status = "aborted";
    lastError = "本轮改动已被回退，未提交（详见 runDir/rollback.json）";
  }

  return { status, sessionId: session.id, currentUnit: state.currentUnit, variables: state.context, runDir, ...(lastError ? { lastError } : {}) };
}

/** Create the Session a run will own, so a caller can return its id before the run finishes and
 *  let the UI watch it live over that Session's SSE stream. */
export async function createWorkflowSession(deps: WorkflowRunnerDeps, agentName: string, session?: WorkflowSessionOverride) {
  return createSessionFor(deps, await deps.agents.load(agentName), session);
}

/**
 * Platform-owned actions a Workflow may invoke. Only `git_commit` is implemented: it stages the
 * paths a human approved (never `add --all`) and commits them, leaving a revision behind.
 */
async function runPlatformAction(action: ActionDefinition, context: ActionContext, gitRoot: string, runDir: string, approvalOptions: ApprovedPathsOptions = {}, agentRoot?: string, baseline?: () => string[], onCommitted?: (sha: string) => void): Promise<ActionResult> {
  const target = typeof action.target === "string" ? action.target : "";
  if (target === "git_rollback") {
    // 流程里显式写的回退单元。语义与 run 失败时的自动回退完全相同（同一个实现），
    // 区别只在于「谁决定回退」：这里由流程定义，失败时由平台兜底。
    const outcome = await rollbackChanges({ gitRoot, runDir, baseline: baseline?.() ?? [] });
    await writeFile(path.join(runDir, "rollback.json"), `${JSON.stringify({ at: new Date().toISOString(), auto: false, unit: context.unit.id, ...outcome }, null, 2)}\n`, "utf8").catch(() => undefined);
    // 真的撤掉了就声明出去：回退过改动的 run 不能以 passed 结束（`rolledBack` 由引擎记账，
    // 终态判定见本文件末尾）。回退失败 / 有 leftovers 时不算，那等于没撤干净。
    return { ok: outcome.ok, output: outcome.detail, ...(outcome.ok ? { rolledBack: true } : {}) };
  }
  if (target !== "git_commit") return { ok: false, output: `platform action '${target || "unknown"}' is not implemented` };

  const paths = await approvedPaths(runDir, approvalOptions);
  if (!paths.length) {
    // Name the actual changes so the human knows what to approve next time, instead of a bare refusal.
    const { output } = await new GitRepository(gitRoot).status().catch(() => ({ output: "" }));
    const changed = output.split("\n").map((line) => line.slice(3).trim()).filter(Boolean);
    const hint = changed.length ? `changed paths: ${changed.join(", ")}` : "the workspace has no changes";
    return { ok: false, output: `git_commit refused: no approved paths — approve the run with \`paths\` first (${hint})` };
  }
  const input = (action.input ?? {}) as Record<string, unknown>;
  const message = typeof input.message === "string" && input.message.trim() ? input.message.trim() : `${context.workflow.name}: ${context.unit.id}`;
  try {
    const git = new GitRepository(gitRoot);
    // 资产白名单只对 Agent 自己的工作区成立。平台自开发 run 提交的是平台源码（`common/**`），
    // 按资产白名单走会被全量拒收——那里的写集边界由人的批准划定（`approvedPaths`），平台侧还有
    // 每步围栏按仓库真实状态再核一次。
    const agentWorkspace = !agentRoot || path.resolve(agentRoot) === path.resolve(gitRoot);
    if (agentWorkspace) await git.addPaths(paths);
    else await git.addSourcePaths(paths);
    const sha = await git.commit(message);
    // 先记账再返回：围栏要靠这份账区分「本轮的提交」和「别的进程的提交」。
    onCommitted?.(sha);
    return { ok: true, output: `committed ${sha.slice(0, 7)} (${paths.length} path(s))` };
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
}

/** `platform commit --message "..."` → `{message: "..."}`。只认 `--key value` 与 `--key=value` 两种写法。 */
function flagsOf(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) continue;
    const body = arg.slice(2);
    const equals = body.indexOf("=");
    if (equals >= 0) {
      flags[body.slice(0, equals)] = body.slice(equals + 1);
      continue;
    }
    const next = args[index + 1];
    if (next && !next.startsWith("--")) {
      flags[body] = next;
      index += 1;
    } else {
      flags[body] = "true";
    }
  }
  return flags;
}

async function createSessionFor(deps: WorkflowRunnerDeps, agent: Agent, override: WorkflowSessionOverride = {}) {
  // An explicitly requested Runtime that is not registered is a hard error: silently falling back
  // would run the whole Workflow on a Runtime nobody asked for, and the run looks normal.
  if (override.runtime && !deps.runtimes.has(override.runtime)) {
    throw new ApiError(400, `Runtime not available: ${override.runtime} (registered: ${deps.runtimes.names().join(", ")})`);
  }

  const configured = override.runtime ?? agent.runtime?.provider;
  const runtime = configured && deps.runtimes.has(configured) ? configured : deps.runtimeProfile.provider;
  // The Agent's own model was chosen for the Agent's own Runtime, so it means something only while
  // that Runtime is the one in use. A caller's explicit model always stands, whatever the Runtime —
  // it is the one field nobody else could have picked for them.
  const runtimeIsTheAgents = runtime === agent.runtime?.provider;
  const model = override.model ?? (runtimeIsTheAgents ? agent.runtime?.model : undefined) ?? deps.runtimeProfile.model;

  const agentPermissions = agent.runtime?.permissions;
  const permissions: RuntimePermissionConfig | undefined = override.permissions
    ? { preset: clampPermissionPreset(override.permissions, agentPermissions?.preset ?? DEFAULT_PERMISSION_PRESET), approval: agentPermissions?.approval ?? "never" }
    : agentPermissions;

  return deps.sessions.create({
    agent: agent.name,
    agentRoot: agent.root,
    agentRevision: agent.revision,
    runtime,
    model,
    ...(permissions ? { permissions } : {}),
  });
}

/** One Workflow step = one turn in the Agent's Session, telling it which Skill to apply. */
async function runStep(
  deps: WorkflowRunnerDeps,
  sessionId: string,
  agentRoot: string,
  workflow: WorkflowDefinition,
  action: ActionDefinition,
  context: ActionContext,
  goal: string,
): Promise<ActionResult> {
  const artifactPath = stepArtifactPath(agentRoot, sessionId, workflow.id ?? workflow.name, context.unit.id);
  // Clear the previous attempt first: a retry that writes nothing must not be judged on a stale
  // record from the attempt before it.
  await rm(artifactPath, { force: true }).catch(() => { /* best-effort */ });
  const prompt = stepPrompt(workflow, action, context, goal, artifactPath, runArtifactDir(agentRoot, sessionId));
  const outcome = await deps.sessions.startSendAndWait(sessionId, prompt);
  if (outcome.kind === "completed") {
    const problem = await artifactProblem(artifactPath);
    if (problem) return { ok: false, output: `产物 ${path.basename(artifactPath)} 不是合法 YAML：${problem}` };
    return { ok: true, output: outcome.content };
  }
  if (outcome.kind === "error") return { ok: false, output: `step failed: ${outcome.message}` };
  return { ok: false, output: "step cancelled" };
}

/**
 * 平台推给模型的那个产出文件若是 YAML，就必须是平台能读回来的 YAML。
 *
 * 这里只判「写了但读不回来」：文件不存在是另一件事（单元声明了 outputs 时由 checkOutputs 管），
 * 不在这一步里重复报错。超过尺寸上限的不解析，不拿格式去卡大文件。
 */
async function artifactProblem(file: string): Promise<string | undefined> {
  if (!isYamlArtifact(file)) return undefined;
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile() || info.size === 0 || info.size > YAML_ARTIFACT_MAX_BYTES) return undefined;
  const text = await readFile(file, "utf8").catch(() => "");
  return text.trim() ? yamlProblem(text) : undefined;
}

/**
 * The single message a Workflow step sends into the Agent's own Session.
 *
 * Kept short on purpose: one run is ONE Session, so the previous step's full output is already in
 * the conversation history. Replaying the whole variable bag here only duplicated that output and
 * buried the actual instruction under a wall of JSON. Only variables the step cannot already read
 * from the conversation are surfaced.
 *
 * The structured output goes to a FILE, not into chat: the reply stays readable for a human, and the
 * Gate judge reads the file (see `gates.ts`). The last line tells the step where earlier records live,
 * because those records are how a later step reads a previous step's full output without it being
 * pasted back into everyone's conversation.
 */
function stepPrompt(workflow: WorkflowDefinition, action: ActionDefinition, context: ActionContext, goal: string, artifactPath: string, artifactDir: string): string {
  const skill = typeof action.skill === "string" ? action.skill : typeof action.target === "string" ? action.target : context.unit.id;
  const criteria = listValue(context.variables.success_criteria);
  const humanNote = typeof context.variables.human_note === "string" ? context.variables.human_note.trim() : "";
  const lines = [
    `【工作流步骤】${workflow.name} · ${context.unit.id}`,
    "",
    `目标：${goal}`,
  ];
  if (criteria.length) lines.push(`成功标准：${criteria.join("；")}`);
  if (humanNote) lines.push("", `人类刚做的决定/补充（必须采纳；与上面的目标冲突时以它为准）：${humanNote}`);
  lines.push(
    `本步：使用 Skill \`${skill}\` 完成「${context.unit.id}」。`,
    "",
    "产出方式：",
    `- 结构化产出（Skill 要求的对象）写入文件，整体覆盖写：${artifactPath}`,
    "- 这份文件必须是**合法 YAML**：值里含 `:`/`#`、或以 ` 等保留字符开头时要加引号；同名键不要写两遍（平台会在下一步之前校验，写坏了这步不算完成）。",
    "- 对话里只回 1–3 句结论（结果 + 关键数字），不要粘贴 YAML/JSON 或长列表——结构化内容以文件为准。",
    `- 需要上一步或其他步骤的完整产出时，读取该目录下的 <工作流>-<步骤>.yaml：${artifactDir}/`,
    "- 不要自行判定这一步是否通过——判定由平台完成。",
  );
  // spec 3：声明的 outputs 由平台核（存在且非空），所以必须在提示里点名，否则 Agent 会写在别处。
  const outputs = context.unit.outputs ?? [];
  if (outputs.length) {
    lines.push("", "本步必须交出的文件（平台会逐个检查，缺一个就算没做完）：");
    for (const name of outputs) lines.push(`- ${artifactDir}/${name}`);
  }
  const extra = extraVariables(context.variables);
  if (extra.length) lines.push("", `已知变量：${extra.join("；")}`);
  return lines.join("\n");
}

/** Variables already visible to the step: `goal`/`success_criteria` are in the header above, and
 *  `last_action_output` is the previous turn of this same Session. Everything else (a workflow's
 *  `set`/`capture` results) is surfaced, truncated so a long value cannot flood the prompt. */
const HIDDEN_VARIABLES = new Set(["goal", "success_criteria", "last_action_output", "human_note"]);
function extraVariables(variables: Record<string, unknown>): string[] {
  return Object.entries(variables)
    .filter(([key, value]) => !HIDDEN_VARIABLES.has(key) && value !== undefined && value !== null && value !== "")
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
      return `${key}=${text.length > 200 ? `${text.slice(0, 200)}…` : text}`;
    });
}

/** A criteria field may be the array the platform sets, or a single string a workflow wrote. */
function listValue(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  return items.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function toGateContext(gate: GateDefinition | undefined, action: ActionResult, context: ActionContext): GateContext {
  const check = typeof gate?.check === "string" ? gate.check : "";
  const branchMap = gate?.branch;
  return {
    check,
    branches: branchMap ? Object.keys(branchMap) : undefined,
    unit: context.unit,
    workflow: context.workflow,
    actionOutput: action.output ?? "",
    variables: context.variables,
  };
}

import { spawn } from "node:child_process";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { platform } from "../../../platforms/index.js";
import { isNormalizedSpec3, isSpec3, validateSpec3 } from "./spec3.js";
import { isYamlArtifact, YAML_ARTIFACT_MAX_BYTES, yamlProblem } from "./yaml-artifact.js";

/* ------------------------------------------------------------------ *
 * Minimal, general Unit = Action + Gate workflow engine.
 *
 * Reference: workflow_engine.py / workflow-engine.md.
 * The engine owns progression only; actions and gates are injected by
 * callers. It is intentionally file/persistence friendly and runtime-neutral.
 * ------------------------------------------------------------------ */

export type GateVerdict = "PASS" | "FAIL" | "CONTINUE" | "BRANCH" | "ABORT" | "BLOCKED";
export type RunStatus = "running" | "passed" | "failed" | "aborted" | "blocked";

/**
 * 一个新节点只做一件事、只判一次：判定类型就这四种（工作流 v3.1 §1.2）。
 *
 * `exit` 看退出码、`ai` 用一个会话按判据库判、`panel` 用多个独立评审员投票、`human` 由人批准。
 * 判定只产出结论，走哪条路由写在 `branch` 里——判定不路由，路由不判定。
 */
export type WorkflowJudge = "exit" | "ai" | "panel" | "human";

/** `judge: panel` 的配置（评审员、票数、是否跨 Agent、diff 上限）。 */
export interface PanelSpec {
  reviewers?: unknown[];
  min_approvals?: number;
  cross_agent?: boolean | string;
  max_diff_chars?: number;
  max_backtracks?: number;
}

/** `retry` 只管瞬时失败：同一处连续失败超过预算就不再重试，改走 `branch.fail`。 */
export interface RetrySpec {
  n: number;
  backoff: number;
}

export interface GateResult {
  verdict: GateVerdict;
  branch?: string;
  detail?: string;
}

export interface ActionResult {
  ok: boolean;
  /** 并发节点里是哪几步失败（判定失败原因时点名用，不靠输出里的文本位置）。 */
  failing?: string[];
  output?: string;
  variables?: Record<string, unknown>;
  /**
   * 这一步已经把本轮改动撤掉了（平台回退动作成功时置位）。
   *
   * spec 3 删掉 `action.set` 之后，流程没有别的办法表达「我回退了」——这个事实改由平台动作
   * 交给引擎，再记到 run 状态上（见 {@link WorkflowState.rolledBack}），终态才不会报 passed。
   */
  rolledBack?: boolean;
}

export interface ActionDefinition {
  /** Modern schema keys: command / skill / workflow / python / handler. */
  command?: string;
  skill?: string;
  workflow?: string;
  python?: string;
  handler?: string;
  /** Legacy schema. */
  type?: string;
  target?: string;
  input?: Record<string, unknown>;
  /** Side effects after a successful action. */
  set?: Record<string, unknown>;
  capture?: Record<string, string>;
  [key: string]: unknown;
}

export interface GateDefinition {
  /** Modern schema: check can be a registered gate name or an inline command object. */
  check?: string | { command?: string };
  branch?: Record<string, string>;
  on_fail?: "retry" | "repair" | "backtrack" | "abort";
  max_retries?: number;
  max_iterations?: number;
  repair?: ActionDefinition;
  on_fail_target?: string;
  /**
   * 回退次数上限（默认 3）。没有上限的回退会一路循环到 maxSteps——那不是严谨，只是把烧钱的方式
   * 说得体面：同一处被同一批判定连续打回三次，第四次起几乎不会再自己变好，该交给人。
   */
  max_backtracks?: number;
  on_fail_exhausted?: {
    type?: "ai" | "repair" | "backtrack" | "abort";
    prompt?: string;
    repair?: ActionDefinition;
    target?: string;
    backtrack_target?: string;
  };
  /** Named command gate declared in workflow.gates. */
  command?: string;
  /** spec 3：这个节点用哪种判定（决定谁来判，不决定去哪）。 */
  judge?: WorkflowJudge;
  /** spec 3：`judge: ai` 引用的判据库条目名（单一定义处，见 criteria.ts）。 */
  criteria?: string;
  /** spec 3：判定前必须存在的证据文件（相对本次 run 的产出目录）。 */
  evidence?: string[];
  /** spec 3：`judge: panel` 的评审配置。 */
  panel?: PanelSpec;
  /** spec 3：瞬时失败的重试预算。 */
  retry?: RetrySpec;
  /** Legacy schema. */
  type?: string;
  verdict?: GateVerdict;
  [key: string]: unknown;
}

export interface WorkflowUnit {
  id: string;
  action?: ActionDefinition;
  gate?: GateDefinition;
  next?: string;
  terminal?: boolean;
  /** spec 3：`skill` 节点必须交的文件（相对本次 run 的产出目录），由平台自己核存在与内容。 */
  outputs?: string[];
  /** spec 3：这一步命令的超时（秒）；缺省用引擎的命令超时。 */
  timeout?: number;
  /**
   * spec 3：并发跑几步。只在「怎么做事」这一层并发，判定仍在这一步上做一次——
   * 并发不是新动作、也不是新判定，所以判定和路由的规则一个字都不用改。
   */
  parallel?: ParallelStep[];
  /** Legacy schema; mapped into gate when gate fields are absent. */
  failure?: {
    on_fail?: "retry" | "repair" | "backtrack" | "abort";
    max_retries?: number;
    backtrack_to?: string;
  };
}

/** 并发跑的一步：自己的动作、自己的产物、自己的超时，但没有判定——判定属于外层那一步。 */
export interface ParallelStep {
  id: string;
  action: ActionDefinition;
  outputs?: string[];
  timeout?: number;
}

export interface WorkflowDefinition {
  id?: string;
  name: string;
  description?: string;
  version?: number;
  /** 3 = 工作流 v3.1 新方言；缺省 = 旧方言（迁移期双读）。 */
  spec?: number;
  /** 调用方必须传的参数名（信息性：让读流程的人知道要喂什么）。 */
  inputs?: string[];
  /**
   * 谁能划定「这一步可以提交哪些文件」。
   *
   * `human`（缺省）= 只有人签的批准算数；`panel` = 评审团通过即签下它刚看过的写集，用于不进人
   * 门槛的全自动流程。**写在流程定义里**，不在运行时切换：看一份 workflow.yaml 就该知道它能不能
   * 自己放行提交。
   */
  writeset?: "human" | "panel";
  domain?: string;
  start?: string;
  context?: Record<string, unknown>;
  skills?: Record<string, ActionDefinition>;
  gates?: Record<string, GateDefinition>;
  goal?: {
    check?: string;
    backtrack_target?: string;
    max_cycles?: number;
    advance?: boolean;
  };
  units: WorkflowUnit[];
}

export interface ActionContext {
  input: Record<string, unknown>;
  variables: Record<string, unknown>;
  unit: WorkflowUnit;
  workflow: WorkflowDefinition;
}

export type ActionHandler = (
  action: ActionDefinition,
  context: ActionContext,
) => ActionResult | void | Promise<ActionResult | void>;

export type GateHandler = (
  gate: GateDefinition | undefined,
  action: ActionResult,
  context: ActionContext,
) => GateResult | void | Promise<GateResult | void>;

export interface WorkflowEvent {
  type: string;
  unit?: string;
  [key: string]: unknown;
}

export interface ExecRecord {
  unitId: string;
  actionOk: boolean;
  actionOutput: string;
  gate: GateVerdict;
  status: string;
  nextUnit?: string;
  gateDetail?: string;
  retryCount: number;
  durationMs: number;
  at: string;
}

export interface WorkflowState {
  workflow: string;
  status: RunStatus;
  currentUnit: string | null;
  context: Record<string, unknown>;
  history: ExecRecord[];
  retries: Record<string, number>;
  /** 每个 Gate 已触发多少次「回退到前一步」，用来给 `max_backtracks` 计数。 */
  backtracks: Record<string, number>;
  iterations: Record<string, number>;
  goalCycles: number;
  /** 停在人工门时记下那一步已经做完的动作：续跑不再重做。 */
  pausedAction?: { unitId: string; ok: boolean; output: string };
  /**
   * 本轮已经回退过改动（流程里的 `platform rollback` 成功后置位）。
   *
   * 它是 run 级事实而不是流程变量的原因：回退过的 run 不能以 passed 结束，那会被读成「已交付」。
   * 随 state.json 一起落盘，所以停在人工门之后续跑、或重启后继续，都不会把这个事实忘掉。
   */
  rolledBack?: boolean;
  startedAt: string;
  finishedAt?: string;
  lastError?: string;
}

export interface WorkflowEngineOptions {
  /** Persistence root. Defaults to `<cwd>/runs/<workflow>-<timestamp>`. */
  runDir?: string;
  /** Working directory for command actions and checkpoints. Defaults to `<runDir>/workspace`. */
  workdir?: string;
  /** 子流程嵌套深度（平台自己传递，作者不写）。 */
  depth?: number;
  /** `workflow:` 指向的流程从哪个目录找（缺省：从定义里推断，对象定义时是 cwd）。 */
  workflowRoot?: string;
  /** Actions by name (`skill`, `command`, `platform`, or a legacy action.type). */
  actionHandlers?: Record<string, ActionHandler>;
  /** Gates by name (`result`, `command`, or a registered check name). */
  gateHandlers?: Record<string, GateHandler>;
  /** Called when no action handler matches. */
  defaultAction?: ActionHandler;
  /** Called when no gate handler matches. */
  defaultGate?: GateHandler;
  /** Optional model / human gate implementations. */
  modelGate?: GateHandler;
  humanGate?: GateHandler;
  /**
   * Multi-Agent review approval (`gate.type: review`). Deliberately a separate handler from
   * `humanGate`: a review replaces a human decision, but it is still a decision produced by
   * someone other than the step that did the work.
   */
  reviewGate?: GateHandler;
  onEvent?: (event: WorkflowEvent) => void;
  maxSteps?: number;
  resume?: boolean;
  commandTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Optional observer used to expose the effective gate for legacy `result` gates. */
  resultGate?: GateHandler;
  /**
   * 每步动作执行完之后、Gate 之前的一次围栏检查（写集越界、定义被改）。
   *
   * 它判的是「这一步有没有越权」，不属于流程作者写的判据，因此不能被 Gate 的 PASS 盖过去；
   * 返回 `ok: false` 时这一步直接记 FAIL，不跑 Gate。
   */
  unitPerimeter?: (unit: WorkflowUnit) => Promise<{ ok: boolean; detail?: string }>;
  /**
   * Unit to start at, instead of the workflow's own `start`/first unit. Only honoured for a FRESH run
   * (a run with existing state resumes where it stopped). Used to re-run the tail of a long workflow
   * — e.g. verification → review → commit — without repeating steps already done in this workspace.
   */
  from?: string;
  /** 本次 run 的产出目录：`outputs` / `evidence` 相对它的根。 */
  artifactDir?: string;
  /**
   * `platform <子命令>` 的执行器（`platform check <name>` / `platform commit` / `platform rollback`）。
   *
   * 平台内置命令不拼 shell、不走 PATH：它们在平台进程里执行，退出码归平台所有，Windows 上也能跑。
   * 没注入执行器时这类命令直接失败，而不是被当成外部命令去 shell 里找。
   */
  platformCommand?: (name: string, args: string[], unit: WorkflowUnit) => Promise<ActionResult>;
}

export async function loadWorkflow(input: string): Promise<WorkflowDefinition> {
  const file = path.resolve(String(input));
  const target = file.endsWith(".yaml") || file.endsWith(".yml") ? file : path.join(file, "workflow.yaml");
  const raw = parseYaml(await readFile(target, "utf8")) as WorkflowDefinition;
  return validateWorkflow(raw);
}

/**
 * 校验一份定义。
 *
 * 带 `spec` 的走新方言（严格：未知键、缺键、非法取值都报错）；不带的走旧方言（迁移期双读，行为不变）。
 * 两条路最终都返回同一套内部结构，所以它们的差别只在写法，不在执行。
 */
export function validateWorkflow(workflow: WorkflowDefinition): WorkflowDefinition {
  if (isNormalizedSpec3(workflow)) return workflow;
  if (isSpec3(workflow)) return validateSpec3(workflow);
  if (!workflow || typeof workflow !== "object") throw new Error("Workflow definition must be an object");
  if (!workflow.name?.trim()) throw new Error("Workflow name is required");
  if (!Array.isArray(workflow.units) || workflow.units.length === 0) throw new Error(`Workflow ${workflow.name} must contain at least one unit`);
  const ids = new Set<string>();
  for (const unit of workflow.units) {
    if (!unit?.id?.trim()) throw new Error("Workflow unit id is required");
    if (ids.has(unit.id)) throw new Error(`Duplicate workflow unit id: ${unit.id}`);
    ids.add(unit.id);
  }
  const start = workflow.start ?? workflow.units[0]!.id;
  if (!ids.has(start)) throw new Error(`Workflow ${workflow.name}: unknown start unit '${start}'`);
  for (const unit of workflow.units) {
    const targets = new Set<string>();
    if (unit.next) targets.add(unit.next);
    for (const target of Object.values(unit.gate?.branch ?? {})) targets.add(target);
    for (const target of Object.values((unit.gate as { branches?: Record<string, string> } | undefined)?.branches ?? {})) targets.add(target);
    if (unit.gate?.on_fail_target) targets.add(unit.gate.on_fail_target);
    if (unit.gate?.on_fail_exhausted?.target) targets.add(unit.gate.on_fail_exhausted.target);
    if (unit.gate?.on_fail_exhausted?.backtrack_target) targets.add(unit.gate.on_fail_exhausted.backtrack_target);
    if (unit.failure?.backtrack_to) targets.add(unit.failure.backtrack_to);
    for (const target of targets) {
      if (target !== "done" && !ids.has(target)) throw new Error(`Workflow ${workflow.name}: unknown target '${target}' from unit '${unit.id}'`);
    }
  }
  return workflow;
}

export class WorkflowEngine {
  readonly runDir: string;
  readonly workdir: string;
  private readonly options: WorkflowEngineOptions;
  private state!: WorkflowState;
  private workflow!: WorkflowDefinition;
  private readonly stepFiles = new Map<string, string>();
  private events: WorkflowEvent[] = [];
  /** 存放各条流程的目录（每个流程一个子目录，里面是 workflow.yaml）。 */
  private workflowsDir = process.cwd();

  constructor(options: WorkflowEngineOptions = {}) {
    this.options = options;
    this.runDir = options.runDir ?? path.join(process.cwd(), "runs", `workflow-${Date.now()}`);
    this.workdir = options.workdir ?? path.join(this.runDir, "workspace");
  }

  /**
   * Run one workflow. `workflowInput` may be a definition or a path to a
   * `workflow.yaml` / workflow directory.
   */
  async run(workflowInput: WorkflowDefinition | string, input: Record<string, unknown> = {}): Promise<WorkflowState> {
    if (typeof workflowInput === "string") {
      const resolved = path.resolve(workflowInput);
      const target = resolved.endsWith(".yaml") || resolved.endsWith(".yml") ? resolved : path.join(resolved, "workflow.yaml");
      // workflow.yaml 在 <workflows>/<name>/ 下：往上两层才是「流程目录」。
      this.workflowsDir = path.dirname(path.dirname(target));
      this.workflow = await loadWorkflow(workflowInput);
    } else {
      this.workflowsDir = this.options.workflowRoot ?? process.cwd();
      this.workflow = validateWorkflow(workflowInput);
    }
    await mkdir(this.runDir, { recursive: true });
    await mkdir(this.workdir, { recursive: true });
    // A `from` that names no unit is a caller mistake; starting at the workflow's own start would
    // silently do the opposite of what was asked, so fail loudly instead.
    if (this.options.from !== undefined && !this.workflow.units.some((unit) => unit.id === this.options.from)) {
      throw new Error(`Unknown start unit '${this.options.from}' in workflow ${this.workflow.name}`);
    }
    const resumed = await this.loadState();
    // 恢复一个停住的 run 时，新的上下文（如人的补充）要跟进来；这次 run 自己的 goal 不归恢复者改。
    if (resumed) mergeResumeInput(resumed, input);
    this.state = resumed ?? {
      workflow: this.workflow.name,
      status: "running",
      currentUnit: this.options.from ?? this.workflow.start ?? this.workflow.units[0]!.id,
      context: { ...(this.workflow.context ?? {}), ...input },
      history: [],
      retries: {},
      iterations: {},
      backtracks: {},
      goalCycles: 0,
      startedAt: new Date().toISOString(),
    };
    // 早于 `backtracks` 写下的 state 读出来是 undefined：当作「还没回退过」。
    this.state.backtracks ??= {};
    // A resumed run that stopped on a human gate carries `blocked`; it continues from the unit it
    // paused at. Re-entering the loop is what makes the BLOCKED → decide → resume cycle work.
    if (this.state.status === "blocked") this.state.status = "running";
    await this.saveState();

    let steps = 0;
    const maxSteps = this.options.maxSteps ?? 500;
    while (this.state.status === "running") {
      if (steps++ >= maxSteps) {
        this.state.status = "failed";
        this.state.lastError = `max steps exceeded (${maxSteps})`;
        break;
      }
      await this.step();
      const status = this.state.status as RunStatus;
      if (status === "blocked") break;
      if (this.workflow.goal && status === "passed") {
        if (await this.goalSatisfied()) {
          break;
        }
        this.state.status = "running";
        this.state.goalCycles += 1;
        const target = this.workflow.goal.backtrack_target ?? this.workflow.start ?? this.workflow.units[0]!.id;
        const maxCycles = this.workflow.goal.max_cycles ?? 3;
        if (this.state.goalCycles >= maxCycles) {
          this.state.status = "failed";
          this.state.lastError = `goal not reached after ${this.state.goalCycles} cycle(s)`;
          break;
        }
        await this.checkpoint(target);
        this.state.currentUnit = target;
        this.state.retries = {};
      }
      if (this.workflow.goal?.advance && (this.state.status as RunStatus) === "running" && await this.goalSatisfied()) {
        this.state.status = "passed";
      }
    }
    this.state.finishedAt = new Date().toISOString();
    await this.saveState();
    await this.saveTrace();
    return this.state;
  }

  getState(): WorkflowState {
    return this.state;
  }

  private async step(): Promise<void> {
    const unitId = this.state.currentUnit;
    if (!unitId) {
      this.state.status = "passed";
      return;
    }
    const unit = this.workflow.units.find((item) => item.id === unitId);
    if (!unit) throw new Error(`Unknown current unit: ${unitId}`);
    const startedAt = Date.now();
    await this.checkpoint(unit.id);
    this.emit({ type: "unit_start", unit: unit.id });
    await this.appendStep(unit.id, { type: "start", unit: unit.id });

    // 停在人工门后续跑：那一步的动作已经做完了（产物也在盘上），不能重做一遍——
    // 重做既浪费一次会话，也会把已经交付的文件清掉。只有人工门会这样停。
    const paused = this.state.pausedAction?.unitId === unit.id && this.isHumanGate(unit) ? this.state.pausedAction : undefined;
    delete this.state.pausedAction;
    // 先清掉这一步声明要交的文件：没交的时候，上一轮或上一步留下的同名文件不能顶数。
    if (!paused) {
      await this.clearOutputs(unit.parallel?.length ? unit.parallel.map((step) => `${unit.id}/${step.id}`).flatMap((id) => this.declaredOutputs(id)) : this.declaredOutputs(unit.id));
    }
    const action = paused
      ? { ok: paused.ok, output: paused.output }
      : unit.parallel?.length ? await this.runParallel(unit) : await this.runAction(unit, this.actionContext());
    if (action.ok) await this.applySideEffects(unit.action, action);
    const gateDefinition = this.effectiveGate(unit);
    const perimeter = await this.runPerimeter(unit);
    // 声明了 outputs 的步骤必须先交出文件：这是 AI 干的那一步唯一不靠自报的完成信号。
    const outputs = action.ok && perimeter?.ok !== false ? await this.checkOutputs(unit) : undefined;
    const gate = !action.ok
      // 失败原因取**尾部**：报错几乎都在最后几行，取头等于把最要紧的一行切掉；
      // 而整段（可能是几兆构建日志）进 lastError 会把 state.json 撑爆。
      ? { verdict: "FAIL" as const, detail: `action failed${action.failing?.length ? `（并发步骤 ${action.failing.join(", ")} 没做成）` : ""}: ${excerpt(action.output ?? "")}` }
      : perimeter && !perimeter.ok
        ? { verdict: "FAIL" as const, detail: `perimeter: ${perimeter.detail ?? "rejected"}` }
        : outputs && !outputs.ok
          ? { verdict: "FAIL" as const, detail: `outputs: ${outputs.detail ?? "missing"}` }
          : await this.runGate(unit, action, this.actionContext());
    // 进 state 的只留头尾：state 每一步都落盘，一段几十兆的构建日志会让后面每一步都变慢。
    this.state.context.last_action_output = capOutput(action.output ?? "");
    this.emit({ type: "gate", unit: unit.id, verdict: gate.verdict, detail: gate.detail });

    const record = await this.resolve(unit, gate, action.ok, Date.now() - startedAt, gateDefinition);
    this.state.history.push(record);
    await this.appendStep(unit.id, { type: "end", unit: unit.id, verdict: gate.verdict, next: record.nextUnit, status: record.status });
    await this.saveState();
  }

  /**
   * 围栏检查。抛异常按「没过」处理——围栏自己坏掉的时候，默认放行等于没有围栏。
   */
  private async runPerimeter(unit: WorkflowUnit): Promise<{ ok: boolean; detail?: string } | undefined> {
    if (!this.options.unitPerimeter) return undefined;
    try {
      return await this.options.unitPerimeter(unit);
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 声明的产物到底交了没有。平台自己读文件，不问模型。
   *
   * 用 skill 的那一步没有退出码，所以产物就是它的退出码：写了、且不是空白，才算做完。路径由平台
   * 从本次 run 的产出目录算，Agent 不能换个名字糊过去。
   */
  private async checkOutputs(unit: WorkflowUnit): Promise<{ ok: boolean; detail?: string } | undefined> {
    const declared = unit.outputs ?? [];
    if (!declared.length) return undefined;
    const dir = this.options.artifactDir;
    if (!dir) return { ok: false, detail: `这一步声明了 outputs，但本次 run 没有产出目录（artifactDir）` };
    const missing: string[] = [];
    const broken: string[] = [];
    for (const name of declared) {
      const file = path.join(dir, name);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size === 0) { missing.push(name); continue; }
      // 「交了没有」只有一条规则，不分大小：里面有非空白的内容才算交。
      // 二进制（图片、安装包）靠 NUL 认出来，不拿「是不是有效 UTF-8」去卡它们；
      // 全空的、全零的（预分配没写）都算没交。逐块读，大文件也不会整份进内存。
      if (!(await fileHasContent(file))) { missing.push(name); continue; }
      // 但「有字节」不等于「交得出去」：结构化产出是给平台读的记录（评审、下一步、下载都从它
      // 解析），读不回来就等于交了一份没人能读的材料。所以 .yaml/.yml 还要能解析。
      if (isYamlArtifact(name) && info.size <= YAML_ARTIFACT_MAX_BYTES) {
        const problem = yamlProblem(await readFile(file, "utf8").catch(() => ""));
        if (problem) broken.push(`${name} ${problem}`);
      }
    }
    if (missing.length) return { ok: false, detail: `没有交出声明的产出：${missing.join(", ")}（目录 ${dir}）` };
    if (broken.length) return { ok: false, detail: `产出不是合法 YAML：${broken.join("；")}` };
    return { ok: true };
  }

  /** 这一步的判定要不要人来批（spec 3 的 `judge: human` 或旧方言的 `type: human`）。 */
  private isHumanGate(unit: WorkflowUnit): boolean {
    const gate = this.effectiveGate(unit);
    return gate?.judge === "human" || gate?.type === "human";
  }

  /** 这一步声明要交哪些文件（并发步骤的产物也按外层节点清）。 */
  private declaredOutputs(unitId: string): string[] {
    const own = this.workflow.units.find((unit) => unit.id === unitId);
    if (own) return own.outputs ?? [];
    const parent = this.workflow.units.find((unit) => unit.parallel?.some((step) => `${unit.id}/${step.id}` === unitId));
    return parent?.parallel?.find((step) => `${parent.id}/${step.id}` === unitId)?.outputs ?? [];
  }

  /** 跑之前把声明要交的文件删掉：旧文件顶数，等于「没交也算交了」。 */
  private async clearOutputs(names: string[]): Promise<void> {
    const dir = this.options.artifactDir;
    if (!dir || !names.length) return;
    await Promise.all(names.map((name) => rm(path.join(dir, name), { force: true }).catch(() => undefined)));
  }

  /** 动作上下文。并发步骤要按**自己**建上下文，否则拿到的 unit 是外层那一步（产物清单、目录标签全错）。 */
  private actionContext(unit?: WorkflowUnit): ActionContext {
    return { input: {}, variables: this.state.context, unit: unit ?? this.currentUnit(), workflow: this.workflow };
  }

  private currentUnit(): WorkflowUnit {
    return this.workflow.units.find((item) => item.id === this.state.currentUnit) ?? this.workflow.units[0]!;
  }

  /**
   * 记账层：动作说自己回退过，就把「本轮已回退」记到 run 状态上。
   *
   * 所有动作类型（命令、子流程、并发步骤、平台动作）都从这里过，所以只在这一处记账；
   * 记在这里比记在每个分支上可靠，也不会漏掉并发与子流程。
   */
  private async runAction(unit: WorkflowUnit, context: ActionContext): Promise<ActionResult> {
    const result = await this.execAction(unit, context);
    if (result.rolledBack) this.state.rolledBack = true;
    return result;
  }

  private async execAction(unit: WorkflowUnit, context: ActionContext): Promise<ActionResult> {
    const action = unit.action ?? {};
    if (typeof action.command === "string") {
      // 解析失败（比如后面挂了 shell 片段）算这一步没做成：绝不能把整轮撞挂，
      // 否则并发的兄弟步骤还在写盘、也没有失败定位和回退。
      let builtin: { name: string; args: string[] } | undefined;
      try {
        builtin = parsePlatformCommand(action.command);
      } catch (error) {
        return { ok: false, output: error instanceof Error ? error.message : String(error) };
      }
      if (builtin) {
        const runner = this.options.platformCommand;
        // 平台内置命令不走 shell：它们得在平台进程里跑，退出码才归平台所有。
        if (!runner) return { ok: false, output: `“${action.command}” 需要平台执行器，但本次 run 没有注入` };
        try {
          return normalizeActionResult(await runner(builtin.name, builtin.args, unit));
        } catch (error) {
          return { ok: false, output: `platform ${builtin.name} 失败：${error instanceof Error ? error.message : String(error)}` };
        }
      }
      if (isPlatformPrefixed(action.command)) return { ok: false, output: `平台命令必须写成 platform <子命令>：${action.command}` };
      return this.runShell(this.render(action.command), "action", unit.timeout);
    }
    if (typeof action.workflow === "string") return this.runSubWorkflow(action.workflow, context);
    const name = this.actionHandlerName(action);
    const handler = name ? this.options.actionHandlers?.[name] : undefined;
    try {
      if (handler) return normalizeActionResult(await handler(action, context));
      if (this.options.defaultAction) return normalizeActionResult(await this.options.defaultAction(action, context));
      if (Object.keys(action).length === 0) return { ok: true, output: "" };
      return { ok: false, output: `no action handler registered for '${name ?? "unknown"}'` };
    } catch (error) {
      return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 并发跑这一步声明的几步：全都成功才算这一步成功，任何一步失败就把它的输出带回来。
   *
   * 不让并发步骤自己带判定：并发的是「做事」，判定只发生一次（否则一个节点会有多个结论，
   * 路由立刻变得说不清）。哪一步失败也写在结果里，人看得见是哪条线断了。
   */
  private async runParallel(unit: WorkflowUnit): Promise<ActionResult> {
    const steps = unit.parallel ?? [];
    const results = await Promise.all(steps.map(async (step) => {
      const child: WorkflowUnit = { id: `${unit.id}/${step.id}`, action: step.action, ...(step.outputs ? { outputs: step.outputs } : {}), ...(step.timeout ? { timeout: step.timeout } : {}) };
      this.emit({ type: "unit_start", unit: child.id });
      const outcome = await this.runAction(child, this.actionContext(child));
      if (!outcome.ok) return { id: step.id, ok: false, output: outcome.output ?? "" };
      const outputs = await this.checkOutputs(child);
      if (outputs && !outputs.ok) return { id: step.id, ok: false, output: `outputs: ${outputs.detail ?? "missing"}` };
      return { id: step.id, ok: true, output: outcome.output ?? "" };
    }));
    const failed = results.filter((result) => !result.ok);
    // 先写失败的那几步，日志只留各自的尾巴。名字另外放进 `failing`：输出后面还要按尾部截断，
    // 只靠文本位置会被截掉（失败步多、日志长的时候尤其明显）。
    const lines = [
      ...failed.map((result) => `步骤 ${result.id} 失败 —— ${excerpt(result.output ?? "")}`),
      ...results.filter((result) => result.ok).map((result) => `步骤 ${result.id}: ok`),
    ];
    return { ok: failed.length === 0, output: lines.join("\n"), ...(failed.length ? { failing: failed.map((result) => result.id) } : {}) };
  }

  private actionHandlerName(action: ActionDefinition): string | undefined {
    if (typeof action.skill === "string") return "skill";
    if (typeof action.python === "string") return "python";
    if (typeof action.handler === "string") return action.handler;
    if (typeof action.type === "string") return action.type;
    const keys = Object.keys(action).filter((key) => !["input", "set", "capture", "target"].includes(key));
    return keys.length === 1 ? keys[0] : undefined;
  }

  private async runGate(unit: WorkflowUnit, action: ActionResult, context: ActionContext): Promise<GateResult> {
    const gate = this.effectiveGate(unit);
    if (!gate) return { verdict: action.ok ? "PASS" : "FAIL" };

    // spec 3：判定类型写在节点上，引擎只负责把“谁来判”分派出去。
    if (gate.judge) return this.runJudge(gate, action, context);

    if (typeof gate.check === "object" && typeof gate.check.command === "string") {
      const result = await this.runShell(this.render(gate.check.command), "gate");
      const token = result.output?.trim() ?? "";
      if (gate.branch) return this.routeBranch(gate.branch, token);
      return { verdict: result.ok ? "PASS" : "FAIL", detail: token };
    }

    if (gate.verdict) return { verdict: gate.verdict };

    if (gate.branch) {
      // Legacy branch gates carry `type: result` or a named check; run that
      // gate first so it can return BRANCH / PASS / FAIL, then map the token.
      const typeHandler = gate.type ? this.options.gateHandlers?.[gate.type] : undefined;
      if (typeHandler) {
        const result = normalizeGateResult(await typeHandler(gate, action, context));
        const token = result.branch ?? result.verdict;
        if (token in gate.branch) return { verdict: "BRANCH", branch: gate.branch[token], detail: token };
        return result;
      }
      const token = typeof gate.check === "string"
        ? await this.gateToken(gate, context)
        : (action.output ?? "").trim();
      return this.routeBranch(gate.branch, token);
    }

    if (gate.type === "model" && this.options.modelGate) return normalizeGateResult(await this.options.modelGate(gate, action, context));
    if (gate.type === "human") {
      if (this.options.humanGate) return normalizeGateResult(await this.options.humanGate(gate, action, context));
      return { verdict: "PASS", detail: "human gate defaulted to PASS" };
    }
    if (gate.type === "review") {
      // Unlike a human gate (which defaults to PASS so an un-wired human gate cannot deadlock a run),
      // an un-wired REVIEW must FAIL: passing it silently would sign off work nobody examined.
      if (this.options.reviewGate) return normalizeGateResult(await this.options.reviewGate(gate, action, context));
      return { verdict: "FAIL", detail: "review gate has no handler" };
    }

    if (gate.type && this.options.gateHandlers?.[gate.type]) {
      return normalizeGateResult(await this.options.gateHandlers[gate.type]!(gate, action, context));
    }
    if (typeof gate.check === "string") {
      if (this.options.gateHandlers?.[gate.check]) {
        return normalizeGateResult(await this.options.gateHandlers[gate.check]!(gate, action, context));
      }
      const declared = this.workflow.gates?.[gate.check];
      if (declared?.command) {
        const result = await this.runShell(this.render(declared.command), "gate");
        return { verdict: result.ok ? "PASS" : "FAIL", detail: result.output };
      }
      if (this.options.resultGate) return normalizeGateResult(await this.options.resultGate(gate, action, context));
    }
    if (this.options.defaultGate) return normalizeGateResult(await this.options.defaultGate(gate, action, context));
    return { verdict: action.ok ? "PASS" : "FAIL" };
  }

  /**
   * 四种判定的分派。
   *
   * `exit` 在这里就能结（退出码归平台）；`ai` / `panel` 交给平台注入的处理器；`human` 走人工门。
   * 三者都不能默认放行：没人注册的判定器、没人签的批准，一律 FAIL。
   */
  private async runJudge(gate: GateDefinition, action: ActionResult, context: ActionContext): Promise<GateResult> {
    const judge = gate.judge;
    if (!judge) return { verdict: "FAIL", detail: "gate 没有声明 judge" };
    if (judge === "exit") {
      return action.ok ? { verdict: "PASS" } : { verdict: "FAIL", detail: (action.output ?? "").slice(-600) || "exit code != 0" };
    }
    if (judge === "human") {
      if (!this.options.humanGate) return { verdict: "FAIL", detail: "human 判定没有注册处理器（不能默认放行）" };
      return normalizeGateResult(await this.options.humanGate(gate, action, context));
    }
    const handler = this.options.gateHandlers?.[judge];
    if (!handler) return { verdict: "FAIL", detail: `judge: ${judge} 没有注册处理器` };
    try {
      return this.mapJudgeToken(gate, normalizeGateResult(await handler(gate, action, context)));
    } catch (error) {
      return { verdict: "FAIL", detail: `judge: ${judge} 出错：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /**
   * 判定给出的结论 → 路由。
   *
   * 判定可以给出多于 pass/fail 的结论（如 `repair` / `re_plan`），但**去向必须已在 `branch` 里声明**：
   * 没声明的结论一律 FAIL，不会被当成“没写清楚就默认往下走”。
   */
  private mapJudgeToken(gate: GateDefinition, result: GateResult): GateResult {
    const verdict = String(result.verdict ?? "").trim();
    const lower = verdict.toLowerCase();
    // 只有「等人批」可以跳过 branch：那是停，不是走。判定器**不能**自己决定中止或终止整轮——
    // 想中止就得在 branch 里声明一条路，否则一个判错的模型能把整个 run 掐死。
    if (lower === "blocked") return result;
    if (lower === "pass") return { ...result, verdict: "PASS" };
    if (lower === "fail") return { ...result, verdict: "FAIL" };
    const token = String(result.branch ?? verdict).toLowerCase();
    const target = gate.branch?.[token];
    if (target) return { verdict: "BRANCH", branch: target, detail: result.detail ?? token };
    const declared = Object.keys(gate.branch ?? {});
    return {
      verdict: "FAIL",
      detail: `判定给出 ${verdict}，但 branch 里没有这个去向${declared.length ? `（可用：${declared.join(" / ")}）` : "（这个节点没有 branch）"}`,
    };
  }

  private effectiveGate(unit: WorkflowUnit): GateDefinition | undefined {
    const gate: GateDefinition = { ...(unit.gate ?? {}) };
    const legacyBranches = (unit.gate as { branches?: Record<string, string> } | undefined)?.branches;
    if (!gate.branch && legacyBranches) gate.branch = legacyBranches;
    if (unit.failure) {
      gate.on_fail ??= unit.failure.on_fail;
      gate.max_retries ??= unit.failure.max_retries;
      gate.on_fail_target ??= unit.failure.backtrack_to;
    }
    return Object.keys(gate).length ? gate : undefined;
  }

  private async gateToken(gate: GateDefinition, context: ActionContext): Promise<string> {
    const check = gate.check;
    if (typeof check === "string") {
      const declared = this.workflow.gates?.[check];
      if (declared?.command) {
        const result = await this.runShell(this.render(declared.command), "gate");
        return result.output?.trim() ?? "";
      }
      const handler = this.options.gateHandlers?.[check];
      if (handler) {
        const result = normalizeGateResult(await handler(gate, { ok: true }, context));
        return result.branch ?? result.verdict;
      }
    }
    return "";
  }

  private routeBranch(mapping: Record<string, string>, token: string): GateResult {
    if (token in mapping) return { verdict: "BRANCH", branch: mapping[token], detail: token };
    if (token === "PASS" || token === "OK") return { verdict: "PASS", detail: token };
    if (token === "FAIL" || token === "NO") return { verdict: "FAIL", detail: token };
    return { verdict: "FAIL", detail: `branch token '${token}' did not match` };
  }

  private async resolve(unit: WorkflowUnit, gate: GateResult, actionOk: boolean, durationMs: number, gateDefinition?: GateDefinition): Promise<ExecRecord> {
    const retries = this.state.retries[unit.id] ?? 0;
    const record: ExecRecord = {
      unitId: unit.id,
      actionOk,
      actionOutput: (this.state.context.last_action_output as string | undefined)?.slice(0, 500) ?? "",
      gate: gate.verdict,
      status: "",
      gateDetail: gate.detail,
      retryCount: retries,
      durationMs,
      at: new Date().toISOString(),
    };
    this.state.lastError = gate.verdict === "FAIL" ? gate.detail ?? "gate failed" : undefined;

    if (gate.verdict === "PASS") {
      if (unit.terminal) {
        this.state.status = "passed";
        this.state.currentUnit = null;
        record.status = "terminal";
        return record;
      }
      // `branch.pass` 是 spec 3 的写法；旧方言里 branch 的键是「命令输出的 token」，
      // 老流程里恰好有个叫 pass 的键时不能被这里静默改道。
      const explicit = unit.next ?? (this.workflow.spec === 3 ? gateDefinition?.branch?.pass : undefined);
      if (explicit === "done" || explicit === "@end") {
        this.state.status = "passed";
        this.state.currentUnit = null;
        record.status = "done";
        return record;
      }
      const target = explicit ?? this.nextSequential(unit.id);
      if (!target) {
        this.state.status = "passed";
        this.state.currentUnit = null;
        record.status = "pass";
      } else {
        this.state.currentUnit = target;
        record.status = `next->${target}`;
        record.nextUnit = target;
      }
      return record;
    }

    if (gate.verdict === "BRANCH") {
      const target = gate.branch ?? null;
      if (target === "done") {
        this.state.status = "passed";
        this.state.currentUnit = null;
        record.status = "branch->done";
        return record;
      }
      this.state.currentUnit = target;
      record.status = `branch->${target}`;
      record.nextUnit = target ?? undefined;
      return record;
    }

    if (gate.verdict === "CONTINUE") {
      const next = (this.state.iterations[unit.id] ?? 0) + 1;
      this.state.iterations[unit.id] = next;
      const max = (unit.gate?.max_iterations ?? 1000);
      if (next >= max) {
        this.state.status = "failed";
        this.state.currentUnit = null;
        record.status = "loop-exhausted";
      } else {
        record.status = `continue#${next}`;
      }
      return record;
    }

    if (gate.verdict === "ABORT") {
      this.state.status = "aborted";
      this.state.currentUnit = null;
      record.status = "abort";
      return record;
    }
    if (gate.verdict === "BLOCKED") {
      this.state.status = "blocked";
      record.status = "blocked";
      // 记下「这一步的动作已经做完了」：续跑时直接拿它去问人，不再做一遍。
      this.state.pausedAction = {
        unitId: unit.id,
        ok: actionOk,
        output: capOutput((this.state.context.last_action_output as string | undefined) ?? ""),
      };
      return record;
    }

    // spec 3：FAIL 先拿重试预算，用完再走 branch.fail；两边都没有就停——不像旧方言那样靠 on_fail 猜意图。
    if (gateDefinition?.judge) return this.resolveSpec3Failure(unit, record, gateDefinition);

    const policy = gateDefinition?.on_fail ?? "abort";
    const maxRetries = gateDefinition?.max_retries ?? 0;
    if (policy === "abort") {
      this.state.status = "aborted";
      this.state.currentUnit = null;
      record.status = "abort";
      return record;
    }
    if (policy === "retry" && retries < maxRetries) {
      this.state.retries[unit.id] = retries + 1;
      record.status = `retry#${retries + 1}`;
      return record;
    }
    if (policy === "repair" && retries < maxRetries && gateDefinition?.repair) {
      this.state.retries[unit.id] = retries + 1;
      await this.runAction({ id: `${unit.id}-repair`, action: gateDefinition.repair }, this.actionContext());
      record.status = `repair#${retries + 1}`;
      return record;
    }
    if (policy === "backtrack") {
      if (this.backtrackExceeded(gateDefinition, unit)) return this.giveUpAfterBacktracks(record, gateDefinition, unit);
      const target = gateDefinition?.on_fail_target ?? this.workflow.start ?? this.workflow.units[0]!.id;
      this.state.currentUnit = target;
      this.state.retries = {};
      record.status = `backtrack->${target}`;
      record.nextUnit = target;
      return record;
    }

    const exhausted = gateDefinition?.on_fail_exhausted;
    if (exhausted?.type === "backtrack") {
      if (this.backtrackExceeded(gateDefinition, unit)) return this.giveUpAfterBacktracks(record, gateDefinition, unit);
      const target = exhausted.target ?? exhausted.backtrack_target ?? gateDefinition?.on_fail_target ?? this.workflow.start ?? this.workflow.units[0]!.id;
      this.state.currentUnit = target;
      this.state.retries = {};
      record.status = `backtrack->${target}`;
      record.nextUnit = target;
      return record;
    }
    if (exhausted?.type === "repair" && exhausted.repair) {
      this.state.retries[unit.id] = 0;
      await this.runAction({ id: `${unit.id}-exhausted-repair`, action: exhausted.repair }, this.actionContext());
      record.status = "retry#exhausted-repair";
      return record;
    }

    this.state.status = "failed";
    this.state.currentUnit = null;
    record.status = "fail";
    return record;
  }

  /**
   * 新方言的失败路线：重试（只管瞬时失败）→ branch.fail（声明式回溯）→ 停。
   *
   * 回溯也要有上限：`propose ↔ plan_review` 这种往返如果不封顶，就会在 maxSteps 上撞死，
   * 而那时人看到的只是一句「max steps exceeded」。超过上限就停并说清楚。
   */
  private async resolveSpec3Failure(unit: WorkflowUnit, record: ExecRecord, gate: GateDefinition): Promise<ExecRecord> {
    const budget = Math.floor(gate.retry?.n ?? 0);
    const used = this.state.retries[unit.id] ?? 0;
    if (used < budget) {
      this.state.retries[unit.id] = used + 1;
      record.status = `retry#${used + 1}`;
      const wait = Math.min(Math.max(gate.retry?.backoff ?? 0, 0), 600) * 1000;
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      return record;
    }

    const target = gate.branch?.fail;
    if (target) {
      const usedBacktracks = this.state.backtracks[unit.id] ?? 0;
      const limit = Math.max(1, Math.floor(gate.panel?.max_backtracks ?? 3));
      if (usedBacktracks >= limit) {
        this.state.status = "failed";
        this.state.currentUnit = null;
        this.state.lastError = `${unit.id} 已回退 ${usedBacktracks} 次仍未通过，已停下：同一条路再试不会变好`;
        record.status = "backtrack-exhausted";
        return record;
      }
      this.state.backtracks[unit.id] = usedBacktracks + 1;
      this.state.currentUnit = target;
      this.state.retries = {};
      record.status = `fail->${target}`;
      record.nextUnit = target;
      return record;
    }

    this.state.status = "failed";
    this.state.currentUnit = null;
    record.status = "fail";
    return record;
  }

  /** 回退次数是否已用完（并记一次）。 */
  private backtrackExceeded(gate: GateDefinition | undefined, unit: WorkflowUnit): boolean {
    const used = (this.state.backtracks[unit.id] ?? 0) + 1;
    this.state.backtracks[unit.id] = used;
    return used > backtrackLimit(gate);
  }

  /** 回退用完：停下并说清楚，而不是继续机械地撞同一处。 */
  private giveUpAfterBacktracks(record: ExecRecord, gate: GateDefinition | undefined, unit: WorkflowUnit): ExecRecord {
    this.state.status = "failed";
    this.state.currentUnit = null;
    this.state.lastError = `${unit.id} 连续回退 ${backtrackLimit(gate)} 次仍未通过，已停下交给人类（同一条路再试不会变好）`;
    record.status = "backtrack-exhausted";
    return record;
  }

  private nextSequential(unitId: string): string | undefined {
    const index = this.workflow.units.findIndex((unit) => unit.id === unitId);
    return index >= 0 ? this.workflow.units[index + 1]?.id : undefined;
  }

  private async applySideEffects(action: ActionDefinition | undefined, result: ActionResult): Promise<void> {
    if (!action) return;
    for (const [key, value] of Object.entries(action.set ?? {})) {
      this.state.context[key] = typeof value === "string" ? this.render(value) : value;
    }
    for (const [key, pattern] of Object.entries(action.capture ?? {})) {
      const match = new RegExp(pattern).exec(result.output ?? "");
      if (match) this.state.context[key] = match[1] ?? match[0];
    }
  }

  private render(template: string): string {
    return template.replace(/{{\s*([\w.]+)\s*}}/g, (_match, name: string) => {
      let value: unknown = this.state.context;
      for (const part of name.split(".")) {
        if (!value || typeof value !== "object") return "";
        value = (value as Record<string, unknown>)[part];
      }
      return value === undefined || value === null ? "" : String(value);
    });
  }

  private async runShell(command: string, label: string, timeoutSeconds?: number): Promise<ActionResult> {
    this.emit({ type: "action_start", label, command });
    const timeoutMs = timeoutSeconds && timeoutSeconds > 0 ? timeoutSeconds * 1000 : (this.options.commandTimeoutMs ?? 600_000);
    return new Promise((resolve) => {
      const shell = platform.shellCommand(command);
      const child = spawn(shell.command, shell.args, { cwd: this.workdir, ...platform.childSpawnOptions(), env: platform.childEnv(this.options.env ?? process.env) });
      let stdout = "";
      let stderr = "";
      let dropped = 0;
      const keep = (current: string, chunk: Buffer): string => {
        // 一条刷屏命令（构建日志、--verbose）不该把平台跑成 OOM：留头留尾，中间写明丢了多少。
        const next = current + chunk.toString();
        if (next.length <= SHELL_OUTPUT_CAP) return next;
        // 超限时头尾都留：报错几乎都在最后几行，只留头等于把失败原因丢掉。
        const half = Math.floor(SHELL_OUTPUT_CAP / 2);
        dropped += next.length - SHELL_OUTPUT_CAP;
        return `${next.slice(0, half)}\n…（中间省略 ${dropped} 字符）\n${next.slice(-half)}`;
      };
      const timer = setTimeout(() => {
        platform.killTree(child, "SIGKILL");
        resolve({ ok: false, output: `timeout after ${timeoutMs}ms` });
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => { stdout = keep(stdout, chunk); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr = keep(stderr, chunk); });
      child.once("error", (error) => { clearTimeout(timer); resolve({ ok: false, output: error.message }); });
      child.once("close", (code) => {
        clearTimeout(timer);
        const output = dropped ? `${stdout}${stderr}\n…（输出超过 ${SHELL_OUTPUT_CAP} 字符，中间另有 ${dropped} 字符未保留）` : `${stdout}${stderr}`;
        resolve({ ok: code === 0, output });
      });
    });
  }

  private async runSubWorkflow(name: string, context: ActionContext): Promise<ActionResult> {
    const depth = (this.options.depth ?? 0) + 1;
    // 子流程能再调子流程：不封顶就是一条自己调自己的路，跑到 maxSteps 才停下来。
    if (depth > 5) return { ok: false, output: `子流程嵌套超过 5 层，疑似循环引用：${name}` };
    // `workflow: child` 就是同一批流程里那个叫 child 的（与调用方怎么写路径无关）。
    const subPath = path.isAbsolute(name) ? name : path.resolve(this.workflowsDir, name);
    // 目录带上「谁调的我」：并发的两步调同一条子流程时，光用流程名会撞进同一个 runDir，
    // 两边同时写 state.json / checkpoints，最后的运行状态是两份混在一起的。
    const label = `${context.unit.id.replace(/[^a-zA-Z0-9_.-]+/g, "-")}-${path.basename(name)}`;
    // `from` 是**这一次调用**从哪一步起跑，只对父流程有意义：透传下去会让子流程从同名步骤起跑，
    // 前面那些步骤被静默跳过（同名时最危险，它跑得通，只是少做了一半）。
    const { from: _parentFrom, ...inherited } = this.options;
    const sub = new WorkflowEngine({ ...inherited, depth, runDir: path.join(this.runDir, "sub", label), resume: false });
    try {
      const result = await sub.run(subPath);
      // 子流程在 `<runDir>/sub/<label>` 里回退过，父流程也必须知道：否则父流程走完剩下的步骤照样能报 passed。
      if (sub.state.rolledBack === true) this.state.rolledBack = true;
      return { ok: result.status === "passed", output: `sub workflow ${name}: ${result.status}${result.lastError ? ` — ${result.lastError}` : ""}`, ...(sub.state.rolledBack === true ? { rolledBack: true } : {}) };
    } catch (error) {
      // 子流程名写错、YAML 坏了，都是「这一步没做成」，不是整轮崩：崩掉就没有失败定位、也没有回退。
      return { ok: false, output: `子流程 ${name} 起不来：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async checkpoint(unitId: string): Promise<void> {
    const dir = path.join(this.runDir, "checkpoints");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${unitId}.json`), `${JSON.stringify(this.state.context, null, 2)}\n`, "utf8");
  }

  private async goalSatisfied(): Promise<boolean> {
    const check = this.workflow.goal?.check;
    if (!check) return true;
    const handler = this.options.gateHandlers?.[check];
    if (handler) {
      const result = normalizeGateResult(await handler(undefined, { ok: true }, this.actionContext()));
      return result.verdict === "PASS";
    }
    const declared = this.workflow.gates?.[check];
    if (declared?.command) {
      const result = await this.runShell(this.render(declared.command), "goal");
      return result.ok;
    }
    return true;
  }

  private async loadState(): Promise<WorkflowState | undefined> {
    if (!this.options.resume) return undefined;
    try {
      const raw = JSON.parse(await readFile(path.join(this.runDir, "state.json"), "utf8")) as WorkflowState;
      return raw.status === "running" || raw.status === "blocked" ? raw : undefined;
    } catch {
      return undefined;
    }
  }

  private async saveState(): Promise<void> {
    await mkdir(this.runDir, { recursive: true });
    await writeFile(path.join(this.runDir, "state.json"), `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
  }

  private async saveTrace(): Promise<void> {
    await writeFile(path.join(this.runDir, "trace.json"), `${JSON.stringify({
      workflow: this.workflow.name,
      startedAt: this.state.startedAt,
      finishedAt: this.state.finishedAt,
      status: this.state.status,
      totalSteps: this.state.history.length,
      events: this.events,
    }, null, 2)}\n`, "utf8");
  }

  private async appendStep(unitId: string, event: WorkflowEvent): Promise<void> {
    const dir = path.join(this.runDir, "steps");
    await mkdir(dir, { recursive: true });
    const file = this.stepFiles.get(unitId) ?? path.join(dir, `${unitId}.jsonl`);
    this.stepFiles.set(unitId, file);
    await writeFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, { encoding: "utf8", flag: "a" });
  }

  private emit(event: WorkflowEvent): void {
    this.events.push(event);
    this.options.onEvent?.(event);
  }
}

/**
 * 平台内置命令：`platform <子命令> [参数…]`。
 *
 * 它仍然是「一条命令」（退出码判定照样适用），但执行者是平台本身，不是 shell——所以不依赖 PATH、
 * 不依赖 POSIX 工具链，Windows 与 Linux 行为一致，模型也无法伪造退出码。
 */
export function parsePlatformCommand(command: string): { name: string; args: string[] } | undefined {
  const match = /^\s*platform\s+([a-z][a-z0-9-]*)([^]*)$/.exec(command);
  if (!match) return undefined;
  const rest = match[2] ?? "";
  // `platform check x && rm -rf y` 这种：后面那段不执行，但也绝不能装作没看见——
  // 静默吞掉等于作者以为多了一道门，实际什么都没发生。
  if (/[;&|<>$`]/.test(rest.replace(/"[^"]*"|'[^']*'/g, ""))) {
    throw new Error(`platform 命令后面不能再挂 shell 片段：${command.trim()}（要跑多条命令，请拆成多个节点）`);
  }
  return { name: match[1]!, args: splitCommandArgs(rest) };
}

function isPlatformPrefixed(command: string): boolean {
  return /^\s*platform(\s|$)/.test(command);
}

/** 拆参数：引号内的空白不切分（`--message "a b"` 是一条参数，不是两条）。 */
export function splitCommandArgs(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (/\s/.test(char)) {
      if (current) { args.push(current); current = ""; }
      continue;
    }
    current += char;
  }
  if (current) args.push(current);
  return args;
}

/** 逐块判断产物里有没有内容。块大小就是「一次读多少进内存」的上限。 */
const SCAN_CHUNK_BYTES = 65_536;

/**
 * 文件里到底有没有内容。
 *
 * 一条规则，不看大小、不抽样：**只要有一个既不是 NUL、也不是空白字符的字节，就算有内容。**
 * 于是 2MB 的空格、70MB 的零、NUL 里夹着空白的，判出来都是「没交」；图片和安装包的
 * 文件头第一个字节就非空白，判出来是「交了」。文本与二进制因此不需要两套规则。
 */
async function fileHasContent(file: string): Promise<boolean> {
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
    // 用流式解码：块边界可能正好切开一个多字节字符，硬转字符串会把它变成「有内容」。
    const decoder = new TextDecoder("utf-8");
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, SCAN_CHUNK_BYTES, offset).catch(() => ({ bytesRead: 0 }));
      if (!bytesRead) return false;
      offset += bytesRead;
      const text = decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      if (text.replace(/[\u0000\s\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]/g, "")) return true;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 单条命令在内存里最多留这么多输出。 */
const SHELL_OUTPUT_CAP = 4_000_000;
/** 进 state（每步落盘）的动作输出上限：判定器看的是产物，不是刷屏日志。 */
const STATE_OUTPUT_CAP = 8_000;

/** 失败原因摘要：头 600 + 尾 1400。报错可能在最前（参数校验）也可能在最后（构建日志）。 */
function excerpt(text: string): string {
  if (text.length <= 2_000) return text;
  return `${text.slice(0, 600)}\n…（中间省略 ${text.length - 2_000} 字符）\n${text.slice(-1_400)}`;
}

function capOutput(text: string): string {
  if (text.length <= STATE_OUTPUT_CAP) return text;
  const head = text.slice(0, Math.floor(STATE_OUTPUT_CAP * 0.7));
  const tail = text.slice(-Math.floor(STATE_OUTPUT_CAP * 0.3));
  return `${head}\n…（省略 ${text.length - STATE_OUTPUT_CAP} 字符）\n${tail}`;
}

function normalizeActionResult(value: ActionResult | void): ActionResult {
  if (!value) return { ok: true };
  // rolledBack 必须一起透传：漏在这里就等于回退信号在最后一米丢了（动作声明了，引擎看不到）。
  return { ok: value.ok !== false, output: value.output ?? "", variables: value.variables, ...(value.rolledBack ? { rolledBack: true } : {}) };
}

function normalizeGateResult(value: GateResult | { status?: string; branch?: string; reason?: string } | string | boolean | void): GateResult {
  if (value === undefined || value === null) return { verdict: "PASS" };
  if (typeof value === "boolean") return { verdict: value ? "PASS" : "FAIL" };
  if (typeof value === "string") return { verdict: value as GateVerdict };
  if ("verdict" in value && value.verdict) return value as GateResult;
  const legacy = value as { status?: string; branch?: string; reason?: string };
  const verdict = (legacy.status ?? "PASS") as GateVerdict;
  return { verdict, branch: legacy.branch, detail: legacy.reason };
}

/** `max_backtracks` 的取值，默认 3；写错（0 / 负数 / 非数字）当没写，而不是当成"禁止回退"。 */
function backtrackLimit(gate: GateDefinition | undefined): number {
  const raw = Number(gate?.max_backtracks);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 3;
}

/**
 * 恢复一个停住的 run 时，把新的上下文带进来（人的补充、外部换掉的参数），但**不**让恢复者改写
 * 这次 run 自己的 `goal` / 成功标准：那属于 run 本身，`approve` 路由恢复时传的是占位文本。
 */
const RUN_OWNED_KEYS = new Set(["goal", "success_criteria"]);
function mergeResumeInput(state: WorkflowState, input: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null || RUN_OWNED_KEYS.has(key)) continue;
    state.context[key] = value;
  }
}

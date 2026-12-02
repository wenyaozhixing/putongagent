import type { ActionDefinition, GateDefinition, ParallelStep, WorkflowDefinition, WorkflowJudge, WorkflowUnit } from "./workflow-engine.js";

/**
 * 工作流 v3.1 方言（`spec: 3`）的解析与严格校验。
 *
 * 一条规矩：**写错就报错**。旧方言最贵的问题不是难写，是写错了不响——`check` 名字拼错一个字母，
 * 引擎就把它当成「让模型判一下」，流程照样跑、照样绿。所以这一层对未知键、缺失键、非法取值
 * 一律抛错，不做兼容、不做降级。
 *
 * 节点模型：一个节点 = 一件事 + 一次判定。
 *   动作 2 种：`run`（平台跑一条命令）| `skill`（平台起一个会话用某个 skill，且必须交 outputs）
 *   判定 4 种：`exit`（退出码）| `ai`（判据库条目）| `panel`（多 Agent 评审）| `human`（人批）
 * 判定只产出结论，走哪条路由写在 `branch` 里。
 */

export const SPEC3 = 3;

/**
 * 已经校验并归一化过的定义。
 *
 * 归一化后的单位长成「action + gate」，那正好是旧方言的键名——所以同一个定义第二次过校验会被
 * 当成写错了旧键。引擎会两次看见同一份定义（调用方 load 一次、`run()` 再校验一次），用它认出来
 * 就跳过：校验只管「作者写的东西」，不管平台自己的产物。
 */
const NORMALIZED = new WeakSet<object>();

/** 这份定义是否已经由 {@link validateSpec3} 归一化过。 */
export function isNormalizedSpec3(value: unknown): boolean {
  return typeof value === "object" && value !== null && NORMALIZED.has(value);
}

/** 允许出现的 workflow 级键。这里没列出的键一律报错（含旧方言的 `version`、`gates`、`context`）。 */
export const SPEC3_WORKFLOW_KEYS = ["spec", "name", "description", "inputs", "writeset", "units"] as const;
/** 允许出现的节点级键。 */
export const SPEC3_UNIT_KEYS = ["id", "run", "skill", "workflow", "parallel", "outputs", "judge", "criteria", "evidence", "panel", "branch", "retry", "timeout", "terminal"] as const;
/** 并发步骤能写的键：动作 + 产物 + 超时。判定不在这里——一步只有一个结论。 */
export const SPEC3_PARALLEL_KEYS = ["id", "run", "skill", "workflow", "outputs", "timeout"] as const;
/** 旧方言的键：写在新方言里不是「被忽略」，而是直接报错——它们是 v3.1 要删掉的那批。 */
const LEGACY_KEYS = ["action", "gate", "failure", "next", "type", "target", "check", "on_fail", "on_fail_target", "max_retries", "max_backtracks", "set", "capture", "reviewers", "version", "gates", "context", "start"] as const;
const JUDGES: WorkflowJudge[] = ["exit", "ai", "panel", "human"];
const BRANCH_TOKEN = /^[a-z][a-z0-9_]*$/;

/** 这个定义是不是新方言。有 `spec` 但不是 3 也算「声明了新方言」，报错而不是退回旧解析。 */
export function isSpec3(raw: unknown): boolean {
  return Boolean(raw && typeof raw === "object" && "spec" in (raw as Record<string, unknown>));
}

/**
 * 校验并归一化成引擎内部结构（单位仍是 action + gate，判定类型放在 `gate.judge`）。
 *
 * 归一化而不是新写一套执行器，是为了让「新写法」和「老流程」跑在同一段推进逻辑上——
 * 迁移期两种流程共存时，行为差异只能来自写法，不能来自执行器。
 */
export function validateSpec3(raw: unknown): WorkflowDefinition {
  const definition = asObject(raw, "workflow");
  if (definition.spec !== SPEC3) {
    throw new Error(`不支持的 spec: ${String(definition.spec)}（本平台只认 spec: ${SPEC3}）`);
  }
  rejectUnknownKeys(definition, SPEC3_WORKFLOW_KEYS, "workflow");

  const name = requireText(definition.name, "workflow.name");
  const description = optionalText(definition.description);
  const inputs = definition.inputs === undefined ? undefined : requireStringArray(definition.inputs, "workflow.inputs");
  const writeset = definition.writeset === undefined ? "human" : definition.writeset;
  if (writeset !== "human" && writeset !== "panel") {
    throw new Error(`workflow.writeset 只能是 human 或 panel，收到 ${JSON.stringify(writeset)}（human = 只有人签的批准能划定提交范围；panel = 评审团通过即签写集，用于全自动流程）`);
  }

  const unitsRaw = definition.units;
  if (!Array.isArray(unitsRaw) || unitsRaw.length === 0) throw new Error(`工作流 ${name} 至少要有一个 unit`);

  const seen = new Set<string>();
  const units = unitsRaw.map((entry, index) => normalizeUnit(entry, index, name));
  for (const unit of units) {
    if (seen.has(unit.id)) throw new Error(`重复的 unit id：${unit.id}`);
    seen.add(unit.id);
  }
  for (const unit of units) {
    for (const [token, target] of Object.entries((unit.gate?.branch ?? {}) as Record<string, string>)) {
      if (target !== "done" && !seen.has(target)) throw new Error(`unit ${unit.id} 的 branch.${token} 指向不存在的 unit：${target}`);
    }
  }

  const normalized = {
    spec: SPEC3,
    name,
    ...(description ? { description } : {}),
    ...(inputs ? { inputs } : {}),
    writeset,
    units,
  } as WorkflowDefinition;
  NORMALIZED.add(normalized);
  return normalized;
}

function normalizeUnit(raw: unknown, index: number, workflow: string): WorkflowUnit {
  const unit = asObject(raw, `units[${index}]`);
  const id = requireText(unit.id, `units[${index}].id`);
  const where = `unit ${id}（${workflow}）`;
  rejectUnknownKeys(unit, SPEC3_UNIT_KEYS, where);

  const run = unit.run === undefined ? undefined : requireText(unit.run, `${where}.run`);
  if (run) requirePlatformCommand(run, `${where}.run`);
  const skill = unit.skill === undefined ? undefined : requireText(unit.skill, `${where}.skill`);
  const subWorkflow = unit.workflow === undefined ? undefined : requireText(unit.workflow, `${where}.workflow`);
  const parallel = unit.parallel === undefined ? undefined : normalizeParallel(unit.parallel, where);
  const forms = [run, skill, subWorkflow, parallel].filter(Boolean).length;
  if (forms > 1) throw new Error(`${where}：run / skill / workflow / parallel 只能选一个`);
  if (parallel && (unit.outputs !== undefined || unit.timeout !== undefined)) {
    throw new Error(`${where}：写了 parallel 就把 outputs / timeout 写在各自那一步里（每步的产物和超时不一样）`);
  }

  const outputs = unit.outputs === undefined ? undefined : requireOutputs(unit.outputs, `${where}.outputs`);
  const evidence = unit.evidence === undefined ? undefined : requireOutputs(unit.evidence, `${where}.evidence`);
  const timeout = unit.timeout === undefined ? undefined : requireNumber(unit.timeout, `${where}.timeout`, 1, 86_400);
  if (timeout !== undefined) requireTimeoutHost({ workflow: subWorkflow, where });
  const retry = unit.retry === undefined ? undefined : requireRetry(unit.retry, `${where}.retry`);
  const branch = unit.branch === undefined ? undefined : requireBranch(unit.branch, `${where}.branch`);
  const panel = unit.panel === undefined ? undefined : asObject(unit.panel, `${where}.panel`);

  const judge = normalizeJudge(unit.judge, where, Boolean(run || subWorkflow || parallel), Boolean(skill));
  // skill 节点没有退出码，所以必须交文件：不交文件 = 没做完，这条由平台自己核，不听模型自报。
  if (skill && !outputs?.length) throw new Error(`${where}：skill 节点必须声明 outputs（用 skill 的那一步要交出文件，否则「做完了」只能听模型自己说）`);
  if (!run && !skill && !subWorkflow && !parallel && (judge === "exit" || judge === "ai")) {
    throw new Error(`${where}：judge: ${judge} 需要有可判的东西——写 run: / skill: / workflow: / parallel:，或者改用 judge: panel / human`);
  }
  // 会话没有退出码：`skill` + `judge: exit` 会让「有没有报错」冒充「做得对不对」，必须挡住，
  // 让人去写判据（ai）或加一道评审/人工门。
  if (skill && judge === "exit") {
    throw new Error(`${where}：skill 节点的判定不能是 exit（会话没有退出码，那等于听模型自报做完了）——改用 judge: ai 并声明 criteria，或 judge: panel / human`);
  }
  const criteria = unit.criteria === undefined ? undefined : requireText(unit.criteria, `${where}.criteria`);
  if (judge === "ai" && !criteria) throw new Error(`${where}：judge: ai 必须用 criteria 引用判据库里的条目（内置：findings_grounded / evidence_grounded / plan_sound / change_consistent / report_complete / goal_met / step_done，也可写在 <agent>/criteria/<name>.yaml）`);
  if (criteria && judge !== "ai") throw new Error(`${where}：criteria 只对 judge: ai 有意义，当前 judge 是 ${judge}`);
  if (judge === "panel" && panel && panel.reviewers !== undefined && !Array.isArray(panel.reviewers)) {
    throw new Error(`${where}：panel.reviewers 必须是数组`);
  }
  for (const key of Object.keys(panel ?? {})) {
    if (!["reviewers", "min_approvals", "cross_agent", "max_diff_chars", "max_backtracks"].includes(key)) {
      throw new Error(`${where}：panel.${key} 不是已知的 panel 选项（可用：reviewers / min_approvals / cross_agent / max_diff_chars / max_backtracks）`);
    }
  }

  const terminal = unit.terminal === undefined ? undefined : unit.terminal;
  if (terminal !== undefined && typeof terminal !== "boolean") throw new Error(`${where}.terminal 必须是布尔值`);

  const action: ActionDefinition = run ? { command: run } : skill ? { skill } : subWorkflow ? { workflow: subWorkflow } : {};
  const gate: GateDefinition = {
    judge,
    ...(criteria ? { criteria } : {}),
    ...(evidence ? { evidence } : {}),
    ...(panel ? { panel: panel as GateDefinition["panel"] } : {}),
    ...(branch ? { branch } : {}),
    ...(retry ? { retry } : {}),
  };
  return {
    id,
    action,
    gate,
    ...(parallel ? { parallel } : {}),
    ...(outputs ? { outputs } : {}),
    ...(timeout ? { timeout } : {}),
    ...(terminal === true ? { terminal: true } : {}),
  };
}

/**
 * 并发步骤的解析。
 *
 * 每一步仍是两种动作之一（run / skill）或一个子流程，但**没有判定**：判定发生在外层这一步，
 * 一次。这样「一个节点一个结论」的规矩不为并发让路，路由也不用知道下面跑了几条线。
 */
import { PLATFORM_CHECKS } from "./checks.js";

/** `platform <子命令>` 只有这几种；写别的、或者后面挂 shell 片段，都在加载期就报错。 */
export const SPEC3_PLATFORM_COMMANDS = ["check", "commit", "rollback"] as const;

/**
 * 加载期核 `platform <子命令>`。
 *
 * 不核的话，写错的名字要跑到那一步才炸；并发里的兄弟步骤那时已经在写盘了，
 * 整轮也没有失败定位。写错的流程定义比跑坏的流程定义便宜得多。
 */
export function requirePlatformCommand(command: string, where: string): void {
  const match = /^\s*platform(\s|$)/.test(command) ? /^\s*platform\s+([a-z][a-z0-9-]*)([^]*)$/.exec(command) : null;
  if (!/^\s*platform(\s|$)/.test(command)) return;
  if (!match) throw new Error(`${where}：platform 后面要跟子命令（可用：${SPEC3_PLATFORM_COMMANDS.join(" / ")}）`);
  const name = match[1]!;
  if (!(SPEC3_PLATFORM_COMMANDS as readonly string[]).includes(name)) {
    throw new Error(`${where}：platform ${name} 不是平台命令（可用：${SPEC3_PLATFORM_COMMANDS.join(" / ")}）`);
  }
  const rest = (match[2] ?? "").replace(/"[^"]*"|'[^']*'/g, "");
  if (/[;&|<>$`]/.test(rest)) {
    throw new Error(`${where}：platform 命令后面不能再挂 shell 片段：${command.trim()}（要跑多条命令，请拆成多个节点）`);
  }
  if (name === "check") {
    const checkName = (match[2] ?? "").trim().split(/\s+/)[0] ?? "";
    if (!checkName) throw new Error(`${where}：platform check 要写检查名（可用：${Object.keys(PLATFORM_CHECKS).join(" / ")}）`);
    if (!(checkName in PLATFORM_CHECKS)) {
      throw new Error(`${where}：platform check ${checkName} 不是已知的检查项（可用：${Object.keys(PLATFORM_CHECKS).join(" / ")}）`);
    }
  }
}

/**
 * `timeout` 目前只对命令行动作生效（它管的是子进程多久被杀）。
 *
 * 子流程是同一进程里再跑一遍引擎，没有可杀的目标；写成「有超时」而其实不生效，
 * 比不写更坏——作者会以为卡死的子流程会被掐掉。所以加载期直接拒，而不是静默忽略。
 */
function requireTimeoutHost(input: { workflow: string | undefined; where: string }): void {
  if (input.workflow) {
    throw new Error(`${input.where}：workflow 节点不支持 timeout（子流程在同一进程里跑，超时没法掐）——要限时就写在子流程内部的命令行步骤上`);
  }
}

function normalizeParallel(raw: unknown, where: string): ParallelStep[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${where}.parallel 必须是至少一步的数组`);
  const seen = new Set<string>();
  // 产物是按文件名落在本次 run 的产出目录里的：两步写同一个名字，谁交的都说不清。
  const claimed = new Map<string, string>();
  return raw.map((entry, index) => {
    const at = `${where}.parallel[${index}]`;
    const step = asObject(entry, at);
    rejectUnknownKeys(step, SPEC3_PARALLEL_KEYS, at);
    const id = requireText(step.id, `${at}.id`);
    if (seen.has(id)) throw new Error(`${at}：并发步骤的 id 重复了：${id}`);
    seen.add(id);
    const run = step.run === undefined ? undefined : requireText(step.run, `${at}.run`);
    if (run) requirePlatformCommand(run, `${at}.run`);
    const skill = step.skill === undefined ? undefined : requireText(step.skill, `${at}.skill`);
    const workflow = step.workflow === undefined ? undefined : requireText(step.workflow, `${at}.workflow`);
    if ([run, skill, workflow].filter(Boolean).length !== 1) throw new Error(`${at}：run / skill / workflow 必须写且只写一个`);
    const outputs = step.outputs === undefined ? undefined : requireOutputs(step.outputs, `${at}.outputs`);
    if (skill && !outputs?.length) throw new Error(`${at}：skill 步骤必须声明 outputs（理由同普通节点：会话没有退出码）`);
    // 一轮 run 只有一条会话，对话历史是它传递上下文的方式：两个 skill 步骤并发就是往同一条会话里
    // 同时塞两段指令，谁先谁后都不一定。并发留给命令和子流程，AI 那一步仍然一步一步来。
    if (skill) throw new Error(`${at}：parallel 里不能用 skill（一轮 run 只有一条会话，并发步骤会抢同一条会话）——改成两步顺序执行，或把这一步写成子流程`);
    const timeout = step.timeout === undefined ? undefined : requireNumber(step.timeout, `${at}.timeout`, 1, 86_400);
    if (timeout !== undefined) requireTimeoutHost({ workflow, where: at });
    // 并发步骤里不许直接提交/回退：两条线同时改基线，谁都说不清最后提交的是哪一份状态。
    for (const name of outputs ?? []) {
      const owner = claimed.get(name);
      if (owner) throw new Error(`${at}：并发步骤 ${owner} 和 ${id} 都声明了产出 ${name}（同一个文件只能由一步交）`);
      claimed.set(name, id);
    }
    const sub = run ? /^\s*platform\s+(commit|rollback)\b/.exec(run) : null;
    if (sub) throw new Error(`${at}：parallel 里不能 ${sub[1]}（并发步骤同时改基线，提交内容说不清）——把这一步挪到并发之外`);
    const action: ActionDefinition = run ? { command: run } : skill ? { skill } : { workflow: workflow! };
    return { id, action, ...(outputs ? { outputs } : {}), ...(timeout ? { timeout } : {}) };
  });
}

function normalizeJudge(raw: unknown, where: string, hasRun: boolean, hasSkill: boolean): WorkflowJudge {
  if (raw === undefined) {
    // 缺省：命令看退出码，用 skill 的看判据——这两条都不需要作者再写一遍。
    if (hasRun) return "exit";
    if (hasSkill) return "ai";
    throw new Error(`${where}：既没有 run/skill 也没有 judge——纯判定节点必须写明 judge: panel 或 judge: human`);
  }
  const text = requireText(raw, `${where}.judge`) as WorkflowJudge;
  if (!JUDGES.includes(text)) throw new Error(`${where}：judge 只能是 ${JUDGES.join(" / ")}，收到 ${JSON.stringify(raw)}`);
  return text;
}

function requireBranch(raw: unknown, where: string): Record<string, string> {
  const object = asObject(raw, where);
  const tokens = Object.keys(object);
  if (!tokens.length) throw new Error(`${where} 不能是空的：要么删掉它，要么写出 pass/fail 的去向`);
  const branch: Record<string, string> = {};
  for (const token of tokens) {
    if (!BRANCH_TOKEN.test(token)) throw new Error(`${where}：分支名 ${JSON.stringify(token)} 不合法（只能是小写字母开头的小写字母/数字/下划线）`);
    branch[token] = requireText(object[token], `${where}.${token}`);
  }
  return branch;
}

function requireRetry(raw: unknown, where: string): { n: number; backoff: number } {
  if (typeof raw === "number") return { n: requireNumber(raw, where, 0, 10), backoff: 0 };
  const object = asObject(raw, where);
  const allowed = ["n", "backoff"];
  for (const key of Object.keys(object)) if (!allowed.includes(key)) throw new Error(`${where}.${key} 不是已知的 retry 选项（可用：n / backoff）`);
  const n = object.n === undefined ? 1 : requireNumber(object.n, `${where}.n`, 0, 10);
  const backoff = object.backoff === undefined ? 0 : requireNumber(object.backoff, `${where}.backoff`, 0, 600);
  return { n, backoff };
}

function requireOutputs(raw: unknown, where: string): string[] {
  const list = requireStringArray(raw, where);
  return list.map((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) throw new Error(`${where} 里有空项`);
    if (path_isAbsolute(trimmed) || trimmed.split("/").includes("..")) {
      throw new Error(`${where}：${trimmed} 必须是相对本次 run 产出目录的路径（不许绝对路径、不许 ..）`);
    }
    return trimmed;
  });
}

// 不引 node:path 只为这一个判断：这里要判的是「是不是绝对路径」，Windows 盘符与 POSIX 根都要算。
const path_isAbsolute = (value: string): boolean => value.startsWith("/") || value.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(value);

function rejectUnknownKeys(object: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(object)) {
    if ((allowed as readonly string[]).includes(key)) continue;
    if ((LEGACY_KEYS as readonly string[]).includes(key)) {
      throw new Error(`${where}：${key} 是旧方言的键，spec 3 里已经删掉（动作写 run: / skill:，判定写 judge:，路由写 branch:，重试写 retry:）`);
    }
    throw new Error(`${where}：未知键 ${key}（可用：${allowed.join(" / ")}）`);
  }
}

function asObject(raw: unknown, where: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where} 必须是一个对象`);
  return raw as Record<string, unknown>;
}

function requireText(raw: unknown, where: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${where} 必须是非空字符串`);
  return raw.trim();
}

function optionalText(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function requireStringArray(raw: unknown, where: string): string[] {
  if (!Array.isArray(raw)) throw new Error(`${where} 必须是数组`);
  return raw.map((entry) => requireText(entry, `${where}[]`));
}

function requireNumber(raw: unknown, where: string, min: number, max: number): number {
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(numeric) || numeric < min || numeric > max) {
    throw new Error(`${where} 必须是 ${min} 到 ${max} 之间的数字，收到 ${JSON.stringify(raw)}`);
  }
  return numeric;
}

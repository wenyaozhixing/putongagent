import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import type { Agent } from "./types.js";
import { AgentWorkspace } from "./workspace.js";
import { resolveKnowledgeRoots, resolveSkillDir, resolveSkillDirs, resolveWorkflowDir, describeReference } from "./reference.js";
import { KnowledgeStore } from "../knowledge/index.js";
import type { Knowledge } from "../knowledge/index.js";
import { runToResult, type RuntimeRegistry } from "../runtime/index.js";
import type { RuntimePermissionConfig, RuntimeProfile } from "../runtime/index.js";
import type { ModelConnection } from "../model-connections/types.js";
import { NotFoundError } from "../errors.js";
// 只引加载器本身（不是 `../workflow/index.js`）：`checks.ts` 反向依赖 AgentWorkspace，绕大圈容易成环。
import { validateWorkflow, type WorkflowDefinition } from "../workflow/workflow-engine.js";
import { readSkillFrontmatterFields, type SkillFrontmatterFields } from "../session/skill-frontmatter.js";
export interface RunSkillInput {
  skill: string;
  goal: string;
  cwd?: string;
  /**
   * 这个 Skill 跑在哪个运行时/模型上。不给就用平台默认。
   *
   * 以前这里**只**能用平台默认：同一个 Skill 在「聊天里用」与「点运行」两处换 provider 与模型，
   * 成本、结果都不一样，Agent 自己 `.agent/runtime.yaml` 的选择被静默忽略（2026-11-07 review P2）。
   */
  runtime?: string;
  model?: string;
  /** Agent 的权限预设：不给就是 Runtime 自己的默认（pi-sdk 下 = 全量工具），窄权限配置形同不存在。 */
  permissions?: RuntimePermissionConfig;
  /** 平台连接表：传空表时走「连接」（glm 等）的模型拿不到凭据。 */
  connections?: ModelConnection[];
  /**
   * 一次性会话的 id。给了才会装上「命令转后台」的闸门（`tool-background.ts` 要它才知道叫醒谁）；
   * 不给就只能是本轮内联跑，超时即止。
   */
  sessionId?: string;
}

export interface SkillRunResult {
  status: "success" | "failed";
  output: string;
  sessionId?: string;
}

/** `inherited: true` = 定义在平台共享池里（本地没有副本），随池发布一起更新。 */
export interface WorkflowInfo {
  id: string;
  name: string;
  description?: string;
  version?: number;
  inherited?: boolean;
  /**
   * 这份 `workflow.yaml` 过不了 run 时那个加载器。
   *
   * 列表以前只证明「文件能读」：YAML 写坏、写错键、skill 缺 `outputs`，照样列出来、界面上完全正常——
   * 「列得出来」被当成「能用」，直到真跑才发现。所以这里把加载结果一并报出。
   */
  invalid?: boolean;
  /** 加载失败的原因原文（`invalid` 时才有）。 */
  error?: string;
}

/** Reads an Agent's system prompt (`agent.md`). Pure file read; no runtime needed. */
export function readSystemPrompt(agent: Agent): Promise<string> {
  return new AgentWorkspace(agent.root).readAgentMarkdown();
}

/**
 * Skill names are directories that hold a `SKILL.md`. A directory without one is not a Skill —
 * `skills/_spec/` (the authoring guide) is the case in point — so it is left out entirely.
 *
 * **本地优先、未命中落共享池**（`engine/agent/reference.ts`）：新建的 Agent 不复制元资产，
 * 只留一条引用，所以「我有哪些 Skill」必须由解析层回答，不能只 `readdir(root/skills)`。
 */
export async function listSkills(agent: Agent): Promise<string[]> {
  return (await resolveSkillDirs(agent.root, agent.manifest)).map((skill) => skill.name);
}

/** One Skill's display metadata, parsed from its SKILL.md frontmatter. */
export interface SkillSummary {
  name: string;
  description?: string;
  version?: string;
  category?: string;
  /** true = 来自平台共享池（本地没有副本）；界面据此说明「改它要先复制到本地」。 */
  inherited?: boolean;
}

/** The frontmatter fields a Skill card shows, taken out of the cache shared with the injection path. */
function cardFields(fields: SkillFrontmatterFields): Omit<SkillSummary, "name"> {
  return {
    ...(fields.description ? { description: fields.description } : {}),
    ...(fields.version ? { version: fields.version } : {}),
    ...(fields.category ? { category: fields.category } : {}),
  };
}

/** Rich listing for the Agent overview: each Skill's name plus the frontmatter a card displays. */
export async function listSkillSummaries(agent: Agent): Promise<SkillSummary[]> {
  const result: SkillSummary[] = [];
  for (const location of await resolveSkillDirs(agent.root, agent.manifest)) {
    const { present, fields } = await readSkillFrontmatterFields(path.join(location.dir, "SKILL.md"));
    if (!present) continue; // a directory without SKILL.md is not a Skill
    result.push({ name: location.name, ...cardFields(fields), ...(location.inherited ? { inherited: true } : {}) });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A Skill name is one directory name. Rejecting `.`, `..` and path separators here means a caller
 * that forgot to check the listing still cannot escape `skills/` with a `../` (encoded or not) and
 * read or run a file outside the Agent's own Skills.
 */
function assertSkillName(name: string): void {
  if (!name || name === "." || name === ".." || /[\\/\u0000]/.test(name)) throw new NotFoundError(`Skill not found: ${name}`);
}

/** Full text of one Skill's `SKILL.md`（本地优先，未命中读引用源）。Caller must validate `name` against `listSkills`. */
export async function readSkill(agent: Agent, name: string): Promise<string> {
  assertSkillName(name);
  const dir = await resolveSkillDir(agent.root, agent.manifest, name);
  if (!dir) throw new NotFoundError(`Skill not found: ${name}`);
  return readFile(path.join(dir, "SKILL.md"), "utf8");
}

export async function listWorkflows(agent: Agent): Promise<WorkflowInfo[]> {
  const result: WorkflowInfo[] = [];
  const local = path.join(agent.root, "workflows");
  const entries = await readdir(local, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.filter((item) => item.isDirectory())) {
    const info = await describeWorkflow(path.join(local, entry.name, "workflow.yaml"), entry.name, false);
    if (info) result.push(info);
  }
  // 引用源里的 Workflow：本地同名的已经列过（本地优先），所以只补没被覆盖的。
  const reference = await describeReference(agent.root, agent.manifest);
  const localIds = new Set(result.map((item) => item.id));
  for (const id of reference?.workflows ?? []) {
    if (localIds.has(id)) continue;
    const info = await describeWorkflow(path.join(reference!.sourceRoot, "workflows", id, "workflow.yaml"), id, true);
    if (info) result.push(info);
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/** 读并校验一份 `workflow.yaml`；读不到就返回 null（目录里没 workflow.yaml 的不算一个流程）。 */
async function describeWorkflow(file: string, id: string, inherited: boolean): Promise<WorkflowInfo | null> {
  const rawText = await readFile(file, "utf8").catch(() => null);
  if (rawText === null) return null;
  let raw: Record<string, unknown> = {};
  let unreadable: string | undefined;
  try {
    raw = parse(rawText) as Record<string, unknown>;
  } catch (error) {
    unreadable = error instanceof Error ? error.message : String(error);
  }
  const info: WorkflowInfo = {
    id: typeof raw.id === "string" ? raw.id : id,
    name: typeof raw.name === "string" ? raw.name : id,
    description: typeof raw.description === "string" ? raw.description : undefined,
    version: typeof raw.version === "number" ? raw.version : undefined,
    ...(inherited ? { inherited: true } : {}),
  };
  try {
    if (unreadable) throw new Error(unreadable);
    validateWorkflow(raw as unknown as WorkflowDefinition);
  } catch (error) {
    info.invalid = true;
    info.error = error instanceof Error ? error.message : String(error);
  }
  return info;
}

/** Full text of one Workflow's `workflow.yaml`（本地优先，未命中读引用源）。Caller must validate `id` against `listWorkflows`. */
export async function readWorkflow(agent: Agent, id: string): Promise<string> {
  const dir = await resolveWorkflowDir(agent.root, agent.manifest, id);
  if (!dir) throw new NotFoundError(`Workflow not found: ${id}`);
  return readFile(path.join(dir, "workflow.yaml"), "utf8");
}

/**
 * 这个 Agent 的知识：本地一份 + 引用源一份。
 *
 * 两套约定（`knowledge/wiki/` 里的 `.yaml` 结构化条目，与 `knowledge/` 各层目录里的 `.md` 散文）由
 * `KnowledgeStore` 自己读，这里只把两个根拼起来；本地同名条目优先（同一个 id/相对路径在两边都有时取本地）。
 */
export async function listKnowledge(agent: Agent): Promise<Knowledge[]> {
  const roots = await resolveKnowledgeRoots(agent.root, agent.manifest);
  const merged = new Map<string, Knowledge>();
  // 先引用源、后本地：后来的（本地）覆盖先来的，与 Skill 的「本地优先」保持同一条规则。
  // 带上 `inherited` 标记：界面默认把共享池（系统）资源藏起来，得知道每一条从哪来。
  for (const { root, inherited } of [...roots].reverse()) {
    for (const item of await new KnowledgeStore(root).list()) merged.set(item.id, inherited ? { ...item, inherited: true } : item);
  }
  return [...merged.values()].sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * Runs one Skill against an Agent's own System Prompt. The Runtime adapter already
 * injects `agent.md` as the session system prompt (pi uses `--append-system-prompt`),
 * so this only supplies the Skill's SKILL.md plus the goal as the agent's task.
 */
export class SkillRunner {
  constructor(
    private readonly runtimes: RuntimeRegistry,
    private readonly profile: RuntimeProfile,
  ) {}

  async run(agent: Agent, input: RunSkillInput): Promise<SkillRunResult> {
    const skill = input.skill.trim();
    if (!skill) throw new Error("skill is required");
    const goal = input.goal.trim();
    if (!goal) throw new Error("goal is required");

    // 「读不出来」不等于「不存在」：能走到这里时名字已经过 `listSkills` 的白名单，剩下的
    // 都是权限/磁盘/文件在这两步之间被删这类真故障。以前一律改写成 `Skill not found`，
    // 排查方向直接被引到「是不是名字写错了」（2026-11-07 review P2）。
    let skillDoc: string;
    try {
      skillDoc = await readSkill(agent, skill);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new NotFoundError(`Skill not found: ${skill}`);
      throw error;
    }

    const wanted = input.runtime && this.runtimes.has(input.runtime) ? input.runtime : this.profile.provider;
    const runtime = this.runtimes.get(wanted);
    const prompt = [`Skill: ${skill}`, skillDoc, `` /* blank */, `Goal: ${goal}`].join("\n");
    const session = await runtime.createSession({
      agentPath: agent.root,
      agentRevision: agent.revision,
      workflow: "skill",
      connections: input.connections ?? [],
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.permissions ? { permissions: input.permissions } : {}),
    });
    try {
      const result = await runToResult(runtime, session, { prompt, cwd: input.cwd ?? agent.root });
      return { status: result.status === "success" ? "success" : "failed", output: result.content, sessionId: session.id };
    } catch (error) {
      return { status: "failed", output: error instanceof Error ? error.message : String(error), sessionId: session.id };
    } finally {
      // One-shot session: without this a process-per-session Runtime (dsh) leaks a harness per run.
      try { await runtime.disposeSession?.(session.id); } catch { /* best-effort */ }
    }
  }
}

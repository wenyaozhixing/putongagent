import path from "node:path";
import { statSync } from "node:fs";
import type { Agent } from "../../engine/agent/types.js";
import { listKnowledge, listMcpServers, listMemoryEntries, listSkillSummaries, listSkills, listWorkflows, readMemory, readMemoryEntry, readSkill, readSystemPrompt, readWorkflow, SkillRunner } from "../../engine/agent/index.js";
import { KnowledgeStore } from "../../engine/knowledge/index.js";
import { createWorkflowSession } from "../workflow/runner.js";
import { approvalSecret, nonAssetPaths, platformRepoRun, writeApproval } from "../workflow/approvals.js";
import type { WorkflowRunRecord } from "../workflow/runs.js";
import type { WorkflowRunService } from "../workflow/service.js";
import { suggestCommitPaths } from "../workflow/suggest.js";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import { isPermissionPreset, PERMISSION_PRESETS, type PermissionPreset } from "../../engine/runtime/index.js";
import type { Route } from "../router.js";

/**
 * The run route takes a preset name; `approval` is the platform's to decide, not a caller's, so it
 * is not accepted at all rather than silently ignored.
 */
function parseRunPermissions(value: unknown): PermissionPreset | undefined {
  if (value === undefined || value === null) return undefined;
  const preset = typeof value === "string" ? value.trim() : undefined;
  if (!isPermissionPreset(preset)) throw new ApiError(400, `permissions must be one of: ${PERMISSION_PRESETS.join(", ")}`);
  return preset;
}

/**
 * Repository the run operates on, when the caller names one (platform self-development). Rejected
 * unless it is a real git work tree: a typo must not silently turn into "committed to the Agent
 * workspace instead", which looks identical to success in the run result.
 */
function parseRepoRoot(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !path.isAbsolute(value.trim())) throw new ApiError(400, "repoRoot must be an absolute path");
  const root = value.trim();
  try {
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
    statSync(path.join(root, ".git"));
  } catch {
    throw new ApiError(400, `repoRoot is not a git repository: ${root}`);
  }
  return root;
}

/** Browse and run an Agent's prompt / Skills / Workflows / Knowledge. */
export function createAssetRoutes(deps: ApiDependencies, workflowRuns: WorkflowRunService): Route[] {
  const skillRunner = new SkillRunner(deps.runtimes, deps.runtimeProfile);

  /**
   * A blocked run cannot name its own write set: `git_commit` stages only what a human approves, and
   * the Plan that lists those paths lives in the run's artifacts. Attach the suggestion so the
   * approve dialog can pre-fill it rather than making the human guess (see `suggest.ts`).
   */
  const withSuggestions = async (run: WorkflowRunRecord): Promise<WorkflowRunRecord> => {
    if (run.status !== "blocked") return run;
    const agent = await deps.agents.load(run.agent).catch(() => undefined);
    if (!agent) return run;
    const { changedPaths, suggestedPaths } = await suggestCommitPaths(agent.root, run.sessionId);
    return { ...run, changedPaths, suggestedPaths };
  };

  return [
    // Browse assets (all pure file reads).
    { method: "GET", path: "/api/agents/:name/prompt", handler: async ({ params }) => readSystemPrompt(await loadAgent(deps, params.name!)) },
    { method: "GET", path: "/api/agents/:name/skills", handler: async ({ params }) => listSkillSummaries(await loadAgent(deps, params.name!)) },
    { method: "GET", path: "/api/agents/:name/workflows", handler: async ({ params }) => listWorkflows(await loadAgent(deps, params.name!)) },
    { method: "GET", path: "/api/agents/:name/knowledge", handler: async ({ params }) => listKnowledge(await loadAgent(deps, params.name!)) },
    {
      method: "GET", path: "/api/agents/:name/memory",
      // 上限与用量**同单位并排**给出（字符）：概览页的「记忆」页签要能说清「1492 / 1600 还能写多少」，
      // 而 1492/1600 由 `AgentSettingsService` 一处解析 —— 与每轮注入用的是同一份预算。
      handler: async ({ params }) => {
        const agent = await loadAgent(deps, params.name!);
        const memory = await readMemory(agent.root);
        if (!deps.settings) return memory;
        const [view, usage] = await Promise.all([deps.settings.read(agent.root), deps.settings.memoryUsage(agent.root)]);
        return { ...memory, limits: { hot: view["memory.hot"], index: view["memory.index"] }, usage };
      },
    },
    { method: "GET", path: "/api/agents/:name/mcp", handler: async ({ params }) => listMcpServers(await loadAgent(deps, params.name!)) },

    // Full asset text. The name is checked against the listing first, so a path-traversal value
    // (`..`, encoded or not) simply misses the whitelist and 404s before touching the filesystem.
    {
      method: "GET", path: "/api/agents/:name/skills/:skill",
      handler: async ({ params }) => {
        const agent = await loadAgent(deps, params.name!);
        if (!(await listSkills(agent)).includes(params.skill!)) throw new ApiError(404, `Skill not found: ${params.skill}`);
        return readSkill(agent, params.skill!);
      },
    },
    {
      method: "GET", path: "/api/agents/:name/workflows/:id",
      handler: async ({ params }) => {
        const agent = await loadAgent(deps, params.name!);
        if (!(await listWorkflows(agent)).some((item) => item.id === params.id)) throw new ApiError(404, `Workflow not found: ${params.id}`);
        return readWorkflow(agent, params.id!);
      },
    },
    // One L2 memory body. Like the Skill/Workflow readers, the name is checked against the
    // listing first — `memory/entries/` is the Agent's one place to keep something private, so a
    // `..`/slash value must miss the whitelist and 404 before it can touch the filesystem.
    {
      method: "GET", path: "/api/agents/:name/memory/:entry",
      handler: async ({ params }) => {
        const agent = await loadAgent(deps, params.name!);
        if (!(await listMemoryEntries(agent.root)).includes(params.entry!)) throw new ApiError(404, `Memory entry not found: ${params.entry}`);
        return readMemoryEntry(agent.root, params.entry!);
      },
    },

    // Run one Skill.
    {
      method: "POST",
      path: "/api/agents/:name/skills/:skill/run",
      handler: async ({ request, params }) => {
        const agent = await loadAgent(deps, params.name!);
        // Same whitelist as the reader above. This route takes a `:skill` path parameter too, so a
        // `..%2F` value must miss the listing here as well — otherwise it escapes `skills/` and runs
        // a neighbouring Agent's Skill (the check used to guard only the read route).
        if (!(await listSkills(agent)).includes(params.skill!)) throw new ApiError(404, `Skill not found: ${params.skill}`);
        const data = await readJson(request);
        const goal = typeof data.goal === "string" && data.goal.trim() ? data.goal.trim() : "";
        if (!goal) throw new ApiError(400, "goal is required");
        // Agent 自己的运行时/权限/连接要一起传下去：否则这一条入口跑的是**平台默认**运行时、
        // 拿的是 Runtime 默认工具集（窄权限失效）、走「连接」的模型没有凭据。
        const reuseSession = typeof data.sessionId === "string" && data.sessionId.trim() ? data.sessionId.trim() : undefined;
        if (reuseSession) {
          const session = await deps.sessions.get(reuseSession);
          if (session.agent !== agent.name) throw new ApiError(400, `会话 ${reuseSession} 属于智能体「${session.agent}」`);
        }
        const connections = await deps.modelConnections.listForRuntime();
        const runtimeName = agent.runtime?.provider && deps.runtimes.has(agent.runtime.provider) ? agent.runtime.provider : undefined;
        return skillRunner.run(agent, {
          skill: params.skill!,
          goal,
          ...(runtimeName ? { runtime: runtimeName } : {}),
          ...(agent.runtime?.model ? { model: agent.runtime.model } : {}),
          ...(agent.runtime?.permissions ? { permissions: agent.runtime.permissions } : {}),
          connections,
          ...(reuseSession ? { sessionId: reuseSession } : {}),
        });
      },
    },

    // Start a Workflow run as ONE Session of the Agent. Returns as soon as that Session exists so
    // the UI can watch it live over SSE; the run continues in the background and its outcome is
    // recorded for the poll endpoint below. Each unit is a turn; the platform evaluates every Gate.
    //
    // `runtime` / `model` / `permissions` describe the Session this run STARTS. Without them the
    // Session follows the Agent's `runtime.yaml`; passing `sessionId` reuses a Session that already
    // owns its Runtime and model, so the override is ignored there.
    {
      method: "POST",
      path: "/api/agents/:name/workflows/:id/run",
      handler: async ({ request, params }) => {
        const agent = await loadAgent(deps, params.name!);
        const info = (await listWorkflows(agent)).find((item) => item.id === params.id);
        if (!info) throw new ApiError(404, `Workflow not found: ${params.id}`);
        // 写得不对的流程在启动时就退 400 并带上原因：以前它先起话、再在后台抛，
        // 调用方只看到一条「running」然后一个大堆 nil。
        if (info.invalid) throw new ApiError(400, `Workflow ${params.id} 无法加载：${info.error ?? "workflow.yaml 校验失败"}`);
        const data = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const goal = typeof data.goal === "string" && data.goal.trim() ? data.goal.trim() : "Execute this workflow.";
        const reuse = typeof data.sessionId === "string" && data.sessionId.trim() ? data.sessionId.trim() : undefined;
        const successCriteria = Array.isArray(data.successCriteria) ? data.successCriteria.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : undefined;
        // The override describes the Session this run STARTS. A reused Session already owns its
        // Runtime, model and permissions, so one passed beside `sessionId` would be dropped — and
        // saying so is better than accepting it, which leaves the caller believing it applied.
        const wantsOverride = data.runtime !== undefined || data.model !== undefined || data.permissions !== undefined;
        if (reuse && wantsOverride) {
          throw new ApiError(400, "runtime / model / permissions apply only when this run starts a Session; sessionId reuses one that already owns its Runtime and model");
        }
        const sessionConfig = reuse ? undefined : {
          runtime: typeof data.runtime === "string" && data.runtime.trim() ? data.runtime.trim() : undefined,
          model: typeof data.model === "string" && data.model.trim() ? data.model.trim() : undefined,
          permissions: parseRunPermissions(data.permissions),
        };
        const session = reuse ? await deps.sessions.get(reuse) : await createWorkflowSession(deps, params.name!, sessionConfig);
        // 复用别人的会话 = 用别人的 Runtime、模型和**权限预设**跑自己的流程（`danger-full-access`
        // vs `read-only` 是实打实的越权写）；会话 id 会出现在日志、peer 往返、导出记录里。
        // runtime 不存在都要 400，归属不看就更说不过去（2026-11-07 review P2）。
        if (reuse && session.agent !== agent.name) {
          throw new ApiError(400, `会话 ${reuse} 属于智能体「${session.agent}」，不能用它跑「${agent.name}」的流程；不传 sessionId 会为这条流程新起一个会话`);
        }
        workflowRuns.startOnSession({ agent: params.name!, workflow: params.id!, sessionId: session.id, goal, successCriteria, repoRoot: parseRepoRoot(data.repoRoot), from: typeof data.from === "string" && data.from.trim() ? data.from.trim() : undefined });
        return { sessionId: session.id, status: "running" };
      },
    },
    // Decide a `type: human` gate. Writing the decision then re-running the same Session (resume)
    // continues from the paused unit; a rejected gate aborts the run.
    {
      method: "POST",
      path: "/api/workflows/runs/:sessionId/approve",
      handler: async ({ request, params }) => {
        const sessionId = params.sessionId!;
        const run = workflowRuns.get(sessionId);
        if (!run) throw new ApiError(404, `Workflow run not found: ${sessionId}`);
        const data = await readJson(request);
        const unitId = typeof data.unitId === "string" && data.unitId.trim() ? data.unitId.trim() : run.blockedUnit;
        if (!unitId) throw new ApiError(400, "unitId is required (the run has no blocked unit to decide)");
        const decision = data.decision === "reject" ? "reject" : "approve";
        const paths = Array.isArray(data.paths) ? data.paths.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : undefined;
        // 只在**真停在人工门**时才收决定：对正在跑的 run 再批一次会另起一轮，撞仓库锁后被记成
        // 一次假失败；提前批还没到的节点则让人没看过产出就放行（2026-11-07 review P2）。
        if (run.status !== "blocked") {
          throw new ApiError(409, `这条 run 现在不在人工门（状态：${run.status}），不必再批一次`);
        }
        if (run.blockedUnit && unitId !== run.blockedUnit) {
          throw new ApiError(400, `这条 run 现在停的是「${run.blockedUnit}」，不能提前批「${unitId}」——人要先看过那一步的产出`);
        }
        const agent = await deps.agents.load(run.agent);
        const runDir = path.join(agent.root, "sessions", "workflow-runs", sessionId);
        // 批准即校验：一个非资产路径混进批准范围，`git_commit` 就把整单拒收，而那个失败发生在
        // 下一步、人通常看不到——所以要在人做决定的这一刻把不合格的路径点出来，让他改完再批。
        const notAssets = platformRepoRun(run, agent.root) ? [] : nonAssetPaths(paths ?? []);
        if (notAssets.length) {
          throw new ApiError(400, `批准范围里有不是资产的路径：${notAssets.join(", ")}——去掉它们再批准（提交只认资产白名单）`);
        }
        await writeApproval(runDir, unitId, { decision, at: new Date().toISOString(), subject: "human", via: "api", reason: typeof data.reason === "string" ? data.reason : undefined, paths }, await approvalSecret(deps.runtimeRoot));
        workflowRuns.resumeOnSession({ agent: run.agent, workflow: run.workflow, sessionId, runDir });
        return workflowRuns.get(sessionId);
      },
    },
    // List runs (optionally one Agent's) so the UI can surface the ones waiting for a decision.
    {
      method: "GET", path: "/api/workflows/runs",
      handler: async ({ request, url }) => {
        const agent = url.searchParams.get("agent");
        let runs = workflowRuns.list();
        if (agent) runs = runs.filter((run) => run.agent === agent);
        else if (deps.agentPasswords && deps.agentLocks) {
          const locked = await deps.agentPasswords.lockedNames();
          if (locked.size) runs = runs.filter((run) => !locked.has(run.agent) || deps.agentLocks!.isUnlocked(run.agent, request, url));
        }
        return Promise.all(runs.map(withSuggestions));
      },
    },
    // Poll one run's outcome; `done: true` means `result` (or `error`) is final.
    {
      method: "GET",
      path: "/api/workflows/runs/:sessionId",
      handler: async ({ params }) => {
        const run = workflowRuns.get(params.sessionId!);
        if (!run) throw new ApiError(404, `Workflow run not found: ${params.sessionId}`);
        return withSuggestions(run);
      },
    },

    // Record a Knowledge entry.
    {
      method: "POST",
      path: "/api/agents/:name/knowledge",
      status: 201,
      handler: async ({ request, params }) => {
        const agent = await loadAgent(deps, params.name!);
        const data = await readJson(request);
        if (typeof data.title !== "string" || !data.title.trim()) throw new ApiError(400, "title is required");
        if (typeof data.statement !== "string" || !data.statement.trim()) throw new ApiError(400, "statement is required");
        // `evidence` 让调用方传：类型设计里它就是「可溯源」，唯一写入入口以前强制空数组，
        // 于是每条结构化条目的证据永远是 0（2026-11-07 review P2）。
        const evidence = Array.isArray(data.evidence)
          ? data.evidence.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()).slice(0, 20)
          : [];
        return new KnowledgeStore(agent.root).save({ title: data.title.trim(), statement: data.statement.trim(), evidence });
      },
    },
    // 一条知识的正文：面板上点开要能读到，不然只能去文件系统翻（11-knowledge P2）。
    {
      method: "GET", path: "/api/agents/:name/knowledge/:id",
      handler: async ({ params }) => {
        const agent = await loadAgent(deps, params.name!);
        return new KnowledgeStore(agent.root).read(params.id!).catch((error) => {
          if ((error as { code?: string } | null)?.code === "ENOENT") throw new ApiError(404, "没有这条知识");
          throw error;
        });
      },
    },
    // 改一条：以前只能新建，写错一个字就永久留着（11-knowledge P2）。
    {
      method: "PUT", path: "/api/agents/:name/knowledge/:id",
      handler: async ({ request, params }) => {
        const agent = await loadAgent(deps, params.name!);
        const data = await readJson(request);
        const patch: { title?: string; statement?: string; evidence?: string[] } = {};
        if (typeof data.title === "string" && data.title.trim()) patch.title = data.title.trim();
        if (typeof data.statement === "string" && data.statement.trim()) patch.statement = data.statement.trim();
        if (Array.isArray(data.evidence)) patch.evidence = data.evidence.filter((item): item is string => typeof item === "string");
        if (!Object.keys(patch).length) throw new ApiError(400, "没有要改的字段（title / statement / evidence）");
        return new KnowledgeStore(agent.root).update(params.id!, patch).catch((error) => {
          if ((error as { code?: string } | null)?.code === "ENOENT") throw new ApiError(404, "没有这条知识");
          throw new ApiError(400, error instanceof Error ? error.message : String(error));
        });
      },
    },
    // 删一条：界面删不掉 = 唯一的修法是去磁盘找 `<uuid>.yaml` 手删，而面板上不显示 id。
    {
      method: "DELETE", path: "/api/agents/:name/knowledge/:id",
      handler: async ({ params }) => {
        const agent = await loadAgent(deps, params.name!);
        const store = new KnowledgeStore(agent.root);
        await store.read(params.id!).catch((error) => {
          if ((error as { code?: string } | null)?.code === "ENOENT") throw new ApiError(404, "没有这条知识");
          throw error;
        });
        await store.remove(params.id!);
        return { removed: true };
      },
    },
  ];
}

async function loadAgent(deps: ApiDependencies, name: string): Promise<Agent> {
  return deps.agents.load(name);
}

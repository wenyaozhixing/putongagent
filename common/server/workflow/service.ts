import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { runWorkflow, type WorkflowRunnerDeps, type WorkflowRunResult } from "./runner.js";
import { WorkflowRunRegistry, type WorkflowRunRecord } from "./runs.js";
import { suggestCommitPaths } from "./suggest.js";

/**
 * Owns the background Workflow runs of THIS server process.
 *
 * One instance is created per server (see `app.ts`) and shared by every route that can start or
 * decide a run. Sharing matters for one path in particular: `POST /api/agents` auto-starts the
 * Agent's onboarding Workflow as soon as the shell is forked, and that run has to land in the SAME
 * registry the approve route reads — otherwise a human could see the run in the UI but the platform
 * could not decide it.
 *
 * A run is always started on a Session the CALLER already owns (and already configured with its
 * Runtime/model); the service only registers it, drives it in the background, and records the
 * outcome for the poll/approve routes.
 */
export class WorkflowRunService {
  private readonly registry = new WorkflowRunRegistry();

  constructor(private readonly deps: WorkflowRunnerDeps) {}

  list(): WorkflowRunRecord[] {
    return this.registry.list();
  }

  get(sessionId: string): WorkflowRunRecord | undefined {
    return this.registry.get(sessionId);
  }

  /**
   * 平台重启后把「停在人工门的 run」认回来。
   *
   * 为什么必须有：registry 是纯内存的，而三个决策入口（UI 批准、聊天里回「批准」、QQ 渠道）
   * 全都要它。重启（本平台每次发版/自动更新都会重启）之后那些 run 就永久卡住——磁盘上的
   * `state.json`（`status: blocked`）与 `approvals/` 都还在，引擎也支持 `resume: true`，
   * 只是没有入口把它递进去，于是人只能干看着（2026-11-07 review P1）。
   *
   * 只认 `blocked`：`running` 的那些进程已经没了，会话按 stale 恢复，不该假装还在跑。
   */
  async hydrate(): Promise<number> {
    let adopted = 0;
    const roots = await this.deps.agents.listRoots().catch(() => []);
    for (const { name, root } of roots) {
      const dir = path.join(root, "sessions", "workflow-runs");
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const runDir = path.join(dir, entry.name);
        const meta = await readJsonFile<{ agent?: string; workflow?: string; repoRoot?: string; startedAt?: string }>(path.join(runDir, "run.json"));
        const state = await readJsonFile<{ workflow?: string; status?: string; currentUnit?: string | null; startedAt?: string }>(path.join(runDir, "state.json"));
        if (state?.status !== "blocked") continue;
        const unitId = state.currentUnit ?? undefined;
        if (!unitId) continue;
        const ok = this.registry.adopt({
          sessionId: entry.name,
          agent: meta?.agent ?? name,
          workflow: meta?.workflow ?? state.workflow ?? "workflow",
          blockedUnit: unitId,
          startedAt: meta?.startedAt ?? state.startedAt,
          repoRoot: meta?.repoRoot,
        });
        if (ok) adopted += 1;
      }
    }
    if (adopted) console.log(`[workflow] 接管了 ${adopted} 条重启前停在人工门的 run（可在界面回复「批准」继续）`);
    return adopted;
  }

  /** Register + launch a run on an EXISTING Session. Returns as soon as the run is registered. */
  startOnSession(input: {
    agent: string;
    workflow: string;
    sessionId: string;
    goal: string;
    successCriteria?: string[];
    /** Repository/workdir the run operates on (platform self-development). Defaults to the Agent workspace. */
    repoRoot?: string;
    /** Start at this unit instead of the workflow's first (fresh runs only). */
    from?: string;
  }): WorkflowRunRecord {
    this.registry.start({ sessionId: input.sessionId, agent: input.agent, workflow: input.workflow, repoRoot: input.repoRoot });
    void runWorkflow(this.deps, {
      agent: input.agent,
      workflow: input.workflow,
      goal: input.goal,
      sessionId: input.sessionId,
      successCriteria: input.successCriteria,
      repoRoot: input.repoRoot,
      from: input.from,
    })
      .then((result) => this.settle(input.sessionId, result))
      .catch((error) => this.fail(input.sessionId, error));
    return this.registry.get(input.sessionId)!;
  }

  /**
   * Re-run a Session that parked on a human gate, from the unit where it stopped.
   *
   * 只有真停在人工门才起：以前双击「批准」/批完又在聊天里回一句「批准」，第二次会当成一次
   * 新 resume 起跑，撞上仓库互斥锁（`lock.ts` 刻意立刻失败）→ 记录被写成
   * `done: true, error: "…正在这个仓库上跑…"`，用户看到的是一条假的失败（2026-11-07 review P2）。
   * 返回 `false` 表示这次没有起（调用方据此给一句实话，而不是假装已恢复）。
   */
  resumeOnSession(input: { agent: string; workflow: string; sessionId: string; runDir: string }): boolean {
    const run = this.registry.get(input.sessionId);
    if (!run || run.status !== "blocked") return false;
    this.registry.resume(input.sessionId);
    void runWorkflow(this.deps, {
      agent: input.agent,
      workflow: input.workflow,
      goal: "Execute this workflow.",
      sessionId: input.sessionId,
      runDir: input.runDir,
      resume: true,
    })
      .then((result) => this.settle(input.sessionId, result))
      .catch((error) => this.fail(input.sessionId, error));
    return true;
  }

  /** `blocked` means parked on a human gate — not done, waiting for a decision. */
  settle(sessionId: string, result: WorkflowRunResult): void {
    if (result.status !== "blocked") {
      this.registry.finish(sessionId, result);
      return;
    }
    const unitId = result.currentUnit ?? "unknown";
    // 先把公告写进会话，再标 `blocked`。
    //
    // 反过来（先 block、再 `void` 发公告）有一个真实竞态：`settle` 是同步返回的，调用方拿到的
    // run 已经是 blocked，而公告还在 await 里；测试与界面都可能在公告落库前就去读会话，
    // 看到「停住了但没人告诉你为什么」（2026-11-16 全量测试偶发撞到：
    // agent-create 的 human gate 用例单跑必过、跑全量时约 1/3 概率失败）。
    // 公告本身是 best-effort（失败也照旧拦住），所以这里只等它，不因它改变 gate 结论；
    // 但「等」必须有上限：公告里会去 load agent、扫写集，任何一个卡住都不能让 gate 永远不出现。
    void Promise.race([
      this.announceHumanGate(sessionId, unitId).catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        timer.unref?.();
      }),
    ]).then(() => this.registry.block(sessionId, unitId));
  }

  /**
   * Speak into the conversation when a run parks on a human gate.
   *
   * A `type: human` gate used to surface only in the UI's run list, which forced a button/dialog to
   * decide it. The conversation is where the human already is, so the platform states the wait (and
   * what a commit would stage) right there; the human answers with a normal reply, which the Session
   * message route routes back to the gate.
   */
  private async announceHumanGate(sessionId: string, unitId: string): Promise<void> {
    const run = this.registry.get(sessionId);
    const lines = [`⏸ 工作流「${run?.workflow ?? "workflow"}」停在「${unitId}」，等待你的决定。`];
    try {
      const agent = run ? await this.deps.agents.load(run.agent) : undefined;
      if (agent) {
        const { suggestedPaths } = await suggestCommitPaths(agent.root, sessionId);
        if (suggestedPaths.length) lines.push("", "批准后本次将提交：", ...suggestedPaths.map((entry) => `- ${entry}`));
      }
    } catch { /* the suggestion is best-effort; the gate still holds the run without it */ }
    lines.push("", "请在本对话框回复「批准」继续，或回复「拒绝」终止。");
    await this.deps.sessions.postNotice(sessionId, lines.join("\n")).catch(() => { /* notice is best-effort */ });
  }

  fail(sessionId: string, error: unknown): void {
    this.registry.fail(sessionId, error instanceof Error ? error.message : String(error));
  }
}

async function readJsonFile<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRepository } from "../engine/agent/repository.js";
import { ModelConnectionStore } from "../engine/model-connections/store.js";
import { createRuntimeRegistry, loadRuntimeProfile } from "../engine/runtime/index.js";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";
import { FileSessionStore, SessionService } from "../engine/session/index.js";
import { parseVerdict } from "../server/workflow/gates.js";
import { runWorkflow, createWorkflowSession, type WorkflowRunnerDeps } from "../server/workflow/runner.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A fake runtime: judge prompts answer with a verdict, ordinary step prompts echo. */
function fakeRuntime(verdict: string): RuntimeAdapter & { sends: string[] } {
  const sends: string[] = [];
  const records = new Map<string, Set<(event: AgentEvent) => void>>();
  let counter = 0;
  const runtime: RuntimeAdapter & { sends: string[] } = {
    name: "pi-sdk",
    sends,
    async createSession(context: RuntimeContext): Promise<RuntimeSession> {
      counter += 1;
      const session: RuntimeSession = { id: `fake-${counter}`, runtime: "pi-sdk", agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString() };
      records.set(session.id, new Set());
      return session;
    },
    async resumeSession(id: string, context: RuntimeContext): Promise<RuntimeSession> {
      if (!records.has(id)) records.set(id, new Set());
      return { id, runtime: "pi-sdk", agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString() };
    },
    async send(session: RuntimeSession, input: AgentInput): Promise<void> {
      sends.push(input.text);
      const listeners = records.get(session.id)!;
      // Three prompt shapes: a Gate judge (PASS/FAIL), a review-panel reviewer (approve/reject), or
      // an ordinary step. The review panel reuses this fake so a panel test needs no new harness.
      const content = input.text.includes("Gate 的独立判定器")
        ? `{"verdict":"${verdict}","reason":"judged"}`
        : input.text.includes("多 Agent 评审")
          ? `{"verdict":"${verdict === "PASS" ? "approve" : "reject"}","reason":"reviewed"}`
          : `step-output:${input.text.slice(0, 40)}`;
      setTimeout(() => listeners.forEach((listener) => listener({ type: "agent_completed", content })), 1);
    },
    subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): () => void {
      const listeners = records.get(session.id)!;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async abort(): Promise<void> { /* no-op */ },
    capabilities() { return { sessionResume: true, cancel: true }; },
  };
  return runtime;
}

/**
 * A runtime that follows the artifact convention: on an ordinary step it writes the record to the
 * path named in the prompt and answers with one terse line; on a judge prompt it answers a verdict.
 * Lets a test assert what the Gate judge actually receives.
 */
function artifactRuntime(record: string): RuntimeAdapter & { sends: string[] } {
  const runtime = fakeRuntime("PASS");
  const baseSend = runtime.send.bind(runtime);
  runtime.send = async (session, input) => {
    if (!input.text.includes("Gate 的独立判定器")) {
      const match = /整体覆盖写：(.+)/.exec(input.text);
      if (match) {
        const file = match[1]!.trim();
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, record, "utf8");
      }
    }
    return baseSend(session, input);
  };
  return runtime;
}

async function makeAgent(workflowYaml: string, workflowId = "demo"): Promise<{ agentsRoot: string; agentRoot: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-runner-"));
  roots.push(root);
  const agentsRoot = path.join(root, "agents");
  const agentRoot = path.join(agentsRoot, "demo");
  const workflowDir = path.join(agentRoot, "workflows", workflowId);
  await mkdir(workflowDir, { recursive: true });
  await mkdir(path.join(agentRoot, "skills"), { recursive: true });
  await writeFile(path.join(agentRoot, "agent.md"), "# demo\n\nA demo agent.\n", "utf8");
  await mkdir(path.join(agentRoot, ".agent"), { recursive: true });
  await writeFile(path.join(agentRoot, ".agent", "manifest.yaml"), "name: demo\ndescription: demo\n", "utf8");
  await writeFile(path.join(workflowDir, "workflow.yaml"), workflowYaml, "utf8");
  await writeFile(path.join(agentRoot, ".gitignore"), "sessions/\n", "utf8");
  const { GitRepository } = await import("../engine/storage/git.js");
  const git = new GitRepository(agentRoot);
  await git.init();
  await git.addAll();
  await git.commit("init demo agent");
  return { agentsRoot, agentRoot };
}

async function deps(agentsRoot: string, runtime: RuntimeAdapter): Promise<WorkflowRunnerDeps> {
  const runtimeRoot = path.join(agentsRoot, "..", "runtime");
  const profile = { ...loadRuntimeProfile({} as NodeJS.ProcessEnv), provider: "pi-sdk" as const };
  const runtimes = createRuntimeRegistry(profile, runtimeRoot);
  runtimes.register(runtime); // same name as the builtin slot, so the fake replaces it
  const agents = new AgentRepository(agentsRoot);
  return {
    agents,
    runtimes,
    runtimeProfile: profile,
    modelConnections: new ModelConnectionStore(runtimeRoot),
    sessions: new SessionService({ store: new FileSessionStore(agents), runtimes, modelConnections: new ModelConnectionStore(runtimeRoot), fallbackRuntime: "pi-sdk", agentRevision: (name) => agents.currentRevision(name).catch(() => undefined) }),
  };
}

const TWO_STEP = `name: demo
units:
  - id: first
    action: { type: skill, target: reproduce }
    gate: { type: result, check: goal_clear }
    next: second
  - id: second
    action: { type: skill, target: build }
    gate: { type: result, check: asset_valid }
    terminal: true
`;

const WITH_OUTPUT = `name: out-demo
units:
  - id: first
    action: { type: skill, target: build }
    outputs: [change.yaml]
    gate: { type: result, check: goal_clear }
    terminal: true
`;

/** 从 run 目录里的 state.json 取某个单元的 gate 判定文本（终态可能是 aborted，判定细节只在 history 里）。 */
async function gateDetail(runDir: string, unitId: string): Promise<string> {
  const state = JSON.parse(await readFile(path.join(runDir, "state.json"), "utf8")) as {
    history: { unitId: string; gateDetail?: string }[];
  };
  return state.history.find((record) => record.unitId === unitId)?.gateDetail ?? "";
}

describe("runWorkflow", () => {
  it("runs every step inside ONE Session of the Agent", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });

    expect(result.status).toBe("passed");
    expect(result.currentUnit).toBeNull();
    // One session owns the whole run: two user turns (one per step) + two assistant replies.
    const session = await runner.sessions.get(result.sessionId);
    expect(session.messages.filter((message) => message.role === "user")).toHaveLength(2);
    expect(session.messages.filter((message) => message.role === "assistant")).toHaveLength(2);
    expect(session.messages[0]!.text).toContain("【工作流步骤】demo · first");
    expect(session.messages[2]!.text).toContain("【工作流步骤】demo · second");
    // The step prompt stays compact: the previous step's output is already in this session's
    // history, so it must not be replayed as a JSON blob into the next step's prompt.
    expect(session.messages[2]!.text).not.toContain("当前上下文变量");
    expect(session.messages[2]!.text).not.toContain("last_action_output");
    // The Agent owns the Agent's own git workspace, so revision checks resolve against it.
    expect(path.resolve(agentRoot)).toContain("demo");
  });

  it("surfaces only the variables a step cannot read from its own history", async () => {
    const { agentsRoot } = await makeAgent(`name: vars
units:
  - id: first
    action: { type: skill, target: reproduce, set: { note: "hello", success_criteria: "单一标准" } }
    gate: { type: result, check: goal_clear }
    next: second
  - id: second
    action: { type: skill, target: build }
    gate: { type: result, check: asset_valid }
    terminal: true
`, "vars");
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));

    const result = await runWorkflow(runner, { agent: "demo", workflow: "vars", goal: "x" });
    const session = await runner.sessions.get(result.sessionId);

    // The captured variable is not in the conversation, so the step is told about it...
    expect(session.messages[2]!.text).toContain("已知变量：note=hello");
    // ...while `goal` stays a labeled header and the previous output is left to history.
    expect(session.messages[2]!.text).toContain("目标：x");
    expect(session.messages[2]!.text).not.toContain("note=\"");
    // A criteria written as a bare string is still rendered, not silently hidden.
    expect(session.messages[2]!.text).toContain("成功标准：单一标准");
    expect(session.messages[2]!.text).not.toContain("success_criteria=");
  });

  it("fails the run when a Gate is not satisfied and never marks it passed", async () => {
    const { agentsRoot } = await makeAgent(TWO_STEP);
    const runtime = fakeRuntime("FAIL");
    const runner = await deps(agentsRoot, runtime);

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });

    expect(result.status).toBe("aborted");
    expect(result.currentUnit).toBeNull();
    expect(result.lastError).toBeTruthy();
  });

  it("evaluates deterministic checks from platform state", async () => {
    const { agentsRoot } = await makeAgent(`name: asset-check
units:
  - id: only
    action: { type: skill, target: reproduce }
    gate: { type: result, check: agent_assets_changed }
    terminal: true
`, "asset-check");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);

    // The workspace is committed and clean, so "assets changed" must be FALSE even though the
    // judge would have said PASS — proving the gate comes from platform state, not the Agent.
    const result = await runWorkflow(runner, { agent: "demo", workflow: "asset-check", goal: "x" });

    expect(result.status).toBe("aborted");
    expect(result.lastError).toContain("no changes");
  });

  it("tells the step to write its structured output to a file and keep the reply short", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });
    const prompt = (await runner.sessions.get(result.sessionId)).messages[0]!.text;

    // The structured record goes to a derived file, and the chat reply stays a summary.
    expect(prompt).toContain("对话里只回 1–3 句结论");
    expect(prompt).toContain(path.join(agentRoot, "sessions", "attachments", result.sessionId, "demo-first.yaml"));
    expect(prompt).toContain("不要粘贴 YAML/JSON");
  });

  it("judges on the step's artifact file, not only on its reply", async () => {
    // A step that follows the convention writes the record and answers in one line. The judge must
    // still see the record — otherwise a deliberately terse reply would look like an empty step.
    const { agentsRoot } = await makeAgent(TWO_STEP);
    const runtime = artifactRuntime("status: clear\nobjective: ship the demo\n");
    const runner = await deps(agentsRoot, runtime);

    await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });

    const judgePrompts = runtime.sends.filter((text) => text.includes("Gate 的独立判定器"));
    expect(judgePrompts.length).toBeGreaterThan(0);
    expect(judgePrompts[0]).toContain("objective: ship the demo");
  });

  it("does not judge a retry on an artifact left over from an earlier attempt", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);
    const session = await createWorkflowSession(runner, "demo");
    const stale = path.join(agentRoot, "sessions", "attachments", session.id, "demo-first.yaml");
    await mkdir(path.dirname(stale), { recursive: true });
    await writeFile(stale, "stale: from-a-previous-attempt\n", "utf8");

    await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it", sessionId: session.id });

    const judgePrompt = runtime.sends.find((text) => text.includes("Gate 的独立判定器"))!;
    expect(judgePrompt).toContain("未落盘");
    expect(judgePrompt).not.toContain("from-a-previous-attempt");
  });

  // 平台自己推的那个产出文件是给平台读的记录（评审、下一步、下载都从它解析）。写坏了却只查
  // 「有非空白字节」，于是一份读不回来的记录照样一路绿灯——这里要它当场失败并给出行列。
  it("平台自推的产物不是合法 YAML 时这一步不算完成", async () => {
    const { agentsRoot } = await makeAgent(TWO_STEP);
    const runtime = artifactRuntime("plan: 先跑: npm test\n");
    const runner = await deps(agentsRoot, runtime);

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });

    // 失败的 run 会就地回退，终态是 aborted；要看的证据是这一步自己的 gate 判定。
    expect(["failed", "aborted"]).toContain(result.status);
    const detail = await gateDetail(result.runDir, "first");
    expect(detail).toContain("不是合法 YAML");
    expect(detail).toMatch(/第 \d+ 行/);
  });

  it("声明的产出不是合法 YAML 时也不算交（checkOutputs 同一把尺）", async () => {
    const { agentsRoot } = await makeAgent(WITH_OUTPUT, "out-demo");
    const runtime = artifactRuntime("status: clear\n");
    const runner = await deps(agentsRoot, runtime);
    // 模型写了合法的 canonical 记录，但交出的 change.yaml 读不回来（路径就按提示里给的那行写）
    const baseSend = runtime.send.bind(runtime);
    runtime.send = async (target, input) => {
      await baseSend(target, input);
      if (input.text.includes("Gate 的独立判定器")) return;
      const declared = /- (.+change\.yaml)\s*$/m.exec(input.text)?.[1]?.trim();
      expect(declared).toBeTruthy();
      await mkdir(path.dirname(declared!), { recursive: true });
      await writeFile(declared!, "change: 改了: 三处\n", "utf8");
    };

    const result = await runWorkflow(runner, { agent: "demo", workflow: "out-demo", goal: "x" });

    expect(["failed", "aborted"]).toContain(result.status);
    const detail = await gateDetail(result.runDir, "first");
    expect(detail).toContain("不是合法 YAML");
    expect(detail).toContain("change.yaml");
  });
});

const HUMAN_GATE = `name: human-demo
units:
  - id: work
    action: { type: skill, target: reproduce }
    gate: { type: result, check: goal_clear }
    next: approve
  - id: approve
    action: {}
    gate: { type: human, check: human_approval }
    next: done
`;

describe("runWorkflow Session settings", () => {
  it("applies an explicit Runtime and model to the Session this run starts", async () => {
    const { agentsRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));

    const result = await runWorkflow(runner, {
      agent: "demo",
      workflow: "demo",
      goal: "ship it",
      sessionConfig: { runtime: "pi-sdk", model: "connection:fake:deepseek%2Fv4" },
    });

    const session = await runner.sessions.get(result.sessionId);
    expect(result.status).toBe("passed");
    expect(session.runtime).toBe("pi-sdk");
    expect(session.model).toBe("connection:fake:deepseek%2Fv4");
  });

  it("honours an explicit model even when the Agent's own Runtime is unusable", async () => {
    // The model used to sit inside the same guard as the Runtime, so an explicit one was silently
    // discarded whenever the Agent named no runtime.yaml — while an explicit permission in the very
    // same call still applied, leaving the two fields disagreeing about what had been requested.
    const { agentsRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));

    const result = await runWorkflow(runner, {
      agent: "demo",
      workflow: "demo",
      goal: "ship it",
      sessionConfig: { model: "connection:fake:chosen" },
    });

    const session = await runner.sessions.get(result.sessionId);
    expect(session.model).toBe("connection:fake:chosen");
    expect(session.runtime).toBe("pi-sdk");
  });

  it("keeps an explicit model regardless of which Runtime serves the Session", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));
    await writeFile(path.join(agentRoot, ".agent", "runtime.yaml"), "provider: pi-sdk\nmodel: connection:one:m1\n", "utf8");

    const result = await runWorkflow(runner, {
      agent: "demo",
      workflow: "demo",
      goal: "ship it",
      sessionConfig: { runtime: "pi-sdk", model: "connection:two:m2" },
    });

    expect((await runner.sessions.get(result.sessionId)).model).toBe("connection:two:m2");
  });

  it("does not carry the Agent's own model across a Runtime switch", async () => {
    // runtime.yaml's model was chosen for runtime.yaml's provider. Handing it to a different Runtime
    // asks that Runtime for a model it may not serve, and the run still reports itself as started.
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));
    await writeFile(path.join(agentRoot, ".agent", "runtime.yaml"), "provider: opencode\nmodel: opencode%2Fsome-model\n", "utf8");

    const result = await runWorkflow(runner, {
      agent: "demo",
      workflow: "demo",
      goal: "ship it",
      sessionConfig: { runtime: "pi-sdk" },
    });

    const session = await runner.sessions.get(result.sessionId);
    expect(session.runtime).toBe("pi-sdk");
    expect(session.model).not.toBe("opencode%2Fsome-model");
  });

  it("narrows the new Session's permissions but never widens them past the Agent's own", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));

    // Pin the Agent's own access below the platform default, so a request for more has to be clamped.
    // The request arrives over the same unauthenticated loopback API the Agent can reach from its own
    // shell, so honouring a raise would be a way for an Agent to grant itself more access than the
    // Session it is running in.
    await writeFile(path.join(agentRoot, ".agent", "runtime.yaml"), "provider: pi-sdk\npermissions:\n  preset: workspace-write\n  approval: never\n", "utf8");

    const widened = await runWorkflow(runner, {
      agent: "demo", workflow: "demo", goal: "ship it", sessionConfig: { permissions: "danger-full-access" },
    });
    expect((await runner.sessions.get(widened.sessionId)).permissions).toEqual({ preset: "workspace-write", approval: "never" });

    const narrowed = await runWorkflow(runner, {
      agent: "demo", workflow: "demo", goal: "ship it", sessionConfig: { permissions: "read-only" },
    });
    expect((await runner.sessions.get(narrowed.sessionId)).permissions).toEqual({ preset: "read-only", approval: "never" });
  });

  it("lets a caller narrow an Agent that already has full access, without touching approval", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));
    await writeFile(path.join(agentRoot, ".agent", "runtime.yaml"), "provider: pi-sdk\npermissions:\n  preset: danger-full-access\n  approval: ask\n", "utf8");

    const result = await runWorkflow(runner, {
      agent: "demo", workflow: "demo", goal: "ship it", sessionConfig: { permissions: "read-only" },
    });

    // Read-only as asked, but approval stays the platform's — a caller cannot switch a human gate off.
    expect((await runner.sessions.get(result.sessionId)).permissions).toEqual({ preset: "read-only", approval: "ask" });
  });

  it("rejects an unregistered Runtime as a bad request, not a server error", async () => {
    const { agentsRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));

    await expect(runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it", sessionConfig: { runtime: "ghost" } }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("Runtime not available: ghost") });
  });

  it("follows the Agent's runtime.yaml, and an edit changes the very next run", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(TWO_STEP);
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));
    const runtimeFile = path.join(agentRoot, ".agent", "runtime.yaml");

    await writeFile(runtimeFile, "provider: pi-sdk\nmodel: connection:one:m1\npermissions:\n  preset: workspace-write\n  approval: never\n", "utf8");
    const first = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });
    const firstSession = await runner.sessions.get(first.sessionId);
    expect(firstSession.model).toBe("connection:one:m1");
    expect(firstSession.permissions).toEqual({ preset: "workspace-write", approval: "never" });

    // Rewriting runtime.yaml is picked up by the next run with no restart and no caching.
    await writeFile(runtimeFile, "provider: pi-sdk\nmodel: connection:two:m2\n", "utf8");
    const second = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });
    const secondSession = await runner.sessions.get(second.sessionId);
    expect(secondSession.model).toBe("connection:two:m2");
    // No permissions in runtime.yaml means the Session keeps the platform preset.
    expect(secondSession.permissions).toEqual({ preset: "danger-full-access", approval: "never" });
  });
});

describe("human approval gate", () => {
  it("blocks with no decision, then continues once approved — without re-running the step", async () => {
    const { agentsRoot } = await makeAgent(HUMAN_GATE, "human-demo");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);

    const blocked = await runWorkflow(runner, { agent: "demo", workflow: "human-demo", goal: "x" });
    expect(blocked.status).toBe("blocked");
    expect(blocked.currentUnit).toBe("approve");

    const { writeApproval } = await import("../server/workflow/approvals.js");
    await writeApproval(blocked.runDir, "approve", { decision: "approve", at: new Date().toISOString(), subject: "human", paths: [] });

    const resumed = await runWorkflow(runner, { agent: "demo", workflow: "human-demo", goal: "x", sessionId: blocked.sessionId, runDir: blocked.runDir, resume: true });
    expect(resumed.status).toBe("passed");
    // The approve unit has an empty action, so resuming adds no turn: still one step's worth.
    const session = await runner.sessions.get(resumed.sessionId);
    expect(session.messages.filter((message) => message.role === "user")).toHaveLength(1);
  });

  it("aborts the run when a human rejects", async () => {
    const { agentsRoot } = await makeAgent(HUMAN_GATE, "human-demo");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);

    const blocked = await runWorkflow(runner, { agent: "demo", workflow: "human-demo", goal: "x" });
    const { writeApproval } = await import("../server/workflow/approvals.js");
    await writeApproval(blocked.runDir, "approve", { decision: "reject", at: new Date().toISOString(), reason: "not yet" });

    const resumed = await runWorkflow(runner, { agent: "demo", workflow: "human-demo", goal: "x", sessionId: blocked.sessionId, runDir: blocked.runDir, resume: true });
    expect(resumed.status).toBe("aborted");
  });
});

describe("multi-agent review gate", () => {
  const REVIEW = `name: review-demo
units:
  - id: review
    action: {}
    gate: { type: review, min_approvals: 2, reviewers: ["正确性", "回归", "证据"] }
    terminal: true
`;
  // 先真正改出一个文件，再让评审团评审它——写集只能来自「评审员看过的那份 diff」。
  const REVIEW_WITH_STEP = `name: review-demo
units:
  - id: work
    action: { command: "mkdir -p common && printf 'x' > common/new-thing.ts" }
    next: review
  - id: review
    action: {}
    gate: { type: review, min_approvals: 2, reviewers: ["正确性", "回归", "证据"] }
    terminal: true
`;

  it("passes at quorum and signs only what the reviewers saw", async () => {
    const { agentsRoot } = await makeAgent(REVIEW_WITH_STEP, "review-demo");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);

    const result = await runWorkflow(runner, { agent: "demo", workflow: "review-demo", goal: "x" });
    expect(result.status).toBe("passed");

    // 评审团通过后签的就是它看过的那份 diff（2026-10-31 用户决定：要能自动化跑通）。
    // 但只有声明了 `writeset: panel` 的流程才把这份签名当提交范围——这份流程没声明，所以是空的。
    const { approvedPaths } = await import("../server/workflow/approvals.js");
    expect(await approvedPaths(result.runDir)).toEqual([]);
    expect(await approvedPaths(result.runDir, { writeset: "panel" })).toEqual(["common/new-thing.ts"]);

    const record = JSON.parse(await readFile(path.join(result.runDir, "reviews", "review.json"), "utf8")) as { approved: boolean; approvals: number; required: number; agents: string[] };
    expect(record).toMatchObject({ approved: true, approvals: 3, required: 2 });
    expect(record.agents).toEqual(["demo"]);
  });

  it("never signs the files that were already dirty when the run started", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(REVIEW, "review-demo");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);
    // 开跑前就脏的路径是别人的半成品，进了写集就会被人误提交。
    await writeFile(path.join(agentRoot, "someone-elses.md"), "wip\n", "utf8");

    const result = await runWorkflow(runner, { agent: "demo", workflow: "review-demo", goal: "x" });
    expect(result.status).toBe("passed");
    const { approvedPaths } = await import("../server/workflow/approvals.js");
    expect(await approvedPaths(result.runDir)).toEqual([]);
  });

  it("fails and records nothing to commit when the panel does not reach quorum", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(REVIEW, "review-demo");
    const runtime = fakeRuntime("FAIL");
    const runner = await deps(agentsRoot, runtime);
    await writeFile(path.join(agentRoot, "change.md"), "change\n", "utf8");

    const result = await runWorkflow(runner, { agent: "demo", workflow: "review-demo", goal: "x" });
    // A rejected review aborts the run (the default on_fail), never "passed by accident".
    expect(result.status).toBe("aborted");
    expect(result.lastError).toContain("评审未通过");
    const { approvedPaths } = await import("../server/workflow/approvals.js");
    expect(await approvedPaths(result.runDir)).toEqual([]);
    const record = JSON.parse(await readFile(path.join(result.runDir, "reviews", "review.json"), "utf8")) as { approved: boolean; approvals: number };
    expect(record).toMatchObject({ approved: false, approvals: 0 });
  });
});

describe("git_commit platform action", () => {
  const COMMIT = `name: commit-demo
units:
  - id: commit
    action: { type: platform, target: git_commit, input: { message: "approved change" } }
    gate: { type: result, check: revision_created }
    terminal: true
`;

  it("stages only the approved paths and leaves a revision", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(COMMIT, "commit-demo");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);

    await writeFile(path.join(agentRoot, "skills", "keep.md"), "keep\n", "utf8");
    await writeFile(path.join(agentRoot, "skills", "drop.md"), "drop\n", "utf8");

    const runDir = path.join(agentRoot, "sessions", "workflow-runs", "commit-run");
    const { writeApproval } = await import("../server/workflow/approvals.js");
    await writeApproval(runDir, "commit", { decision: "approve", at: new Date().toISOString(), paths: ["skills/keep.md"] });

    const result = await runWorkflow(runner, { agent: "demo", workflow: "commit-demo", goal: "x", runDir });
    expect(result.status).toBe("passed");

    // keep.md is committed, drop.md is still pending — the run could not widen its own write set.
    const { GitRepository } = await import("../engine/storage/git.js");
    const status = await new GitRepository(agentRoot).status();
    expect(status.output).not.toContain("keep.md");
    expect(status.output).toContain("drop.md");
  });

  it("refuses to commit when no paths were approved", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(COMMIT, "commit-demo");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);
    await writeFile(path.join(agentRoot, "skills", "x.md"), "x\n", "utf8");

    const result = await runWorkflow(runner, { agent: "demo", workflow: "commit-demo", goal: "x" });

    expect(result.status).toBe("aborted");
    expect(result.lastError).toContain("no approved paths");
  });

  // 平台自开发 run：提交的是平台源码（`common/**`），不是 Agent 资产。按资产白名单走会把每一次
  // 平台改造都拒收——2026-10-31 那次 P0 加固后就真撞上了：批准 400、git_commit 整单拒收。
  it("commits platform source when the run's repoRoot is not the agent workspace", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(COMMIT, "commit-demo");
    const runtime = fakeRuntime("PASS");
    const runner = await deps(agentsRoot, runtime);
    const { GitRepository } = await import("../engine/storage/git.js");

    const repoRoot = path.join(agentsRoot, "..", "platform");
    await mkdir(path.join(repoRoot, "common"), { recursive: true });
    await writeFile(path.join(repoRoot, "common", "README.md"), "platform\n", "utf8");
    // 平台仓库不是 Agent 工作区，不能用 GitRepository.addAll（那按资产白名单过滤）：直接 git init。
    const { execFile: exec } = await import("node:child_process");
    const { promisify: promote } = await import("node:util");
    const sh = promote(exec);
    await sh("git", ["init", "-q"], { cwd: repoRoot });
    await sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: repoRoot });
    await sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init platform"], { cwd: repoRoot });
    const platform = new GitRepository(repoRoot);
    await writeFile(path.join(repoRoot, "common", "runner.ts"), "export const x = 1;\n", "utf8");

    const runDir = path.join(agentRoot, "sessions", "workflow-runs", "commit-src");
    const { writeApproval } = await import("../server/workflow/approvals.js");
    await writeApproval(runDir, "commit", { decision: "approve", at: new Date().toISOString(), subject: "human", paths: ["common/runner.ts"] });

    const result = await runWorkflow(runner, { agent: "demo", workflow: "commit-demo", goal: "x", runDir, repoRoot });

    expect(result.status).toBe("passed");
    expect((await platform.status()).output.trim()).toBe("");
  });
});

describe("parseVerdict", () => {
  it("reads a JSON verdict", () => {
    expect(parseVerdict('{"verdict":"PASS","reason":"ok"}')).toEqual({ verdict: "PASS", detail: "ok" });
  });
  it("accepts a bare PASS/FAIL token", () => {
    expect(parseVerdict("FAIL").verdict).toBe("FAIL");
  });
  it("maps a branch token and rejects one outside the branch set", () => {
    expect(parseVerdict('{"verdict":"repair"}', ["repair", "re_plan"]).verdict).toBe("repair");
    expect(parseVerdict('{"verdict":"nope"}', ["repair", "re_plan"]).verdict).toBe("FAIL");
  });

  // spec 3 的节点常常只写 `branch: { pass: next }`。此时判定器回一个 fail 是完全正常的否定结论，
  // 但以前它落到「不是合法分支」分支，reason 被丢掉，日志只剩一句像崩溃的 `judge returned 'fail', not one of: pass`。
  it("keeps the reason when the judge answers a plain fail on a pass-only node", () => {
    expect(parseVerdict('{"verdict":"fail","reason":"方案没写回退"}', ["pass"])).toEqual({
      verdict: "FAIL",
      detail: "方案没写回退",
    });
    expect(parseVerdict('{"verdict":"REJECT","reason":"越界"}', ["pass"]).detail).toBe("越界");
  });

  it("still names an unknown token so a misconfigured judge is not mistaken for a verdict", () => {
    expect(parseVerdict('{"verdict":"abort"}', ["pass"]).detail).toContain("abort");
  });
});

describe("失败即回退", () => {
  /** 一个会在每一步「动手改仓库」的 runtime：用来验证失败后这一轮的改动真的被撤掉。 */
  function editingRuntime(agentRoot: string, verdict: string): RuntimeAdapter & { sends: string[] } {
    const runtime = fakeRuntime(verdict);
    const baseSend = runtime.send.bind(runtime);
    runtime.send = async (session, input) => {
      const isJudge = input.text.includes("Gate 的独立判定器") || input.text.includes("多 Agent 评审");
      if (!isJudge) await writeFile(path.join(agentRoot, "wip.txt"), "this run's work\n", "utf8");
      return baseSend(session, input);
    };
    return runtime;
  }

  it("撤掉失败那一轮改出来的东西，把新文件放进隔离目录而不是留在工作区", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(`name: failing
units:
  - id: first
    action: { type: skill, target: reproduce }
    gate: { type: result, check: agent_assets_changed }
    next: second
  - id: second
    action: { type: skill, target: build }
    gate: { type: result, check: goal_clear }
    terminal: true
`);
    const runner = await deps(agentsRoot, editingRuntime(agentRoot, "FAIL"));

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "x" });

    expect(result.status).toBe("aborted");
    expect(result.lastError).toContain("回退");
    // 工作区不再带着这一轮的半成品；改动没有消失，只是搬进了隔离目录。
    expect(await readFile(path.join(agentRoot, "wip.txt"), "utf8").catch(() => "")).toBe("");
    const rollbackRoot = path.join(agentRoot, "sessions", "workflow-runs", result.sessionId, "rollback");
    const stamps = await readdir(rollbackRoot);
    expect(stamps.length).toBe(1);
    expect(await readFile(path.join(rollbackRoot, stamps[0]!, "files", "wip.txt"), "utf8")).toBe("this run's work\n");
  });

  it("等人批准（blocked）的那一轮不回退：那些改动正是要给人看的", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(`name: waiting
units:
  - id: first
    action: { type: skill, target: reproduce }
    gate: { type: result, check: agent_assets_changed }
    next: approve
  - id: approve
    action: {}
    gate: { type: human, check: human_approval }
    terminal: true
`);
    const runner = await deps(agentsRoot, editingRuntime(agentRoot, "PASS"));

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "x" });

    expect(result.status).toBe("blocked");
    expect(await readFile(path.join(agentRoot, "wip.txt"), "utf8")).toBe("this run's work\n");
  });
});

/**
 * spec 3 流程里的显式回退（`run: platform rollback`）。
 *
 * 旧方言靠 `action.set.rolled_back: true` 告诉平台「我回退了」，spec 3 把 `set` 删了——没有等价写法。
 * 于是这个信号必须由平台自己产生：回退动作成功 → 引擎记下 run 级 rolledBack → 终态只能是 aborted。
 * 这条用例钉住的正是这件事：改动撤干净了，但这一轮没有交付。
 */
describe("spec 3 流程内回退", () => {
  const FLOW = `spec: 3
name: rolled-back
units:
  - id: touch
    run: 'echo hello > wip.txt'
  - id: giveup
    run: platform rollback
  - id: report
    run: 'echo done'
    terminal: true
`;

  it("回退成功后终态是 aborted，并写明已回退未提交", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(FLOW, "rolled-back");
    const runner = await deps(agentsRoot, fakeRuntime("PASS"));

    const result = await runWorkflow(runner, { agent: "demo", workflow: "rolled-back", goal: "x" });

    // 1) 修好的行为：回退过就不可能是 passed（修复前这里实测就是 passed）。
    expect(result.status).toBe("aborted");
    expect(result.lastError).toContain("回退");
    expect(result.lastError).toContain("未提交");
    // 2) 回退是真的发生了，不是只改了个状态字段。
    const rollback = JSON.parse(await readFile(path.join(result.runDir, "rollback.json"), "utf8")) as { ok: boolean; auto: boolean; quarantined: string[] };
    expect(rollback.ok).toBe(true);
    expect(rollback.quarantined).toContain("wip.txt");
    expect(await readFile(path.join(agentRoot, "wip.txt"), "utf8").catch(() => "")).toBe("");
    // 3) 已经回退过，run 级兜底不再回退第二遍（否则 rollback.json 会被覆盖成 auto: true）。
    expect(rollback.auto).toBe(false);
    const stamps = await readdir(path.join(agentRoot, "sessions", "workflow-runs", result.sessionId, "rollback"));
    expect(stamps.length).toBe(1);
  });
});

import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRepository } from "../engine/agent/repository.js";
import { ModelConnectionStore } from "../engine/model-connections/store.js";
import { createRuntimeRegistry, loadRuntimeProfile } from "../engine/runtime/index.js";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";
import { FileSessionStore, SessionService } from "../engine/session/index.js";
import { GitRepository } from "../engine/storage/git.js";
import { createApiServer } from "../server/app.js";

const roots: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const apiFetch: typeof fetch = (input, init) => fetch(input, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });

/** A fake runtime: judge prompts answer PASS, workflow steps echo. Mirrors workflow-runner.test.ts. */
function fakeRuntime(): RuntimeAdapter {
  const records = new Map<string, Set<(event: AgentEvent) => void>>();
  let counter = 0;
  return {
    name: "pi-sdk",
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
      const listeners = records.get(session.id)!;
      const content = input.text.includes("Gate 的独立判定器") ? '{"verdict":"PASS","reason":"judged"}' : `step-output:${input.text.slice(0, 40)}`;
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
}

/**
 * A meta-agent foundation that satisfies `forkFromRoot`: git-clean + self-improve present. The
 * `create-agent` Skill is what onboarding hands the goal to; a foundation without it is still valid
 * to fork, which is the generic-message fallback under test. The Workflow exists only so the
 * human-gate tests can start one explicitly — onboarding no longer auto-starts any.
 */
async function makeFoundation(agentsRoot: string, { createSkill = true }: { createSkill?: boolean } = {}): Promise<void> {
  const meta = path.join(agentsRoot, "meta-agent");
  await mkdir(path.join(meta, "skills", "self-improve"), { recursive: true });
  await mkdir(path.join(meta, ".agent"), { recursive: true });
  await writeFile(path.join(meta, ".agent", "manifest.yaml"), "name: meta-agent\ndescription: foundation\n", "utf8");
  await writeFile(path.join(meta, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");
  await writeFile(path.join(meta, "agent.md"), "# 元智能体\n\n## Identity\n\n你是一个通用的元智能体，负责根据用户目标使用、创建、修复和进化智能体能力。\n", "utf8");
  if (createSkill) {
    await mkdir(path.join(meta, "skills", "create-agent"), { recursive: true });
    await writeFile(path.join(meta, "skills", "create-agent", "SKILL.md"), "---\nname: create-agent\n---\n# create-agent\n", "utf8");
  }
  // 新建的 Agent 是引用型：它的 workflow 从共享池解析，所以同一份定义要同时落在两边
  // （meta 供 fork 全量复制、pool 供引用解析）。只放 meta 会让「显式起 workflow」的用例找不到它。
  const evolveWorkflow = `id: evolve-agent
name: evolve-agent
units:
  - id: understand
    action: { type: skill, target: understand_goal }
    gate: { type: result, check: goal_clear }
    next: approve
  - id: approve
    action: {}
    gate: { type: human, check: human_approval }
    next: done
`;
  const workflowDir = path.join(meta, "workflows", "evolve-agent");
  await mkdir(workflowDir, { recursive: true });
  await writeFile(path.join(workflowDir, "workflow.yaml"), evolveWorkflow, "utf8");
  await writeFile(path.join(meta, ".gitignore"), "sessions/\n", "utf8");
  const git = new GitRepository(meta);
  await git.init();
  await git.addAll();
  await git.commit("foundation");

  // 新建的 Agent 只引用共享池（安装时由发行包拷到数据根）：这里造同等内容的一份。
  const pool = path.join(path.dirname(agentsRoot), "shared-pool");
  await mkdir(path.join(pool, "skills", "self-improve"), { recursive: true });
  await writeFile(path.join(pool, "shared-pool.yaml"), "version: 1\n", "utf8");
  await writeFile(path.join(pool, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");
  if (createSkill) {
    await mkdir(path.join(pool, "skills", "create-agent"), { recursive: true });
    await writeFile(path.join(pool, "skills", "create-agent", "SKILL.md"), "---\nname: create-agent\n---\n# create-agent\n", "utf8");
  }
  await mkdir(path.join(pool, "workflows", "evolve-agent"), { recursive: true });
  await writeFile(path.join(pool, "workflows", "evolve-agent", "workflow.yaml"), evolveWorkflow, "utf8");
}

async function startApi(options: { createSkill?: boolean; noGit?: boolean; breakSessions?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-create-"));
  roots.push(root);
  const agentsRoot = path.join(root, "agents");
  await mkdir(agentsRoot, { recursive: true });
  await makeFoundation(agentsRoot, options);

  const runtimeRoot = path.join(root, "runtime");
  const profile = { ...loadRuntimeProfile({} as NodeJS.ProcessEnv), provider: "pi-sdk" as const, model: "test-model" };
  const runtimes = createRuntimeRegistry(profile, runtimeRoot);
  runtimes.register(fakeRuntime());
  const agents = new AgentRepository(agentsRoot, undefined, options.noGit ? async () => false : undefined);
  const modelConnections = new ModelConnectionStore(runtimeRoot);
  const realSessions = new SessionService({
    store: new FileSessionStore(agents),
    runtimes,
    modelConnections,
    fallbackRuntime: "pi-sdk",
    agentRevision: (name) => agents.currentRevision(name).catch(() => undefined),
  });
  // 开局（建会话 / 发第一句）挂了的场景：只要创建本身成功，接口就必须回 201 + 这个 Agent。
  const sessions = options.breakSessions
    ? ({ create: async () => { throw new Error("会话服务挂了"); }, startSend: async () => undefined }) as unknown as SessionService
    : realSessions;
  const server = createApiServer({
    agents, runtimes, runtimeProfile: profile, sessions, modelConnections,
    scheduler: { start: vi.fn(), stop: vi.fn(), reconcile: vi.fn(), isRegistered: vi.fn(), runNow: vi.fn() } as never,
    scheduleStore: { list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() } as never,
    scheduleState: { all: vi.fn(), get: vi.fn(), set: vi.fn(), prune: vi.fn() } as never,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return { base: `http://127.0.0.1:${address.port}`, agentsRoot };
}

interface SessionBody { data: { sessionId: string; messages: { role: string; text: string }[] } }

async function createAgent(base: string, name: string, goal = "x", approvedPlan?: string): Promise<string> {
  const created = await (await apiFetch(`${base}/api/agents`, {
    method: "POST",
    body: JSON.stringify({ name, goal, runtime: { provider: "pi-sdk", model: "test-model" }, ...(approvedPlan ? { approvedPlan } : {}) }),
  })).json() as { data: { sessionId: string } };
  return created.data.sessionId;
}

const sessionMessages = async (base: string, sessionId: string): Promise<{ role: string; text: string }[]> =>
  ((await (await apiFetch(`${base}/api/sessions/${sessionId}`)).json()) as SessionBody).data.messages;

async function pollRun(base: string, agent: string, until: (run: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> | undefined;
  for (let i = 0; i < 100; i += 1) {
    const body = await (await apiFetch(`${base}/api/workflows/runs?agent=${encodeURIComponent(agent)}`)).json() as { data: Record<string, unknown>[] };
    const run = body.data[0];
    if (run && until(run)) return run;
    last = run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`run never reached the expected state; last=${JSON.stringify(last)}`);
}

/** `startSend` drives onboarding's turn in the background; let it settle before teardown removes the store. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200));

describe("POST /api/agents displayName", () => {
  it("writes the display name given at creation, and rejects a bad or taken one", async () => {
    const { base, agentsRoot } = await startApi();

    const created = await apiFetch(`${base}/api/agents`, {
      method: "POST",
      body: JSON.stringify({ name: "jianying-agent", description: "剪映", displayName: "剪映剪辑师", runtime: { provider: "pi-sdk", model: "test-model" } }),
    });
    expect(created.status).toBe(201);
    const agent = ((await created.json()) as { data: { name: string; displayName: string | null } }).data;
    expect(agent.name).toBe("jianying-agent");
    expect(agent.displayName).toBe("剪映剪辑师");
    // 落盘验证：卡片读的就是 manifest 里这一行，不是接口的内存值。
    expect(await readFile(path.join(agentsRoot, "jianying-agent", ".agent", "manifest.yaml"), "utf8")).toContain("display_name: 剪映剪辑师");

    // 不给 displayName 仍是历史行为：显示名 = 身份名。
    const plain = await apiFetch(`${base}/api/agents`, { method: "POST", body: JSON.stringify({ name: "plain-agent", runtime: { provider: "pi-sdk", model: "test-model" } }) });
    expect(((await plain.json()) as { data: { displayName: string | null } }).data.displayName).toBe("plain-agent");

    // 撞名 409、类型不对 400——都在建工作区之前就问清楚。
    const conflict = await apiFetch(`${base}/api/agents`, { method: "POST", body: JSON.stringify({ name: "another-agent", displayName: "剪映剪辑师", runtime: { provider: "pi-sdk", model: "test-model" } }) });
    expect(conflict.status).toBe(409);
    const badType = await apiFetch(`${base}/api/agents`, { method: "POST", body: JSON.stringify({ name: "third-agent", displayName: 42 }) });
    expect(badType.status).toBe(400);
    expect(await readdir(agentsRoot)).not.toContain("third-agent");
  });
});

describe("POST /api/agents onboarding", () => {
  it("hands the goal to the create-agent Skill in a plain conversation, and starts no Workflow", async () => {
    const { base } = await startApi();
    const sessionId = await createAgent(base, "设计工具agent", "能干设计工具链的活");
    expect(sessionId).toBeTruthy();

    // Onboarding is the Skill path now: a Workflow would open with understand/diagnose and bury the
    // short plan the user asked for, so none must be started here.
    const runs = await (await apiFetch(`${base}/api/workflows/runs?agent=${encodeURIComponent("设计工具agent")}`)).json() as { data: unknown[] };
    expect(runs.data).toEqual([]);

    const messages = await sessionMessages(base, sessionId);
    const user = messages.find((message) => message.role === "user");
    expect(user?.text).toContain("create-agent");
    expect(user?.text).toContain("创建计划");
    // 第一句必须是身份事实（2026-10-28 两个工作区的事故）：新 Agent 从模板继承的 agent.md 是元智能体
    // 人设，光靠它推断自己是谁会把「改名」做成「再 fork 一个」。任务之前先给事实。
    expect(user?.text).toContain("你是「设计工具agent」");
    expect(user?.text).toContain("目录名是身份");
    expect(user!.text.indexOf("你是「")).toBeLessThan(user!.text.indexOf("能干设计工具链的活"));
    await settle();
  });

  it("executes the plan the user already approved instead of asking for a second one", async () => {
    const { base } = await startApi();
    const plan = "1. 身份：做设计工具链\n2. 能力：需要 skill-ops\n3. 边界：不做实现";
    const sessionId = await createAgent(base, "带计划agent", "设计工具链", plan);
    const user = (await sessionMessages(base, sessionId)).find((message) => message.role === "user");
    // 计划在建之前就谈完了：第一句话是「执行」，不是「再给一份计划」。
    expect(user?.text).toContain("已经与用户逐条确认");
    expect(user?.text).toContain("2. 能力：需要 skill-ops");
    // 身份要落地：不能只说要改资产，得点名 `agent.md` 的身份段与「不需要再问一遍」。
    expect(user?.text).toContain("## Identity");
    expect(user?.text).toContain("不用再问一遍");
    expect(user?.text).not.toContain("先根据需求快速给出简洁的「创建计划」");
    await settle();
  });

  it("falls back to a generic plan request when the foundation has no create-agent Skill", async () => {
    const { base } = await startApi({ createSkill: false });
    const sessionId = await createAgent(base, "无技能agent");
    const user = (await sessionMessages(base, sessionId)).find((message) => message.role === "user");
    // No Skill to name, but the ask (plan first, discuss, then act) still stands — creating must not break.
    expect(user?.text).not.toContain("create-agent");
    expect(user?.text).toContain("计划");
    await settle();
  });

  it("still rewrites the child's Identity when forking a CJK-titled foundation", async () => {
    const { base, agentsRoot } = await startApi();
    await createAgent(base, "中文探针");
    const content = await (await import("node:fs/promises")).readFile(path.join(agentsRoot, "中文探针", "agent.md"), "utf8");
    expect(content).toContain("# 中文探针");
    // 自己的名字不留在元智能体的位置上：H1 与身份段都不该再声称自己是创建者。
    expect(content.split(/\n(?=## )/)[1] ?? "").not.toContain("你是一个名为「元智能体」");
    await settle();
  });

  /**
   * 新建 Agent 的 `agent.md` 不能是「换个名字的元智能体人设」。
   *
   * 2026-11-14 实测：`avatar-designer` 建成后按计划把四个技能与管线都搭完了，`agent.md` 却一字未改
   * （`git log -- agent.md` 只有建仓那一条），身份段仍写着「本职是创建和运维其他 Agent」——它没改，
   * 因为硬规则第 3 条说改 `agent.md` 要人类批准，而它没有那份授权。所以新建时平台就得把那段换成
   * 占位，并在同一个文件里写明「换成计划里的身份不需要额外批准」。
   */
  it("新生 Agent 的身份段是占位，且写明换成计划里的身份不需额外批准", async () => {
    const { base, agentsRoot } = await startApi();
    await createAgent(base, "新兵agent");
    const content = await (await import("node:fs/promises")).readFile(path.join(agentsRoot, "新兵agent", "agent.md"), "utf8");
    const identity = content.split(/\n(?=## )/)[1] ?? "";
    expect(identity).toContain("「新兵agent」");
    expect(identity).toContain("占位");
    // 元智能体的本职不能留在新 Agent 的身份段里。
    expect(identity).not.toContain("创建和运维其他 Agent");
    expect(identity).toContain("不需要额外批准");
    // 通用段照常继承（占位只换 Identity 正文）。
    expect(content.startsWith("# 新兵agent\n")).toBe(true);
    await settle();
  });
});

/**
 * 没有 git 的机器（实测一台全新 Windows 就没装 Git for Windows）：创建/继承/导入导出全是 git 命令，
 * 原来直接冒成 500 `spawn git ENOENT`。要求：**说人话的 409**，并指名缺什么、怎么装。
 */
describe("没有 git 的机器：拒绝创建，但把话说清楚", () => {
  it("POST /api/agents 返回 409，并写明缺的是 git、装完重启即恢复", async () => {
    const { base } = await startApi({ noGit: true });
    const res = await apiFetch(`${base}/api/agents`, {
      method: "POST",
      body: JSON.stringify({ name: "装不了agent", goal: "x", runtime: { provider: "pi-sdk", model: "test-model" } }),
    });
    expect(res.status).toBe(409);
    const body = await res.json() as { data: { error: string } };
    expect(body.data.error).toContain("无法创建智能体");
    expect(body.data.error).toMatch(/装好 git 后重启本程序|装好 Git for Windows 后重启本程序/);
    // 原始报错不能再漏给用户/智能体：那是给 git 用户看的，两边都读不懂。
    expect(body.data.error).not.toMatch(/ENOENT|spawn git/);
  });

  it("开局会话建不起来也照样算创建成功：201 + 那个 Agent，而不是一句「创建智能体失败」", async () => {
    const { base, agentsRoot } = await startApi({ breakSessions: true });
    const res = await apiFetch(`${base}/api/agents`, {
      method: "POST",
      body: JSON.stringify({ name: "开局坏了的agent", goal: "验证降级", runtime: { provider: "pi-sdk", model: "test-model" } }),
    });
    // 工作区与首个提交已经落地，这里再报错误只能让用户去撞「名字已被占用」。
    expect(res.status).toBe(201);
    const body = await res.json() as { data: { name: string; sessionId?: string } };
    expect(body.data.name).toBe("开局坏了的agent");
    expect(body.data.sessionId).toBeUndefined();
    expect(await readdir(agentsRoot)).toContain("开局坏了的agent");
  });

  it("多行目标能建成（创建对话框把目标同时当说明传来）：说明在写入时就被压成一行", async () => {
    const { base, agentsRoot } = await startApi();
    // 界面就是这么发的：`api.agents.create(name, goal, goal)`（`common/ui/src/app.tsx`）——
    // 用户把目标分行写清楚时，以前会被「说明不能包含换行」打在创建按钮上（2026-11-07 截图）。
    const goal = "1、熟悉产品的功能点和优势；\n2、规划产品宣传的方式和渠道；\n3、扩大产品的影响力；";
    const res = await apiFetch(`${base}/api/agents`, {
      method: "POST",
      body: JSON.stringify({ name: "产品市场拓展", goal, description: goal, runtime: { provider: "pi-sdk", model: "test-model" } }),
    });
    expect(res.status).toBe(201);
    const body = await res.json() as { data: { description: string; sessionId: string } };
    expect(body.data.description).toBe("1、熟悉产品的功能点和优势； 2、规划产品宣传的方式和渠道； 3、扩大产品的影响力；");
    expect(body.data.description).not.toMatch(/\n/);
    // 落盘的那份也是单行：说明会原样进每轮身份段（`- 说明：…`），一个换行就能伪造一条平台事实。
    const manifest = await readFile(path.join(agentsRoot, "产品市场拓展", ".agent", "manifest.yaml"), "utf8");
    expect(manifest).not.toContain("description: |");
    expect(manifest).not.toContain("\n- ");
    await settle();
  });

  it("失败创建不留下半成品目录（Agents 根目录里只有模板）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-create-nogit-"));
    roots.push(root);
    const agentsRoot = path.join(root, "agents");
    await mkdir(agentsRoot, { recursive: true });
    await makeFoundation(agentsRoot);
    const repository = new AgentRepository(agentsRoot, undefined, async () => false);
    await expect(repository.create({ name: "半成品", description: "" })).rejects.toThrow(/无法创建智能体/);
    await expect(repository.fork("meta-agent", { name: "继承一半" })).rejects.toThrow(/无法继承/);
    expect(await readdir(agentsRoot)).toEqual(["meta-agent"]);
  });
});

describe("POST /api/agents/:name/fork asset selection", () => {
  it("rejects unknown asset groups", async () => {
    const { base } = await startApi();
    await createAgent(base, "源agent");
    const res = await apiFetch(`${base}/api/agents/${encodeURIComponent("源agent")}/fork`, { method: "POST", body: JSON.stringify({ name: "坏", assets: ["nope"] }) });
    expect(res.status).toBe(400);
    await settle();
  });

  it("honours an explicit subset and always keeps the self-evolution entry", async () => {
    const { base, agentsRoot } = await startApi();
    await createAgent(base, "源agent");
    const res = await apiFetch(`${base}/api/agents/${encodeURIComponent("源agent")}/fork`, { method: "POST", body: JSON.stringify({ name: "子", assets: [] }) });
    expect(res.status).toBe(201);
    const childRoot = path.join(agentsRoot, "子");
    // 源带着 skills/create-agent 与 workflows/evolve-agent；空选择应删掉它们，只留自进化入口。
    await expect(readFile(path.join(childRoot, "skills", "create-agent", "SKILL.md"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(childRoot, "workflows", "evolve-agent", "workflow.yaml"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(childRoot, "skills", "self-improve", "SKILL.md"), "utf8")).toContain("self-improve");
    await settle();
  });
});

describe("human gate on a run started explicitly", () => {
  const startRun = async (base: string, agent: string): Promise<string> => {
    await createAgent(base, agent);
    const started = await (await apiFetch(`${base}/api/agents/${encodeURIComponent(agent)}/workflows/evolve-agent/run`, {
      method: "POST",
      body: JSON.stringify({ goal: "x" }),
    })).json() as { data: { sessionId: string } };
    return started.data.sessionId;
  };

  it("suggests the Plan's write set on a blocked run so a human does not approve blind", async () => {
    const { base, agentsRoot } = await startApi();
    const sessionId = await startRun(base, "建议路径agent");
    // The plan step writes its artifact here; the blocked run should surface its declared paths.
    const dir = path.join(agentsRoot, "建议路径agent", "sessions", "attachments", sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "plan.yaml"), [
      "changes:",
      "  - {type: agent, target: agent.md, action: modify}",
      "  - {type: skill, target: demo, action: create}",
      "asset_scope:",
      "  writable: [agent.md, skills/demo/]",
      "",
    ].join("\n"), "utf8");
    const run = await pollRun(base, "建议路径agent", (r) => r.status === "blocked");
    const suggested = run.suggestedPaths as string[];
    expect(suggested).toContain("agent.md");
    expect(suggested).toContain("skills/demo");
    await settle();
  });

  it("decides the human gate from a chat reply instead of a dialog", async () => {
    const { base } = await startApi();
    const sessionId = await startRun(base, "对话批准agent");
    await pollRun(base, "对话批准agent", (r) => r.status === "blocked");

    // The platform announces the wait in the conversation itself.
    // 这条断言同时锁住一个竞态：以前 `settle` 先标 blocked、再 `void` 发公告，
    // 轮询拿到的 run 已经是 blocked，而公告还在路上——全量并发跑时约 1/3 概率踩到
    // （单跑必过）。现在公告先落库再标 blocked，所以这一点必须稳定为真。
    expect((await sessionMessages(base, sessionId)).some((m) => m.text.includes("等待你的决定"))).toBe(true);

    // ...and 「批准」 typed back into it decides the gate and resumes the run, no dialog involved.
    await apiFetch(`${base}/api/sessions/${sessionId}/messages`, { method: "POST", body: JSON.stringify({ prompt: "批准" }) });
    expect((await pollRun(base, "对话批准agent", (r) => r.status === "done")).status).toBe("done");
    expect((await sessionMessages(base, sessionId)).some((m) => m.role === "user" && m.text === "批准")).toBe(true);
    await settle();
  });

  it("leaves the run parked when the reply is not a decision", async () => {
    const { base } = await startApi();
    const sessionId = await startRun(base, "非决定agent");
    await pollRun(base, "非决定agent", (r) => r.status === "blocked");

    // A normal instruction is a normal turn: it must NOT be mistaken for an approval.
    await apiFetch(`${base}/api/sessions/${sessionId}/messages`, { method: "POST", body: JSON.stringify({ prompt: "再帮我看看这个计划有没有风险" }) });
    await settle();
    expect((await pollRun(base, "非决定agent", (r) => r.status === "blocked")).blockedUnit).toBe("approve");
  });
});

describe("Agent default runtime", () => {
  // runtime.yaml is versioned and fork/export refuse a dirty workspace, so changing the default must
  // land as a commit — otherwise picking a model once would silently make the Agent unforkable.
  it("persists the default and keeps the workspace clean", async () => {
    const { base, agentsRoot } = await startApi();
    await createAgent(base, "换模型agent");
    const root = path.join(agentsRoot, "换模型agent");

    const response = await apiFetch(`${base}/api/agents/${encodeURIComponent("换模型agent")}/runtime`, {
      method: "POST",
      body: JSON.stringify({ runtime: { provider: "pi-sdk", model: "connection:deepseek:deepseek-flash" } }),
    });
    expect(response.status).toBe(200);

    expect(await readFile(path.join(root, ".agent", "runtime.yaml"), "utf8")).toContain("connection:deepseek:deepseek-flash");
    expect((await new GitRepository(root).status()).clean).toBe(true);
    await settle();
  });
});

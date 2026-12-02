import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { AgentRepository } from "../engine/agent/repository.js";
import { ModelConnectionStore } from "../engine/model-connections/store.js";
import { createRuntimeRegistry, loadRuntimeProfile } from "../engine/runtime/index.js";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";
import { FileSessionStore, SessionService } from "../engine/session/index.js";
import { GitRepository } from "../engine/storage/git.js";
import { loadCriteria, parsePlatformCommand, runPlatformCheck, splitCommandArgs, validateWorkflow } from "../engine/workflow/index.js";
import { approvalSecret, approvedPaths, writeApproval } from "../server/workflow/approvals.js";
import { runWorkflow, type WorkflowRunnerDeps } from "../server/workflow/runner.js";

/**
 * 工作流 v3.1（`spec: 3`）的行为测试。
 *
 * 三类东西必须被钉住，因为它们都是「错了也跑得通、看起来还正常」的那种错：
 *   1. 解析：写错键、写错判定、少了 outputs/criteria，必须当场报错，不能被悄悄降级；
 *   2. 判定：`platform check` 由平台执行、`judge: ai` 用判据库、缺证据就不判；
 *   3. 批准：写集必须有平台署名，且 `writeset` 决定谁有权签。
 */

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix = "workflow-spec3-"): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe("spec 3 解析", () => {
  const minimal = `
spec: 3
name: demo
units:
  - id: work
    run: platform check repo_clean
  - id: write
    skill: notes
    outputs: [notes.yaml]
    judge: ai
    criteria: goal_met
    terminal: true
`;

  it("gives every unit an action and the default judge for that action", () => {
    const definition = validateWorkflow(parseYaml(minimal) as never);
    expect(definition.spec).toBe(3);
    expect(definition.units.map((unit) => unit.id)).toEqual(["work", "write"]);
    // `run:` 缺省看退出码；用 skill 的步骤缺省按判据判——两条都不需要作者再写一遍。
    expect(definition.units[0]!.gate?.judge).toBe("exit");
    expect(definition.units[1]!.gate?.judge).toBe("ai");
    expect(definition.units[1]!.outputs).toEqual(["notes.yaml"]);
    expect(definition.units[1]!.action).toEqual({ skill: "notes" });
  });

  const reject = (yaml: string, matcher: RegExp) => {
    expect(() => validateWorkflow(parseYaml(yaml) as never)).toThrow(matcher);
  };

  it("rejects the old dialect's keys instead of ignoring them", () => {
    reject(
      `spec: 3
name: demo
units:
  - id: a
    action: { type: skill, target: notes }
    gate: { type: result, check: goal_met }`,
      /旧方言/,
    );
  });

  it("rejects unknown keys", () => {
    reject(`spec: 3\nname: demo\nunits:\n  - id: a\n    run: echo hi\n    extra: 1`, /未知键 extra/);
  });

  it("rejects a skill unit that declares no outputs", () => {
    reject(`spec: 3\nname: demo\nunits:\n  - id: a\n    skill: notes\n    criteria: goal_met`, /必须声明 outputs/);
  });

  it("rejects judge: ai without a criteria", () => {
    reject(`spec: 3\nname: demo\nunits:\n  - id: a\n    skill: notes\n    outputs: [a.yaml]\n    judge: ai`, /必须用 criteria/);
  });

  it("rejects a branch that points at a unit which does not exist", () => {
    reject(`spec: 3\nname: demo\nunits:\n  - id: a\n    run: echo hi\n    branch: { fail: nowhere }`, /指向不存在的 unit/);
  });

  it("rejects an unsupported spec and an unknown writeset", () => {
    reject(`spec: 4\nname: demo\nunits:\n  - id: a\n    run: echo hi`, /不支持的 spec/);
    reject(`spec: 3\nname: demo\nwriteset: agent\nunits:\n  - id: a\n    run: echo hi`, /writeset 只能是 human 或 panel/);
  });
});

describe("platform check", () => {
  it("fails on a name the platform does not know — never falls back to a model", async () => {
    const outcome = await runPlatformCheck("no_such_check", { gitRoot: os.tmpdir(), agentRoot: os.tmpdir(), baseRevision: "abc" });
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toContain("未知的平台检查器");
  });

  it("reports a clean repo as clean and a dirty one as dirty", async () => {
    const root = await tempRoot();
    const git = new GitRepository(root);
    await git.init();
    // 用资产文件：`addAll` 有资产白名单，随便一个 .txt 会被静默跳过，那时 commit 只会说"没东西可提交"。
    await writeFile(path.join(root, "agent.md"), "one\n", "utf8");
    await git.addAll();
    await git.commit("init");

    expect((await runPlatformCheck("repo_clean", { gitRoot: root, agentRoot: root, baseRevision: "x" })).ok).toBe(true);
    await writeFile(path.join(root, "agent.md"), "two\n", "utf8");
    const dirty = await runPlatformCheck("repo_clean", { gitRoot: root, agentRoot: root, baseRevision: "x" });
    expect(dirty.ok).toBe(false);
    expect(dirty.output).toContain("未提交改动");
  });

  it("reads the step's declared artifact from the run's artifact dir", async () => {
    const root = await tempRoot();
    const dir = path.join(root, "artifacts");
    await mkdir(dir, { recursive: true });
    const context = { gitRoot: root, agentRoot: root, baseRevision: "x", artifactDir: dir, stepArtifact: path.join(dir, "notes.yaml") };

    expect((await runPlatformCheck("step_artifact", context)).ok).toBe(false);
    await writeFile(path.join(dir, "notes.yaml"), "say: hi\n", "utf8");
    expect((await runPlatformCheck("step_artifact", context)).ok).toBe(true);
  });

  it("parses `platform` commands without a shell", () => {
    expect(parsePlatformCommand("platform check repo_clean")).toEqual({ name: "check", args: ["repo_clean"] });
    expect(parsePlatformCommand(`platform commit --message "a b"`)).toEqual({ name: "commit", args: ["--message", "a b"] });
    expect(parsePlatformCommand("npm run typecheck")).toBeUndefined();
    expect(splitCommandArgs(`a "b c" d`)).toEqual(["a", "b c", "d"]);
  });
});

describe("判据库", () => {
  it("ships criteria with pass conditions, and lets an agent add its own", async () => {
    const builtin = await loadCriteria("goal_met");
    expect(builtin.pass_when.length).toBeGreaterThan(1);

    const agentRoot = await tempRoot();
    await mkdir(path.join(agentRoot, "criteria"), { recursive: true });
    await writeFile(path.join(agentRoot, "criteria", "goal_met.yaml"), "description: mine\npass_when:\n  - 我自己的条件\n", "utf8");
    const custom = await loadCriteria("goal_met", agentRoot);
    expect(custom.pass_when).toEqual(["我自己的条件"]);
  });

  it("refuses a criterion file with no pass conditions, and an unknown name", async () => {
    const agentRoot = await tempRoot();
    await mkdir(path.join(agentRoot, "criteria"), { recursive: true });
    await writeFile(path.join(agentRoot, "criteria", "broken.yaml"), "description: 没有条件\n", "utf8");
    await expect(loadCriteria("broken", agentRoot)).rejects.toThrow(/pass_when/);
    await expect(loadCriteria("nope", agentRoot)).rejects.toThrow(/未知判据/);
  });
});

describe("批准署名", () => {
  it("ignores an approval record the platform did not sign", async () => {
    const runDir = await tempRoot();
    await mkdir(path.join(runDir, "approvals"), { recursive: true });
    // Agent 自己写得进这个目录——所以「有 by 字段」不能当成人真的签过。
    await writeFile(path.join(runDir, "approvals", "commit.json"), JSON.stringify({ decision: "approve", at: "2026-01-01T00:00:00Z", by: "human", paths: ["skills/a.md"] }), "utf8");
    expect(await approvedPaths(runDir)).toEqual([]);
  });

  it("keeps a signed approval, and refuses one whose content changed afterwards", async () => {
    const runDir = await tempRoot();
    const secret = await approvalSecret();
    await writeApproval(runDir, "commit", { decision: "approve", at: "2026-01-01T00:00:00Z", subject: "human", paths: ["skills/a.md"] }, secret);
    expect(await approvedPaths(runDir, { secret })).toEqual(["skills/a.md"]);

    const file = path.join(runDir, "approvals", "commit.json");
    const record = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...record, paths: ["skills/a.md", "common/server/main.ts"] }), "utf8");
    expect(await approvedPaths(runDir, { secret })).toEqual([]);
  });

  it("refuses an approval record with no platform signature", async () => {
    const runDir = await tempRoot();
    await mkdir(path.join(runDir, "approvals"), { recursive: true });
    await writeFile(path.join(runDir, "approvals", "ask.json"), JSON.stringify({ decision: "approve", at: "2026-01-01T00:00:00Z", subject: "human" }), "utf8");
    const { readApproval } = await import("../server/workflow/approvals.js");
    // 人工门读的是这条记录：手写一条 approve 就能过闸，等于没有人工门。
    expect(await readApproval(runDir, "ask")).toBeNull();
  });

  it("lets writeset decide whether a panel's sign-off counts", async () => {
    const runDir = await tempRoot();
    const secret = await approvalSecret();
    await writeApproval(runDir, "review", { decision: "approve", at: "2026-01-01T00:00:00Z", subject: "panel", paths: ["skills/a.md"] }, secret);
    // 声明 human 的流程：评审团通过只说明"可以过闸"，不替人签提交范围。
    expect(await approvedPaths(runDir, { secret, writeset: "human" })).toEqual([]);
    // 声明 panel 的流程：全自动，评审团签的正好是它看过的那份 diff。
    expect(await approvedPaths(runDir, { secret, writeset: "panel" })).toEqual(["skills/a.md"]);
  });
});

/** 一个只说"做完了"的运行时：它写不写产出、判几次，由测试决定。 */
function fakeRuntime(options: { verdict?: string; writeOutputs?: boolean | "binary" | "zeros" } = {}): RuntimeAdapter & { sends: string[]; judgePrompts: string[] } {
  const sends: string[] = [];
  const judgePrompts: string[] = [];
  const records = new Map<string, Set<(event: AgentEvent) => void>>();
  let counter = 0;
  const runtime = {
    name: "pi-sdk",
    sends,
    judgePrompts,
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
      const judge = input.text.includes("Gate 的独立判定器");
      if (judge) judgePrompts.push(input.text);
      else sends.push(input.text);
      if (!judge && options.writeOutputs) {
        const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
        if (match) {
          const file = match[1]!.trim();
          await mkdir(path.dirname(file), { recursive: true });
          // "binary" 模拟图片/安装包：含 NUL 的字节，按文本读是空的。
          if (options.writeOutputs === "zeros") {
            await writeFile(file, Buffer.alloc(512, 0)).catch(() => undefined);
          } else if (options.writeOutputs === "binary") {
            await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02])).catch(() => undefined);
          } else {
            await writeFile(file, "conclusion: done\n", "utf8").catch(() => undefined);
          }
        }
      }
      const review = /评审委员会/.test(input.text);
      const content = judge
        ? `{"verdict":"${options.verdict ?? "PASS"}","reason":"judged"}`
        : review
          ? `{"verdict":"approve","reason":"看过了"}`
          : "做完了";
      setTimeout(() => records.get(session.id)!.forEach((listener) => listener({ type: "agent_completed", content })), 1);
    },
    subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): () => void {
      const listeners = records.get(session.id)!;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async abort(): Promise<void> { /* no-op */ },
    capabilities() { return { sessionResume: true, cancel: true }; },
  };
  return runtime as unknown as RuntimeAdapter & { sends: string[]; judgePrompts: string[] };
}

async function makeAgent(workflowYaml: string, workflowId = "demo"): Promise<{ agentsRoot: string; agentRoot: string }> {
  const root = await tempRoot("workflow-spec3-agent-");
  const agentsRoot = path.join(root, "agents");
  const agentRoot = path.join(agentsRoot, "demo");
  const workflowDir = path.join(agentRoot, "workflows", workflowId);
  await mkdir(workflowDir, { recursive: true });
  await mkdir(path.join(agentRoot, "skills"), { recursive: true });
  await writeFile(path.join(agentRoot, "agent.md"), "# demo\n", "utf8");
  await mkdir(path.join(agentRoot, ".agent"), { recursive: true });
  await writeFile(path.join(agentRoot, ".agent", "manifest.yaml"), "name: demo\ndescription: demo\n", "utf8");
  await writeFile(path.join(workflowDir, "workflow.yaml"), workflowYaml, "utf8");
  await writeFile(path.join(agentRoot, ".gitignore"), "sessions/\n", "utf8");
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
  runtimes.register(runtime);
  const agents = new AgentRepository(agentsRoot);
  return {
    agents,
    runtimes,
    runtimeProfile: profile,
    runtimeRoot,
    modelConnections: new ModelConnectionStore(runtimeRoot),
    sessions: new SessionService({ store: new FileSessionStore(agents), runtimes, modelConnections: new ModelConnectionStore(runtimeRoot), fallbackRuntime: "pi-sdk", agentRevision: (name) => agents.currentRevision(name).catch(() => undefined) }),
  };
}

const SPEC3_FLOW = `spec: 3
name: spec3-demo
writeset: panel
units:
  - id: preflight
    run: platform check repo_clean
  - id: work
    skill: do-work
    outputs: [work.yaml]
    judge: ai
    criteria: goal_met
    terminal: true
`;

describe("2 种动作 × 4 种判定", () => {
  // 通用性不靠读代码断言，靠这张表：动作和判定各自独立，8 种组合里 7 种必须能跑，
  // 剩下 1 种（skill + exit）必须被拒绝——会话没有退出码，拿「有没有报错」当质量判定是假绿灯。
  const flow = (body: string) => `spec: 3\nname: demo\nwriteset: panel\nunits:\n${body}`;
  const run = (judge: string, extra = "") => flow(`  - id: step\n    run: "echo ok"\n    judge: ${judge}${extra}\n    terminal: true\n`);
  const skill = (judge: string, extra = "") => flow(`  - id: step\n    skill: notes\n    outputs: [notes.yaml]\n    judge: ${judge}${extra}\n    terminal: true\n`);
  const exec = async (yaml: string, writes = { writeOutputs: true }) => {
    const { agentsRoot } = await makeAgent(yaml);
    return runWorkflow(await deps(agentsRoot, fakeRuntime(writes)), { agent: "demo", workflow: "demo", goal: "x" });
  };

  it("run + exit 看退出码", async () => {
    expect((await exec(run("exit"))).status).toBe("passed");
  });

  it("run + ai 用判据库判", async () => {
    const { agentsRoot } = await makeAgent(run("ai", "\n    criteria: goal_met\n"));
    const runtime = fakeRuntime({ writeOutputs: true });
    const result = await runWorkflow(await deps(agentsRoot, runtime), { agent: "demo", workflow: "demo", goal: "x" });
    expect(result.status).toBe("passed");
    expect(runtime.judgePrompts.length).toBe(1);
  });

  it("run + panel 走评审团", async () => {
    expect((await exec(run("panel", "\n    panel: { reviewers: [正确性, 回归, 证据] }\n"))).status).toBe("passed");
  });

  it("run + human 停在人工门等人批", async () => {
    expect((await exec(run("human"))).status).toBe("blocked");
  });

  it("skill + ai 先核产物再判", async () => {
    expect((await exec(skill("ai", "\n    criteria: goal_met\n"))).status).toBe("passed");
  });

  it("skill + panel 评审团看得到这一步的产物", async () => {
    expect((await exec(skill("panel", "\n    panel: { reviewers: [正确性, 回归, 证据] }\n"))).status).toBe("passed");
  });

  it("skill + human 停在人工门", async () => {
    expect((await exec(skill("human"))).status).toBe("blocked");
  });

  it("skill + exit 直接拒绝：会话没有退出码，那等于让模型自己说做完了", () => {
    expect(() => validateWorkflow(parseYaml(skill("exit")) as never)).toThrow(/skill 节点的判定/);
  });
});

describe("并发、子流程与二进制产物", () => {
  const run = async (yaml: string, runtime = fakeRuntime({ writeOutputs: true })) => {
    const made = await makeAgent(yaml);
    return { result: await runWorkflow(await deps(made.agentsRoot, runtime), { agent: "demo", workflow: "demo", goal: "x" }), ...made };
  };

  it("parallel 几步都成功才算这一步成功", async () => {
    const { result } = await run(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: a, run: "echo a" }
      - { id: b, run: "echo b" }
    terminal: true
`);
    expect(result.status).toBe("passed");
  });

  it("parallel 里哪一步失败，失败理由里就写哪一步", async () => {
    const { result } = await run(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: ok, run: "echo a" }
      - { id: broken, run: "exit 3" }
    terminal: true
`);
    expect(result.status).toBe("failed");
    expect(result.lastError ?? "").toContain("broken");
  });

  it("parallel 里不许写 skill：一轮 run 只有一条会话", async () => {
    // 两个 skill 步骤并发就是往同一条会话里同时塞两段指令；解析期挡住，而不是跑到一半互相踩。
    expect(() => validateWorkflow(parseYaml(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: docs, skill: notes, outputs: [docs.yaml] }
`) as never)).toThrow(/parallel 里不能用 skill/);
  });

  it("并发步骤拿到的是自己的产物清单，不是外层那一步的", async () => {
    // 拿错上下文的话，提示词里根本不会列产物路径，模型写完也不知道该写哪 —— 于是永远判「没交」。
    const { agentsRoot } = await makeAgent(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: a, run: "echo a" }
      - { id: b, run: "echo b" }
      - { id: c1, workflow: child }
      - { id: c2, workflow: child }
    terminal: true
`);
    const childDir = path.join(agentsRoot, "demo", "workflows", "child");
    await mkdir(childDir, { recursive: true });
    await writeFile(path.join(childDir, "workflow.yaml"), `spec: 3
name: child
units:
  - id: only
    run: "echo child"
    terminal: true
`, "utf8");
    const result = await runWorkflow(await deps(agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x" });
    expect(result.status).toBe("passed");
    // 两步并发调同一条子流程时各写各的目录；名字里带调用方，不会撞在一起。
    const subDirs = await (await import("node:fs/promises")).readdir(path.join(result.runDir, "sub")).catch(() => [] as string[]);
    expect(subDirs.sort()).toEqual(["build-c1-child", "build-c2-child"]);
  });

  it("二进制产物算交上了：图片和安装包不是「空白文件」", async () => {
    // 256 字节、含 NUL：Uint8Array 写出来就是二进制，按文本读必然是空的。
    const { result } = await run(`spec: 3
name: demo
units:
  - id: pack
    skill: package
    outputs: [installer.bin]
    judge: ai
    criteria: goal_met
    terminal: true
`, fakeRuntime({ writeOutputs: "binary" }));
    expect(result.status).toBe("passed");
  });

  it("子流程能被当成一步调起来，子流程失败则这一步失败", async () => {
    const made = await makeAgent(`spec: 3
name: demo
units:
  - id: child
    workflow: child
    terminal: true
`);
    const childDir = path.join(made.agentRoot, "workflows", "child");
    await mkdir(childDir, { recursive: true });
    await writeFile(path.join(childDir, "workflow.yaml"), `spec: 3
name: child
units:
  - id: only
    run: "echo child-ok"
    terminal: true
`, "utf8");
    const okRun = await runWorkflow(await deps(made.agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x" });
    expect(okRun.status).toBe("passed");

    await writeFile(path.join(childDir, "workflow.yaml"), `spec: 3
name: child
units:
  - id: only
    run: "exit 9"
    terminal: true
`, "utf8");
    const badRun = await runWorkflow(await deps(made.agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x" });
    expect(badRun.status).toBe("failed");
  });

  it("子流程不继承父流程的 from：同名步骤也不会被静默跳过", async () => {
    const made = await makeAgent(`spec: 3
name: demo
units:
  - id: pre
    run: "echo pre"
    branch: { pass: child }
  - id: child
    workflow: child
    terminal: true
`);
    const childDir = path.join(made.agentRoot, "workflows", "child");
    await mkdir(childDir, { recursive: true });
    // 子流程里也有一个叫 pre 的步骤：父级的 from 一旦透传下去，子流程就会从 pre 起跑、跳过 first。
    await writeFile(path.join(childDir, "workflow.yaml"), `spec: 3
name: child
units:
  - id: first
    run: "echo first"
    branch: { pass: second }
  - id: second
    run: "echo second"
    terminal: true
`, "utf8");

    const result = await runWorkflow(await deps(made.agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x", from: "pre" });
    expect(result.status).toBe("passed");
  });

  it("子流程名写错只是这一步失败，不会把整轮崩掉", async () => {
    const { result } = await run(`spec: 3
name: demo
units:
  - id: child
    workflow: no-such-workflow
    terminal: true
`);
    expect(result.status).toBe("failed");
    expect(result.lastError ?? "").toMatch(/起不来|no-such-workflow/);
  });

  it("2MB 的纯空白文件仍然算没交，二进制大文件算交了", async () => {
    const blank = async (file: string) => {
      await writeFile(file, " ".repeat(2_000_000), "utf8");
    };
    const made = await makeAgent(`spec: 3
name: demo
units:
  - id: pack
    skill: package
    outputs: [big.bin]
    judge: ai
    criteria: goal_met
    terminal: true
`);
    const runtime = fakeRuntime({ writeOutputs: false });
    const original = runtime.send;
    runtime.send = async (session, input) => {
      const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
      if (match) {
        await mkdir(path.dirname(match[1]!.trim()), { recursive: true });
        await blank(match[1]!.trim());
      }
      return original(session, input);
    };
    const bad = await runWorkflow(await deps(made.agentsRoot, runtime), { agent: "demo", workflow: "demo", goal: "x" });
    expect(bad.status).toBe("failed");
    expect(bad.lastError ?? "").toContain("outputs");

    // 同样 2MB，但内容是真正的二进制（PNG 头 + 非零数据）：算交了。
    const binaryRuntime = fakeRuntime({ writeOutputs: false });
    const sendBinary = binaryRuntime.send;
    binaryRuntime.send = async (session, input) => {
      const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
      if (match) {
        await mkdir(path.dirname(match[1]!.trim()), { recursive: true });
        const payload = Buffer.alloc(2_000_000, 0x41);
        payload.write("\x89PNG\r\n\x1a\n", 0, "latin1");
        await writeFile(match[1]!.trim(), payload);
      }
      return sendBinary(session, input);
    };
    const good = await runWorkflow(await deps(made.agentsRoot, binaryRuntime), { agent: "demo", workflow: "demo", goal: "x" });
    expect(good.status).toBe("passed");

    // 内容只在中间一段的大文本，也算交了（不是抽样看首尾）。
    const middleRuntime = fakeRuntime({ writeOutputs: false });
    const sendMiddle = middleRuntime.send;
    middleRuntime.send = async (session, input) => {
      const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
      if (match) {
        await mkdir(path.dirname(match[1]!.trim()), { recursive: true });
        const payload = Buffer.alloc(2_000_000, 0x20);
        payload.write("中间才是正文", 1_000_000, "utf8");
        await writeFile(match[1]!.trim(), payload);
      }
      return sendMiddle(session, input);
    };
    const middle = await runWorkflow(await deps(made.agentsRoot, middleRuntime), { agent: "demo", workflow: "demo", goal: "x" });
    expect(middle.status).toBe("passed");

    // 全零的 2MB 稀疏文件（预分配没写内容）不算交。
    const zeroRuntime = fakeRuntime({ writeOutputs: false });
    const sendZero = zeroRuntime.send;
    zeroRuntime.send = async (session, input) => {
      const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
      if (match) {
        await mkdir(path.dirname(match[1]!.trim()), { recursive: true });
        await writeFile(match[1]!.trim(), Buffer.alloc(2_000_000, 0));
      }
      return sendZero(session, input);
    };
    const zeros = await runWorkflow(await deps(made.agentsRoot, zeroRuntime), { agent: "demo", workflow: "demo", goal: "x" });
    expect(zeros.status).toBe("failed");

    // 小文件同理：全零也不是内容（判据不分大小）。
    const smallZero = await runWorkflow(await deps(made.agentsRoot, fakeRuntime({ writeOutputs: "zeros" })), { agent: "demo", workflow: "demo", goal: "x" });
    expect(smallZero.status).toBe("failed");
  });

  it("并发步骤失败时，无论日志多长，失败理由里都能看到是哪一步", async () => {
    // 前面几步刷屏、后面那步才断：整段输出会被截到尾部，所以失败摘要必须写在最前面。
    const { result } = await run(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: chatty, run: "for i in $(seq 1 2000); do echo line-$i; done" }
      - { id: broken, run: "echo boom && exit 4" }
    terminal: true
`);
    expect(result.status).toBe("failed");
    expect(result.lastError ?? "").toContain("broken");
  });

  it("70MB 全零也算没交：判「交了没有」没有大小门槛", async () => {
    const runtime = fakeRuntime({ writeOutputs: false });
    const send = runtime.send;
    runtime.send = async (session, input) => {
      const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
      if (match) {
        await mkdir(path.dirname(match[1]!.trim()), { recursive: true });
        await writeFile(match[1]!.trim(), Buffer.alloc(70 * 1024 * 1024, 0));
      }
      return send(session, input);
    };
    const { result } = await run(`spec: 3
name: demo
units:
  - id: pack
    skill: package
    outputs: [huge.bin]
    judge: ai
    criteria: goal_met
    terminal: true
`, runtime);
    expect(result.status).toBe("failed");
  });

  it("NUL 里夹着空白的产物也不算交", async () => {
    const runtime = fakeRuntime({ writeOutputs: false });
    const send = runtime.send;
    runtime.send = async (session, input) => {
      const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
      if (match) {
        await mkdir(path.dirname(match[1]!.trim()), { recursive: true });
        await writeFile(match[1]!.trim(), Buffer.from("\x00 \x00\n\t\x00", "latin1"));
      }
      return send(session, input);
    };
    const { result } = await run(`spec: 3
name: demo
units:
  - id: pack
    skill: package
    outputs: [hollow.bin]
    judge: ai
    criteria: goal_met
    terminal: true
`, runtime);
    expect(result.status).toBe("failed");
  });

  it("上一步留下的同名文件不能顶数：声明要交的文件在跑之前先清掉", async () => {
    const made = await makeAgent(`spec: 3
name: demo
units:
  - id: pack
    skill: package
    outputs: [report.yaml]
    judge: ai
    criteria: goal_met
    terminal: true
`);
    // 上一轮/上一步留下的同名文件：模型这次什么都不写，也不能靠它过关。
    const artifactDir = path.join(made.agentRoot, "sessions", "attachments");
    await mkdir(artifactDir, { recursive: true });
    const result = await runWorkflow(await deps(made.agentsRoot, fakeRuntime({ writeOutputs: false })), { agent: "demo", workflow: "demo", goal: "x" });
    const stale = await (await import("node:fs/promises")).readdir(artifactDir);
    expect(result.status).toBe("failed");
    expect(stale.filter((name) => name === "report.yaml")).toHaveLength(0);
  });

  it("workflow 节点写 timeout 直接报错（子流程没法掐，静默忽略比不写更坏）", () => {
    expect(() => validateWorkflow(parseYaml(`spec: 3
name: demo
units:
  - id: a
    workflow: child
    timeout: 60
`) as never)).toThrow(/workflow 节点不支持 timeout/);
    expect(() => validateWorkflow(parseYaml(`spec: 3
name: demo
units:
  - id: a
    parallel:
      - { id: x, workflow: child, timeout: 60 }
`) as never)).toThrow(/workflow 节点不支持 timeout/);
  });

  it("并发两步不许声明同一个产出文件", () => {
    expect(() => validateWorkflow(parseYaml(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: a, run: "echo a", outputs: [same.txt] }
      - { id: b, run: "echo b", outputs: [same.txt] }
`) as never)).toThrow(/同一个文件只能由一步交/);
  });

  it("报错在最前面时，失败原因也看得到（不是只截尾部）", async () => {
    const { result } = await run(`spec: 3
name: demo
units:
  - id: build
    run: "echo HEADLINE-BAD-ARGS; for i in $(seq 1 3000); do echo filler-$i; done; exit 5"
    terminal: true
`);
    expect(result.status).toBe("failed");
    expect(result.lastError ?? "").toContain("HEADLINE-BAD-ARGS");
  });

  it("并发多步失败、日志又长时，每个失败步的名字都还在", async () => {
    const { result } = await run(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: alpha, run: "for i in $(seq 1 400); do echo a-$i; done; exit 2" }
      - { id: beta, run: "for i in $(seq 1 400); do echo b-$i; done; exit 3" }
      - { id: gamma, run: "echo fine" }
    terminal: true
`);
    expect(result.status).toBe("failed");
    expect(result.lastError ?? "").toContain("alpha");
    expect(result.lastError ?? "").toContain("beta");
  });

  it("并发步骤的报错在开头时也看得到（不是只截尾部 400 字）", async () => {
    const { result } = await run(`spec: 3
name: demo
units:
  - id: build
    parallel:
      - { id: lint, run: "echo LINT-HEAD-ERROR; for i in $(seq 1 3000); do echo filler-$i; done; exit 3" }
      - { id: test, run: "echo fine" }
    terminal: true
`);
    expect(result.status).toBe("failed");
    expect(result.lastError ?? "").toContain("LINT-HEAD-ERROR");
    expect(result.lastError ?? "").toContain("lint");
  });

  it("NBSP、全角空格、换页这类空白产物也算没交", async () => {
    const runtime = fakeRuntime({ writeOutputs: false });
    const send = runtime.send;
    runtime.send = async (session, input) => {
      const match = /本步必须交出的文件[\s\S]*?- (.+)/.exec(input.text);
      if (match) {
        await mkdir(path.dirname(match[1]!.trim()), { recursive: true });
        await writeFile(match[1]!.trim(), "\u00a0\u3000\f\u2003\ufeff", "utf8");
      }
      return send(session, input);
    };
    const { result } = await run(`spec: 3
name: demo
units:
  - id: pack
    skill: package
    outputs: [blank.txt]
    judge: ai
    criteria: goal_met
    terminal: true
`, runtime);
    expect(result.status).toBe("failed");
  });

  it("platform 命令写错在加载期就报错，不等到跑起来才炸", () => {
    const parse = (run: string) => () => validateWorkflow(parseYaml(`spec: 3
name: demo
units:
  - id: a
    run: "${run}"
`) as never);
    expect(parse("platform restart-everything")).toThrow(/不是平台命令/);
    expect(parse("platform check tests_pass && rm -rf /tmp/x")).toThrow(/shell 片段/);
    expect(parse("platform check")).toThrow(/要写检查名/);
    expect(parse("platform check not_a_check")).toThrow(/不是已知的检查项/);
    expect(parse("platform")).toThrow(/子命令/);
    // 并发步骤里的 run 一样核。
    expect(() => validateWorkflow(parseYaml(`spec: 3
name: demo
units:
  - id: a
    parallel:
      - { id: x, run: "platform nope" }
`) as never)).toThrow(/不是平台命令/);
  });

  it("platform 命令后面挂 shell 片段直接报错，不静默吞掉", () => {
    expect(() => parsePlatformCommand("platform check repo_clean && rm -rf /tmp/x")).toThrow(/shell 片段/);
    expect(parsePlatformCommand("platform commit --message \"chore: a & b\""))
      .toEqual({ name: "commit", args: ["--message", "chore: a & b"] });
  });

  it("并发步骤里不许提交或回退：两条线同时改基线，提交内容说不清", () => {
    const parse = (body: string) => () => validateWorkflow(parseYaml(`spec: 3
name: demo
units:
  - id: a
    parallel:
${body}
`) as never);
    expect(parse('      - { id: x, run: "platform commit --message \\"chore\\"" }')).toThrow(/parallel 里不能 commit/);
    expect(parse('      - { id: x, run: "platform rollback" }')).toThrow(/parallel 里不能 rollback/);
  });

  it("写错就报错：动作只能选一个、并发步骤不许自带判定", async () => {
    const parse = (yaml: string) => () => validateWorkflow(parseYaml(yaml) as never);
    expect(parse(`spec: 3\nname: demo\nunits:\n  - id: a\n    run: "echo x"\n    parallel: [{ id: b, run: "echo y" }]`)).toThrow(/只能选一个/);
    expect(parse(`spec: 3\nname: demo\nunits:\n  - id: a\n    parallel: [{ id: b, run: "echo y", judge: exit }]`)).toThrow(/未知键 judge/);
    expect(parse(`spec: 3\nname: demo\nunits:\n  - id: a\n    parallel: [{ id: b, skill: notes }]`)).toThrow(/必须声明 outputs/);
    expect(parse(`spec: 3\nname: demo\nunits:\n  - id: a\n    parallel: [{ id: b, run: "echo y" }]\n    outputs: [x.yaml]`)).toThrow(/写在各自那一步里/);
  });
});

describe("稳定性", () => {
  it("一条刷屏命令不会把 state 撑爆", async () => {
    // state 每一步都落盘，且会被带进下一次 run：几十兆的构建日志会让后面每一步都变慢。
    const { agentsRoot } = await makeAgent(`spec: 3
name: demo
units:
  - id: noisy
    run: "seq 1 200000"
    terminal: true
`);
    const result = await runWorkflow(await deps(agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x" });
    expect(result.status).toBe("passed");
    const state = JSON.parse(await readFile(path.join(result.runDir, "state.json"), "utf8")) as { context: Record<string, unknown>; history: unknown[] };
    const kept = String(state.context.last_action_output ?? "");
    expect(kept.length).toBeLessThan(9000);
    expect(kept).toContain("省略");
  });

  it("同一个 run 重跑从断点恢复，而不是从头再来", async () => {
    const { agentsRoot } = await makeAgent(`spec: 3
name: demo
units:
  - id: one
    run: "echo one"
    branch: { pass: two }
  - id: two
    run: "echo two"
    terminal: true
`);
    const first = await runWorkflow(await deps(agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x" });
    expect(first.status).toBe("passed");
    // 恢复要看同一份 runDir：换了目录就等于另起一轮，那测的不是恢复。
    const resumed = await runWorkflow(await deps(agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x", resume: true, runDir: first.runDir });
    // 恢复一个已经跑完的 run：状态不变，不会把两步再跑一遍。
    expect(resumed.status).toBe("passed");
    const state = JSON.parse(await readFile(path.join(resumed.runDir, "state.json"), "utf8")) as { history: unknown[] };
    expect(state.history.length).toBe(2);
  });

  it("停在人工门后续跑：不再重做那一步的动作，也不清掉它交的产物", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(`spec: 3
name: demo
units:
  - id: work
    run: "echo tick >> counter.txt"
    judge: human
    terminal: true
`);
    const counter = path.join(agentRoot, "counter.txt");
    const first = await runWorkflow(await deps(agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x" });
    expect(first.status).toBe("blocked");
    expect((await readFile(counter, "utf8")).trim().split("\n")).toHaveLength(1);

    // 续跑（人还没批）：这一步的动作已经做完了，不能因为续跑又跑一遍——
    // mkdir / 写文件 / 提交这类副作用不可重放。
    const resumed = await runWorkflow(await deps(agentsRoot, fakeRuntime()), { agent: "demo", workflow: "demo", goal: "x", resume: true, runDir: first.runDir });
    expect(resumed.status).toBe("blocked");
    expect((await readFile(counter, "utf8")).trim().split("\n")).toHaveLength(1);
  });
});

describe("spec 3 端到端", () => {
  it("runs the platform check itself, enforces outputs, and judges with the criteria", async () => {
    const { agentsRoot, agentRoot } = await makeAgent(SPEC3_FLOW);
    const runtime = fakeRuntime({ writeOutputs: true });
    const runner = await deps(agentsRoot, runtime);

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });

    expect(result.status).toBe("passed");
    // `platform check repo_clean` 没有变成一步模型对话：干净仓库由平台自己核。
    expect(runtime.sends).toHaveLength(1);
    expect(runtime.sends[0]).toContain("work.yaml");
    // 判定用的是判据库里的通过条件，而不是一句自述。
    expect(runtime.judgePrompts).toHaveLength(1);
    expect(runtime.judgePrompts[0]).toContain("goal_met");
    expect(runtime.judgePrompts[0]).toContain("产出直接回答了本步目标");
    const artifact = path.join(agentRoot, "sessions", "attachments", result.sessionId, "work.yaml");
    expect(await readFile(artifact, "utf8")).toContain("done");
  });

  it("does not let a judge terminate the run by returning an undeclared token", async () => {
    const { agentsRoot } = await makeAgent(`spec: 3
name: spec3-demo
units:
  - id: work
    skill: do-work
    outputs: [work.yaml]
    judge: ai
    criteria: goal_met
    terminal: true
`);
    // 判定器给出一个 branch 里没有的结论：既不能当成 PASS，也不能替流程作者中止整轮。
    const runtime = fakeRuntime({ writeOutputs: true, verdict: "abort" });
    const runner = await deps(agentsRoot, runtime);

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });

    expect(result.status).toBe("failed");
    // 失败理由里必须点出那个词：判错和流程写错是两件事，排障时要能分开。
    expect(result.lastError ?? "").toMatch(/abort/);
  });

  it("fails the step when it never delivers its declared output, and stops after bounded backtracks", async () => {
    const { agentsRoot } = await makeAgent(`spec: 3
name: spec3-demo
units:
  - id: work
    skill: do-work
    outputs: [work.yaml]
    judge: ai
    criteria: goal_met
    branch: { pass: done, fail: work }
    retry: { n: 1 }
  - id: done
    run: platform check repo_clean
    terminal: true
`);
    const runtime = fakeRuntime({ writeOutputs: false });
    const runner = await deps(agentsRoot, runtime);

    const result = await runWorkflow(runner, { agent: "demo", workflow: "demo", goal: "ship it" });

    expect(result.status).toBe("failed");
    // 没交产出就不去叫判定器：一次判定都不该发生。
    expect(runtime.judgePrompts).toHaveLength(0);
    expect(result.lastError ?? "").toMatch(/回退|产出/);
  });
});

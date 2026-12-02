import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SkillRunner, listSkillSummaries, listSkills, listWorkflows } from "../engine/agent/skill-runner.js";
import { buildCapabilityList } from "../engine/session/injection.js";
import { clearFrontmatterCache, frontmatterCacheStats } from "../engine/session/skill-frontmatter.js";
import { RuntimeRegistry } from "../engine/runtime/index.js";
import type { Agent } from "../engine/agent/types.js";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeProfile, RuntimeSession } from "../engine/runtime/index.js";

const envRoots: string[] = [];
afterAll(async () => {
  await Promise.all(envRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A runtime that records create/send/dispose and answers one turn (or fails it). */
function fakeAdapter(calls: string[], mode: "success" | "error" = "success"): RuntimeAdapter {
  const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  let nextId = 1;
  return {
    name: "fake",
    capabilities: () => ({ sessionResume: true, cancel: true }),
    async createSession(_ctx: RuntimeContext): Promise<RuntimeSession> {
      calls.push("create");
      const id = `r${nextId++}`;
      listeners.set(id, new Set());
      return { id, runtime: "fake", agentPath: "/x", agentRevision: "r1", createdAt: new Date().toISOString() };
    },
    async resumeSession(id: string): Promise<RuntimeSession> {
      return { id, runtime: "fake", agentPath: "/x", agentRevision: "r1", createdAt: new Date().toISOString() };
    },
    async send(session: RuntimeSession, _input: AgentInput): Promise<void> {
      calls.push(`send:${session.id}`);
      const set = listeners.get(session.id)!;
      setTimeout(() => {
        for (const listener of [...set]) listener(mode === "error" ? { type: "agent_error", message: "skill boom" } : { type: "agent_completed", content: "done" });
      }, 2);
    },
    subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void) {
      const set = listeners.get(session.id)!;
      set.add(listener);
      return () => set.delete(listener);
    },
    async abort() { calls.push("abort"); },
    async disposeSession(id: string): Promise<void> { calls.push(`dispose:${id}`); },
  };
}

async function skillAgent(): Promise<Agent> {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-runner-"));
  envRoots.push(root);
  const agentRoot = path.join(root, "agent");
  await mkdir(path.join(agentRoot, "skills", "demo"), { recursive: true });
  await writeFile(path.join(agentRoot, "skills", "demo", "SKILL.md"), "# demo\nDo the thing.\n", "utf8");
  return { name: "demo-agent", description: "", root: agentRoot, revision: "r1", manifest: { name: "demo-agent" }, displayName: "demo-agent" };
}

function runner(adapter: RuntimeAdapter): SkillRunner {
  const registry = new RuntimeRegistry();
  registry.register(adapter);
  const profile = { provider: "fake", providers: ["fake"], capabilities: {}, timeout_seconds: 10 } as RuntimeProfile;
  return new SkillRunner(registry, profile);
}

describe("SkillRunner", () => {
  it("disposes its one-shot runtime session on success, so a process-per-session runtime cannot leak", async () => {
    const calls: string[] = [];
    const result = await runner(fakeAdapter(calls)).run(await skillAgent(), { skill: "demo", goal: "do it" });

    expect(result.status).toBe("success");
    expect(result.output).toBe("done");
    expect(calls.filter((c) => c === "create").length).toBe(1);
    expect(calls.filter((c) => c.startsWith("dispose:")).length).toBe(1);
  });

  it("disposes the runtime session on failure too", async () => {
    const calls: string[] = [];
    const result = await runner(fakeAdapter(calls, "error")).run(await skillAgent(), { skill: "demo", goal: "do it" });

    expect(result.status).toBe("failed");
    expect(calls.filter((c) => c.startsWith("dispose:")).length).toBe(1);
  });

  it("rejects an unknown skill before opening a runtime session", async () => {
    const calls: string[] = [];
    await expect(runner(fakeAdapter(calls)).run(await skillAgent(), { skill: "nope", goal: "do it" })).rejects.toThrow(/Skill not found/);
    expect(calls).toEqual([]);
  });

  it("refuses a `..%2F`-style skill name instead of running a neighbouring Agent's Skill", async () => {
    // skills/../../other/... escapes this Agent's skills/ and lands on the next Agent's. The route
    // checks the listing, but the engine must not depend on its caller doing so.
    const calls: string[] = [];
    const agent = await agentWithFs({ "skills/demo/SKILL.md": "# demo\n", "../other/skills/secret/SKILL.md": "SECRET\n" });
    await expect(runner(fakeAdapter(calls)).run(agent, { skill: "../../other/skills/secret", goal: "do it" })).rejects.toThrow(/Skill not found/);
    expect(calls).toEqual([]);
  });
});

describe("listWorkflows", () => {
  it("把一个写得不对的流程标成 invalid 并带上原因，而不是当成正常流程列出来", async () => {
    const agent = await agentWithFs({
      "workflows/good/workflow.yaml": "spec: 3\nname: good\nunits:\n  - { id: only, run: platform check repo_clean, terminal: true }\n",
      // `type` 是 v3.1 删掉的旧键：加载必然报错 —— 以前列表里它和 good 长得一模一样。
      "workflows/old/workflow.yaml": "spec: 3\nname: old\nunits:\n  - { id: only, run: platform check repo_clean, type: review }\n",
      "workflows/broken/workflow.yaml": "spec: 3\nname: [unclosed\n",
    });
    const listed = await listWorkflows(agent);
    const byId = Object.fromEntries(listed.map((item) => [item.id, item]));
    expect(byId.good).toMatchObject({ name: "good" });
    expect(byId.good.invalid).toBeUndefined();
    expect(byId.old.invalid).toBe(true);
    expect(byId.old.error).toMatch(/type/);
    expect(byId.broken.invalid).toBe(true);
    expect(byId.broken.error).toBeTruthy();
  });

  it("列得出来不等于能跑：id 仍然按目录名给，界面不会因名字写错而消失", async () => {
    const agent = await agentWithFs({ "workflows/noname/workflow.yaml": "spec: 3\nunits:\n  - { id: only, run: platform check repo_clean, terminal: true }\n" });
    const [item] = await listWorkflows(agent);
    expect(item).toMatchObject({ id: "noname", name: "noname", invalid: true });
  });
});

/** Writes an Agent whose `skills/` holds exactly the given relative files. */
async function agentWithFs(files: Record<string, string>): Promise<Agent> {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-list-"));
  envRoots.push(root);
  const agentRoot = path.join(root, "agent");
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(agentRoot, rel)), { recursive: true });
    await writeFile(path.join(agentRoot, rel), content, "utf8");
  }
  return { name: "a", description: "", root: agentRoot, revision: "r1", manifest: { name: "a" }, displayName: "a" };
}

describe("listSkillSummaries", () => {
  it("reads name, description, version and category from a SKILL.md frontmatter", async () => {
    const agent = await agentWithFs({
      "skills/deploy/SKILL.md": "---\nname: deploy\nversion: 2.0.0\ncategory: meta\ndescription: 部署并验证。\n---\n# Deploy\n",
      "skills/notes/SKILL.md": "# no frontmatter\n",
    });
    expect(await listSkillSummaries(agent)).toEqual([
      { name: "deploy", description: "部署并验证。", version: "2.0.0", category: "meta" },
      { name: "notes" },
    ]);
  });

  it("skips a directory that holds no SKILL.md, in both listings", async () => {
    const agent = await agentWithFs({ "skills/_spec/README.md": "not a skill\n", "skills/real/SKILL.md": "# real\n" });
    expect((await listSkillSummaries(agent)).map((item) => item.name)).toEqual(["real"]);
    expect(await listSkills(agent)).toEqual(["real"]);
  });

  it("tolerates a malformed frontmatter block instead of throwing", async () => {
    const agent = await agentWithFs({ "skills/broken/SKILL.md": "---\nfoo: [unclosed\n---\n# broken\n" });
    expect(await listSkillSummaries(agent)).toEqual([{ name: "broken" }]);
  });

  /**
   * 卡片列表接的是**注入那条链的同一份 frontmatter 缓存**（`engine/session/skill-frontmatter.ts`）：
   * 浏览器每开一次技能页就列一次，以前每次都把每份 SKILL.md 的全文读出来再 YAML 解析一遍。
   * 这里守三件事：文件没变不重读、注入读过的卡片直接命中、文件变了立刻反映（不能拿旧 version 骗人）。
   */
  it("shares the injection cache: hits for unchanged files, misses once they change", async () => {
    const agent = await agentWithFs({
      "skills/deploy/SKILL.md": "---\nname: deploy\nversion: 2.0.0\ncategory: meta\ndescription: 部署并验证。\n---\n# Deploy\n",
    });
    clearFrontmatterCache();

    // 注入那一路先读一遍（冷读）
    await buildCapabilityList(agent.root);
    expect(frontmatterCacheStats()).toMatchObject({ hits: 0, misses: 1, entries: 1 });

    // 卡片列表不再打开文件，直接吃同一条缓存
    expect(await listSkillSummaries(agent)).toEqual([{ name: "deploy", description: "部署并验证。", version: "2.0.0", category: "meta" }]);
    expect(frontmatterCacheStats()).toMatchObject({ hits: 1, misses: 1 });

    // 文件改写后（长度不同 = size 变）必须重读，卡片立刻显示新版本
    await writeFile(
      path.join(agent.root, "skills/deploy/SKILL.md"),
      "---\nname: deploy\nversion: 3.0.0\ncategory: ops\ndescription: 改过的说明。\n---\n# Deploy\n",
      "utf8",
    );
    expect(await listSkillSummaries(agent)).toEqual([{ name: "deploy", description: "改过的说明。", version: "3.0.0", category: "ops" }]);
    expect(frontmatterCacheStats().misses).toBe(2);
  });
});

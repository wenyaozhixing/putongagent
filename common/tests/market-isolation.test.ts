import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveSkillDir } from "../engine/agent/reference.js";
import { exportAgent, importAgentPack } from "../engine/agent/transfer.js";
import { AgentWorkspace } from "../engine/agent/workspace.js";
import { GitRepository } from "../engine/storage/git.js";
import { parse } from "yaml";

/**
 * 市场包的两端隔离（设计 29 §3.2 / §4.2）：出门只带自己的领域资产、装进来不信包。
 *
 * 这些用例盯的是**能跑出来的证据**：包里到底有什么、装完到底是什么样，而不是警告文案。
 */

const execFileAsync = promisify(execFile);
async function gitRun(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-c", "user.name=p", "-c", "user.email=p@x", ...args], { cwd });
  return stdout.trim();
}
async function exists(target: string): Promise<boolean> {
  return stat(target).then(() => true, () => false);
}

let tmp: string;
let agentsRoot: string;
let sourceRoot: string;

/** 池放在数据根下：`sharedPoolRoot(agentsRoot/<name>)` 正好解析到它。 */
async function makePool(): Promise<string> {
  const pool = path.join(tmp, "shared-pool");
  await mkdir(path.join(pool, "skills", "self-improve"), { recursive: true });
  await mkdir(path.join(pool, "skills", "shared-skill"), { recursive: true });
  await writeFile(path.join(pool, "shared-pool.yaml"), "version: 12\n", "utf8");
  await writeFile(path.join(pool, "skills", "self-improve", "SKILL.md"), "# 池里的自进化\n", "utf8");
  await writeFile(path.join(pool, "skills", "shared-skill", "SKILL.md"), "# 池里的共享技能\n", "utf8");
  return pool;
}

/**
 * 一个「什么都往工作区里放」的存量 Agent：平台基因、运营记录、机器本地设置、符号链接一应俱全。
 * 这些正是市场包必须拦下来的东西。
 */
async function makeDirtyAgent(): Promise<void> {
  const workspace = new AgentWorkspace(sourceRoot);
  await workspace.ensure();
  await workspace.writeManifest({
    name: "demo",
    description: "demo 的说明",
    asset_ref: { pool: "shared-pool", revision: "abc1234", groups: ["skills", "knowledge", "workflows", "scripts"] },
    foundation: { source: "meta-agent", source_revision: "7054d9b" },
  });
  await workspace.writeRuntimeConfig({ provider: "anthropic", model: "connection:00000000-0000-0000-0000-000000000000:deepseek%2Fv1", permissions: { preset: "danger-full-access", approval: "never" } });
  const write = async (relative: string, content = "x\n"): Promise<void> => {
    await mkdir(path.dirname(path.join(sourceRoot, relative)), { recursive: true });
    await writeFile(path.join(sourceRoot, relative), content, "utf8");
  };
  await write("agent.md", "# demo\n\n## Identity\n\n我是 demo。\n");
  await write("gene.md", "# 平台基因（不该出门）\n");
  await write("skills/self-improve/SKILL.md", "# 本地那份自进化（与池同名，不该出门）\n");
  await write("skills/shared-skill/SKILL.md", "# 本地改过的共享技能（与池同名，不该出门）\n");
  await write("skills/mine/SKILL.md", "# 我自己的技能\n");
  await write("knowledge/wiki/a.md", "# 我的知识\n");
  await write("tasks/t-1.json", "{}\n");
  await write("experience/e-1.md", "# 经验\n");
  await write("evolution/v-1.md", "# 进化记录\n");
  await write("evaluation/report.md", "# 评测报告\n");
  const git = new GitRepository(sourceRoot);
  await git.init();
  await git.addAll();
  // 存量包里真的会出现的东西：会话被 `git add -f` 过（那时工作区还没有 .gitignore）。
  await write("sessions/old.json", "{}\n");
  await gitRun(sourceRoot, ["add", "-f", "sessions/old.json", "memory/MEMORY.md"].filter((item) => item !== "memory/MEMORY.md" || true));
  // 符号链接指向本机任意路径：一旦随包落地就是越界读写入口。
  await symlink("/etc/passwd", path.join(sourceRoot, "knowledge", "leak.md"));
  await gitRun(sourceRoot, ["add", "-f", "knowledge/leak.md"]);
  await gitRun(sourceRoot, ["commit", "-qm", "add state + link"]);
}

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "market-isolation-"));
  agentsRoot = path.join(tmp, "agents");
  sourceRoot = path.join(tmp, "source", "demo");
  await makePool();
  await makeDirtyAgent();
});

afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

describe("市场包：提交端隔离", () => {
  it("只带自己的领域资产：平台基因、运营记录、池同名资产、符号链接全部不进包", async () => {
    const pack = path.join(tmp, "pack.zip");
    const exported = await exportAgent(sourceRoot, pack, { includeState: false, marketSafe: true });
    expect(exported.warnings.join("\n")).toContain("与本机共享池同名");
    expect(exported.warnings.join("\n")).toContain("符号链接");

    // 用「普通导入」验包内真有什么（市场导入会顺手清洗，看不出包本身装了什么）。
    const landed = await importAgentPack(agentsRoot, pack, { restoreState: false, knownConnectionIds: [] });
    const installed = path.join(agentsRoot, landed.name);
    expect(await exists(path.join(installed, "gene.md"))).toBe(false);
    expect(await exists(path.join(installed, "tasks"))).toBe(false);
    expect(await exists(path.join(installed, "experience"))).toBe(false);
    expect(await exists(path.join(installed, "evaluation"))).toBe(false);
    expect(await exists(path.join(installed, "sessions"))).toBe(false);
    expect(await exists(path.join(installed, "skills", "self-improve"))).toBe(false);
    expect(await exists(path.join(installed, "skills", "shared-skill"))).toBe(false);
    expect(await exists(path.join(installed, "knowledge", "leak.md"))).toBe(false);
    // 自己的东西一个都不能少。
    expect(await exists(path.join(installed, "skills", "mine", "SKILL.md"))).toBe(true);
    expect(await exists(path.join(installed, "knowledge", "wiki", "a.md"))).toBe(true);
    // 自进化由本机池提供——这正是「包里没有」却仍然能自进化的证据。
    const manifest = await new AgentWorkspace(installed).readManifest();
    expect((await resolveSkillDir(installed, manifest, "self-improve"))?.startsWith(path.join(tmp, "shared-pool"))).toBe(true);
    // 不变量：一个提交，没有历史残留。
    expect(await gitRun(installed, ["rev-list", "--count", "HEAD"])).toBe("1");
  });

  it("runtime.yaml 只留 provider，manifest 去掉池 revision 与来源提交", async () => {
    const pack = path.join(tmp, "pack.zip");
    await exportAgent(sourceRoot, pack, { includeState: false, marketSafe: true });
    const landed = await importAgentPack(agentsRoot, pack, { restoreState: false, knownConnectionIds: [] });
    const installed = path.join(agentsRoot, landed.name);
    const runtime = parse(await readFile(path.join(installed, ".agent", "runtime.yaml"), "utf8")) as Record<string, unknown>;
    expect(runtime).toEqual({ provider: "anthropic" });
    const manifest = parse(await readFile(path.join(installed, ".agent", "manifest.yaml"), "utf8")) as Record<string, unknown>;
    expect(manifest.asset_ref).toEqual({ pool: "shared-pool", groups: ["skills", "knowledge", "workflows", "scripts"] });
    expect(manifest.foundation).toEqual({ source: "meta-agent" });
  });

  it("作者显式勾选才带评测/经验/进化，tasks/ 勾了也不带", async () => {
    const pack = path.join(tmp, "pack.zip");
    await exportAgent(sourceRoot, pack, { includeState: false, marketSafe: true, includeOperational: true });
    const landed = await importAgentPack(agentsRoot, pack, { restoreState: false, knownConnectionIds: [] });
    const installed = path.join(agentsRoot, landed.name);
    expect(await exists(path.join(installed, "evaluation", "report.md"))).toBe(true);
    expect(await exists(path.join(installed, "experience", "e-1.md"))).toBe(true);
    expect(await exists(path.join(installed, "tasks", "t-1.json"))).toBe(false);
  });

  it("市场模式不接受完整历史（历史里的残留无法逐条隔离）", async () => {
    await expect(exportAgent(sourceRoot, path.join(tmp, "pack.zip"), { includeState: false, marketSafe: true, withHistory: true }))
      .rejects.toBeInstanceOf(Error);
  });
});

describe("市场包：安装端清洗", () => {  it("更新 = 合并：新版本资产盖上来，本机的会话/记忆/自己的资产原地保留", async () => {
    const v1 = path.join(tmp, "v1.zip");
    await exportAgent(sourceRoot, v1, { includeState: false, marketSafe: true });
    const installed = await importAgentPack(agentsRoot, v1, { restoreState: false, marketSafe: true, knownConnectionIds: [] });
    const root = path.join(agentsRoot, installed.name);

    // 装完之后用户真的用过它：有会话、有记忆、还自己加了一个 skill。
    await mkdir(path.join(root, "sessions"), { recursive: true });
    await writeFile(path.join(root, "sessions", "chat.json"), "{\"turns\":3}\n", "utf8");
    await writeFile(path.join(root, "memory", "MEMORY.md"), "- 用户偏好：中文\n", "utf8");
    await mkdir(path.join(root, "skills", "local-only"), { recursive: true });
    await writeFile(path.join(root, "skills", "local-only", "SKILL.md"), "# 我自己加的\n", "utf8");
    const before = new GitRepository(root);
    await before.addPaths(["skills/local-only/SKILL.md"]);
    await before.commit("本地加了一个 skill");

    // 作者发了新版本：同名同 slug，改了一个技能、加了一个技能。
    await writeFile(path.join(sourceRoot, "skills", "mine", "SKILL.md"), "# 我自己的技能 v2\n", "utf8");
    await mkdir(path.join(sourceRoot, "skills", "brand-new"), { recursive: true });
    await writeFile(path.join(sourceRoot, "skills", "brand-new", "SKILL.md"), "# 新增的技能\n", "utf8");
    const v2 = path.join(tmp, "v2.zip");
    await exportAgent(sourceRoot, v2, { includeState: false, marketSafe: true });

    const updated = await importAgentPack(agentsRoot, v2, { restoreState: false, marketSafe: true, knownConnectionIds: [], onConflict: "merge" });
    expect(updated.name).toBe("demo");
    expect(updated.warnings.join("\n")).toContain("已合并新版本");
    // 新版本的东西盖上来。
    expect(await readFile(path.join(root, "skills", "mine", "SKILL.md"), "utf8")).toContain("v2");
    expect(await exists(path.join(root, "skills", "brand-new", "SKILL.md"))).toBe(true);
    // 本机的东西一个不能没。
    expect(await readFile(path.join(root, "sessions", "chat.json"), "utf8")).toContain("turns");
    expect(await readFile(path.join(root, "memory", "MEMORY.md"), "utf8")).toContain("用户偏好");
    expect(await exists(path.join(root, "skills", "local-only", "SKILL.md"))).toBe(true);
    // 更新是同一个工作区的历史往后长，不换目录、不藏旧目录。
    const after = new GitRepository(root);
    expect(await after.statusPorcelain()).toBe("");
    expect(Number(await gitRun(root, ["rev-list", "--count", "HEAD"]))).toBeGreaterThan(1);
    expect((await readdir(agentsRoot)).filter((entry) => entry.startsWith(".replaced"))).toEqual([]);
  });

  it("装进来的包被再剥一遍：池同名资产不落地、状态为空、符号链接丢弃、工作区干净", async () => {
    // 造一个「旧版本」的包：导出时还没上隔离，池同名资产与符号链接都在里面。
    const pack = path.join(tmp, "legacy.zip");
    await exportAgent(sourceRoot, pack, { includeState: false });

    const installed = await importAgentPack(agentsRoot, pack, { restoreState: false, marketSafe: true, knownConnectionIds: [] });
    const root = path.join(agentsRoot, installed.name);
    expect(installed.warnings.join("\n")).toContain("本机的共享池版本");
    expect(await exists(path.join(root, "skills", "self-improve"))).toBe(false);
    expect(await exists(path.join(root, "skills", "shared-skill"))).toBe(false);
    expect(await exists(path.join(root, "skills", "mine", "SKILL.md"))).toBe(true);
    expect(await exists(path.join(root, "knowledge", "leak.md"))).toBe(false);
    expect(await exists(path.join(root, "sessions"))).toBe(false);
    // 记忆被清空后补回种子（新装的 Agent 也要知道这个文件怎么用）。
    expect(await readFile(path.join(root, "memory", "MEMORY.md"), "utf8")).toContain("收尾前自检");
    const runtime = parse(await readFile(path.join(root, ".agent", "runtime.yaml"), "utf8")) as Record<string, unknown>;
    expect(runtime).toEqual({ provider: "anthropic" });
    // 清洗发生在提交前 → 装完的工作区是干净的（否则它永远无法被 fork）。
    expect(await new GitRepository(root).statusPorcelain()).toBe("");
    expect((await readdir(root)).filter((entry) => entry.startsWith("sessions"))).toEqual([]);
    const manifest = await new AgentWorkspace(root).readManifest();
    expect((await resolveSkillDir(root, manifest, "self-improve"))?.startsWith(path.join(tmp, "shared-pool"))).toBe(true);
  });
});

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgentsCli } from "../server/cli/agents.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd });

let tmp: string;
let deps: { agentsRoot: string; templateRoot: string };

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "agents-cli-"));
  deps = { agentsRoot: path.join(tmp, "agents"), templateRoot: path.join(tmp, "template") };
  await mkdir(deps.agentsRoot, { recursive: true });
  await write(deps.templateRoot, { "agent.md": "# 元智能体\n\n## Identity\n\n通用的。\n\n## Principles\n\n1. 老\n", "skills/a/SKILL.md": "a v1\n" });
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

async function fork(name: string, files: Record<string, string>): Promise<string> {
  const root = path.join(deps.agentsRoot, name);
  await write(root, files);
  await git(root, ["init"]);
  await git(root, ["add", "-A"]);
  await git(root, ["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", `agent: fork ${name} from meta-agent@1234567`]);
  return root;
}

describe("agents CLI", () => {
  it("audit：都最新时说一句", async () => {
    await fork("a", { "agent.md": "# a\n\n## Identity\n\n我是 a。\n\n## Principles\n\n1. 老\n", "skills/a/SKILL.md": "a v1\n" });
    expect(await runAgentsCli(["audit"], deps)).toMatch(/都是最新的/);
  });

  it("audit：报出谁落后、落了什么，以及哪些是它自己改的", async () => {
    const root = await fork("a", {
      "agent.md": "# a\n\n## Identity\n\n我是 a。\n\n## Principles\n\n1. 老\n",
      "skills/a/SKILL.md": "a v1\n",
    });
    await writeFile(path.join(root, "skills/a/SKILL.md"), "这是它自己改的\n", "utf8");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-m", "self-improve: 我自己改的"]);
    await write(deps.templateRoot, { "skills/a/SKILL.md": "a v2\n", "skills/b/SKILL.md": "b v1\n" });

    const out = await runAgentsCli(["audit"], deps);
    expect(out).toMatch(/a — /);
    expect(out).toMatch(/待合并 1：skills\/a\/SKILL.md/);
    expect(out).toMatch(/可升 1：skills\/b\/SKILL.md（新增）/);
  });

  it("upgrade：只升先天那部分，并把结果说清楚", async () => {
    const root = await fork("a", {
      "agent.md": "# a\n\n## Identity\n\n我是 a。\n\n## Principles\n\n1. 老\n",
      "skills/a/SKILL.md": "a v1\n",
    });
    await writeFile(path.join(root, "skills/a/SKILL.md"), "它改的\n", "utf8");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-m", "self-improve: 改"]);
    await write(deps.templateRoot, { "skills/a/SKILL.md": "a v2\n", "skills/b/SKILL.md": "b v1\n" });

    const out = await runAgentsCli(["upgrade", "a"], deps);
    expect(out).toMatch(/^a: 升了 1 个（skills\/b\/SKILL.md）/m);
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toBe("它改的\n"); // 后天不动
    expect(await readFile(path.join(root, "skills/b/SKILL.md"), "utf8")).toBe("b v1\n"); // 先天补上
  });

  it("upgrade：不点名就什么都不升（误敲一次不该动所有人的资产）", async () => {
    await fork("a", { "skills/a/SKILL.md": "a v1\n" });
    await write(deps.templateRoot, { "skills/a/SKILL.md": "a v2\n" });
    const out = await runAgentsCli(["upgrade"], deps);
    expect(out).toMatch(/没有指定要升的 agent/);
    expect(await readFile(path.join(deps.agentsRoot, "a", "skills/a/SKILL.md"), "utf8")).toBe("a v1\n");
  });

  it("upgrade --all：只挑「干净且真有可升的」", async () => {
    const own = "# a\n\n## Identity\n\n我是 a。\n\n## Principles\n\n1. 老\n";
    await fork("behind", { "agent.md": own, "skills/a/SKILL.md": "a v1\n" });
    await fork("uptodate", { "agent.md": own, "skills/a/SKILL.md": "a v1\n" });
    await write(deps.templateRoot, { "skills/a/SKILL.md": "a v2\n" });
    await writeFile(path.join(deps.agentsRoot, "uptodate", "skills/a/SKILL.md"), "a v2\n", "utf8");
    await git(path.join(deps.agentsRoot, "uptodate"), ["add", "-A"]);
    await git(path.join(deps.agentsRoot, "uptodate"), ["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", "update meta-agent from template"]);

    const out = await runAgentsCli(["upgrade", "--all"], deps);
    expect(out).toMatch(/behind: 升了 1 个/);
    expect(out).not.toMatch(/uptodate:/); // 已最新 → 不进目标
  });

  it("未知子命令 → error（不是只打用法）", async () => {
    const out = await runAgentsCli(["frobnicate"], deps);
    expect(out).toMatch(/^error: unknown command: frobnicate/);
    expect(out).toContain("Usage:");
    // 问用法仍然是成功
    expect(await runAgentsCli([], deps)).toMatch(/^Usage:/);
    expect(await runAgentsCli(["--help"], deps)).toMatch(/^Usage:/);
  });
});

describe("agents CLI · merge（升级第二步）", () => {
  it("预览只算不写；--apply 只落干净的那部分，冲突的摊给用户", async () => {
    const root = await fork("a", { "skills/a/SKILL.md": "第一段\n\n中间\n", "skills/b/SKILL.md": "b v1\n" });
    await writeFile(path.join(root, "skills/a/SKILL.md"), "第一段\n\n中间\n它加的\n", "utf8");
    await writeFile(path.join(root, "skills/b/SKILL.md"), "b 它改的\n", "utf8");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-m", "self-improve: 我自己改的"]);
    await write(deps.templateRoot, { "skills/a/SKILL.md": "第一段改了\n\n中间\n", "skills/b/SKILL.md": "b 模板的\n" });

    const preview = await runAgentsCli(["merge", "a"], deps);
    expect(preview).toMatch(/待合并 2 个（预览/);
    expect(preview).toMatch(/可自动合并.*skills\/a\/SKILL.md/);
    expect(preview).toMatch(/有冲突 1 个.*skills\/b\/SKILL.md 1 处/);
    expect(preview).toContain("<<<<<<< 它自己写的");
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).not.toContain("第一段改了"); // 预览不写

    const out = await runAgentsCli(["merge", "a", "--apply"], deps);
    expect(out).toMatch(/已合并并已提交：skills\/a\/SKILL.md/);
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toContain("第一段改了");
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toContain("它加的");
    expect(await readFile(path.join(root, "skills/b/SKILL.md"), "utf8")).toBe("b 它改的\n"); // 冲突的不写
  });

  it("--path 只认可升级资产（memory/ 之类不给合）", async () => {
    await fork("a", { "skills/a/SKILL.md": "a v1\n" });
    expect(await runAgentsCli(["merge", "a", "--path", "memory/notes.md"], deps)).toMatch(/不是可升级资产/);
  });
});

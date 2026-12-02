import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createUnitPerimeter } from "../server/workflow/perimeter.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@x", ...args], { cwd });
  return stdout;
}

interface Fixture {
  root: string;
  workflowFile: string;
  approved: string[];
  perimeter: Awaited<ReturnType<typeof createUnitPerimeter>>;
}

async function fixture(approved: string[] = []): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), "perimeter-test-"));
  roots.push(root);
  await git(root, "init", "-q");
  await writeFile(path.join(root, "agent.md"), "v1\n", "utf8");
  await writeFile(path.join(root, "other.md"), "v1\n", "utf8");
  await writeFile(path.join(root, "workflow.yaml"), "name: demo\n", "utf8");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "seed");
  const workflowFile = path.join(root, "workflow.yaml");
  const perimeter = await createUnitPerimeter({ gitRoot: root, workflowFile, approvedPaths: async () => approved });
  return { root, workflowFile, approved, perimeter };
}

describe("每步之后的围栏", () => {
  it("没有提交这一步就算过", async () => {
    const { root, perimeter } = await fixture();
    await writeFile(path.join(root, "agent.md"), "v2\n", "utf8");
    expect(await perimeter.check("any")).toEqual({ ok: true });
  });

  it("提交的文件都在批准范围里就过", async () => {
    const { root, perimeter } = await fixture(["agent.md"]);
    await writeFile(path.join(root, "agent.md"), "v2\n", "utf8");
    await git(root, "add", "agent.md");
    await git(root, "commit", "-q", "-m", "self-improve: 改 agent.md");
    expect(await perimeter.check("commit")).toEqual({ ok: true });
  });

  it("提交了批准范围之外的文件就判失败，并点名那个文件", async () => {
    const { root, perimeter } = await fixture(["agent.md"]);
    await writeFile(path.join(root, "agent.md"), "v2\n", "utf8");
    await writeFile(path.join(root, "other.md"), "v2\n", "utf8");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "self-improve: 顺带改了别的");
    const verdict = await perimeter.check("commit");
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("other.md");
  });

  it("没有任何批准时，一次提交也不能过", async () => {
    const { root, perimeter } = await fixture([]);
    await writeFile(path.join(root, "agent.md"), "v2\n", "utf8");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "self-improve: 没人批");
    expect((await perimeter.check("commit")).ok).toBe(false);
  });

  it("改写历史（不是快进）判失败", async () => {
    const { root, approved, perimeter } = await fixture(["agent.md"]);
    await writeFile(path.join(root, "agent.md"), "v2\n", "utf8");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "self-improve: 一");
    expect(await perimeter.check("c1")).toEqual({ ok: true });
    // 用 --amend 把上一条提交换掉：内容还在批准范围里，但历史被改写了。
    await writeFile(path.join(root, "agent.md"), "v3\n", "utf8");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "--amend", "-m", "self-improve: 改写");
    expect(approved).toEqual(["agent.md"]);
    const verdict = await perimeter.check("c2");
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("历史");
  });

  it("运行期间工作流定义被改过，本轮作废", async () => {
    const { root, workflowFile, perimeter } = await fixture();
    expect(await perimeter.check("u1")).toEqual({ ok: true });
    await writeFile(workflowFile, "name: demo\nunits: []\n", "utf8");
    const verdict = await perimeter.check("u2");
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("工作流定义");
    await writeFile(path.join(root, "unused.md"), "x\n", "utf8");
  });

  it("不是 git 仓库时不做判定（没有「提交」可言）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "perimeter-nogit-"));
    roots.push(root);
    const workflowFile = path.join(root, "workflow.yaml");
    await writeFile(workflowFile, "name: demo\n", "utf8");
    const perimeter = await createUnitPerimeter({ gitRoot: root, workflowFile, approvedPaths: async () => [] });
    expect(await perimeter.check("u1")).toEqual({ ok: true });
  });
});

describe("提交归属：别的进程的提交不能算到本轮头上", () => {
  async function owned(approved: string[]): Promise<{ root: string; own: Set<string>; perimeter: Awaited<ReturnType<typeof createUnitPerimeter>> }> {
    const root = await mkdtemp(path.join(os.tmpdir(), "perimeter-own-"));
    roots.push(root);
    await git(root, "init", "-q");
    await writeFile(path.join(root, "agent.md"), "v1\n", "utf8");
    await writeFile(path.join(root, "other.md"), "v1\n", "utf8");
    await writeFile(path.join(root, "workflow.yaml"), "name: demo\n", "utf8");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "seed");
    const own = new Set<string>();
    const perimeter = await createUnitPerimeter({ gitRoot: root, workflowFile: path.join(root, "workflow.yaml"), approvedPaths: async () => approved, ownCommits: () => own });
    return { root, own, perimeter };
  }

  it("本轮自己提交的、且在批准范围内：过", async () => {
    const { root, own, perimeter } = await owned(["agent.md"]);
    await writeFile(path.join(root, "agent.md"), "v2\n", "utf8");
    await git(root, "add", "agent.md");
    await git(root, "commit", "-q", "-m", "self-improve: 改 agent.md");
    own.add((await git(root, "rev-parse", "HEAD")).trim());
    expect(await perimeter.check("commit")).toEqual({ ok: true });
  });

  it("本轮登记了提交，但盘上冒出另一条不是本轮的：判「无法归因」，不判「越界」", async () => {
    const { root, perimeter } = await owned(["agent.md"]);
    await writeFile(path.join(root, "other.md"), "v2\n", "utf8");
    await git(root, "add", "other.md");
    await git(root, "commit", "-q", "-m", "另一个会话顺手提交的");
    const verdict = await perimeter.check("commit");
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("不是本轮产生的提交");
    // 关键：不能报成「越界」——那是流程作者的问题，而这里是有别的进程在动手。
    expect(verdict.detail).not.toContain("不在批准范围内");
  });

  it("同一区间里既有本轮的提交又有别人的：一并判无法归因", async () => {
    const { root, own, perimeter } = await owned(["agent.md"]);
    await writeFile(path.join(root, "agent.md"), "v2\n", "utf8");
    await git(root, "add", "agent.md");
    await git(root, "commit", "-q", "-m", "self-improve: 改 agent.md");
    own.add((await git(root, "rev-parse", "HEAD")).trim());
    await writeFile(path.join(root, "other.md"), "v2\n", "utf8");
    await git(root, "add", "other.md");
    await git(root, "commit", "-q", "-m", "另一个会话顺手提交的");
    const verdict = await perimeter.check("commit");
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("不是本轮产生的提交");
  });
});

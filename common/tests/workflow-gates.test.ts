import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeAdapter } from "../engine/runtime/types.js";
import { DETERMINISTIC_CHECKS, verificationScripts, type GateContext, type GateEnvironment } from "../server/workflow/gates.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-gate-test-"));
  roots.push(root);
  return root;
}

function environment(root: string): GateEnvironment {
  return { agentRoot: root, sessionId: "session-1", gitRoot: root, baseRevision: "abc1234", runtime: {} as RuntimeAdapter, connections: [] };
}

const context: GateContext = {
  check: "tests_pass",
  unit: { id: "verify" },
  workflow: { name: "demo", units: [] },
  actionOutput: "",
  variables: {},
};

describe("tests_pass gate", () => {
  it("asks for the scripts a repository actually declares, in typecheck → test order", () => {
    expect(verificationScripts({ typecheck: "tsc --noEmit", test: "vitest run" })).toEqual(["typecheck", "test"]);
    expect(verificationScripts({ test: "vitest run" })).toEqual(["test"]);
    expect(verificationScripts({ lint: "eslint ." })).toEqual([]);
    expect(verificationScripts(undefined)).toEqual([]);
    // 空字符串不是命令：当成「有这个脚本」会让平台跑一次 `npm run test` 然后拿到 npm 的报错。
    expect(verificationScripts({ test: "   " })).toEqual([]);
  });

  it("fails loudly when the repository has no way to verify itself", async () => {
    const root = await tempRoot();
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "x", scripts: { lint: "eslint ." } }), "utf8");
    const result = await DETERMINISTIC_CHECKS.tests_pass!(context, environment(root));
    expect(result.verdict).toBe("FAIL");
    expect(result.detail).toContain("typecheck / test");
  });

  it("fails on an unreadable package.json instead of guessing it is fine", async () => {
    const root = await tempRoot();
    await writeFile(path.join(root, "package.json"), "{ not json", "utf8");
    const result = await DETERMINISTIC_CHECKS.tests_pass!(context, environment(root));
    expect(result.verdict).toBe("FAIL");
    expect(result.detail).toContain("不是合法 JSON");
  });

  it("falls back to the asset validation for a workspace that has no package.json", async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, "skills"), { recursive: true });
    // 一个没有 agent.md / manifest 的目录不是合法工作区：这一步不能因为"没有测试"就默认通过。
    const result = await DETERMINISTIC_CHECKS.tests_pass!(context, environment(root));
    expect(result.verdict).toBe("FAIL");
    expect(result.detail).toContain("资产校验失败");
  });
});

describe("repo_clean / step_artifact", () => {
  async function gitRepo(): Promise<string> {
    const root = await tempRoot();
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    await run("git", ["-C", root, "init", "-q"]);
    await run("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init", "--allow-empty"]);
    return root;
  }

  it("repo_clean 在脏树上判 FAIL——`git status --porcelain` 命令节点在脏树上也退 0，那条老写法是假检查", async () => {
    const root = await gitRepo();
    const clean = await DETERMINISTIC_CHECKS.repo_clean!({ ...context, check: "repo_clean" }, environment(root));
    expect(clean.verdict).toBe("PASS");

    await writeFile(path.join(root, "wip.txt"), "x\n", "utf8");
    const dirty = await DETERMINISTIC_CHECKS.repo_clean!({ ...context, check: "repo_clean" }, environment(root));
    expect(dirty.verdict).toBe("FAIL");
    expect(dirty.detail).toContain("wip.txt");
  });

  it("step_artifact 只认平台推出的那个文件：没落盘就没做完", async () => {
    const root = await gitRepo();
    const unit = { id: "propose" };
    const workflow = { id: "wf", name: "wf", units: [] };
    const missing = await DETERMINISTIC_CHECKS.step_artifact!({ ...context, unit, workflow }, environment(root));
    expect(missing.verdict).toBe("FAIL");

    const file = path.join(root, "sessions", "attachments", "session-1", "wf-propose.yaml");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "plan: 改 3 个文件\n", "utf8");
    const written = await DETERMINISTIC_CHECKS.step_artifact!({ ...context, unit, workflow }, environment(root));
    expect(written.verdict).toBe("PASS");
  });
});

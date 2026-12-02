import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { captureDirtyPaths, loadRollbackBaseline, parseStatusZ, rollbackChanges } from "../server/workflow/rollback.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function git(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", root, ...args]);
  return stdout;
}

/** 除 run 目录（本轮的记录，本就该留着）之外的脏路径。 */
async function dirty(root: string): Promise<string[]> {
  return (await git(root, "status", "--porcelain"))
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter((line) => line.length > 0 && line !== "sessions/" && !line.startsWith("sessions/"));
}

/** 一个已经有提交的小仓库：`keep.txt` 和目录 `docs/` 都已跟踪。 */
async function repo(): Promise<{ root: string; runDir: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-rollback-"));
  roots.push(root);
  await git(root, "init", "-q");
  await git(root, "config", "user.name", "test");
  await git(root, "config", "user.email", "test@localhost");
  await writeFile(path.join(root, "keep.txt"), "original\n", "utf8");
  await mkdir(path.join(root, "docs"), { recursive: true });
  await writeFile(path.join(root, "docs", "设计.md"), "原始内容\n", "utf8");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  const runDir = path.join(root, "sessions", "workflow-runs", "session-1");
  await mkdir(runDir, { recursive: true });
  return { root, runDir };
}

describe("parseStatusZ", () => {
  it("keeps non-ASCII paths byte-for-byte instead of git's escaped --short form", () => {
    const entries = parseStatusZ(" M docs/设计.md\0?? 新文件.txt\0");
    expect(entries).toEqual([
      { path: "docs/设计.md", status: " M" },
      { path: "新文件.txt", status: "??" },
    ]);
  });

  it("skips the original name that follows a rename record", () => {
    // `R ` 记录后面紧跟原路径那条记录：新名字才是要处理的路径。
    expect(parseStatusZ("R  b.txt\0a.txt\0")).toEqual([{ path: "b.txt", status: "R " }]);
  });
});

describe("rollbackChanges", () => {
  it("restores tracked edits and quarantines new files, without touching history", async () => {
    const { root, runDir } = await repo();
    const head = (await git(root, "rev-parse", "HEAD")).trim();
    const baseline = await captureDirtyPaths(root);

    await writeFile(path.join(root, "keep.txt"), "changed\n", "utf8");
    await writeFile(path.join(root, "docs", "设计.md"), "改过的内容\n", "utf8");
    await writeFile(path.join(root, "new.txt"), "brand new\n", "utf8");
    await mkdir(path.join(root, "newdir"), { recursive: true });
    await writeFile(path.join(root, "newdir", "inner.txt"), "inner\n", "utf8");

    const outcome = await rollbackChanges({ gitRoot: root, runDir, baseline });

    expect(outcome.ok).toBe(true);
    expect(outcome.reverted.sort()).toEqual(["docs/设计.md", "keep.txt"]);
    // 未跟踪目录被 git 折叠成一条（`newdir/`）：整目录搬走，里面不留残渣。
    expect(outcome.quarantined.sort()).toEqual(["new.txt", "newdir/"]);
    // 工作区回到干净；新文件不是被删掉，而是搬进了隔离目录（可捞回来）。
    expect(await dirty(root)).toEqual([]);
    expect(await readFile(path.join(root, "keep.txt"), "utf8")).toBe("original\n");
    expect(await readFile(path.join(outcome.dir!, "files", "new.txt"), "utf8")).toBe("brand new\n");
    // 证据：改动前的内容留在补丁里；历史（HEAD）一动不动。
    expect(await readFile(path.join(outcome.dir!, "changes.patch"), "utf8")).toContain("-original");
    expect((await git(root, "rev-parse", "HEAD")).trim()).toBe(head);
  });

  it("never touches paths that were already dirty when the run started", async () => {
    const { root, runDir } = await repo();
    await writeFile(path.join(root, "keep.txt"), "someone else's work in progress\n", "utf8");
    const baseline = await captureDirtyPaths(root);

    await writeFile(path.join(root, "docs", "设计.md"), "this run's change\n", "utf8");
    const outcome = await rollbackChanges({ gitRoot: root, runDir, baseline });

    expect(outcome.skipped).toEqual(["keep.txt"]);
    // 别人的半成品原样留着——回退整个工作区会把并发会话的改动一起抹掉。
    expect(await readFile(path.join(root, "keep.txt"), "utf8")).toBe("someone else's work in progress\n");
    expect(await readFile(path.join(root, "docs", "设计.md"), "utf8")).toBe("原始内容\n");
  });

  it("reports 'nothing to roll back' instead of failing on a clean tree", async () => {
    const { root, runDir } = await repo();
    const outcome = await rollbackChanges({ gitRoot: root, runDir, baseline: [] });
    expect(outcome.ok).toBe(true);
    expect(outcome.reverted).toEqual([]);
    expect(outcome.quarantined).toEqual([]);
    expect(outcome.dir).toBeUndefined();
  });

  it("stages a brand-new file out of the index as well as off the disk", async () => {
    const { root, runDir } = await repo();
    await writeFile(path.join(root, "staged.txt"), "staged\n", "utf8");
    await git(root, "add", "staged.txt");

    const outcome = await rollbackChanges({ gitRoot: root, runDir, baseline: [] });

    expect(outcome.ok).toBe(true);
    expect(await dirty(root)).toEqual([]);
    expect(outcome.quarantined).toEqual(["staged.txt"]);
  });
});

describe("loadRollbackBaseline", () => {
  it("reuses the baseline recorded at the start of the run instead of re-snapshotting", async () => {
    const { root, runDir } = await repo();
    const first = await loadRollbackBaseline(root, runDir);
    expect(first).toEqual([]);
    // run 跑到一半失败：这时工作区已经脏了，重拍会把本轮改动当成「开跑前就有」，回退从此失效。
    await writeFile(path.join(root, "keep.txt"), "this run's change\n", "utf8");
    expect(await loadRollbackBaseline(root, runDir)).toEqual([]);
    const stored = JSON.parse(await readFile(path.join(runDir, "rollback-baseline.json"), "utf8")) as { paths: string[] };
    expect(stored.paths).toEqual([]);
  });
});

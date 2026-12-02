import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { acquireRunLock, RunLockBusyError } from "../server/workflow/lock.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function repo(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "run-lock-"));
  roots.push(root);
  await execFileAsync("git", ["init", "-q"], { cwd: root });
  return root;
}

describe("一个仓库同时只跑一个 run", () => {
  it("第二次拿锁直接失败，并报出是谁在占着", async () => {
    const root = await repo();
    const first = await acquireRunLock({ gitRoot: root, sessionId: "s1", workflow: "self-evolve" });
    try {
      const error = await acquireRunLock({ gitRoot: root, sessionId: "s2", workflow: "dev-iteration" }).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(RunLockBusyError);
      expect((error as Error).message).toContain("self-evolve");
      expect((error as Error).message).toContain("s1");
    } finally {
      await first.release();
    }
    // 释放之后同一仓库能再拿到，锁不是一次性的。
    const again = await acquireRunLock({ gitRoot: root, sessionId: "s3", workflow: "self-evolve" });
    await again.release();
  });

  it("锁文件在 git 目录里，不会出现在工作树", async () => {
    const root = await repo();
    const lock = await acquireRunLock({ gitRoot: root, sessionId: "s1", workflow: "w" });
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: root });
    expect(stdout.trim()).toBe("");
    expect(lock.file).toContain(".git");
    await lock.release();
  });

  it("持有者进程已经不在（僵死锁）→ 回收后能拿到", async () => {
    const root = await repo();
    const stale = await acquireRunLock({ gitRoot: root, sessionId: "dead", workflow: "w" });
    const holder = JSON.parse(await readFile(stale.file, "utf8")) as Record<string, unknown>;
    // 伪造一个本机不存在的 pid：本机进程用信号 0 探活，死的就是僵死锁。
    await writeFile(stale.file, `${JSON.stringify({ ...holder, pid: 2147483646, sessionId: "ghost" })}\n`, "utf8");
    const lock = await acquireRunLock({ gitRoot: root, sessionId: "s2", workflow: "w" });
    expect(JSON.parse(await readFile(lock.file, "utf8"))).toMatchObject({ sessionId: "s2" });
    // 原来的持有者释放时不能删掉别人接手的锁。
    await stale.release();
    expect(JSON.parse(await readFile(lock.file, "utf8"))).toMatchObject({ sessionId: "s2" });
    await lock.release();
  });

  it("不是 git 仓库也能互斥（锁落到临时目录）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "run-lock-nogit-"));
    roots.push(root);
    const lock = await acquireRunLock({ gitRoot: root, sessionId: "s1", workflow: "w" });
    try {
      await expect(acquireRunLock({ gitRoot: root, sessionId: "s2", workflow: "w" })).rejects.toBeInstanceOf(RunLockBusyError);
    } finally {
      await lock.release();
    }
  });
});

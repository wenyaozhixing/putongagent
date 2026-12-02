import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitRepository } from "../engine/storage/index.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function gitConfig(root: string): Promise<void> {
  await execFileAsync("git", ["config", "user.name", "test"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: root });
}

afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("GitRepository", () => {
  it("initializes, reports status, commits and restores", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-storage-"));
    roots.push(root);
    const repo = new GitRepository(root);
    await repo.init();
    await gitConfig(root);
    await mkdir(path.join(root, "knowledge"), { recursive: true });

    expect((await repo.status()).clean).toBe(true);
    await writeFile(path.join(root, "agent.md"), "v1", "utf8");
    expect((await repo.status()).clean).toBe(false);
    await repo.addAll();
    const first = await repo.commit("initial agent");
    expect(await repo.currentRevision()).toBe(first);
    expect((await repo.status()).clean).toBe(true);

    await writeFile(path.join(root, "agent.md"), "v2", "utf8");
    await repo.addAll();
    const second = await repo.commit("update agent");
    expect(second).not.toBe(first);

    await repo.restore(first);
    expect(await readFile(path.join(root, "agent.md"), "utf8")).toBe("v1");
  });

  it("surfaces git errors for a non-repository", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-storage-"));
    roots.push(root);
    const repo = new GitRepository(root);
    await expect(repo.currentRevision()).rejects.toThrow("git rev-parse HEAD failed");
  });

  it("commits only the named paths, leaving other staged work alone", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-storage-"));
    roots.push(root);
    const repo = new GitRepository(root);
    await repo.init();
    await gitConfig(root);
    await mkdir(path.join(root, "knowledge"), { recursive: true });
    await writeFile(path.join(root, "knowledge", "keep.txt"), "keep", "utf8");
    await writeFile(path.join(root, "knowledge", "pin.txt"), "v1", "utf8");
    await repo.addAll();
    await repo.commit("initial");

    // Both files change; only `pin.txt` is committed, so the other stays dirty for its own owner.
    await writeFile(path.join(root, "knowledge", "pin.txt"), "v2", "utf8");
    await writeFile(path.join(root, "knowledge", "keep.txt"), "changed", "utf8");
    const revision = await repo.commitPaths("pin", ["knowledge/pin.txt"]);
    expect(revision).toBeDefined();
    const status = await repo.status();
    expect(status.clean).toBe(false);
    expect(status.output).toContain("keep.txt");
    expect(status.output).not.toContain("pin.txt");
  });

  it("does not commit when the named paths already match HEAD", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-storage-"));
    roots.push(root);
    const repo = new GitRepository(root);
    await repo.init();
    await gitConfig(root);
    await mkdir(path.join(root, "knowledge"), { recursive: true });
    await writeFile(path.join(root, "knowledge", "pin.txt"), "v1", "utf8");
    await repo.addAll();
    const first = await repo.commit("initial");

    expect(await repo.commitPaths("no-op", ["knowledge/pin.txt"])).toBeUndefined();
    expect(await repo.currentRevision()).toBe(first);
  });

  it("shows every new file to a reviewer, states its size, and marks what was clipped", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-storage-"));
    roots.push(root);
    const repo = new GitRepository(root);
    await repo.init();
    await gitConfig(root);
    await mkdir(path.join(root, "knowledge"), { recursive: true });
    await writeFile(path.join(root, "knowledge", "tracked.txt"), "v1", "utf8");
    await repo.addAll();
    await repo.commit("initial");

    await writeFile(path.join(root, "knowledge", "tracked.txt"), "v2", "utf8");
    await writeFile(path.join(root, "knowledge", "small-new.txt"), "hello", "utf8");
    await writeFile(path.join(root, "knowledge", "big-new.txt"), "x".repeat(3_000), "utf8");

    // A tight budget: the tracked diff must not swallow the report and hide the brand-new files,
    // which is what the panel actually has to judge.
    const diff = await repo.reviewDiff(1_200);
    expect(diff).toContain("small-new.txt");
    expect(diff).toContain("hello");
    expect(diff).toContain("big-new.txt");
    expect(diff).toContain("共 3000 字符"); // total size is always stated
    expect(diff).toMatch(/其余 \d+ 字符未显示/); // a clipped file says so, instead of looking complete
    expect(diff.length).toBeLessThanOrEqual(1_200);
  });

  /**
   * `currentRevision()` 走「读 .git 文件」而不是起一个 git 进程，所以它必须与 `git rev-parse HEAD`
   * **逐字一致**：松散 ref、被 `gc` 收进 packed-refs 之后、以及每次新提交之后。
   */
  it("HEAD 的提交号按文件读出，与 git rev-parse 逐字一致（含 packed-refs 与新提交）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-storage-"));
    roots.push(root);
    const repo = new GitRepository(root);
    await repo.init();
    await gitConfig(root);
    const revParse = async () => (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();

    await writeFile(path.join(root, "agent.md"), "v1", "utf8");
    await repo.addAll();
    await repo.commit("initial");
    expect(await repo.currentRevision()).toBe(await revParse());

    // 提交之后必须立刻可见：不许拿缓存糊（审计基线与 fork 快照都读这个值）
    await writeFile(path.join(root, "agent.md"), "v2", "utf8");
    await repo.addAll();
    await repo.commit("update");
    expect(await repo.currentRevision()).toBe(await revParse());

    // gc 把松散 ref 收进 packed-refs 之后仍要读得对（这一步真删掉了 .git/refs/heads/<branch>）
    await execFileAsync("git", ["pack-refs", "--all", "--prune"], { cwd: root });
    expect(await readFile(path.join(root, ".git", "packed-refs"), "utf8")).toContain(await revParse());
    expect(await repo.currentRevision()).toBe(await revParse());
  });

  it("分离 HEAD 时也读得对（HEAD 里直接是提交号）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-storage-"));
    roots.push(root);
    const repo = new GitRepository(root);
    await repo.init();
    await gitConfig(root);
    await writeFile(path.join(root, "agent.md"), "v1", "utf8");
    await repo.addAll();
    const first = await repo.commit("initial");
    await writeFile(path.join(root, "agent.md"), "v2", "utf8");
    await repo.addAll();
    await repo.commit("update");
    await execFileAsync("git", ["checkout", "--detach", first], { cwd: root });
    expect(await repo.currentRevision()).toBe(first);
  });
});

import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRepository } from "../engine/agent/repository.js";

/**
 * 上架那一步（临时目录 rename 成正式目录）在 Windows 上会被「别的进程正拿着句柄」打断：
 * 目录里刚被 git 写了一整棵新树，实时扫描/索引/备份都是几十毫秒的临时占用，`MoveFileEx` 直接回
 * EPERM/EACCES/EBUSY。2026-10-29 的事故就是一次这样的瞬时占用让整次创建回滚、弹窗只显示
 * `EPERM ... rename`。
 *
 * Linux 上没法真的复现「另一个进程占着句柄」，但可以用同一个错误码制造同样的现场：把 Agents 根
 * 目录改成只读（非 root），rename 就回 EACCES——和 EPERM 在 `withLockRetry` 里是同一个判定分支。
 */

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await chmod(root, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

/** root 无视目录权限，制造不出 EACCES 现场——那种环境跳过（CI 与本地都是普通用户）。 */
const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

interface Fixture {
  agentsRoot: string;
  tempRoot: string;
  destination: string;
  /** `publish` 是私有步骤：这里只测它本身，不为了测试去改生产可见性。 */
  publish: (tempRoot: string, destination: string, name: string) => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const agentsRoot = await mkdtemp(path.join(os.tmpdir(), "publish-retry-"));
  roots.push(agentsRoot);
  const tempRoot = path.join(agentsRoot, ".creating-demo");
  await mkdir(tempRoot, { recursive: true });
  const repository = new AgentRepository(agentsRoot);
  return {
    agentsRoot,
    tempRoot,
    destination: path.join(agentsRoot, "demo"),
    publish: (from, to, name) => (repository as unknown as { publish: Fixture["publish"] }).publish(from, to, name),
  };
}

describe.skipIf(asRoot)("publish：改名撞上占用时的退避重试", () => {
  it("瞬时占用（几十毫秒）被重试挡掉，创建不再因为一次扫描而回滚", async () => {
    const { agentsRoot, tempRoot, destination, publish } = await fixture();
    await chmod(agentsRoot, 0o500); // 第一次 rename 必失败：EACCES ≈ 其它进程占着目录
    const restore = setTimeout(() => { void chmod(agentsRoot, 0o755); }, 5);
    const startedAt = Date.now();
    try {
      await publish(tempRoot, destination, "demo");
    } finally {
      clearTimeout(restore);
      await chmod(agentsRoot, 0o755);
    }
    // 耗时断言不是凑数：没有它，chmod 一旦不生效（root、特殊文件系统），rename 一次就成了，
    // 这条用例会"绿着但什么都没验"。走了一次退避才可能超过首个延迟（20ms）。
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(15);
    expect((await stat(destination)).isDirectory()).toBe(true);
  });

  it("一直失败：给的是人能看懂的话（带智能体名），errno 留在 cause 里给日志", async () => {
    const { agentsRoot, tempRoot, destination, publish } = await fixture();
    await chmod(agentsRoot, 0o500);
    let caught: unknown;
    try {
      await publish(tempRoot, destination, "demo");
    } catch (error) {
      caught = error;
    } finally {
      await chmod(agentsRoot, 0o755);
    }
    const error = caught as Error & { cause?: { code?: string } };
    expect(error.message).toContain("无法保存智能体「demo」");
    expect(error.message).not.toContain("rename"); // 不再把 `EPERM: ... rename` 直接甩给用户
    expect(error.cause?.code).toMatch(/EACCES|EPERM/);
  });
});

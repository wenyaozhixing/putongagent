import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCK_RETRY_DELAYS_MS, withLockRetry, writeFileAtomic } from "../engine/agent/atomic-write.js";

let tmp: string;

beforeEach(async () => { tmp = await mkdtemp(path.join(os.tmpdir(), "atomic-write-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

describe("writeFileAtomic", () => {
  it("目标不存在时创建，内容逐字一致", async () => {
    const target = path.join(tmp, "agent.md");
    await writeFileAtomic(target, "# 自开发agent\n\n正文\n");
    expect(await readFile(target, "utf8")).toBe("# 自开发agent\n\n正文\n");
  });

  it("覆盖更长的旧内容时不留尾巴", async () => {
    const target = path.join(tmp, "agent.md");
    await writeFileAtomic(target, "A".repeat(500));
    await writeFileAtomic(target, "B");
    expect(await readFile(target, "utf8")).toBe("B");
  });

  it("写完不留临时文件", async () => {
    const target = path.join(tmp, "agent.md");
    await writeFileAtomic(target, "x");
    await writeFileAtomic(target, "y");
    expect(await readdir(tmp)).toEqual(["agent.md"]);
  });

  it("并发读永远看不到空文件或半截内容（这正是 `80b87e3` 那个坑）", async () => {
    const target = path.join(tmp, "agent.md");
    const first = "A".repeat(100_000);
    const second = "B".repeat(100_000);
    await writeFileAtomic(target, first);

    let writing = true;
    const seen: string[] = [];
    const reader = (async () => {
      while (writing) seen.push(await readFile(target, "utf8"));
    })();
    for (let round = 0; round < 30; round++) await writeFileAtomic(target, round % 2 ? second : first);
    writing = false;
    await reader;

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((content) => content === first || content === second)).toBe(true);
  });

  it("写失败时抛出，且不留下临时文件（失败不残留垃圾）", async () => {
    const target = path.join(tmp, "missing", "agent.md"); // 父目录不存在 → writeFile 先失败
    await expect(writeFileAtomic(target, "新内容")).rejects.toThrow();
    expect(await readdir(tmp)).toEqual([]);
  });
});

describe("withLockRetry（Windows 上 rename 撞上文件被占用时的退避重试）", () => {
  const eperm = () => Object.assign(new Error("EPERM: operation not permitted, rename 'a' -> 'b'"), { code: "EPERM" });

  it("瞬时 EPERM/EACCES/EBUSY 会重试，随后的成功直接返回", async () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      let calls = 0;
      const result = await withLockRetry(async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error(`${code}: locked`), { code });
        return "ok";
      }, [0, 0]);
      expect(result).toBe("ok");
      expect(calls).toBe(3);
    }
  });

  it("非瞬时错误（ENOENT/EIO/ENOSPC）立刻抛出，不做无意义的等待", async () => {
    for (const code of ["ENOENT", "EIO", "ENOSPC"]) {
      let calls = 0;
      await expect(withLockRetry(async () => { calls += 1; throw Object.assign(new Error(code), { code }); }, [0, 0, 0])).rejects.toMatchObject({ code });
      expect(calls).toBe(1);
    }
  });

  it("重试用尽后抛出最后一次的原始错误（调用方还能归因到 EPERM）", async () => {
    let calls = 0;
    await expect(withLockRetry(async () => { calls += 1; throw eperm(); }, [0, 0, 0])).rejects.toMatchObject({ code: "EPERM" });
    expect(calls).toBe(4);
  });

  it("守住默认退避表有界：最坏总等待 < 1s（服务里不能出现长阻塞）", () => {
    expect(LOCK_RETRY_DELAYS_MS.length).toBeGreaterThan(0);
    expect(LOCK_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(1000);
  });
});

describe("writeFileAtomic 失败路径", () => {
  it("rename 永久失败（目标是目录 → EISDIR）时抛出，且不留临时文件", async () => {
    const target = path.join(tmp, "occupied");
    await mkdir(target, { recursive: true });
    await expect(writeFileAtomic(target, "新内容")).rejects.toThrow();
    expect(await readdir(tmp)).toEqual(["occupied"]);
  });
});

import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireInstanceLock,
  holderIsAlive,
  INSTANCE_LOCK_NAME,
  liveInstanceElsewhere,
  InstanceLockedError,
  lockFilePath,
  readInstanceLock,
} from "../server/instance-lock.js";

/**
 * 一个数据根只允许一个平台进程。
 *
 * 钉住的是 2026-11-29 那次真事故的根因：第二个实例（临时冒烟实例，换了 XDG_RUNTIME_DIR 但共用
 * PROTO_AGENT_HOME）在 `recoverStaleExecutions` 里把另一个实例**正在跑**的回合收口成 failed，
 * 界面显示空闲、真实那一轮还在跑 → 谁发消息都是 `Session is busy`，消息永远排不出去。
 */

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function runtimeAt(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "proto-instance-lock-"));
  roots.push(root);
  const runtimeRoot = path.join(root, "runtime");
  await mkdir(runtimeRoot, { recursive: true });
  return runtimeRoot;
}

// 一个已经退出的 pid（确定不在）：起一个进程等它退出，拿它的 pid。
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid as number;
  await new Promise((resolve) => child.once("exit", resolve));
  return pid;
}

describe("实例锁：一份数据根只允许一个平台进程", () => {
  it("拿到锁之后，第二个进程（另一个 pid）被拒，并说出占用者是谁", async () => {
    const runtimeRoot = await runtimeAt();
    const lock = acquireInstanceLock({ runtimeRoot, port: 8091, repoRoot: "/repo" });
    try {
      expect(existsSync(lockFilePath(runtimeRoot))).toBe(true);
      // 伪造一把「别的活进程」持有的锁：pid 用一个真活着、但确实不是本进程的进程。
      // （不能沿用自己那把锁的 startTime —— 换了 pid 就对不上，会被判成 pid 复用回收。）
      const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
      try {
        const holder = { token: "other", pid: other.pid as number, host: os.hostname(), startedAt: new Date().toISOString(), port: 8091, repoRoot: "/repo" };
        await writeFile(lockFilePath(runtimeRoot), `${JSON.stringify(holder)}\n`, "utf8");
        expect(() => acquireInstanceLock({ runtimeRoot, port: 8091, repoRoot: "/repo" })).toThrow(InstanceLockedError);
      } finally {
        try { process.kill(other.pid as number, "SIGKILL"); } catch { /* 已经退了 */ }
      }
    } finally {
      // 这把锁已经被上面换成了「别人的」：release 不该删它（token 对不上），于是这里收尾自己清掉。
      lock.release();
      await rm(lockFilePath(runtimeRoot), { force: true });
    }
  });

  it("持有者已经死了 → 回收锁照常启动（崩过一次不能永远起不来）", async () => {
    const runtimeRoot = await runtimeAt();
    const holder = { token: "dead", pid: await deadPid(), host: os.hostname(), startedAt: new Date().toISOString(), port: 8091, repoRoot: "/repo" };
    await writeFile(lockFilePath(runtimeRoot), `${JSON.stringify(holder)}\n`, "utf8");
    expect(holderIsAlive(holder)).toBe(false);
    const lock = acquireInstanceLock({ runtimeRoot, port: 8091, repoRoot: "/repo" });
    try {
      expect(readInstanceLock(runtimeRoot)?.pid).toBe(process.pid);
    } finally {
      lock.release();
    }
  });

  it("释放只删自己那把：别人接手后再调 release 不能把「有人占着」抹掉", async () => {
    const runtimeRoot = await runtimeAt();
    const lock = acquireInstanceLock({ runtimeRoot, port: 8091, repoRoot: "/repo" });
    const mine = readInstanceLock(runtimeRoot)!;
    // 模拟「我的锁被别人判定僵死、回收后重写」这件事：文件里已经换了一个 token。
    await writeFile(lockFilePath(runtimeRoot), `${JSON.stringify({ ...mine, token: "newer" })}\n`, "utf8");
    lock.release();
    expect(readInstanceLock(runtimeRoot)?.token).toBe("newer");
    await rm(lockFilePath(runtimeRoot), { force: true });
  });

  it("锁文件读不出来（坏 JSON）→ 当作可回收，不把机器卡在起不来", async () => {
    const runtimeRoot = await runtimeAt();
    await writeFile(lockFilePath(runtimeRoot), "{ broken", "utf8");
    expect(readInstanceLock(runtimeRoot)).toBeUndefined();
    const lock = acquireInstanceLock({ runtimeRoot, port: 8091, repoRoot: "/repo" });
    try {
      expect(readInstanceLock(runtimeRoot)?.pid).toBe(process.pid);
    } finally {
      lock.release();
    }
  });

  it("锁文件落位在数据根的 runtime 下（不是 XDG_RUNTIME_DIR）：换 XDG_RUNTIME_DIR 绕不过去", async () => {
    const runtimeRoot = await runtimeAt();
    expect(lockFilePath(runtimeRoot)).toBe(path.join(runtimeRoot, INSTANCE_LOCK_NAME));
    const lock = acquireInstanceLock({ runtimeRoot, port: 8091, repoRoot: "/repo" });
    try {
      const raw = JSON.parse(await readFile(lockFilePath(runtimeRoot), "utf8"));
      expect(raw).toMatchObject({ pid: process.pid, port: 8091, repoRoot: "/repo" });
    } finally {
      lock.release();
    }
  });
});

describe("liveInstanceElsewhere：兜住锁之前就在跑的实例", () => {
  it("listen.json 指向一个真在应答的平台 → 报出来（它没有锁文件也一样）", async () => {
    const runtimeRoot = await runtimeAt();
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true, pid: server.address() && (server.address() as { port: number }).port + 100000, port: 1 } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      // pid 对得上才算：这里写 listen 的那个 pid（要与 health 回的一致），用 server 自身 pid 不行，
      // 所以直接回一个固定 pid 并在 listen.json 里写同一个。
      const fakePid = 424242;
      await writeFile(path.join(runtimeRoot, "listen.json"), JSON.stringify({ host: "127.0.0.1", port, pid: fakePid }), "utf8");
      server.removeAllListeners("request");
      server.on("request", (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { ok: true, pid: fakePid, port } }));
      });
      expect(await liveInstanceElsewhere(runtimeRoot)).toEqual({ pid: fakePid, port });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("listen.json 是死的（端口没人应答 / pid 对不上）→ 不拦启动", async () => {
    const runtimeRoot = await runtimeAt();
    await writeFile(path.join(runtimeRoot, "listen.json"), JSON.stringify({ host: "127.0.0.1", port: 1, pid: 424242 }), "utf8");
    expect(await liveInstanceElsewhere(runtimeRoot)).toBeUndefined();
    await writeFile(path.join(runtimeRoot, "listen.json"), JSON.stringify({ host: "127.0.0.1", port: 1, pid: process.pid }), "utf8");
    expect(await liveInstanceElsewhere(runtimeRoot)).toBeUndefined();
  });
});

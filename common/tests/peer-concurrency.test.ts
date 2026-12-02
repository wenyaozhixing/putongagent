import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PeerService, type PeerServiceOptions } from "../engine/peer/service.js";
import { FilePeerStore } from "../engine/peer/store.js";

/**
 * 并发写同一批次的守护测试。
 *
 * 以前每个写动作都是「读整份 → 改内存 → 整份写回」且没有串行化：两个并发的「加一步」都拿到 201、
 * 子会话都建好了，批次文件里却只剩后写的那条（2026-11-07 review P1，实测 2 并发 addTask 只活 1 条）。
 * 这里用 `bumpSpec` 复现同一条读改写路径——它不碰 Agent / 会话 / job，能把「锁有没有生效」与
 * 「外部依赖对不对」分开看。
 */
describe("peer 写动作按批次串行", () => {
  let runtimeRoot: string;
  let service: PeerService;

  beforeEach(async () => {
    runtimeRoot = await mkdtemp(path.join(tmpdir(), "peer-concurrency-"));
    const store = new FilePeerStore(runtimeRoot);
    // 只有 `bumpSpec` 被用到：其余依赖在这一条路径上不会被触达，给空壳即可。
    service = new PeerService({
      store,
      runtimeRoot,
      agents: {} as PeerServiceOptions["agents"],
      sessions: {} as PeerServiceOptions["sessions"],
      runtimes: {} as PeerServiceOptions["runtimes"],
      runtimeProfile: {} as PeerServiceOptions["runtimeProfile"],
      jobStore: {} as PeerServiceOptions["jobStore"],
      jobState: {} as PeerServiceOptions["jobState"],
      jobWaiter: {} as PeerServiceOptions["jobWaiter"],
      dispatchPath: "/dev/null",
    });
    await store.save(await freshBatch(store, runtimeRoot));
  });

  afterEach(async () => {
    service.close();
    await rm(runtimeRoot, { recursive: true, force: true });
  });

  it("两次并发改同一条批次：两次都落盘（不再互相覆盖）", async () => {
    await Promise.all([
      service.bumpSpec("b1", { path: "spec/a.md" }),
      service.bumpSpec("b1", {}),
    ]);
    const stored = await new FilePeerStore(runtimeRoot).get("b1");
    // 起点是 1，两次各 +1：串行后必须都算上。
    expect(stored?.specVersion).toBe(3);
  });
});

/**
 * 「关闭」落盘：只在活全部落地后允许，且这个记忆必须跟着批次文件走。
 *
 * 2026-11-07 用户实测报的 bug：关闭记忆只写在浏览器 localStorage，换个入口/清一次缓存面板就
 * 又冒出来了。这里用真的 `PeerService` + 真文件存储验：写进去能读回来、没完时关不掉。
 */
describe("关闭批次的记忆写在服务端", () => {
  const makeService = (runtimeRoot: string, executionStatus: string, jobPhase = "fired") =>
    new PeerService({
      store: new FilePeerStore(runtimeRoot),
      runtimeRoot,
      agents: {} as PeerServiceOptions["agents"],
      sessions: {
        get: async () => ({ messages: [], executionStatus }),
        activeExecutionId: () => undefined,
      } as unknown as PeerServiceOptions["sessions"],
      runtimes: {} as PeerServiceOptions["runtimes"],
      runtimeProfile: {} as PeerServiceOptions["runtimeProfile"],
      jobStore: {} as PeerServiceOptions["jobStore"],
      jobState: { get: async () => ({ phase: jobPhase, reason: "exit" }) } as unknown as PeerServiceOptions["jobState"],
      jobWaiter: {} as PeerServiceOptions["jobWaiter"],
      dispatchPath: "/dev/null",
    });

  const seed = async (runtimeRoot: string, state: "done" | "pending") => {
    const store = new FilePeerStore(runtimeRoot);
    await store.save({
      id: "b1",
      title: "一批活",
      ownerAgent: "a",
      ownerSessionId: "s1",
      specVersion: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      events: [],
      tasks: [
        {
          id: "t1",
          title: "一步",
          agent: "a",
          peerSessionId: "ps1",
          deps: [],
          state,
          rework: 0,
          attempts: 1,
          jobIds: ["j1"],
          artifacts: [],
        },
      ],
    } as Parameters<FilePeerStore["save"]>[0]);
  };

  it("关一次就记在批次文件里，重读仍在（刷新/换机器都还关着）", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "peer-dismiss-"));
    await seed(root, "done");
    const service = makeService(root, "idle");
    try {
      const view = await service.dismiss("b1");
      expect(view.dismissed).toBe(true);
      const stored = await new FilePeerStore(root).get("b1");
      expect(stored?.dismissedAt).toBeTruthy();
    } finally {
      service.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("还没完就关不掉：拒绝，且不留下「关过」的痕迹", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "peer-dismiss-"));
    await seed(root, "pending");
    const service = makeService(root, "running", "running");
    try {
      await expect(service.dismiss("b1")).rejects.toThrow();
      const stored = await new FilePeerStore(root).get("b1");
      expect(stored?.dismissedAt).toBeUndefined();
    } finally {
      service.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function freshBatch(store: FilePeerStore, runtimeRoot: string) {
  const batch = {
    id: "b1",
    title: "并发",
    ownerAgent: "a",
    ownerSessionId: "s1",
    specVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    tasks: [],
    events: [],
  };
  void store;
  void runtimeRoot;
  return batch as Parameters<FilePeerStore["save"]>[0];
}

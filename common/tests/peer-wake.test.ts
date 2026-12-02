import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PeerService, type PeerServiceOptions } from "../engine/peer/service.js";
import { FilePeerStore } from "../engine/peer/store.js";
import type { JobDefinition } from "../engine/job/types.js";

/**
 * 批次自带的「做完了叫醒发起方」钩子。
 *
 * 为什么要有这条测试：任务回执只回到执行人会话，发起方没有推送路径，于是 Agent 会自己登记一个
 * `while … sleep` 的轮询任务——界面上同一件事被说两遍（协作面板一次、后台任务角标一次，
 * 2026-11-09 用户反馈）。平台替它挂一条带 `batchId` 的钩子，界面才归得进协作面板。
 */
function makeService(root: string) {
  const created: JobDefinition[] = [];
  const completed: { id: string; note?: string }[] = [];
  const cancelled: string[] = [];
  const service = new PeerService({
    store: new FilePeerStore(root),
    runtimeRoot: root,
    agents: { load: async () => ({}) } as unknown as PeerServiceOptions["agents"],
    sessions: {
      get: async () => ({ messages: [], executionStatus: "idle" }),
      activeExecutionId: () => undefined,
    } as unknown as PeerServiceOptions["sessions"],
    runtimes: {} as PeerServiceOptions["runtimes"],
    runtimeProfile: {} as PeerServiceOptions["runtimeProfile"],
    jobStore: {
      create: async (job: JobDefinition) => {
        created.push(job);
      },
      get: async (id: string) => created.find((job) => job.id === id),
    } as unknown as PeerServiceOptions["jobStore"],
    jobState: {
      ensure: async () => undefined,
      get: async () => ({ phase: "fired", reason: "exit" }),
    } as unknown as PeerServiceOptions["jobState"],
    jobWaiter: {
      complete: async (id: string, payload: { note?: string } = {}) => {
        completed.push({ id, ...(payload.note ? { note: payload.note } : {}) });
        return null;
      },
      cancel: async (id: string) => {
        cancelled.push(id);
        return null;
      },
      reconcile: async () => 0,
    } as unknown as PeerServiceOptions["jobWaiter"],
    dispatchPath: "/dev/null",
  });
  return { service, created, completed, cancelled };
}

/** 一条「已落地」的批次：带叫醒钩子，一步已 done——和线上跑完的样子一致。 */
async function seedFinished(root: string, withWake = true) {
  const now = new Date().toISOString();
  await new FilePeerStore(root).save({
    id: "b1",
    title: "一批活",
    ownerAgent: "a",
    ownerSessionId: "s1",
    ...(withWake ? { wakeJobId: "w1" } : {}),
    specVersion: 1,
    createdAt: now,
    updatedAt: now,
    events: [],
    tasks: [
      {
        id: "t1",
        title: "一步",
        agent: "a",
        peerSessionId: "ps1",
        deps: [],
        state: "done",
        rework: 0,
        attempts: 1,
        jobIds: ["j1"],
        artifacts: [],
      },
    ],
  } as Parameters<FilePeerStore["save"]>[0]);
}

describe("批次落地叫醒发起方", () => {
  const roots: string[] = [];
  const services: PeerService[] = [];

  const tempRoot = async () => {
    const root = await mkdtemp(path.join(tmpdir(), "peer-wake-"));
    roots.push(root);
    return root;
  };

  afterEach(async () => {
    for (const service of services.splice(0)) service.close();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it("建批次时挂一条钩子：带 batchId、等打钩、没有命令", async () => {
    const root = await tempRoot();
    const { service, created } = makeService(root);
    services.push(service);
    const batch = await service.createBatch({ ownerAgent: "a", ownerSessionId: "s1", title: "一批活" });

    expect(created).toHaveLength(1);
    const job = created[0]!;
    // 带 batchId 才是界面归到协作面板（不重复计数）的唯一依据。
    expect(job.batchId).toBe(batch.id);
    expect(job.wait.hook).toBe(true);
    expect(job.command).toBeUndefined();
    expect(job.sessionId).toBe("s1");
    expect(job.agent).toBe("a");

    const stored = await new FilePeerStore(root).get(batch.id);
    expect(stored?.wakeJobId).toBe(job.id);
  });

  it("全部落地后打钩一次，再结算也不重复叫醒", async () => {
    const root = await tempRoot();
    await seedFinished(root);
    const { service, completed } = makeService(root);
    services.push(service);

    await service.get("b1");
    await service.get("b1");

    expect(completed).toHaveLength(1);
    expect(completed[0]!.id).toBe("w1");
    expect(completed[0]!.note).toContain("1 步");
    const stored = await new FilePeerStore(root).get("b1");
    expect(stored?.wokeAt).toBeTruthy();
  });

  it("用户关掉这一批就不再叫醒：钩子撤掉", async () => {
    const root = await tempRoot();
    await seedFinished(root);
    const { service, completed, cancelled } = makeService(root);
    services.push(service);

    await service.dismiss("b1");
    await service.get("b1");

    expect(cancelled).toEqual(["w1"]);
    expect(completed).toHaveLength(0);
  });
});

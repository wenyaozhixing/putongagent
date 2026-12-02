import { describe, expect, it } from "vitest";
import { validateJob } from "../engine/job/validate.js";
import { deriveBatch, batchFinished, DISPATCH_TIMEOUT_EXIT, type PeerJobFact, type PeerSessionFact } from "../engine/peer/derive.js";
import { normalizeBatch, type PeerBatch, type PeerTask } from "../engine/peer/model.js";

/**
 * 派活批次的合同测试。
 *
 * 为什么这几条值得单独锁住：`validateJob` 是按显式字面量重建 job 的（白名单），v2/v3 两轮设计都栽在
 * 「新字段登记时被静默丢弃、回写时再抹一遍」——批次再也找不回自己的任务，而界面只会显示「排队中」。
 * 所以第一条就是「写盘→读盘仍在」。
 */
describe("peer fields survive the job whitelist", () => {
  it("keeps batchId / taskId / silent through validateJob", () => {
    const result = validateJob({
      id: "j1",
      agent: "a",
      sessionId: "s1",
      title: "t",
      wait: {},
      batchId: "b1",
      taskId: "t1",
      silent: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.batchId).toBe("b1");
    expect(result.job.taskId).toBe("t1");
    expect(result.job.silent).toBe(true);
  });

  it("leaves ordinary jobs silent-free", () => {
    const result = validateJob({ id: "j2", agent: "a", sessionId: "s1", title: "t", wait: {} });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.silent).toBeUndefined();
    expect(result.job.batchId).toBeUndefined();
  });
});

function task(overrides: Partial<PeerTask> = {}): PeerTask {
  return {
    id: "t1",
    title: "分镜",
    agent: "a",
    peerSessionId: "s1",
    deps: [],
    state: "pending",
    rework: 0,
    attempts: 1,
    jobIds: ["j1"],
    artifacts: [],
    ...overrides,
  };
}

function batch(tasks: PeerTask[], overrides: Partial<PeerBatch> = {}): PeerBatch {
  return {
    id: "b1",
    title: "预告片",
    ownerAgent: "owner",
    ownerSessionId: "os",
    specVersion: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    tasks,
    ...overrides,
  };
}

const session: PeerSessionFact = { executionStatus: "idle" };

describe("deriveBatch only reports states it can prove", () => {
  it("a finished run with no artifact is not 'review'", () => {
    const fired: PeerJobFact = { phase: "fired", reason: "exit" };
    const view = deriveBatch(batch([task()]), () => fired, () => session);
    expect(view.rows[0]?.status).toBe("noOutput");
    expect(view.rows[0]?.actions).toContain("retry");
  });

  it("claims the last reply as a text artifact instead of saying nothing was produced", () => {
    const fired: PeerJobFact = { phase: "fired", reason: "exit" };
    const withReply: PeerSessionFact = { executionStatus: "idle", lastAssistant: { id: "m9", executionId: "e1" } };
    const view = deriveBatch(batch([task({ executionId: "e1" })]), () => fired, () => withReply);
    expect(view.rows[0]?.status).toBe("done");
    expect(view.rows[0]?.artifact?.auto).toBe(true);
    expect(view.rows[0]?.artifact?.messageId).toBe("m9");
  });

  it("does not hand the previous round's reply over as this round's delivery", () => {
    // 返工重置会清掉 executionId；旧逻辑「没有执行 id 就放行」，于是旧结论被当成新交付。
    const fired: PeerJobFact = { phase: "fired", reason: "exit" };
    const oldReply: PeerSessionFact = { executionStatus: "idle", lastAssistant: { id: "m-old", executionId: "e0" } };
    const view = deriveBatch(batch([task()]), () => fired, () => oldReply);
    expect(view.rows[0]?.status).toBe("noOutput");
  });

  it("accepts a reply that really happened after this round started", () => {
    const fired: PeerJobFact = { phase: "fired", reason: "exit" };
    const startedAt = new Date(60_000).toISOString();
    const fresh: PeerSessionFact = { executionStatus: "idle", lastAssistant: { id: "m2", createdAt: new Date(90_000).toISOString() } };
    const view = deriveBatch(batch([task({ startedAt })]), () => fired, () => fresh);
    expect(view.rows[0]?.status).toBe("done");
  });

  it("a step built to an older spec is not counted as done", () => {
    const withArtifact = task({ state: "done", specVersion: 1 });
    withArtifact.artifacts = [
      { id: "a1", taskId: withArtifact.id, kind: "file", path: "/tmp/x.md", verified: true, verifyNote: "ok", checkedAt: new Date().toISOString() },
    ];
    const stale = deriveBatch({ ...batch([withArtifact]), specVersion: 2 }, () => undefined, () => session);
    expect(stale.rows[0]?.status).toBe("stale");
    expect(stale.doneCount).toBe(0);
    expect(stale.failedCount).toBe(1);
  });

  it("a done step whose artifact stopped verifying is not done anymore", () => {
    const broken = task({ state: "done" });
    broken.artifacts = [
      {
        id: "a1",
        taskId: broken.id,
        kind: "file",
        path: "/tmp/x.md",
        verified: false,
        verifyNote: "content changed after it was checked",
        checkedAt: new Date().toISOString(),
      },
    ];
    const view = deriveBatch(batch([broken]), () => undefined, () => session);
    expect(view.rows[0]?.status).toBe("noOutput");
    expect(view.rows[0]?.failureDetail).toContain("content changed");
  });

  it("a verified artifact is 'done' on its own — nobody has to click accept", () => {
    const withArtifact = task();
    withArtifact.artifacts = [
      { id: "a1", taskId: withArtifact.id, kind: "file", path: "/tmp/x.md", verified: true, verifyNote: "ok", checkedAt: new Date().toISOString() },
    ];
    const view = deriveBatch(batch([withArtifact]), () => ({ phase: "fired", reason: "exit" }), () => session);
    expect(view.rows[0]?.status).toBe("done");
    expect(view.rows[0]?.artifact?.verified).toBe(true);
  });

  it("reports how long a finished round took, not just a running one", () => {
    const started = new Date(60_000).toISOString();
    const finished = new Date(60_000 + 95_000).toISOString();
    const view = deriveBatch(
      batch([task({ state: "running", startedAt: started })]),
      () => ({ phase: "failed", exitCode: 2, startedAt: started, finishedAt: finished }),
      () => session,
    );
    expect(view.rows[0]?.status).toBe("failed");
    expect(view.rows[0]?.elapsedMs).toBe(95_000);
  });

  it("counts what did not work instead of what needs a click", () => {
    const view = deriveBatch(
      batch([task({ id: "t1", state: "done" }), task({ id: "t2", state: "running" })]),
      () => ({ phase: "failed", exitCode: 1 }),
      () => session,
    );
    expect(view.failedCount).toBe(1);
  });

  it("expiry is expiry, never 'done'", () => {
    const view = deriveBatch(batch([task()]), () => ({ phase: "fired", reason: "expires" }), () => session);
    expect(view.rows[0]?.status).toBe("expired");
    expect(view.rows[0]?.actions).toContain("extend");
  });

  it("a non-zero exit is a failure, not a user rejection", () => {
    const view = deriveBatch(batch([task()]), () => ({ phase: "failed", exitCode: 1 }), () => session);
    expect(view.rows[0]?.status).toBe("failed");
    expect(view.rows[0]?.exitCode).toBe(1);
  });

  it("the dispatch timeout is 'out of time', not 'failed'", () => {
    const view = deriveBatch(batch([task()]), () => ({ phase: "failed", exitCode: DISPATCH_TIMEOUT_EXIT }), () => session);
    expect(view.rows[0]?.status).toBe("expired");
    expect(view.rows[0]?.actions).toContain("extend");
  });

  it("waits for a dependency instead of pretending to run", () => {
    const upstream = task({ id: "t0", state: "running" });
    const downstream = task({ id: "t1", deps: ["t0"] });
    const view = deriveBatch(batch([upstream, downstream]), () => ({ phase: "running" }), () => session);
    const row = view.rows.find((item) => item.taskId === "t1");
    expect(row?.status).toBe("queued");
    expect(row?.blockedBy?.taskId).toBe("t0");
  });

  it("a missing session is reported as such", () => {
    const view = deriveBatch(batch([task()]), () => ({ phase: "running" }), () => undefined);
    expect(view.rows[0]?.status).toBe("sessionGone");
  });

  it("counts only finished steps in the summary", () => {
    const view = deriveBatch(
      batch([task({ id: "t1", state: "done" }), task({ id: "t2" }), task({ id: "t3", state: "cancelled" })]),
      () => ({ phase: "fired", reason: "exit" }),
      () => session,
    );
    expect(view.doneCount).toBe(1);
    expect(view.total).toBe(2);
  });
});

describe("normalizeBatch", () => {
  it("drops records it cannot use instead of throwing", () => {
    expect(normalizeBatch({ id: "b1" })).toBeNull();
    const good = normalizeBatch({
      id: "b1",
      title: "t",
      ownerAgent: "o",
      ownerSessionId: "s",
      tasks: [{ id: "t1", title: "x", agent: "a", peerSessionId: "s1" }, { id: "broken" }],
    });
    expect(good?.tasks).toHaveLength(1);
  });

  it("keeps the 关闭 marker written by the user", () => {
    // 2026-11-07 用户：活完了点关闭就该彻底收掉。这个记忆必须跟着批次文件走，不只在这个浏览器里。
    const good = normalizeBatch({
      id: "b1",
      title: "t",
      ownerAgent: "o",
      ownerSessionId: "s",
      dismissedAt: "2026-11-07T12:00:00Z",
      tasks: [],
    });
    expect(good?.dismissedAt).toBe("2026-11-07T12:00:00Z");
  });
});

describe("batchFinished determines whether the strip may be closed", () => {
  it("is finished only when every step landed", () => {
    const landed = deriveBatch(
      batch([task({ id: "t1", state: "done" }), task({ id: "t2", state: "cancelled" })]),
      () => ({ phase: "fired", reason: "exit" }),
      () => session,
    );
    expect(batchFinished(landed)).toBe(true);
  });

  it("does not treat an empty batch as finished (nobody should be able to close nothing)", () => {
    expect(batchFinished(deriveBatch(batch([]), () => undefined, () => session))).toBe(false);
  });

  it("is not finished while a step runs, queues, or waits for the human", () => {
    const running = deriveBatch(batch([task()]), () => ({ phase: "running" }), () => session);
    expect(batchFinished(running)).toBe(false);
  });

  it("carries the dismissed flag from the batch file into the view", () => {
    const marked = deriveBatch(
      batch([task({ state: "done" })], { dismissedAt: "2026-11-07T12:00:00Z" }),
      () => ({ phase: "fired", reason: "exit" }),
      () => session,
    );
    expect(marked.dismissed).toBe(true);
    const plain = deriveBatch(batch([task({ state: "done" })]), () => ({ phase: "fired", reason: "exit" }), () => session);
    expect(plain.dismissed).toBe(false);
  });
});

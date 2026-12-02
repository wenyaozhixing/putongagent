import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { downstreamOf, resetForRework, dispatchPrompt, recheckFile } from "../engine/peer/service.js";
import type { PeerArtifact, PeerBatch, PeerTask } from "../engine/peer/model.js";

/**
 * 返工的边界测试。
 *
 * 就两件事要锁死：**只带该带的下游**（多带=白跑 20 分钟，少带=拿旧成片报完成），
 * 以及重置必须清到 `derive.ts` 真正读的字段。
 */
const task = (id: string, deps: string[] = [], overrides: Partial<PeerTask> = {}): PeerTask => ({
  id,
  title: `步骤 ${id}`,
  agent: "a",
  peerSessionId: `s-${id}`,
  deps,
  state: "done",
  rework: 0,
  attempts: 1,
  jobIds: [`j-${id}`],
  artifacts: [{ id: `art-${id}`, taskId: id, kind: "file", path: `/out/${id}.bin`, verified: true, verifyNote: "ok", checkedAt: "2026-11-02T00:00:00Z" }],
  ...overrides,
});

const batchOf = (tasks: PeerTask[], overrides: Partial<PeerBatch> = {}): PeerBatch => ({
  id: "b1",
  title: "演示片",
  ownerAgent: "owner",
  ownerSessionId: "owner-session",
  specVersion: 1,
  createdAt: "2026-11-02T00:00:00Z",
  updatedAt: "2026-11-02T00:00:00Z",
  tasks,
  ...overrides,
});

describe("downstreamOf", () => {
  it("finds the whole chain below a step, not just its direct children", () => {
    // 脚本 → 配音 → 合成 → 评审
    const batch = batchOf([task("script"), task("voice", ["script"]), task("video", ["voice"]), task("review", ["video"])]);
    expect(downstreamOf(batch, "voice").map((item) => item.id)).toEqual(["video", "review"]);
  });

  it("leaves siblings alone — reworking the voice must not redo the frames", () => {
    const batch = batchOf([task("script"), task("voice", ["script"]), task("frames", ["script"]), task("video", ["voice", "frames"])]);
    const ids = downstreamOf(batch, "voice").map((item) => item.id);
    expect(ids).toContain("video");
    expect(ids).not.toContain("frames");
  });

  it("reports nothing when the step has no downstream left", () => {
    const batch = batchOf([task("script"), task("review", ["script"])]);
    expect(downstreamOf(batch, "review")).toEqual([]);
  });
});

describe("resetForRework", () => {
  it("clears the fields derive reads, so a redone step is not judged done from stale facts", () => {
    const item = task("voice");
    resetForRework(item);
    expect(item.state).toBe("pending");
    expect(item.artifacts).toEqual([]);
    expect(item.jobIds).toEqual([]);
    expect(item.executionId).toBeUndefined();
    expect(item.startedAt).toBeUndefined();
    expect(item.endedAt).toBeUndefined();
  });

  it("clears a stale rework request, so downstream steps do not inherit someone else's note", () => {
    const item = task("video", [], { rejectNote: "换配音", reworkDownstream: ["合成"], reworkPrevious: ["/out/v.mp3"] });
    resetForRework(item);
    expect(item.rejectNote).toBeUndefined();
    expect(item.reworkDownstream).toBeUndefined();
    expect(item.reworkPrevious).toBeUndefined();
    expect(item.reworkPreviousReply).toBeUndefined();
    expect(item.lastError).toBeUndefined();
  });

  it("keeps the attempt counter and the agent — rework is not a fresh task", () => {
    const item = task("voice", [], { attempts: 3, rework: 2 });
    resetForRework(item);
    expect(item.attempts).toBe(3);
    expect(item.rework).toBe(2);
    expect(item.agent).toBe("a");
  });
});

describe("dispatchPrompt 的返工上下文", () => {
  const promptOf = (overrides: Partial<PeerTask> = {}, batchOverrides: Partial<PeerBatch> = {}): string => {
    const voice = task("voice", ["script"], overrides);
    const script = task("script", [], { state: "done", artifacts: [{ id: "a-script", taskId: "script", kind: "file", path: "/out/script.md", sha256: "abcdef1234567890", verified: true, verifyNote: "ok", checkedAt: "2026-11-02T00:00:00Z" }] });
    const frames = task("frames", [], { state: "done", artifacts: [{ id: "a-frames", taskId: "frames", kind: "file", path: "/out/frame-1.png", verified: true, verifyNote: "ok", checkedAt: "2026-11-02T00:00:00Z" }] });
    return dispatchPrompt(batchOf([script, voice, frames], batchOverrides), voice);
  };

  it("hands over the plan file, the goal and the acceptance criteria", () => {
    const prompt = promptOf({ goal: "配 30 秒中文旁白", accept: "总时长 28-32 秒" }, { planPath: "/out/plan.md" });
    expect(prompt).toContain("/out/plan.md");
    expect(prompt).toContain("配 30 秒中文旁白");
    expect(prompt).toContain("总时长 28-32 秒");
  });

  it("on rework: the note, the files of the previous version, and what NOT to touch", () => {
    const prompt = promptOf({ rejectNote: "换成带口音的自媒体口播", reworkPrevious: ["/out/voice.mp3"], reworkDownstream: ["合成"] });
    expect(prompt).toContain("换成带口音的自媒体口播");
    expect(prompt).toContain("/out/voice.mp3");
    expect(prompt).toContain("不要改它们");
    expect(prompt).toContain("/out/frame-1.png");
    expect(prompt).toContain("连带作废");
    expect(prompt).toContain("合成");
  });

  it("gives upstream artifacts with their fingerprint and says not to redo them", () => {
    const prompt = promptOf();
    expect(prompt).toContain("/out/script.md");
    expect(prompt).toContain("abcdef123456");
    expect(prompt).toContain("不要重做");
  });

  // 用户 2026-11-06：子 Agent 收到的这段话会直接显在界面上，不能带 curl / 本机端口这类内部实现。
  it("tells the executor how to report its delivery without leaking commands or ports", () => {
    const prompt = promptOf();
    expect(prompt).toContain("交付登记");
    expect(prompt).toContain("peer-collab");
    expect(prompt).not.toMatch(/curl|127\.0\.0\.1|localhost|PROTO_AGENT|\/api\//);
  });

  it("on a text-only rework, says where the previous version is instead of nothing", () => {
    const prompt = promptOf({ rejectNote: "结论太长了，压到三条", reworkPreviousReply: "m-42" });
    expect(prompt).toContain("m-42");
    expect(prompt).toContain("不要另起一版");
  });
});

/**
 * 产物重验：路径只是地址。路径被覆盖、文件被删掉，都不能再算「完成」——
 * 但只是被 touch 过（内容指纹一样）就仍算同一份交付，不能白白把活打回去。
 */
describe("recheckFile", () => {
  const withTemp = async (run: (file: string, artifact: PeerArtifact) => Promise<void>) => {
    const dir = await mkdtemp(path.join(tmpdir(), "peer-recheck-"));
    const file = path.join(dir, "voice.mp3");
    await writeFile(file, "first version");
    const { createHash } = await import("node:crypto");
    const { stat } = await import("node:fs/promises");
    const info = await stat(file);
    const artifact: PeerArtifact = {
      id: "a1",
      taskId: "t1",
      kind: "file",
      path: file,
      verified: true,
      verifyNote: "ok",
      checkedAt: new Date().toISOString(),
      bytes: info.size,
      mtimeMs: info.mtimeMs,
      sha256: createHash("sha256").update("first version").digest("hex"),
    };
    try {
      await run(file, artifact);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it("still passes when nothing changed", async () => {
    await withTemp(async (file, artifact) => {
      expect((await recheckFile(file, artifact)).ok).toBe(true);
    });
  });

  it("fails when the file was overwritten with different content", async () => {
    await withTemp(async (file, artifact) => {
      await writeFile(file, "second version, longer");
      const check = await recheckFile(file, artifact);
      expect(check.ok).toBe(false);
      expect(check.note).toContain("content changed");
    });
  });

  it("still passes when the file was only touched (same content)", async () => {
    await withTemp(async (file, artifact) => {
      await writeFile(file, "first version");
      const check = await recheckFile(file, artifact);
      expect(check.ok).toBe(true);
    });
  });

  it("fails when the file is gone", async () => {
    await withTemp(async (file, artifact) => {
      await rm(file);
      const check = await recheckFile(file, artifact);
      expect(check.ok).toBe(false);
      expect(check.note).toContain("missing");
    });
  });
});

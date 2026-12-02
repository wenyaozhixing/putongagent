import { describe, expect, it } from "vitest";
import { planPathFor, renderPlan } from "../engine/peer/plan.js";
import type { PeerBatch, PeerTask } from "../engine/peer/model.js";
import type { PeerBatchView, PeerRow } from "../engine/peer/derive.js";

/**
 * 简报的合同：返工时人靠它判断「改哪步、谁的活、能复用哪份产物」。
 * 所以锁四件：执行人写清、产物路径与校验结论写清、方法只引原话（没有就不编）、返工要求照录。
 */
const task = (id: string, overrides: Partial<PeerTask> = {}): PeerTask => ({
  id,
  title: `步骤 ${id}`,
  agent: "a",
  peerSessionId: `s-${id}`,
  deps: [],
  state: "done",
  rework: 0,
  attempts: 1,
  jobIds: [],
  artifacts: [{ id: `art-${id}`, taskId: id, kind: "file", path: `/out/${id}.mp4`, verified: true, verifyNote: "ok", checkedAt: "2026-11-02T00:00:00Z" }],
  ...overrides,
});

const row = (id: string, overrides: Partial<PeerRow> = {}): PeerRow => ({
  taskId: id,
  title: `步骤 ${id}`,
  agent: "图像工作室",
  status: "done",
  rework: 0,
  attempts: 1,
  elapsedMs: 65_000,
  actions: [],
  artifact: { id: `art-${id}`, taskId: id, kind: "file", path: `/out/${id}.mp4`, verified: true, verifyNote: "ok", checkedAt: "2026-11-02T00:00:00Z" },
  ...overrides,
} as PeerRow);

const batch = (tasks: PeerTask[], overrides: Partial<PeerBatch> = {}): PeerBatch => ({
  id: "b1",
  title: "演示片",
  ownerAgent: "自开发agent",
  ownerSessionId: "owner",
  specVersion: 1,
  createdAt: "2026-11-02T00:00:00Z",
  updatedAt: "2026-11-02T00:00:00Z",
  tasks,
  ...overrides,
});

const view = (rows: PeerRow[], overrides: Partial<PeerBatchView> = {}): PeerBatchView => ({
  id: "b1",
  title: "演示片",
  specVersion: 1,
  createdAt: "2026-11-02T00:00:00Z",
  rows,
  doneCount: rows.filter((item) => item.status === "done").length,
  total: rows.length,
  failedCount: 0,
  dismissed: false,
  ...overrides,
});

describe("renderPlan", () => {
  it("names who did each step and where the result is", () => {
    const md = renderPlan({ batch: batch([task("voice")]), view: view([row("voice", { agent: "语音工作室" })]) });
    expect(md).toContain("语音工作室");
    expect(md).toContain("/out/voice.mp4");
    expect(md).toContain("校验通过");
    expect(md).toContain("1/1");
  });

  it("quotes the agent's own words as the method, and says nothing when there are none", () => {
    const withMethod = renderPlan({
      batch: batch([task("voice")]),
      view: view([row("voice")]),
      methods: new Map([["voice", "用 edge-tts 合成，六段分头对齐后拼成 voice.mp3。"]]),
    });
    expect(withMethod).toContain("用 edge-tts 合成");
    const without = renderPlan({ batch: batch([task("voice")]), view: view([row("voice")]) });
    expect(without).not.toContain("方法与结论");
  });

  it("copies the rework request verbatim so the next run knows what to change", () => {
    const md = renderPlan({
      batch: batch([task("voice", { rejectNote: "换成带口音的自媒体口播，语速快一点" })]),
      view: view([row("voice", { rejectNote: "换成带口音的自媒体口播，语速快一点" })]),
    });
    expect(md).toContain("换成带口音的自媒体口播，语速快一点");
  });

  it("says plainly when an artifact failed verification, instead of implying success", () => {
    const md = renderPlan({
      batch: batch([task("voice")]),
      view: view([row("voice", { artifact: { id: "a", taskId: "voice", kind: "file", path: "/out/voice.mp3", verified: false, verifyNote: "file too small (0 bytes)", checkedAt: "2026-11-02T00:00:00Z" } })]),
    });
    expect(md).toContain("未通过");
    expect(md).toContain("file too small");
  });
});

describe("planPathFor", () => {
  it("sits next to the shared spec when there is one", () => {
    expect(planPathFor(batch([], { specPath: "/data/peer/demo/spec.md" }), "/rt")).toBe("/data/peer/demo/plan.md");
  });

  it("falls back to a per-batch file under runtime", () => {
    expect(planPathFor(batch([]), "/rt")).toBe("/rt/peer-plans/b1.md");
  });
});

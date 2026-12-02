import { describe, expect, it } from "vitest";
import { runningLine, summaryLine, stripLine, durationText, isBatchFinished, shouldShowBatch } from "../ui/src/peer/peerModel.js";
import type { PeerBatchView, PeerRowView } from "../ui/src/peer/types.js";

const row = (overrides: Partial<PeerRowView> = {}): PeerRowView => ({
  taskId: "t1",
  title: "第 2 步",
  agent: "图像工作室",
  status: "running",
  ...overrides,
} as PeerRowView);

const batch = (rows: PeerRowView[], overrides: Partial<PeerBatchView> = {}): PeerBatchView => ({
  id: "b1",
  title: "演示片",
  rows,
  total: rows.length,
  doneCount: rows.filter((item) => item.status === "done").length,
  failedCount: rows.filter((item) => ["failed", "expired", "noOutput", "stuck"].includes(item.status)).length,
  ...overrides,
} as PeerBatchView);

describe("runningLine", () => {
  it("says nothing when nothing is running — no invented 'preparing' line", () => {
    expect(runningLine(batch([row({ status: "queued" })]))).toBeNull();
  });

  it("names the agent that is running and how long it has been at it", () => {
    const line = runningLine(batch([row({ elapsedMs: 65_000 })]));
    expect(line).toContain("图像工作室");
    expect(line).toContain(durationText(65_000)!);
  });

  it("keeps a bare name when the duration is unknown", () => {
    const line = runningLine(batch([row({ elapsedMs: undefined })]));
    expect(line).toContain("图像工作室");
    expect(line).not.toContain("NaN");
  });

  it("says '2 steps at once' instead of stacking names when several run in parallel", () => {
    const line = runningLine(batch([row({ taskId: "a" }), row({ taskId: "b", agent: "语音工作室" })]));
    expect(line).toContain("2");
    expect(line).not.toContain("语音工作室");
  });
});

describe("summaryLine", () => {
  it("starts with progress and appends what is running right now", () => {
    const line = summaryLine(batch([row({ status: "done" }), row({ taskId: "b", elapsedMs: 12_000 })]));
    expect(line.startsWith("1/2")).toBe(true);
    expect(line).toContain("图像工作室");
  });

  it("keeps progress only when everything is queued", () => {
    const line = summaryLine(batch([row({ status: "queued" })]));
    expect(line).toBe(summaryLine(batch([row({ status: "queued" })], { rows: [row({ status: "queued" })] })));
    expect(line).not.toContain("进行中");
  });
});

describe("stripLine", () => {
  it("puts the batch brief after the progress line", () => {
    const line = stripLine(batch([row({ status: "queued" }), row({ taskId: "b", status: "queued" })], { title: "竞品调研" }));
    expect(line.startsWith("0/2")).toBe(true);
    expect(line.endsWith("竞品调研")).toBe(true);
  });

  it("shortens long paths in the brief so the line stays readable", () => {
    const line = stripLine(batch([row({ status: "queued" })], { title: "照着 /Users/me/work/项目A/script.md 写脚本" }));
    expect(line).toContain("…/script.md");
    expect(line).not.toContain("/Users/me");
  });

  it("falls back to the progress line when the batch has no title", () => {
    const rows = [row({ status: "queued" })];
    expect(stripLine(batch(rows, { title: "  " }))).toBe(summaryLine(batch(rows, { title: "  " })));
  });
});

describe("isBatchFinished", () => {
  // 2026-11-07 用户：任务完了点关闭就该整条横条收掉。判据只能看状态，不能看数字猜。
  it("counts a batch whose steps all landed (done / failed / cancelled) as finished", () => {
    expect(isBatchFinished(batch([row({ status: "done" }), row({ taskId: "b", status: "failed" })]))).toBe(true);
    expect(isBatchFinished(batch([row({ status: "cancelled" })]))).toBe(true);
  });

  it("is not finished while any step is still running or queued", () => {
    expect(isBatchFinished(batch([row({ status: "done" }), row({ taskId: "b", status: "running" })]))).toBe(false);
    expect(isBatchFinished(batch([row({ status: "queued" })]))).toBe(false);
  });

  it("is not finished while a step waits for the human to accept or rework it", () => {
    // 待验收时关上，就把「接受/打回」两颗按钮一起藏了，人反而没法处置。
    expect(isBatchFinished(batch([row({ status: "done" }), row({ taskId: "b", status: "review" })]))).toBe(false);
  });
});

describe("shouldShowBatch", () => {
  // 2026-11-07 复查：关掉的那批要是又被加了活，横条必须回来——藏住新活比多挂一条更难解释。
  it("hides a batch the user closed once it has finished", () => {
    expect(shouldShowBatch(batch([row({ status: "done" })], { dismissed: true }))).toBe(false);
  });

  it("shows it again as soon as any step is not landed, even if it was closed", () => {
    expect(shouldShowBatch(batch([row({ status: "done" }), row({ taskId: "b", status: "queued" })], { dismissed: true }))).toBe(true);
  });

  it("hides the batch the user just clicked 关闭 on, before the server answers", () => {
    const one = batch([row({ status: "done" })]);
    expect(shouldShowBatch(one, one.id)).toBe(false);
  });

  it("keeps showing an unfinished batch nobody closed", () => {
    expect(shouldShowBatch(batch([row({ status: "running" })]))).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { deriveRunActivity, formatDuration, runStage } from "../ui/src/runActivity.js";
import type { LiveSegment } from "../ui/src/types.js";

const thinking: LiveSegment = { kind: "thinking", text: "…" };
const notice: LiveSegment = { kind: "notice", text: "重试 1/3：connect timeout" };
const text: LiveSegment = { kind: "text", text: "…" };
const runningTool: LiveSegment = { kind: "tool", callId: "1", tool: "bash", done: false };
const doneTool: LiveSegment = { kind: "tool", callId: "1", tool: "bash", done: true };

describe("formatDuration", () => {
  it("reads as a duration, not a raw second count", () => {
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(60)).toBe("1m");
    expect(formatDuration(133)).toBe("2m13s");
    expect(formatDuration(3900)).toBe("1h05m");
  });
});

describe("runStage", () => {
  it("reads what the run is doing off its last segment", () => {
    expect(runStage(undefined)).toEqual({ stage: "正在思考" });
    expect(runStage(thinking)).toEqual({ stage: "正在思考" });
    expect(runStage(text)).toEqual({ stage: "正在生成回复" });
    expect(runStage(runningTool)).toEqual({ stage: "正在执行工具", tool: "bash" });
    expect(runStage(notice)).toEqual({ stage: "正在重试" });
  });

  it("a finished tool no longer claims to be executing", () => {
    expect(runStage(doneTool)).toEqual({ stage: "正在思考" });
  });
});

describe("deriveRunActivity", () => {
  it("says only what the run is doing — never how long it has been quiet or that it may be stuck", () => {
    // 一个跑了 20 分钟、安静了 15 分钟的回合，和刚起步的回合显示的是同一句话：阶段本身。
    const long = deriveRunActivity({ segment: thinking, elapsed: 1200 });
    expect(long).toEqual({ stage: "正在思考", elapsed: 1200, elapsedLabel: "20m" });
    expect(JSON.stringify(long)).not.toMatch(/静默|卡住/);
  });

  it("carries a human-readable elapsed time", () => {
    expect(deriveRunActivity({ segment: thinking, elapsed: 133 }).elapsedLabel).toBe("2m13s");
  });

  it("never renders a negative clock, and floors fractional seconds", () => {
    expect(deriveRunActivity({ segment: thinking, elapsed: -4 }).elapsed).toBe(0);
    expect(deriveRunActivity({ segment: thinking, elapsed: 2.8 }).elapsed).toBe(2);
  });

  it("carries the tool through so the row can name it", () => {
    expect(deriveRunActivity({ segment: runningTool, elapsed: 5 }).tool).toBe("bash");
    expect(deriveRunActivity({ segment: text, elapsed: 5 }).tool).toBeUndefined();
  });
});

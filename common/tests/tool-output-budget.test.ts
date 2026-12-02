import { describe, expect, it } from "vitest";
import { applyToolOutputBudget, capToolOutputText, DEFAULT_TOOL_OUTPUT_MAX_BYTES, resolveToolOutputMaxBytes } from "../engine/runtime/tool-output-budget.js";

/** 一条 `bash` 工具结果的现场，字段只取这个模块真正读的那几个。 */
function bashResult(text: string, extra: { details?: unknown; structuredContent?: unknown } = {}) {
  return {
    toolName: "bash" as const,
    content: [{ type: "text" as const, text }],
    details: extra.details,
    structuredContent: extra.structuredContent,
  };
}

describe("capToolOutputText", () => {
  it("returns the very same string when it fits, so callers can tell nothing changed", () => {
    const text = "ok\n";
    expect(capToolOutputText(text, 1024)).toBe(text);
  });

  it("keeps the head and the tail, dropping the middle", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line-${i}`).join("\n");
    const capped = capToolOutputText(lines, 1024);
    expect(capped.startsWith("line-0\n")).toBe(true);
    expect(capped.endsWith("line-499")).toBe(true);
    expect(capped).not.toContain("line-250\n");
    expect(capped).toContain("中间省略");
  });

  it("stays within the byte budget (plus the one-line notice)", () => {
    const capped = capToolOutputText("x".repeat(20_000), 1024);
    // 头尾合计不超过预算；说明行是常量级，单独留出余量。
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThan(1024 + 200);
  });

  it("never cuts a multibyte character in half", () => {
    const text = "中文日志行\n".repeat(2_000);
    const capped = capToolOutputText(text, 1_000);
    expect(capped).not.toContain("\uFFFD");
    // 头尾都必须落在完整汉字上：不能出现半个字的残片。
    expect(capped.startsWith("中文日志行")).toBe(true);
    expect(capped.endsWith("中文日志行\n")).toBe(true);
  });

  it("reports the real omitted size instead of guessing", () => {
    const text = "a".repeat(5_000);
    const capped = capToolOutputText(text, 1_000);
    const match = /中间省略 (\d+) 字节 \/ 原文共 (\d+) 字节/.exec(capped);
    expect(match).not.toBeNull();
    expect(Number(match?.[2])).toBe(5_000);
    expect(Number(match?.[1])).toBeGreaterThan(3_000);
  });

  it("is a no-op when the budget is zero, which is how the knob is switched off", () => {
    const text = "y".repeat(10_000);
    expect(capToolOutputText(text, 0)).toBe(text);
  });
});

describe("applyToolOutputBudget", () => {
  const big = "z".repeat(20_000);

  it("caps a bash result and leaves the full-output path in front of the model", () => {
    const applied = applyToolOutputBudget(bashResult(big, { details: { fullOutputPath: "/tmp/pi-bash/out.txt" } }), DEFAULT_TOOL_OUTPUT_MAX_BYTES);
    const text = applied?.content?.[0];
    expect(text?.type).toBe("text");
    expect((text as { text: string }).text).toContain("[完整输出：/tmp/pi-bash/out.txt]");
  });

  it("keeps structuredContent, which codemode scripts read instead of the text", () => {
    const structuredContent = { output: big, truncated: false, exit_code: 0 };
    const applied = applyToolOutputBudget(bashResult(big, { structuredContent }), DEFAULT_TOOL_OUTPUT_MAX_BYTES);
    expect(applied?.structuredContent).toEqual(structuredContent);
  });

  it("does not touch `read`, because capping it would only buy an offset re-read", () => {
    const applied = applyToolOutputBudget({ toolName: "read" as never, content: [{ type: "text" as const, text: big }] }, DEFAULT_TOOL_OUTPUT_MAX_BYTES);
    expect(applied).toBeUndefined();
  });

  it("does not touch a result that already fits", () => {
    expect(applyToolOutputBudget(bashResult("short"), DEFAULT_TOOL_OUTPUT_MAX_BYTES)).toBeUndefined();
  });

  it("passes image blocks through unchanged", () => {
    const applied = applyToolOutputBudget(
      { toolName: "bash" as const, content: [{ type: "text" as const, text: big }, { type: "image" as const, data: "AAAA", mimeType: "image/png" }] },
      DEFAULT_TOOL_OUTPUT_MAX_BYTES,
    );
    expect(applied?.content?.[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
  });

  it("is off at budget zero", () => {
    expect(applyToolOutputBudget(bashResult(big), 0)).toBeUndefined();
  });
});

describe("resolveToolOutputMaxBytes", () => {
  it("defaults to 8KB", () => {
    expect(resolveToolOutputMaxBytes({})).toBe(DEFAULT_TOOL_OUTPUT_MAX_BYTES);
  });

  it("reads an override, including the zero that disables it", () => {
    expect(resolveToolOutputMaxBytes({ PROTO_AGENT_TOOL_OUTPUT_MAX: "2048" })).toBe(2048);
    expect(resolveToolOutputMaxBytes({ PROTO_AGENT_TOOL_OUTPUT_MAX: "0" })).toBe(0);
  });

  it("ignores a value that is not a non-negative integer rather than half-applying it", () => {
    expect(resolveToolOutputMaxBytes({ PROTO_AGENT_TOOL_OUTPUT_MAX: "-5" })).toBe(DEFAULT_TOOL_OUTPUT_MAX_BYTES);
    expect(resolveToolOutputMaxBytes({ PROTO_AGENT_TOOL_OUTPUT_MAX: "8kb" })).toBe(DEFAULT_TOOL_OUTPUT_MAX_BYTES);
  });
});

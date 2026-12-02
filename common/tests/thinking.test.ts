import { describe, expect, it } from "vitest";
import { DEFAULT_THINKING_EFFORT, isThinkingEffort, THINKING_EFFORTS, toOpenCodeReasoningEffort, toPiSdkThinkingLevel } from "../engine/runtime/thinking.js";

describe("thinking effort mapping", () => {
  it("offers exactly the four platform levels", () => {
    expect([...THINKING_EFFORTS]).toEqual(["low", "medium", "high", "max"]);
  });

  it("maps onto the Pi SDK levels, whose top level is xhigh", () => {
    expect(THINKING_EFFORTS.map((effort) => toPiSdkThinkingLevel(effort))).toEqual(["low", "medium", "high", "xhigh"]);
  });

  // 这里以前还有一条 `toDshThinkingLevel` 的断言（DSH 顶档叫 `max`，不是 Pi SDK 的 `xhigh`）。它随代码
  // 一起删了：DSH 接受哪些档位由接入时冻结的契约给（`contract.thinking.levels`），平台不再自带那张表。
  // 那个坑本身仍然成立，记在 `docs/runtime-provider-guide.md` 里。

  it("maps onto OpenCode levels, whose top level is max", () => {
    expect(THINKING_EFFORTS.map((effort) => toOpenCodeReasoningEffort(effort))).toEqual(["low", "medium", "high", "max"]);
  });

  // 这里以前有一条 `toClaudeEffort` 的断言（四档同名，映射不改名）。它随代码一起删了：Claude Code
  // 接受什么档位是**用户装的那一版**的属性，平台只在接入时才知道，那份映射现在活在契约里
  // （`common/tests/runtime-contract.test.ts` 用一份 claude 形状的契约覆盖它）。

  it("rejects anything outside the platform vocabulary", () => {
    expect(isThinkingEffort("high")).toBe(true);
    expect(isThinkingEffort("xhigh")).toBe(false); // a runtime-native level, not a platform one
    expect(isThinkingEffort("off")).toBe(false);
    expect(isThinkingEffort(undefined)).toBe(false);
  });

  it("always has a concrete default level, so there is nothing ambiguous to fall back to", () => {
    expect(isThinkingEffort(DEFAULT_THINKING_EFFORT)).toBe(true);
    expect(DEFAULT_THINKING_EFFORT).toBe("medium");
  });
});

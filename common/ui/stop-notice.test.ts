import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chat } from "./src/views/chat";
import { isUserCancellation } from "./src/connection";
import type { Session } from "./src/types";

/**
 * 用户自己按了「停止」不是执行失败。服务端把 `executionStatus` 置为 `cancelled` 并在 `lastError`
 * 里写下 "Execution cancelled by user" / "Execution cancelled"；界面必须把它显示成中性提示
 * （「本轮已停止」），而不是把 Runtime/模型名和这句内部文案一起红字摆出来。
 */
const renderSession = (overrides: Partial<Session>): string => renderToStaticMarkup(createElement(Chat, {
  session: {
    id: "s1", agent: "a", runtime: "pi-sdk", model: "deepseek/deepseek-v4.1-flash", agentRevision: "r",
    status: "aborted", executionStatus: "cancelled", messages: [], createdAt: "", updatedAt: "",
    ...overrides,
  } as unknown as Session,
  segments: [],
  permission: "danger-full-access",
  onPermissionChange: async () => undefined,
  thinkingEffort: "medium",
  onThinkingChange: async () => undefined,
  onSend: async () => true,
  onAbort: () => undefined,
  onNew: () => undefined,
}));

describe("isUserCancellation", () => {
  it("matches exactly the two messages the server writes when the user stops a turn", () => {
    expect(isUserCancellation("Execution cancelled by user")).toBe(true);
    expect(isUserCancellation("Execution cancelled")).toBe(true);
    expect(isUserCancellation("  Execution cancelled by user  ")).toBe(true);
  });

  it("does not match real failures or empty input", () => {
    expect(isUserCancellation("Pi SDK turn timed out after 3600s")).toBe(false);
    expect(isUserCancellation("Execution interrupted by server restart")).toBe(false);
    expect(isUserCancellation("")).toBe(false);
    expect(isUserCancellation(undefined)).toBe(false);
    expect(isUserCancellation(null)).toBe(false);
  });
});

describe("stop notice", () => {
  it("renders a user-cancelled turn as a neutral notice, not a failure", () => {
    const html = renderSession({ lastError: "Execution cancelled by user" });
    expect(html).toContain("本轮已停止");
    expect(html).not.toContain("执行失败");
    expect(html).not.toContain("Execution cancelled by user");
    expect(html).not.toContain("deepseek/deepseek-v4.1-flash");
  });

  it("stays neutral even when the stored message differs slightly", () => {
    const html = renderSession({ lastError: "Execution cancelled" });
    expect(html).toContain("本轮已停止");
    expect(html).not.toContain("执行失败");
  });

  it("still renders a real failure as the red error bubble, in product wording", () => {
    const html = renderSession({ executionStatus: "failed", lastError: "Pi SDK turn timed out after 3600s" });
    // 标题换成用户能据以行动的分类，而不是一律「执行失败」（见 `../error-text`）。
    expect(html).toContain("运行时没有进展");
    expect(html).toContain("system-error");
    // 原文不再摆在正面上：收起在「技术详情」里，排障时再展开。
    expect(html).toContain("技术详情");
    expect(html).toContain("Pi SDK turn timed out after 3600s");
  });
});

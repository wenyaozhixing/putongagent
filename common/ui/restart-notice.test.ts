import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chat } from "./src/views/chat";
import { SERVER_RESTART_INTERRUPTION } from "./src/connection";
import type { Session } from "./src/types";

/**
 * A restart is not a failure. The server writes `lastError = "Execution interrupted by server
 * restart"` when it recovers the turn it killed on shutdown; the view must show that as a neutral
 * notice ("platform restarting"), while a real failure keeps the red error bubble.
 */
const renderWithError = (lastError: string): string => renderToStaticMarkup(createElement(Chat, {
  session: { id: "s1", agent: "a", runtime: "pi-sdk", agentRevision: "r", status: "active", executionStatus: "idle", lastError, messages: [], createdAt: "", updatedAt: "" } as unknown as Session,
  segments: [],
  permission: "danger-full-access",
  onPermissionChange: async () => undefined,
  thinkingEffort: "medium",
  onThinkingChange: async () => undefined,
  onSend: async () => true,
  onAbort: () => undefined,
  onNew: () => undefined,
}));

describe("restart interruption notice", () => {
  it("renders the restart interruption as a neutral notice, not a failure", () => {
    const html = renderWithError(SERVER_RESTART_INTERRUPTION);
    expect(html).toContain("平台重启，本轮已中断");
    expect(html).not.toContain("执行失败");
    expect(html).not.toContain(SERVER_RESTART_INTERRUPTION);
  });

  it("still renders a real error as the failure bubble, in product wording", () => {
    const html = renderWithError("Pi SDK turn timed out after 3600s");
    expect(html).toContain("运行时没有进展");
    expect(html).toContain("技术详情");
    expect(html).toContain("Pi SDK turn timed out after 3600s");
  });
});

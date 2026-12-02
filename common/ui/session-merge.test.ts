import { describe, expect, it } from "vitest";
import { mergeSession } from "./src/ui-state";

/**
 * 会话消息是只追加的：服务端快照可能比界面上已有的更旧（停止响应在发送落盘前读到旧文件、
 * 轮询响应乱序）。如果直接替换 session，用户刚发的消息就会从界面上消失——这正是要修的观感。
 */
describe("mergeSession", () => {
  const message = (id: string, createdAt: string, extra: Record<string, unknown> = {}) => ({ id, createdAt, text: id, ...extra });
  const session = (id: string, messages: ReturnType<typeof message>[]) => ({ id, messages });

  it("保留本地已有、但服务端快照里缺失的消息", () => {
    const current = session("s1", [message("m1", "2026-01-01T00:00:00.000Z"), message("m2", "2026-01-01T00:00:01.000Z")]);
    const stale = session("s1", [message("m1", "2026-01-01T00:00:00.000Z")]);
    expect(mergeSession(current, stale).messages.map((item) => item.id)).toEqual(["m1", "m2"]);
  });

  it("同一个 id 以服务端为准（取消状态要生效）", () => {
    const current = session("s1", [message("m1", "2026-01-01T00:00:00.000Z", { status: "running" })]);
    const incoming = session("s1", [message("m1", "2026-01-01T00:00:00.000Z", { status: "cancelled" })]);
    const merged = mergeSession(current, incoming);
    expect(merged.messages).toHaveLength(1);
    expect(merged.messages[0]).toMatchObject({ id: "m1", status: "cancelled" });
  });

  it("合并后按 createdAt 恢复时间顺序", () => {
    const current = session("s1", [message("late", "2026-01-01T00:00:02.000Z")]);
    const incoming = session("s1", [message("early", "2026-01-01T00:00:01.000Z")]);
    expect(mergeSession(current, incoming).messages.map((item) => item.id)).toEqual(["early", "late"]);
  });

  it("不同会话直接采用新快照，不做跨会话合并", () => {
    const current = session("s1", [message("m1", "2026-01-01T00:00:00.000Z")]);
    const incoming = session("s2", [message("m2", "2026-01-01T00:00:01.000Z")]);
    expect(mergeSession(current, incoming)).toBe(incoming);
  });
});

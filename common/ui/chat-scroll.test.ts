import { describe, expect, it } from "vitest";
import { decideStick, type ScrollAnchor } from "./src/chat-scroll";

/**
 * 「思考时页面滚不动」的回归锁：贴底只能由「切会话 / 贴着底 / 刚发出一条**新**消息」触发，
 * 不能由「最后一条消息是 user」触发——一轮没落盘回复时最后一条永远是 user。
 */
describe("decideStick", () => {
  const user = (id: string): ScrollAnchor => ({ id, role: "user" });
  const assistant = (id: string): ScrollAnchor => ({ id, role: "assistant" });

  it("思考中：最后一条是刚发过、已见过的 user 消息，往上翻就不该再被拽回底部", () => {
    const first = decideStick({ sessionSwitched: false, pinned: true, lastMessage: user("m2"), seenLastMessageId: "m1" });
    // 发出这一句时跟一次——保证新消息在视口里
    expect(first.stick).toBe(true);
    expect(first.seenLastMessageId).toBe("m2");
    // 之后整轮（思考 + 流式）都只认 pinned，用户上翻不再跟随
    const later = decideStick({ sessionSwitched: false, pinned: false, lastMessage: user("m2"), seenLastMessageId: "m2" });
    expect(later.stick).toBe(false);
  });

  it("用户贴着底时继续跟（流式增长不留缝）", () => {
    expect(decideStick({ sessionSwitched: false, pinned: true, lastMessage: user("m2"), seenLastMessageId: "m2" }).stick).toBe(true);
    expect(decideStick({ sessionSwitched: false, pinned: true, lastMessage: assistant("m3"), seenLastMessageId: "m2" }).stick).toBe(true);
  });

  it("回复落盘时若用户已上翻，不把人拽回底部", () => {
    expect(decideStick({ sessionSwitched: false, pinned: false, lastMessage: assistant("m3"), seenLastMessageId: "m2" }).stick).toBe(false);
  });

  it("绕过输入框进来的 user 消息（排队补发 / 渠道）也要跟一次", () => {
    expect(decideStick({ sessionSwitched: false, pinned: false, lastMessage: user("m4"), seenLastMessageId: "m3" }).stick).toBe(true);
  });

  it("切会话一律贴底，哪怕那条 user 消息早就见过", () => {
    expect(decideStick({ sessionSwitched: true, pinned: false, lastMessage: user("m2"), seenLastMessageId: "m2" }).stick).toBe(true);
  });

  it("空会话没有消息可跟", () => {
    expect(decideStick({ sessionSwitched: false, pinned: false, lastMessage: undefined, seenLastMessageId: undefined })).toEqual({
      stick: false,
      seenLastMessageId: undefined,
    });
  });
});

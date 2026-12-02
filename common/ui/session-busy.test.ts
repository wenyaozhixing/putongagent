import { describe, expect, it } from "vitest";
import { ApiError } from "./src/api";
import { isSessionBusy } from "./src/session-busy";

/**
 * 「这一轮还没收尾」必须被认成排队，不是失败。
 *
 * 两个方向的错误都在真机上出现过：文案一改，排队变成弹红字；而老的 500 + `Session is busy`
 * 又必须照样认出来（服务端升级是渐进的，界面不能只认新 code）。
 */
describe("isSessionBusy", () => {
  it("认服务端的 409 SESSION_BUSY", () => {
    expect(isSessionBusy(new ApiError("Session is busy: s1", 409, "SESSION_BUSY"))).toBe(true);
  });

  it("老的 500 + 文案照样认（没升级的服务端）", () => {
    expect(isSessionBusy(new ApiError("Session is busy: s1", 500))).toBe(true);
    expect(isSessionBusy(new Error("Session has a running execution: s1"))).toBe(true);
    expect(isSessionBusy(new Error("another execution in progress"))).toBe(true);
  });

  it("别的 409 不算排队：AGENT_LOCKED 有自己的处理（弹解锁框）", () => {
    expect(isSessionBusy(new ApiError("locked", 409, "AGENT_LOCKED"))).toBe(false);
    expect(isSessionBusy(new Error("attachment not found: a.png"))).toBe(false);
    expect(isSessionBusy(undefined)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { SERVER_RESTART_INTERRUPTION, connectionStatus, isServerRestartInterruption, markOffline, markOnline, markRestarting, shouldReloadForBuild } from "./src/connection";

describe("isServerRestartInterruption", () => {
  it("matches the exact message the server writes on restart recovery", () => {
    expect(isServerRestartInterruption(SERVER_RESTART_INTERRUPTION)).toBe(true);
    expect(isServerRestartInterruption(`  ${SERVER_RESTART_INTERRUPTION}  `)).toBe(true);
  });

  it("does not match real failures or empty input", () => {
    expect(isServerRestartInterruption("Pi SDK made no progress for 600s")).toBe(false);
    expect(isServerRestartInterruption("")).toBe(false);
    expect(isServerRestartInterruption(undefined)).toBe(false);
    expect(isServerRestartInterruption(null)).toBe(false);
  });
});

describe("连接状态：重启与断连必须分开", () => {
  it("markRestarting 置 restarting，重连后复位", () => {
    markRestarting();
    expect(connectionStatus().online).toBe(false);
    expect(connectionStatus().restarting).toBe(true);
    markOnline("b1");
    expect(connectionStatus().online).toBe(true);
    expect(connectionStatus().restarting).toBe(false);
  });

  it("markOffline 清掉 restarting（重启之后真的没起来，不能继续说「正在重启」）", () => {
    markRestarting();
    markOffline();
    expect(connectionStatus().restarting).toBe(false);
    expect(connectionStatus().online).toBe(false);
    markOnline();
  });
});

describe("shouldReloadForBuild", () => {
  it("only reloads when a known build changed", () => {
    expect(shouldReloadForBuild("a", "b")).toBe(true);
    expect(shouldReloadForBuild("a", "a")).toBe(false);
    expect(shouldReloadForBuild(null, "b")).toBe(false);
  });
});

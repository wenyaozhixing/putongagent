import { describe, expect, it } from "vitest";
import { connectionStatus, isNetworkError, isReportAbandonment, markOffline, markOnline, NetworkError, shouldReloadForBuild, subscribeConnection } from "../ui/src/connection.js";

/**
 * 连接状态机是"发布到 dev 不再白屏/断连"的客户端一大半：它决定界面什么时候显示"正在重连"、
 * 什么时候该刷新去拿新构建。这里只测纯逻辑（状态迁移、构建号比对），不起 DOM。
 */
describe("connection status", () => {
  it("markOffline 只在在线→离线时发布一次，重复标记不再抛事件", () => {
    markOnline("build-1");
    const seen: boolean[] = [];
    const stop = subscribeConnection((status) => seen.push(status.online));
    markOffline();
    markOffline();
    stop();
    expect(seen).toEqual([false]);
    expect(connectionStatus().online).toBe(false);
  });

  it("离线→在线记一次重连，在线→在线不记", () => {
    markOffline();
    const before = connectionStatus().reconnects;
    markOnline("build-1");
    expect(connectionStatus().reconnects).toBe(before + 1);
    markOnline("build-1"); // 又成功一次，但没断过
    expect(connectionStatus().reconnects).toBe(before + 1);
  });

  it("带上构建号时更新，省略时保留原值", () => {
    markOnline("build-a");
    expect(connectionStatus().buildId).toBe("build-a");
    markOnline();
    expect(connectionStatus().buildId).toBe("build-a");
  });
});

describe("shouldReloadForBuild", () => {
  it("首次探活（还没有基线）不算换版", () => {
    expect(shouldReloadForBuild(null, "build-a")).toBe(false);
  });

  it("构建号没变不刷新；变了才刷新", () => {
    expect(shouldReloadForBuild("build-a", "build-a")).toBe(false);
    expect(shouldReloadForBuild("build-a", "build-b")).toBe(true);
  });

  it("服务端给不出构建号时不刷新，避免误刷成循环", () => {
    expect(shouldReloadForBuild("build-a", null)).toBe(false);
  });
});

describe("NetworkError", () => {
  it("是 Error 的子类且被 isNetworkError 认出", () => {
    expect(isNetworkError(new NetworkError())).toBe(true);
    expect(isNetworkError(new Error("boom"))).toBe(false);
  });
});

describe("isReportAbandonment", () => {
  it("把「汇报没能说出口」和真正的执行失败区分开", () => {
    // 这不是执行失败：模型/运行时都没错，只是那批后台结果重试用尽、平台决定停手。
    expect(isReportAbandonment("平台有 2 件事没能说出口（试了 3 次，已停下）：后台任务「打包」已结束。")).toBe(true);
    expect(isReportAbandonment("EPERM: operation not permitted, rename 's.json'")).toBe(false);
    expect(isReportAbandonment("System report cancelled by user")).toBe(false);
    expect(isReportAbandonment(null)).toBe(false);
  });
});

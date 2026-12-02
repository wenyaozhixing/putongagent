import { describe, expect, it } from "vitest";
import { dialogFor } from "./src/components/updater-panel";
import type { UpdaterState } from "./src/desktop";

/**
 * 「点检查更新要弹窗」这条要求，实质是**状态 → 弹窗**的映射：
 * 弹什么、给哪几个按钮，全看这一次检查落到了哪个状态。渲染层不好在 Node 里点，
 * 就把这段纯映射钉住——它错了，用户点完检查还是只能对着设置页里一行小字猜。
 */
const state = (patch: Partial<UpdaterState>): UpdaterState => ({
  supported: true,
  currentVersion: "0.1.56",
  feedUrl: "https://example.test/releases/win/",
  status: "idle",
  logPath: "/tmp/updater.log",
  ...patch,
});

describe("升级弹窗", () => {
  it("已是最新 → 说清当前版本，只给「知道了」", () => {
    expect(dialogFor(state({ status: "latest" }))).toEqual({ kind: "latest", version: "0.1.56" });
  });

  it("发现新版本 → 问要不要下载，并把更新说明带上", () => {
    expect(dialogFor(state({ status: "available", availableVersion: "0.1.57", releaseNotes: "向导置顶" })))
      .toEqual({ kind: "available", version: "0.1.57", notes: "向导置顶" });
    // 源上没写说明就不编一个空的。
    expect(dialogFor(state({ status: "available", availableVersion: "0.1.57" })))
      .toEqual({ kind: "available", version: "0.1.57" });
  });

  it("下载完 → 问要不要现在装（不是直接弹安装向导）", () => {
    expect(dialogFor(state({ status: "ready", availableVersion: "0.1.57" }))).toEqual({ kind: "ready", version: "0.1.57" });
  });

  it("检查失败 / 装失败 → 说原因，不假装成功", () => {
    expect(dialogFor(state({ status: "error", error: "取更新清单失败：HTTP 503" })))
      .toEqual({ kind: "error", message: "取更新清单失败：HTTP 503" });
    expect(dialogFor(state({ status: "failed", failedVersion: "0.1.57", failedReason: "安装包不见了" })))
      .toEqual({ kind: "error", message: "安装包不见了" });
  });

  it("下载中、还没有结果时不弹：正在发生的事不需要一个弹窗去打断", () => {
    expect(dialogFor(state({ status: "downloading", availableVersion: "0.1.57", percent: 40 }))).toBeNull();
    expect(dialogFor(state({ status: "checking" }))).toBeNull();
  });
});

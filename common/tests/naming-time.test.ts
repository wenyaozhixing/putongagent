import { describe, expect, it } from "vitest";
import { assertTimeZone, namingDate, namingTimeZone } from "../engine/time/naming.js";
import { feedbackDay } from "../server/routes/feedback.js";

/**
 * 命名日期（导出文件名、反馈归档目录）的时区边界。
 *
 * 全部注入时钟与时区，不依赖跑测试那台机器的 `TZ` —— 否则 CI 用 UTC、开发机用 CST 会一个过一个挂，
 * 而两边都没测到真问题。
 */
describe("namingDate", () => {
  it("按给定时区算日期，不是 UTC 日期", () => {
    // 北京时间 10-24 00:01，UTC 还是 10-23 16:01。
    const edge = new Date("2026-10-23T16:01:00Z");
    expect(namingDate(edge, "Asia/Shanghai")).toBe("2026-10-24");
    expect(namingDate(edge, "UTC")).toBe("2026-10-23");
    // 西安市没有 DST，但同一时刻在纽约还是 10-23 中午。
    expect(namingDate(edge, "America/New_York")).toBe("2026-10-23");
  });

  it("跨夏令时切换仍按当地日历算", () => {
    // 2026-03-08 美东 02:00 进入 EDT。切换前后各取一个"当地已过零点"的时刻。
    expect(namingDate(new Date("2026-03-08T04:30:00Z"), "America/New_York")).toBe("2026-03-07"); // EST 23:30
    expect(namingDate(new Date("2026-03-09T03:30:00Z"), "America/New_York")).toBe("2026-03-08"); // EDT 23:30
    // 反向：同样是当地 03-08，UTC 已经是 03-09 了。
    expect(namingDate(new Date("2026-03-09T03:30:00Z"), "UTC")).toBe("2026-03-09");
  });

  it("UTC 主时区写 utc 也认，非法时区立刻报错", () => {
    expect(namingDate(new Date("2026-10-23T16:01:00Z"), "utc")).toBe("2026-10-23");
    expect(() => namingDate(new Date(), "Mars/Olympus")).toThrow(/不是有效的 IANA 时区/);
    expect(() => assertTimeZone("Mars/Olympus")).toThrow("PROTO_AGENT_NAMING_TIMEZONE");
  });
});

describe("namingTimeZone", () => {
  it("显式配置优先，utc/UTC 归一，非法时区立刻报错", () => {
    expect(namingTimeZone({ PROTO_AGENT_NAMING_TIMEZONE: "Asia/Shanghai" } as NodeJS.ProcessEnv)).toBe("Asia/Shanghai");
    expect(namingTimeZone({ PROTO_AGENT_NAMING_TIMEZONE: " utc " } as NodeJS.ProcessEnv)).toBe("UTC");
    expect(() => namingTimeZone({ PROTO_AGENT_NAMING_TIMEZONE: "Asia/Shanghai2" } as NodeJS.ProcessEnv)).toThrow("PROTO_AGENT_NAMING_TIMEZONE");
    // 显式配置压过桌面标记：部署者比设备更清楚用户在哪。
    expect(namingTimeZone({ PROTO_AGENT_NAMING_TIMEZONE: "UTC", PROTO_AGENT_DESKTOP: "1" } as NodeJS.ProcessEnv)).toBe("UTC");
  });

  it("桌面壳用设备时区，headless 部署退回 UTC（不假定服务器时区就是用户的）", () => {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const marker of ["PROTO_AGENT_DESKTOP", "PROTO_AGENT_LAUNCHER", "PROTO_AGENT_LITE"]) {
      expect(namingTimeZone({ [marker]: "1" } as NodeJS.ProcessEnv)).toBe(device);
    }
    // 标记写成 0/false/空 等于没设 —— 否则关掉桌面模式后文件名还会偷偷用机器时区。
    expect(namingTimeZone({ PROTO_AGENT_DESKTOP: "0" } as NodeJS.ProcessEnv)).toBe("UTC");
    expect(namingTimeZone({} as NodeJS.ProcessEnv)).toBe("UTC");
  });
});

describe("feedbackDay", () => {
  it("归档目录用命名日期（本地当天），跨零点不再落到前一天", () => {
    const edge = new Date("2026-10-23T16:01:00Z");
    expect(feedbackDay(edge, "Asia/Shanghai")).toBe("2026/10/24");
    expect(feedbackDay(edge, "UTC")).toBe("2026/10/23");
  });
});

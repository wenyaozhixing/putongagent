import { describe, expect, it } from "vitest";
import { cronLabel, taskIdLabel } from "./src/views/schedules.js";

/**
 * 定时任务卡上的时间：cron 原文（`0 9 * * *`）只有会读 cron 的人看得懂，
 * 卡片要给人话，原始表达式进悬停提示（P1-2）。
 */
describe("cronLabel", () => {
  it("常见节奏翻成人话", () => {
    expect(cronLabel("0 9 * * *")).toBe("每天 09:00");
    expect(cronLabel("30 18 * * *")).toBe("每天 18:30");
    expect(cronLabel("*/15 * * * *")).toBe("每 15 分钟");
    expect(cronLabel("0 * * * *")).toBe("每小时");
    expect(cronLabel("0 9 * * 1")).toBe("每周一 09:00");
    expect(cronLabel("0 9 1 * *")).toBe("每月 1 号 09:00");
  });

  it("说不清的表达式原样返回：宁可露原文，也不要翻错", () => {
    expect(cronLabel("0 9,18 * * *")).toBe("0 9,18 * * *");
    expect(cronLabel("0 9 * 3 *")).toBe("0 9 * 3 *");
    expect(cronLabel("不是 cron")).toBe("不是 cron");
  });
});

/**
 * 卡片上得看得见任务 id：它是 `schedule.js enable|run|delete <id>` 的唯一凭据，以前界面上完全不露，
 * 用户改/停/删只能翻 runtime/schedules.json。UUID 截前 8 位，人起的名原样显示。
 */
describe("taskIdLabel", () => {
  it("UUID 只显前 8 位", () => {
    expect(taskIdLabel("46326ee7-6173-4e63-8b15-fa05007efa3c")).toBe("46326ee7");
  });

  it("人起的名原样显示，不被截掉", () => {
    expect(taskIdLabel("dsh-track")).toBe("dsh-track");
    expect(taskIdLabel("daily-forest-story")).toBe("daily-forest-story");
  });
});

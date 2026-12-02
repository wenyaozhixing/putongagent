import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { displayTimeZone, localParts, localStamp, localTimes, withLocalTimes } from "../engine/time/display.js";
import { envSection } from "../engine/session/injection.js";
import { runJobCli } from "../server/cli/job.js";
import { runScheduleCli } from "../server/cli/schedule.js";
import { FileJobStateStore } from "../engine/job/state.js";
import { FileJobStore } from "../engine/job/store.js";
import { FileScheduleStateStore } from "../engine/schedule/state.js";
import { FileScheduleStore } from "../engine/schedule/store.js";

/**
 * 「报给用户的时间」这一层。
 *
 * 2026-11-17 的原始错：三个子代理 `04:23:04Z` 起、`04:28:03Z` 止，被原样报成「从 04:23:04 跑到
 * 04:28:03」——差八个时区。所以这里测的不是「有没有格式化函数」，是两件事：
 * 1) 产出端（`job.js list` / `schedule.js list`）**自带**本地写法，Agent 不必自己换算；
 * 2) 每轮注入的那行锚点与实际输出的 `…Local` 字段**同一个函数算**，不会出现两个钟点。
 *
 * 全部注入时区，不依赖跑测试那台机器的 `TZ`（与 naming-time.test.ts 同一条理由）。
 */

const dirs: string[] = [];
afterEach(() => {
  delete process.env.PROTO_AGENT_NAMING_TIMEZONE;
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

let counter = 0;
function tmpDir(): string {
  const dir = path.join(os.tmpdir(), `display-time-${process.pid}-${++counter}`);
  dirs.push(dir);
  return dir;
}

const SUBAGENT_START = "2026-11-17T04:23:04.220Z";
const SUBAGENT_END = "2026-11-17T04:28:03.000Z";

describe("localStamp", () => {
  it("把 UTC 写成带偏移的本地时刻，跨零点也不落到前一天", () => {
    // 就是出错的那两个时刻：UTC 04:23:04 = 北京时间 12:23:04。
    expect(localStamp(SUBAGENT_START, "Asia/Shanghai")).toBe("2026-11-17 12:23:04+08:00");
    expect(localStamp(SUBAGENT_END, "Asia/Shanghai")).toBe("2026-11-17 12:28:03+08:00");
    // 纽约在标准时（UTC-5）：早八小时，日期退一天。
    expect(localStamp(SUBAGENT_START, "America/New_York")).toBe("2026-11-16 23:23:04-05:00");
    // 半小时偏移的时区不能写成整数小时（印度 +05:30）。
    expect(localStamp(SUBAGENT_START, "Asia/Kolkata")).toBe("2026-11-17 09:53:04+05:30");
    expect(localStamp(SUBAGENT_START, "UTC")).toBe("2026-11-17 04:23:04+00:00");
  });

  it("偏移跟着夏令时变，不是写死的常数", () => {
    // 美东 2026-03-08 02:00 进入 EDT：同一台机器、同一个时区名，偏移从 -05:00 变 -04:00。
    expect(localStamp("2026-03-08T04:30:00Z", "America/New_York")).toBe("2026-03-07 23:30:00-05:00");
    expect(localStamp("2026-03-09T03:30:00Z", "America/New_York")).toBe("2026-03-08 23:30:00-04:00");
  });

  it("解析不了的输入给 undefined，不编一个时间出来", () => {
    expect(localStamp("not-a-date", "Asia/Shanghai")).toBeUndefined();
    expect(localTimes(["createdAt"], { createdAt: "garbage" }, "Asia/Shanghai")).toEqual({});
    expect(localTimes(["createdAt"], {}, "Asia/Shanghai")).toEqual({});
  });

  it("补出来的字段名是 `<原名>Local`，原值一个字节都不动", () => {
    const record = { id: "x", createdAt: SUBAGENT_START, expiresAt: "garbage" };
    const out = withLocalTimes(record, ["createdAt", "expiresAt"], "Asia/Shanghai");
    expect(out.createdAt).toBe(SUBAGENT_START);
    expect(out.createdAtLocal).toBe("2026-11-17 12:23:04+08:00");
    // 坏值当没有：不写一个假的 `expiresAtLocal`。
    expect(out).not.toHaveProperty("expiresAtLocal");
  });

  it("时区优先配置，其次设备时区（display 与 naming 唯一的差别）", () => {
    expect(displayTimeZone({ PROTO_AGENT_NAMING_TIMEZONE: "Asia/Shanghai" } as NodeJS.ProcessEnv)).toBe("Asia/Shanghai");
    // 没配置时**不退回 UTC**：这里只决定「显示成几点」，设备时区就是用户看表的时间。
    expect(displayTimeZone({} as NodeJS.ProcessEnv)).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});

describe("每轮注入的时间锚点", () => {
  it("与产出端同一个函数算：注入的钟点等于 `…Local` 字段的钟点", () => {
    process.env.PROTO_AGENT_NAMING_TIMEZONE = "Asia/Shanghai";
    const at = new Date(SUBAGENT_START);
    const line = envSection(at);
    const parts = localParts(at, "Asia/Shanghai")!;
    // 注入到分（秒是噪音），偏移与字段里的偏移必须逐字相同。
    expect(line).toContain(`本地 ${parts.minuteStamp}`);
    expect(line).toContain(`UTC+8`);
    const field = localStamp(at, "Asia/Shanghai")!;
    expect(field.startsWith(parts.minuteStamp)).toBe(true);
    expect(field.endsWith(parts.offset)).toBe(true);
  });

  it("明确要求「照抄」，不要求 Agent 自己换算", () => {
    const line = envSection(new Date(), "linux");
    expect(line).toContain("不要自己换算");
    expect(line).toContain("…Local");
    // 没有那份字段的（日志、裸 JSON）才按锚点换算——这句留着，否则 Agent 会去猜日志里的钟点。
    expect(line).toContain("才按上面这个锚点换算");
  });
});

describe("产出端自带本地写法", () => {
  const SESSION = "11111111-2222-3333-4444-555555555555";

  it("job.js list 里每条都带 createdAtLocal / expiresAtLocal", async () => {
    process.env.PROTO_AGENT_NAMING_TIMEZONE = "Asia/Shanghai";
    const dir = tmpDir();
    const store = new FileJobStore(dir);
    const state = new FileJobStateStore(dir);
    await runJobCli(
      ["add", "--agent", "测试agent", "--session", SESSION, "--after", "30m", "--id", "j1", "--title", "评审：天空与太阳算法"],
      { store, state },
    );
    const listed = JSON.parse(await runJobCli(["list"], { store, state })) as Array<Record<string, unknown>>;
    const job = listed[0]!;
    // UTC 原值还在（排序/过期判断还靠它），旁边多一份能直接念出来的本地时刻。
    expect(typeof job.createdAt).toBe("string");
    expect(String(job.createdAtLocal)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+08:00$/);
    expect(String(job.expiresAtLocal)).toMatch(/\+08:00$/);
    // 本地写法与 UTC 原值指的是同一时刻，不是重新取了一次钟。差只可能来自「写到秒」
    // （`expiresAt` 带毫秒，`…Local` 不带——给人看的时间不需要毫秒），所以是 0 ≤ 差 < 1s。
    const delta = Date.parse(String(job.expiresAt)) - Date.parse(String(job.expiresAtLocal));
    expect(delta).toBeGreaterThanOrEqual(0);
    expect(delta).toBeLessThan(1000);
  });

  it("schedule.js list 里带 nextRunAtLocal / lastRunAtLocal", async () => {
    process.env.PROTO_AGENT_NAMING_TIMEZONE = "Asia/Shanghai";
    const dir = tmpDir();
    const deps = { store: new FileScheduleStore(dir), state: new FileScheduleStateStore(dir) };
    const created = JSON.parse(
      await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--id", "s1"], deps),
    ) as { id: string };
    await deps.state.set(created.id, { nextRunAt: "2026-11-18T01:00:00.000Z", lastRunAt: SUBAGENT_START });
    const listed = JSON.parse(await runScheduleCli(["list"], deps)) as Array<Record<string, unknown>>;
    // 09:00 北京时间 = 01:00Z：这两个钟点差八小时，正是以前会被念错的地方。
    expect(listed[0]!.nextRunAtLocal).toBe("2026-11-18 09:00:00+08:00");
    expect(listed[0]!.lastRunAtLocal).toBe("2026-11-17 12:23:04+08:00");
  });
});

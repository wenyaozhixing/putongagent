/**
 * 给人（和 Agent）看的时刻：`2026-11-17 12:23:03+08:00`。
 *
 * 为什么必须有它：平台对机器一律存 UTC（`…Z` 或毫秒时间戳），而 Agent 读到这份数据后**要自己换算**
 * 才敢报给用户——换算是会错的。2026-11-17 实测：三个子代理 `04:23:04Z` 起、`04:28:03Z` 止，被原样
 * 报成「从 04:23:04 跑到 04:28:03」，差八个时区（10-26 那次「本地 13:01 报成 05:01」是同一个错）。
 * 只靠提示语「报之前记得换算」治不住：每一轮都要算，每一轮都有算错的机会。
 *
 * 所以凡是要进 Agent 眼睛的时间，都在**产出端**（`job.js` / `schedule.js` / `GET /api/jobs`）附一份
 * 本地写法（`createdAt` → `createdAtLocal`），「换算」就退化成「照抄」。UTC 原值一个字都不动：
 * 排序、去重、过期判断仍走 UTC（与 `naming.ts` 同一条纪律：显示的归显示，存储的归存储）。
 *
 * 时区怎么定：`PROTO_AGENT_NAMING_TIMEZONE` > 设备时区。与 `namingTimeZone()` 的唯一区别是没有配置
 * 时**不退回 UTC**——那里用来给文件按日期命名，不能假定服务器时区就是用户的；这里只决定「显示成几点」，
 * 而且必须与每轮注入给 Agent 的那行「本地时间」逐字一致（两者都走本文件），否则同一份数据两个钟点。
 */
import { namingTimeZone } from "./naming.js";

/** 显示用的时区：显式配置 > 设备时区。读 `env` 是为了让测试与设置改动都不必重启。 */
export function displayTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PROTO_AGENT_NAMING_TIMEZONE?.trim()) return namingTimeZone(env);
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** `GMT+08:00` 里的偏移 → 分钟数（东正西负）。取不到就当 0（UTC），不编造。 */
export function offsetMinutesAt(date: Date, timeZone: string): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(date)
    .find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

const STAMP_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function stampFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = STAMP_FORMATTERS.get(timeZone);
  if (!formatter) {
    // `sv-SE` 恰好是 ISO 的样子（`2026-11-17 12:23:03`），省掉自己拼月日时分秒。
    formatter = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    STAMP_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

export interface LocalParts {
  /** `2026-11-17 12:23:03`（到秒）。 */
  stamp: string;
  /** `2026-11-17 12:23`（到分）——注入给 Agent 的那行用它，多的秒是噪音。 */
  minuteStamp: string;
  /** `+08:00` / `-05:00` / `+00:00`。 */
  offset: string;
  /** `UTC+8` / `UTC-5` / `UTC+5:30`。 */
  offsetLabel: string;
  /** IANA 时区名（`Asia/Shanghai`）。 */
  zone: string;
}

/** 一个时刻在 `timeZone` 下的各个写法。解析不了返回 `undefined`——宁可没有，不给假时间。 */
export function localParts(value: string | number | Date, timeZone: string = displayTimeZone()): LocalParts | undefined {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const minutes = offsetMinutesAt(date, timeZone);
  const absolute = Math.abs(minutes);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const full = stampFormatter(timeZone).format(date);
  return {
    stamp: full,
    minuteStamp: full.slice(0, 16),
    offset: `${minutes < 0 ? "-" : "+"}${pad(Math.trunc(absolute / 60))}:${pad(absolute % 60)}`,
    offsetLabel: `UTC${minutes < 0 ? "-" : "+"}${Math.trunc(absolute / 60)}${absolute % 60 ? `:${pad(absolute % 60)}` : ""}`,
    zone: timeZone,
  };
}

/**
 * 一个时刻的本地写法，带偏移（`2026-11-17 12:23:03+08:00`）：偏移在内才算自解释——只写「12:23」
 * 的话，换个时区看的人还得猜这是哪个时区的钟点。
 */
export function localStamp(value: string | number | Date, timeZone: string = displayTimeZone()): string | undefined {
  const parts = localParts(value, timeZone);
  return parts ? `${parts.stamp}${parts.offset}` : undefined;
}

/**
 * 给一条记录补上「同一时刻的本地写法」：`createdAt` → `createdAtLocal`。
 *
 * 只补存在且能解析的字段：坏值当没有，宁缺一个字段也不写一个假钟点（时间字段一律可选，
 * 缺了不会让调用方误会，写错会）。
 */
export function localTimes(
  keys: readonly string[],
  record: Record<string, unknown>,
  timeZone: string = displayTimeZone(),
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const stamp = localStamp(value, timeZone);
    if (stamp) out[`${key}Local`] = stamp;
  }
  return out;
}

/** 后台任务里会被人问「几点」的字段。 */
export const JOB_TIME_KEYS = ["createdAt", "expiresAt", "startedAt", "firedAt"] as const;

/** 定时任务里会被人问「几点」的字段。 */
export const SCHEDULE_TIME_KEYS = ["lastRunAt", "nextRunAt"] as const;

/** 一条任务记录 + 它的本地写法（不覆盖 UTC 原值）。 */
export function withLocalTimes<T extends Record<string, unknown>>(
  record: T,
  keys: readonly string[] = JOB_TIME_KEYS,
  timeZone: string = displayTimeZone(),
): T & Record<string, string> {
  return { ...record, ...localTimes(keys, record, timeZone) };
}

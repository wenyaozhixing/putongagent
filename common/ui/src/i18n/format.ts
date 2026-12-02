/**
 * 日期 / 时间 / 数字的本地化格式。
 *
 * 为什么单独一个文件：现状是 `toLocaleTimeString("zh-CN")` 硬编码 + 几处裸 `toLocaleString()`
 * （裸调用走**系统**语言，不受界面语言影响 —— 界面切成英文、时间还是"10月24日"）。
 * 全部收在这里以后，`common/ui/i18n-guard.test.ts` 才拦得住新写的裸调用，界面语言与
 * 显示格式才不会各说各话。
 *
 * 时区不动：跟随浏览器（`Intl` 默认），会话列表与定时任务本来就是这么显示时间的，
 * 把它改成"服务器时区"会让用户在错误的时间点收到提醒。
 */

import { localeTag, type Locale } from "./index";

/** 时分，如 `14:05` / `2:05 PM`。 */
export function formatTime(value: string | number | Date, locale: Locale): string {
  const date = toDate(value);
  if (!date) return String(value);
  return date.toLocaleTimeString(localeTag(locale), { hour: "2-digit", minute: "2-digit" });
}

/** 日期 + 时间，列表与状态行用（如 `2026/10/24 14:05` / `10/24/2026, 2:05 PM`）。 */
export function formatDateTime(value: string | number | Date, locale: Locale): string {
  const date = toDate(value);
  if (!date) return String(value);
  return date.toLocaleString(localeTag(locale));
}

/** 只有日期。 */
export function formatDate(value: string | number | Date, locale: Locale): string {
  const date = toDate(value);
  if (!date) return String(value);
  return date.toLocaleDateString(localeTag(locale));
}

/** 千分位数字（`1,234` 在两种语言下都是这个形状，但接口统一，调用点不必再想）。 */
export function formatNumber(value: number, locale: Locale): string {
  return value.toLocaleString(localeTag(locale));
}

/** 解析不了就返回 `null`，由调用方原样显示 —— 时间解析失败不该让界面崩。 */
function toDate(value: string | number | Date): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

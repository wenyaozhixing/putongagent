/**
 * 界面语言的**唯一出口**：locale 状态、取词、格式化。
 *
 * 三条设计取舍，都是为了让"加一个语言"永远只是往字典里加一列：
 *
 * 1. **不引 i18n 框架**。这个界面没有复数/性别/日期相对化需求，也没有 SSR；
 *    引 `react-i18next` / `formatjs` 等于一个新的运行时依赖 + 一套新人得学的约定。
 *    仓库里已经有两处手写双语（`legal/`、`website/src/i18n/`），保持一致比追框架省。
 * 2. **默认语言跟随系统**（`navigator.language`），中文环境给中文、其余一律英文。
 *    规则与首启条款门**同一条**（`legal/index.ts` 复用这里的 `defaultLocale`）：
 *    全球分发里"英文用户看到中文"比"中文用户看到英文"糟得多，所以非中文一律落到英文。
 * 3. **模块级当前 locale + React context 两层**。模块态让非组件代码（`catalog.ts`、
 *    `executionLabel` 这类纯函数）也能取词；context 让切换能触发重渲染。
 *    context 缺失时（单元测试、局部渲染）退化为模块态，不抛。
 *
 * `t()` 不做复数/插值之外的任何事：占位符是 `{name}`，缺变量时原样留下 `{name}`
 * （宁可看见占位符，也不要静默吞成空串 —— 前者一眼能修，后者是线上事故）。
 */

import { en } from "./dict.en.js";
import { zh, type Dict, type MsgKey } from "./dict.zh.js";

export type Locale = "zh" | "en";
/** 语言开关里的顺序：中文在前（存量用户先认出自己）。 */
export const LOCALES: readonly Locale[] = ["zh", "en"];

const DICTS: Record<Locale, Dict> = { zh, en };

/** localStorage 的 key。带版本号：以后改结构不至于让旧值把界面卡在某个坏状态。 */
export const LOCALE_KEY = "proto-agent:locale:v1";

/**
 * 默认语言：跟随系统。
 *
 * 非浏览器环境（node 侧的测试、SSR 兜底）落到中文 —— 与 `legal/index.ts` 的口径一致，
 * 那里"服务端渲染按中文"这条也是被测试锁住的。
 *
 * **判据必须是 `window`，不能是 `navigator`**：Node 21+ 自带 `navigator`（`navigator.language`
 * 取自 `LANG`，CI 上是 `en-US`），拿 `typeof navigator === "undefined"` 判断会把 node 侧当成浏览器，
 * 于是服务端渲染落到英文、测试在 CI 上集体失败（2026-12-04 实测：GitHub Runner 74 条用例红）。
 * `window` 只有真浏览器才有，这才是"在不在浏览器里"的判据。
 */
export function defaultLocale(): Locale {
  if (typeof window === "undefined") return "zh";
  const nav = window.navigator;
  const tags = [nav?.language, ...(nav?.languages ?? [])];
  const first = tags.find((tag) => typeof tag === "string" && tag.length > 0);
  if (!first) return "zh";
  return first.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** 是否是受支持的语言（外部输入 —— localStorage 里的旧值 —— 必须过这一道）。 */
export function isLocale(value: unknown): value is Locale {
  return value === "zh" || value === "en";
}

/** 只读存取的形状：调用方注入（浏览器给 `localStorage`，测试给假的），这个模块不碰 DOM。 */
export interface LocaleStore { getItem(key: string): string | null; setItem(key: string, value: string): void }

/** 读回上次选的语言；坏值/无值都给 `null`（由调用方决定要不要跟随系统）。 */
export function readStoredLocale(store: LocaleStore | undefined): Locale | null {
  if (!store) return null;
  try {
    const raw = store.getItem(LOCALE_KEY);
    return isLocale(raw) ? raw : null;
  } catch { return null; }
}

/** 记下选择；隐私模式/配额满都不该影响主流程，所以吞掉异常。 */
export function writeStoredLocale(store: LocaleStore | undefined, locale: Locale): void {
  if (!store) return;
  try { store.setItem(LOCALE_KEY, locale); } catch { /* 忽略 */ }
}

/** 给 `Intl` / `toLocaleString` 用的 BCP-47 标签。 */
export function localeTag(locale: Locale): string {
  return locale === "zh" ? "zh-CN" : "en-US";
}

/** 按指定语言取词。`{name}` 占位符按 `vars` 替换；缺变量时保留原样。 */
export function translate(locale: Locale, key: MsgKey, vars?: Record<string, string | number>): string {
  // 字典是同构的（类型层面保证），这里的兜底只为防"运行时被塞进一个野 locale"。
  const text = DICTS[locale]?.[key] ?? zh[key] ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = vars[name];
    return value === undefined ? whole : String(value);
  });
}

// ---------------------------------------------------------------------------
// 模块级当前语言
// ---------------------------------------------------------------------------

let active: Locale | null = null;

/** 当前界面语言。第一次调用时按「存过的 → 系统语言」决定，之后跟随 `setActiveLocale`。 */
export function currentLocale(): Locale {
  if (active) return active;
  const stored = readStoredLocale(typeof localStorage === "undefined" ? undefined : localStorage);
  active = stored ?? defaultLocale();
  return active;
}

/** 换语言。只改状态，不碰 DOM/localStorage（这两件事由 `LocaleProvider` 负责）。 */
export function setActiveLocale(locale: Locale): void {
  active = locale;
}

/** 取词，用当前语言。给非组件代码与"已经知道自己在哪个语言里"的调用点用。 */
export function t(key: MsgKey, vars?: Record<string, string | number>): string {
  return translate(currentLocale(), key, vars);
}

/** 测试用：把模块态复位，免得一个用例污染下一个。 */
export function resetActiveLocale(): void {
  active = null;
}

export type { Dict, MsgKey };

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { currentLocale, defaultLocale, readStoredLocale, setActiveLocale, translate, writeStoredLocale, type Locale, type MsgKey } from "./index";

/**
 * 界面语言的 React 层：把「当前语言」放进 context，切换时让用到它的组件重渲染。
 *
 * 为什么需要 context 而不是只靠模块态：模块态（`i18n/index.ts` 的 `active`）能让纯函数取词，
 * 但它**不会触发重渲染** —— 切成英文后界面还是中文，直到你恰好因为别的原因重画。
 * 所以：模块态供非组件代码，context 供组件。两者由 `setLocale` 一处同步，不各写一份。
 *
 * 也不需要 `key={locale}` 把整棵树 remount：那会把未发送的草稿、滚动位置、正在轮询的会话一起清掉
 * （A6 要求"切语言不影响正在跑的会话"）。用 hook 订阅，谁显示文字谁负责重渲染。
 *
 * `initial` 只给两处用：单元测试（写死语言好断言）和 SSR/非浏览器渲染。**浏览器里不从它走** ——
 * 那时的真相是「上次选的 → 系统语言」，多一个入口就等于多一份能说错话的规则。
 */

export interface LocaleApi {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: MsgKey, vars?: Record<string, string | number>) => string;
}

const LocaleContext = createContext<LocaleApi | null>(null);

/** 浏览器环境里才有的存储；测试/SSR 下没有。 */
function browserStore(): Storage | undefined {
  try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; }
}

export function LocaleProvider({ children, initial }: { children: ReactNode; initial?: Locale }) {
  const [locale, setLocaleState] = useState<Locale>(() => initial ?? readStoredLocale(browserStore()) ?? defaultLocale());

  const setLocale = useCallback((next: Locale) => {
    // 模块态与 UI 状态同一步改：任何"读了一半"的中间态都不会出现。
    setActiveLocale(next);
    writeStoredLocale(browserStore(), next);
    setLocaleState(next);
  }, []);

  // `<html lang>` 是给浏览器/读屏/拼写检查看的，不是装饰：它决定连字符断词与朗读口音。
  useEffect(() => {
    setActiveLocale(locale);
    if (typeof document !== "undefined") document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  }, [locale]);

  const value = useMemo<LocaleApi>(() => ({
    locale,
    setLocale,
    t: (key, vars) => translate(locale, key, vars),
  }), [locale, setLocale]);

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

/**
 * 取当前语言与取词函数。
 *
 * 没有 Provider 时（单元测试、局部渲染、首启条款门这种比 Provider 更早的层）退化为模块态，
 * 不抛 —— 一个纯展示组件不该因为"没包 Provider"就炸掉整页。
 */
export function useLocale(): LocaleApi {
  const context = useContext(LocaleContext);
  if (context) return context;
  const locale = currentLocale();
  return {
    locale,
    setLocale: setActiveLocale,
    t: (key, vars) => translate(locale, key, vars),
  };
}

/** 只要取词时用这个（省得每处都解构）。 */
export function useT(): LocaleApi["t"] {
  return useLocale().t;
}

import { useLocale } from "../i18n/locale";
import type { Locale } from "../i18n";

/**
 * 界面语言 = tab 栏右端一枚**写着目标语言码**的小按键，点一下就换。
 *
 * 为什么从设置页搬出来：原来是「设置 → 第一段：两个原生 radio + 一整段说明」，既占掉一屏、
 * 又得先记住路径才找得到语言。语言是「跟哪一页都无关」的偏好，跟设置/换肤同一类，所以住在
 * tab 栏右端（见 `components/tabbar.tsx` 那段注释）。
 *
 * 为什么没有下拉、没有图标：
 *   - 只有 zh / en 两种，菜单多一层就多一次点击，直接切更快；
 *   - 按钮上写的是**点下去会变成**的那种语言的**语言码**（`ZH` / `EN`）：中文界面显示「EN」，
 *     英文界面显示「ZH」。写当前语言码会让人看不出点下去会发生什么；写「语言」这个词或地球/
 *     翻译图标也不行（那两枚会被读成「翻译本页」或「选站点」）。用码而不是语言名，是因为
 *     名字会来回跳长度（「中文」2 字 / "English" 7 字），码固定 2 字，按钮宽度不抖。
 *     `zh` / `en` 与 `<html lang>`、`LOCALES` 同一套取值，读屏读到的字面量也是码（lang 属性
 *     保证按对应语言的口音念）。
 *
 * 切换立即生效：`setLocale` 同时改模块态（纯函数取词）与 context（触发重渲染），
 * `<html lang>` 由 `LocaleProvider` 跟着改；不动正在跑的会话（见 `i18n/locale.tsx`）。
 */

/** 语言 → 按钮上显示的码（大写，两个字母）。加语言时这里补一行，`Record<Locale, …>` 会逼着你补。 */
const CODES: Record<Locale, string> = { zh: "ZH", en: "EN" };

export function LanguageSwitch() {
  const { locale, setLocale, t } = useLocale();
  const next: Locale = locale === "zh" ? "en" : "zh";
  const currentName = t(locale === "zh" ? "language.zh" : "language.en");
  const nextName = t(next === "zh" ? "language.zh" : "language.en");
  return (
    <button
      type="button"
      className="tab-lang"
      // 按钮上的码属于**目标**语言（中文界面那枚写的是 EN）：读屏按这个属性决定用哪种口音念。
      lang={next === "zh" ? "zh-CN" : "en"}
      aria-label={t("languageSwitch.aria", { current: currentName, next: nextName })}
      title={t("languageSwitch.title", { next: nextName })}
      onClick={() => setLocale(next)}
    >
      {CODES[next]}
    </button>
  );
}

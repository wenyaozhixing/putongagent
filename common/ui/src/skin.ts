/**
 * 皮肤机制的客户端一半：把「当前皮肤」落到 `<html data-skin="…">`。
 *
 * 真相在服务端（`runtime/appearance.json`，见 `common/engine/appearance/store.ts`）；这里做两件事：
 *   1. 首帧前先用 localStorage 缓存把皮肤贴上去 —— 否则每次加载都会先闪一下默认暖灰再跳色；
 *   2. 提供可选皮肤清单与展示名，供设置页渲染（与 `SKINS` 服务端列表保持一致）。
 *
 * 皮肤本身只是一组 CSS 变量：默认「暖灰」定义在 `tokens.css` 的 `:root`，其余在 `skins.css` 里
 * 按 `[data-skin="…"]` 覆盖。所以这里只切一个属性，不碰任何组件。
 */
import type { Skin } from "./types";
import type { MsgKey } from "./i18n";

export type { Skin };

/** 展示名与说明按语言取（键见 `i18n/dict.zh.ts` 的 `skin.*`），皮肤本身与语言无关。 */
export const SKINS: ReadonlyArray<{ id: Skin; nameKey: MsgKey; descKey: MsgKey }> = [
  { id: "warm", nameKey: "skin.warm.name", descKey: "skin.warm.desc" },
  { id: "dark", nameKey: "skin.dark.name", descKey: "skin.dark.desc" },
  { id: "indigo", nameKey: "skin.indigo.name", descKey: "skin.indigo.desc" },
  { id: "coral", nameKey: "skin.coral.name", descKey: "skin.coral.desc" },
  { id: "violet", nameKey: "skin.violet.name", descKey: "skin.violet.desc" },
  { id: "teal", nameKey: "skin.teal.name", descKey: "skin.teal.desc" },
  { id: "magenta", nameKey: "skin.magenta.name", descKey: "skin.magenta.desc" },
  { id: "midnight", nameKey: "skin.midnight.name", descKey: "skin.midnight.desc" },
];

const STORAGE_KEY = "proto-agent-skin";
// 注意：同一个键名与取值也写在 common/ui/index.html 的内联脚本里（首帧不闪），改这里要一起改。

/** 每套皮肤对应的浏览器/桌面标题栏底色（`<meta name="theme-color">`）。 */
const THEME_COLORS: Record<Skin, string> = {
  warm: "#f6f6f3",
  dark: "#14161b",
  indigo: "#f3f4fb",
  coral: "#fbf7f4",
  violet: "#f5f4fb",
  teal: "#f4fbfa",
  magenta: "#fbf4f8",
  midnight: "#0f0e1b",
};

export function isSkin(value: unknown): value is Skin {
  return typeof value === "string" && SKINS.some((skin) => skin.id === value);
}

/** 贴皮肤。默认皮肤（warm）不写属性，直接落到 `:root` 那份令牌上。 */
export function applySkin(skin: string | null | undefined): void {
  const root = document.documentElement;
  const resolved: Skin = isSkin(skin) ? skin : "warm";
  if (resolved === "warm") delete root.dataset.skin;
  else root.dataset.skin = resolved;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[resolved]);
}

/** 首帧缓存：隐私模式 / 禁用存储下读不到也不该影响使用，所以吞掉异常。 */
export function cachedSkin(): Skin | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return isSkin(value) ? value : null;
  } catch {
    return null;
  }
}

export function cacheSkin(skin: Skin): void {
  try {
    localStorage.setItem(STORAGE_KEY, skin);
  } catch {
    /* 存不下就算了：只是少一次"不闪"的优化，服务端仍是真相。 */
  }
}

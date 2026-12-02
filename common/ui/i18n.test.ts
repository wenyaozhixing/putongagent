import { beforeEach, describe, expect, it } from "vitest";
import { en } from "./src/i18n/dict.en";
import { zh } from "./src/i18n/dict.zh";
import {
  LOCALES, LOCALE_KEY, currentLocale, defaultLocale, isLocale, localeTag, readStoredLocale,
  resetActiveLocale, setActiveLocale, t, translate, writeStoredLocale, type LocaleStore,
} from "./src/i18n";
import { formatDate, formatDateTime, formatNumber, formatTime } from "./src/i18n/format";
import { ABOUT_ENTRIES, PRODUCT_PITCH, aboutEntries, bundledComponents, productPitch } from "./src/product-meta";

/**
 * 字典与取词的硬约束。
 *
 * 类型层面已经保证了"英文不缺 key"（`Dict` = `Record<MsgKey, string>`），这里验的是**类型管不到**的部分：
 * 占位符两侧是否一致、空串、语言判断、格式化差异。这几种错编译得过，但线上显示是坏的。
 */

const fakeStore = (init: Record<string, string> = {}): LocaleStore & { data: Record<string, string> } => {
  const data = { ...init };
  return { data, getItem: (key) => data[key] ?? null, setItem: (key, value) => { data[key] = value; } };
};

beforeEach(() => resetActiveLocale());

describe("字典", () => {
  it("中英 key 完全一致（不靠运行时回退兜住）", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });

  it("英文没有空串，也没有原样照抄中文", () => {
    for (const [key, value] of Object.entries(en)) {
      expect(value.trim().length, key).toBeGreaterThan(0);
      // 语言开关里的「中文」是有意保留原生名，其余照抄等于漏翻。
      if (key !== "language.zh") expect(/[\u4e00-\u9fff]/.test(value), key).toBe(false);
    }
  });

  it("占位符两侧一致（`{n}` 少一个就是界面上蹦出字面量）", () => {
    const vars = (text: string): string[] => (text.match(/\{(\w+)\}/g) ?? []).sort();
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(vars(en[key]), key).toEqual(vars(zh[key]));
    }
  });
});

describe("语言判断", () => {
  it("非浏览器环境（node、SSR 兜底）落到中文", () => {
    expect(defaultLocale()).toBe("zh");
  });

  it("只有 zh / en 是合法值（localStorage 里的旧值必须过这一道）", () => {
    expect(isLocale("zh")).toBe(true);
    expect(isLocale("en")).toBe(true);
    expect(isLocale("ja")).toBe(false);
    expect(isLocale(null)).toBe(false);
  });

  it("存下来的选择优先于系统语言；坏值当作没存过", () => {
    const store = fakeStore({ [LOCALE_KEY]: "en" });
    expect(readStoredLocale(store)).toBe("en");
    expect(readStoredLocale(fakeStore({ [LOCALE_KEY]: "ja" }))).toBeNull();
    expect(readStoredLocale(undefined)).toBeNull();
  });

  it("写失败不抛（隐私模式下 localStorage 会直接抛）", () => {
    const boom: LocaleStore = { getItem: () => null, setItem: () => { throw new Error("QuotaExceeded"); } };
    expect(() => writeStoredLocale(boom, "en")).not.toThrow();
  });

  it("当前语言未定之前按「存过的 → 系统语言」", () => {
    expect(currentLocale()).toBe("zh");
    setActiveLocale("en");
    expect(currentLocale()).toBe("en");
  });
});

describe("取词", () => {
  it("按语言取到各自的词", () => {
    expect(translate("zh", "nav.chat")).toBe("对话");
    expect(translate("en", "nav.chat")).toBe("Chat");
  });

  it("占位符替换；缺变量时原样保留（宁可看见 {n}，也不要静默成空串）", () => {
    expect(translate("zh", "sessions.more", { n: 3 })).toBe("更多（还有 3 条）");
    expect(translate("en", "sessions.more", { n: 3 })).toBe("More (3 left)");
    expect(translate("zh", "sessions.more")).toBe("更多（还有 {n} 条）");
  });

  it("模块级 t() 跟随当前语言", () => {
    setActiveLocale("en");
    expect(t("nav.assets")).toBe("Assets");
    setActiveLocale("zh");
    expect(t("nav.assets")).toBe("资产");
  });

  it("语言清单只有两种，标签是 Intl 认的 BCP-47", () => {
    expect([...LOCALES]).toEqual(["zh", "en"]);
    expect(localeTag("zh")).toBe("zh-CN");
    expect(localeTag("en")).toBe("en-US");
  });
});

describe("格式化", () => {
  const at = new Date(2026, 9, 24, 14, 5);

  it("时间按语言给：中文 24 小时、英文带 AM/PM", () => {
    expect(formatTime(at, "zh")).toBe("14:05");
    expect(formatTime(at, "en")).not.toBe("14:05");
    expect(formatTime(at, "en")).toMatch(/PM/i);
  });

  it("日期与数字也跟着语言走", () => {
    expect(formatNumber(1234567, "zh")).toBe(formatNumber(1234567, "en"));
    expect(formatNumber(1234567, "en")).toBe("1,234,567");
    expect(formatDate(at, "zh")).not.toBe(formatDate(at, "en"));
    expect(formatDateTime(at, "zh")).not.toBe(formatDateTime(at, "en"));
  });

  it("解析不了的值原样返回，不抛、不显示 Invalid Date", () => {
    expect(formatTime("not-a-date", "en")).toBe("not-a-date");
    expect(formatDate("", "en")).toBe("");
  });
});

/**
 * 品牌/法务那一层（`product-meta.ts`）也按语言给。
 *
 * 这些文案是「关于」页与许可页的正文，不是常量表里的死文本；但**导出名不换**——中文那套
 * （`ABOUT_ENTRIES` / `PRODUCT_PITCH`）继续是中文，既有调用方与测试按它断言，英文界面用带
 * `locale` 参数的函数取词。公司主体是注册名，两种语言都是中文，只有它例外。
 */
describe("品牌与法务文案按语言给", () => {
  const CJK = /[\u4e00-\u9fff]/;

  it("「关于」的入口清单：英文无中文，中文一字未变", () => {
    const en = aboutEntries("en");
    expect(en.map((entry) => entry.id)).toEqual(ABOUT_ENTRIES.map((entry) => entry.id));
    for (const entry of en) {
      expect(entry.label).not.toMatch(CJK);
      expect(entry.hint ?? "").not.toMatch(CJK);
    }
    expect(ABOUT_ENTRIES.map((entry) => entry.label)).toEqual(["官网", "更新日志", "反馈", "最终用户许可协议", "隐私政策", "第三方开源许可", "开源许可全文"]);
    // 版本号来自随包文本本身，两种语言显示同一个版本。
    expect(en.find((entry) => entry.id === "terms")?.hint).toBe(ABOUT_ENTRIES.find((entry) => entry.id === "terms")?.hint?.replace("版本", "Version"));
  });

  it("随包组件清单：英文的许可说明不照抄中文", () => {
    for (const item of bundledComponents("en")) {
      expect(item.note).not.toMatch(CJK);
      expect(item.license).not.toMatch(CJK);
    }
    // 两份清单一一对应：前 9 项名是专有名词（Node.js 不会翻译），最后一项「操作系统提供的窗口内核」
    // 是描述而不是名字，那一项两边本来就不同。
    const en = bundledComponents("en");
    const zh = bundledComponents("zh");
    expect(en).toHaveLength(zh.length);
    const ascii = (name: string) => name.replace(/\s*\(/g, "（").replace(/\)/g, "）");
    expect(zh.slice(0, -1).map((item) => item.name)).toEqual(en.slice(0, -1).map((item) => ascii(item.name)));
  });

  it("一句话简介：中文导出保持不变，英文另有一份", () => {
    expect(PRODUCT_PITCH).toBe("免费的本地智能体平台：不用注册、不上传数据，智能体在真实任务里自己进化。");
    expect(productPitch("en")).not.toMatch(CJK);
    expect(productPitch("zh")).toBe(PRODUCT_PITCH);
  });
});

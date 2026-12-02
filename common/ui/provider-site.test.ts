import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WebsiteLink } from "./src/components/model-connections";
import { LocaleProvider } from "./src/i18n/locale";
import { en } from "./src/i18n/dict.en";
import { zh } from "./src/i18n/dict.zh";

/**
 * 列表里那个「官网」链接：用户下一个问题永远是「Key 去哪拿」，所以它必须是**能点、点得对**的。
 *
 * 为什么单拿 `WebsiteLink` 出来测：整张 `ModelConnections` 带着 `api` 与一整堆表单状态，要连桥接口
 * 一起假才能渲染；而这条需求真正会翻车的地方全在这一个链接上——没地址时该安静消失（不是渲染一个
 * 点了没反应的死链）、有地址时要新窗口 + `noopener noreferrer`、文案跟着语言走。
 *
 * 用 `renderToStaticMarkup`：不跑 effects、不需要浏览器，断言的就是真渲染出来的 HTML 属性。
 */
const render = (locale: "zh" | "en", url?: string): string =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: locale }, createElement(WebsiteLink, { url })));

describe("「官网」链接", () => {
  it("没有地址就不渲染任何东西（不给一个点了没反应的空链接）", () => {
    expect(render("zh", undefined)).toBe("");
    expect(render("zh", "")).toBe("");
  });

  it("非 http(s) 地址一律不渲染（页面里不留可执行链接）", () => {
    expect(render("zh", "javascript:alert(1)")).toBe("");
    expect(render("zh", "file:///etc/passwd")).toBe("");
  });

  it("有地址时是个新窗口链接，带 noopener noreferrer", () => {
    const html = render("zh", "https://platform.deepseek.com/api_keys");
    expect(html).toContain('href="https://platform.deepseek.com/api_keys"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("文案跟着语言走：中文「官网」、英文 Website", () => {
    expect(render("zh", "https://platform.deepseek.com/api_keys")).toContain(zh["modelConn.website"]);
    expect(zh["modelConn.website"]).toBe("官网");
    expect(render("en", "https://platform.deepseek.com/api_keys")).toContain(en["modelConn.website"]);
    expect(en["modelConn.website"]).toBe("Website");
  });

  it("中英字典都真的有这一组键（漏一个就是界面上一串 key 原文）", () => {
    for (const dict of [zh, en]) {
      for (const key of ["modelConn.website", "modelConn.websiteHint", "modelConn.field.website", "modelConn.field.websiteHint", "modelConn.placeholder.website"] as const) {
        expect(dict[key], `字典缺少 ${key}`).toBeTruthy();
      }
    }
  });
});

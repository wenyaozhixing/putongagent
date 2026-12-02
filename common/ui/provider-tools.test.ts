import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolMarkers } from "./src/components/model-connections";
import { LocaleProvider } from "./src/i18n/locale";
import { en } from "./src/i18n/dict.en";
import { zh } from "./src/i18n/dict.zh";

/**
 * 列表行上的「已配哪几项工具」标记（搜索 / 语音合成 / 语音识别）。
 *
 * 为什么单拿 `ToolMarkers` 出来测：整张 `ModelConnections` 带着 `api` 与一整堆表单状态，要连桥接口
 * 一起假才能渲染；而这条需求最容易翻车的地方就是「没配工具时界面变了样」——那是存量用户的第一感受。
 * 所以这里用服务端渲染直接断言：一个都没配 → 什么都不渲染；配了几项就只出现那几项。
 */
const render = (locale: "zh" | "en", tools?: Parameters<typeof ToolMarkers>[0]["connection"]["tools"]): string =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: locale }, createElement(ToolMarkers, { connection: { tools } })));

describe("提供商列表行的工具标记", () => {
  it("一个都没配就什么都不渲染（未配工具项时界面与以前一模一样）", () => {
    expect(render("zh", undefined)).toBe("");
    expect(render("zh", {})).toBe("");
  });

  it("只显示已配的那几项：没配的不出现", () => {
    const html = render("zh", { search: { baseUrl: "https://api.deepseek.com/v1/tools/search", hasApiKey: false }, asr: { baseUrl: "https://api.deepseek.com/v1/tools/asr", hasApiKey: false } });
    expect(html).toContain(zh["modelConn.tool.search"]);
    expect(html).toContain(zh["modelConn.tool.asr"]);
    expect(html).not.toContain(zh["modelConn.tool.tts"]);
  });

  it("文案跟着语言走", () => {
    const tools = { search: { baseUrl: "https://x.test/search", hasApiKey: false } };
    expect(render("zh", tools)).toContain(zh["modelConn.tool.search"]);
    expect(render("en", tools)).toContain(en["modelConn.tool.search"]);
  });

  it("中英字典都有这一组键（漏一个就是界面上一串 key 原文）", () => {
    for (const dict of [zh, en]) {
      for (const key of [
        "modelConn.toolsTitle", "modelConn.toolsHint", "modelConn.toolOn", "modelConn.toolOff",
        "modelConn.chip.search", "modelConn.chip.tts", "modelConn.chip.asr",
        "modelConn.tool.search", "modelConn.tool.tts", "modelConn.tool.asr",
        "modelConn.field.toolUrl", "modelConn.field.toolKey", "modelConn.field.toolKeyHint",
        "modelConn.placeholder.toolKey", "modelConn.field.toolModel",
        "modelConn.field.voiceId", "modelConn.field.voiceFormat",
      ] as const) {
        expect(dict[key], `字典缺少 ${key}`).toBeTruthy();
      }
    }
  });

  it("列表标记用极短标签（要接在地址后面同一行，长名会把地址挤没）", () => {
    const tools = { search: { baseUrl: "https://x.test/search", hasApiKey: false } };
    const html = render("zh", tools);
    expect(html).toContain(zh["modelConn.chip.search"]);
    expect(html).toContain(`title="${zh["modelConn.tool.search"]}"`);
    // 行内标签必须是全名的短版，否则这一行会被挤成省略号。
    expect(zh["modelConn.chip.search"].length).toBeLessThanOrEqual(2);
  });

  it("「单独 Key」的说明写清了留空 = 复用本商家 Key", () => {
    // 这是本需求的第二条硬要求，写错就会让用户以为必须再买一个 Key。
    expect(zh["modelConn.field.toolKeyHint"]).toContain("复用");
    expect(en["modelConn.field.toolKeyHint"].toLowerCase()).toContain("reuse");
  });
});

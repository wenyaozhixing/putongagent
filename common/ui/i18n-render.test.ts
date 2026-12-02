import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Settings } from "./src/views/settings";
import { Schedules, cronLabel } from "./src/views/schedules";
import { TabBar } from "./src/components/tabbar";
import { LocaleProvider } from "./src/i18n/locale";

/**
 * 「英文界面」这条链在**真组件**上是否通：locale → `useLocale()` → 字典 → 渲染结果。
 *
 * 为什么值得一个测试：这条链断在任何一处，症状都是"界面还是中文"，而单看字典与扫描器都是绿的
 * （字典有词、源码没中文）。所以这里不看中间变量，直接断言渲染出来的 HTML。
 *
 * 同时锁住另一条：中文下**一个字都没变**（A2）。英文版最容易造成的事故不是翻错，是把存量用户
 * 的界面改坏了 —— 中文断言用的是迁移前后同一批字面量。
 *
 * 用 `renderToStaticMarkup` 而不是浏览器：效果（effects）不跑，`Settings` 停在加载态，
 * 正好只验"文案从哪来"，不受接口影响。
 */
const render = (locale: "zh" | "en"): string =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: locale }, createElement(Settings)));

/** 语言开关在 tab 栏右端（不在设置页），所以「切语言」这条链要在 TabBar 上验。 */
const tabProps = {
  tabNames: [],
  activeName: null,
  runningAgents: new Set<string>(),
  settingsActive: false,
  onSelectHome: () => undefined,
  onOpenSettings: () => undefined,
  onOpenFeedback: () => undefined,
  onSelect: () => undefined,
  onClose: () => undefined,
  onReorder: () => undefined,
};
const renderTabs = (locale: "zh" | "en"): string =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: locale }, createElement(TabBar, tabProps)));

describe("英文界面（静态渲染）", () => {
  const en = render("en");
  const zh = render("zh");
  const enTabs = renderTabs("en");
  const zhTabs = renderTabs("zh");

  it("设置页标题与目录走英文", () => {
    expect(en).toContain("Platform settings");
    expect(en).toContain("Runtime defaults");
    // 语言那一段已从设置页搬走（现在只有 tab 栏右端一枚开关）。
    expect(en).not.toContain("Interface language");
    // 目录里每一项都翻了：漏一个就会在这一坨断言里露出来。（记忆上限那一段已整体撤掉。）
    for (const label of ["Model providers", "Runtimes", "Phone remote control", "Outbound proxy", "Platform"]) {
      expect(en, label).toContain(label);
    }
  });

  it("语言开关写的是【点下去会变成】的语言码", () => {
    // 按钮正文只取 `class="tab-lang"` 那个元素里的文本：光用 `toContain` 会同时命中 aria-label/title，
    // 断言就不再有分辨力（写成当前语言码也能绿）。
    const label = (html: string): string => /class="tab-lang"[^>]*>([^<]*)</.exec(html)?.[1] ?? "";
    // 中文界面 → 写 EN（点下去切到英文）；英文界面 → 写 ZH。码固定两字，按钮宽度不抖。
    expect(label(zhTabs)).toBe("EN");
    expect(label(enTabs)).toBe("ZH");
    // 提示语说的也是同一件事：切成什么（中文界面“切换为 English”，英文界面“Switch to 中文”）。
    expect(zhTabs).toContain("点击切换为 English");
    expect(enTabs).toContain("Switch to 中文");
    expect(enTabs).toContain("Interface language");
    // 字体的朗读口音跟着按钮所指的语言走：中文界面那枚指向英语，`lang` 就得是 en。
    expect(/class="tab-lang"[^>]*lang="en"/.test(zhTabs)).toBe(true);
    expect(/class="tab-lang"[^>]*lang="zh-CN"/.test(enTabs)).toBe(true);
  });

  it("页面框架没有中文残留（设置页已无语言开关，那一枚搬到了 tab 栏）", () => {
    // 只看**这一页自己写的文案**：目录、页题、每段的标题/说明/脚注。这几块都在 `views/settings.tsx`
    // 里，已经迁完（锁里这个文件归零）。段落**内部**是别人的组件（模型连接、渠道、升级面板…），
    // 它们各自还在锁里，不在这里冒充"整页干净"。
    const picked = [
      ...(en.match(/<div class="settings-head-text">[\s\S]*?<\/div>/g) ?? []),
      ...(en.match(/<p class="settings-note">[\s\S]*?<\/p>/g) ?? []),
      ...(en.match(/<nav class="settings-nav"[\s\S]*?<\/nav>/g) ?? []),
      ...(en.match(/<div class="page-title">[\s\S]*?<\/div>/g) ?? []),
    ].join("");
    expect(picked.length).toBeGreaterThan(1500); // 选区没取到东西时不能静默通过
    const cjk = picked.match(/[\u4e00-\u9fff]+/g) ?? [];
    expect(cjk.every((word) => word === "中文")).toBe(true);
  });

  it("中文渲染一个字都没变（A2：存量界面不动）", () => {
    expect(zh).toContain("平台设置");
    expect(zh).toContain("默认运行配置");
    expect(zh).not.toContain("Platform settings");
    // tab 栏那枚开关的中文标识仍在（只是按钮正文改成了目标语言 English，见上一条）。
    expect(zhTabs).toContain("界面语言：中文");
  });
});

/**
 * 定时任务页：cron 的「人话」是这一页的中心，它同时是唯一一个**纯函数**产出的用户可见文案
 * （`cronLabel`），最容易在迁移里漏成中文而扫描器又查不出来（它取的是字典，源码本来就没有中文）。
 */
describe("定时任务页（静态渲染）", () => {
  // 名字取 ASCII：页题会把 Agent 名插进去，用中文名会把「数据里的中文」误当成「界面文案没翻」。
  const agent = { name: "dev-agent", description: "", root: "/tmp/agent", revision: "abc" };
  const page = (locale: "zh" | "en"): string =>
    renderToStaticMarkup(createElement(LocaleProvider, { initial: locale }, createElement(Schedules, { agent, runtimes: [], connections: [], onOpenSession: () => undefined })));

  it("页题、统计、空态走英文", () => {
    const en = page("en");
    expect(en).toContain("Schedules");
    expect(en).toContain("No scheduled tasks yet");
    for (const label of ["Tasks", "Enabled", "Last run failed", "Last run"]) expect(en, label).toContain(label);
    expect((en.match(/[\u4e00-\u9fff]+/g) ?? []).length).toBe(0);
  });

  it("cron 人话跟着语言走，原始表达式原样可读", () => {
    expect(cronLabel("0 9 * * *", "en")).toBe("daily at 09:00");
    expect(cronLabel("*/15 * * * *", "en")).toBe("every 15 minutes");
    expect(cronLabel("0 9 * * 1", "en")).toBe("Mondays at 09:00");
    expect(cronLabel("0 9 1 * *", "en")).toBe("day 1 of every month at 09:00");
    expect(cronLabel("0 9 * * *", "zh")).toBe("每天 09:00");
  });
});

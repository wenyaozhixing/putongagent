import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AboutPage } from "./src/views/about";
import { HelpPage } from "./src/views/help";
import { LegalPage } from "./src/views/legal";
import { LegalGate, declineAndExit, declineAndExitLauncher } from "./src/components/legal-gate";
import { OnboardingCard, onboardingDone, setOnboardingDone } from "./src/components/onboarding";
import { CrashPanel } from "./src/components/crash-panel";
import { BUNDLED_COMPONENTS, SUPPORT_EMAIL, COMPANY_NAME, COMPANY_CREDIT_CODE, ABOUT_ENTRIES } from "./src/product-meta";
import { LEGAL_DOCS } from "./src/legal";

/**
 * 锁住「产品包装」那些页面**该有的东西确实在页面上**（不是只有数据层）。
 *
 * 这些渲染是 SSR（`renderToStaticMarkup`）：`useEffect` 不跑，所以平台信息一律是 `null` 时的
 * 兜底形态被顺带测到——断网/后端刚起来那一刻用户看到的就是这个形态，它不能是空白或 `undefined`。
 */
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); },
};

describe("首启条款门（G1）", () => {
  it("只列还没同意的文档，给出「我同意」，且是模态对话框", () => {
    const html = renderToStaticMarkup(createElement(LegalGate, { pending: ["terms", "privacy"], onAccept: () => undefined }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain("aria-modal");
    expect(html).toContain("我同意并继续");
    // 只列待同意的那两份：用户没被要求同意"出口合规"（它写在服务条款里）。
    expect(html).toContain(LEGAL_DOCS.terms.title);
    expect(html).toContain(LEGAL_DOCS.privacy.title);
    // "出口合规"只在要点里被提一句（使用限制），它的正文不该出现在这扇门里。
    expect(html).not.toContain("出口分类提示");
    // 正文随包渲染：离线也看得到条约内容，而不是一个链接。
    expect(html).toContain("西安文鳐知行科技有限公司");
  });

  it("英文系统默认给英文：首启门与法务页都跟着系统语言，切换按钮两个都摆着", () => {
    // 模拟浏览器：`defaultLocale` 用 `window` 判断自己在不在浏览器里（node 21+ 自带 `navigator`，
    // 只盖 `navigator` 挡不住，见 `i18n/index.ts` 里 2026-12-04 那条注释）。
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      value: { navigator: { language: "en-US", languages: ["en-US"] } },
      configurable: true,
    });
    try {
      const gate = renderToStaticMarkup(createElement(LegalGate, { pending: ["terms", "privacy", "third-party"], onAccept: () => undefined }));
      // 文本随包：英文正文也在 bundle 里，断网也读得到——否则"英文用户同意了自己读不懂的条款"。
      expect(gate).toContain("End User License Agreement");
      expect(gate).not.toContain(LEGAL_DOCS.terms.title);
      expect(gate).toContain("中文");
      expect(gate).toContain("English");
      // 同意基线语言无关：两种语言下是同一版。
      const page = renderToStaticMarkup(createElement(LegalPage, { doc: "terms" }));
      expect(page).toContain(`版本 ${LEGAL_DOCS.terms.version}`);
      expect(page).toContain("End User License Agreement");
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  // 界面上写着"不同意就退出并卸载"，那就必须真能退出：壳里 `hideOnClose=true`，点 ✗ 只是藏进
  // 托盘，再点开还是这张门——那是把用户卡死，不是给选择。
  it("浏览器里不给点不动的按钮，只给一句说明", () => {
    const html = renderToStaticMarkup(createElement(LegalGate, { pending: ["terms"], onAccept: () => undefined }));
    expect(html).toContain("不同意请关闭此标签页并卸载本程序");
    expect(html).not.toContain("不同意，退出");
    // 没有桥 = 没有退出可做：这个函数必须如实返回 false，不能假装退出了。
    expect(declineAndExit()).toBe(false);
  });

  it("桌面壳里给「不同意，退出」，且走桥的 quit（真退出进程，不是藏托盘）", () => {
    const quit = vi.fn().mockResolvedValue(undefined);
    const window = { protoAgentDesktop: { openExternal: () => Promise.resolve(), quit } };
    (globalThis as unknown as { window?: unknown }).window = window;
    try {
      const html = renderToStaticMarkup(createElement(LegalGate, { pending: ["terms"], onAccept: () => undefined }));
      expect(html).toContain("不同意，退出");
      expect(html).not.toContain("关闭此标签页");
      expect(declineAndExit()).toBe(true);
      expect(quit).toHaveBeenCalledTimes(1);
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  // 精简包（系统 Edge + 后端，没有 preload 桥）：✗ 只是收进托盘，退出得走托盘菜单。
  // 所以首启门在这条线上**也要**给真按钮，只是它的实现是 HTTP（`POST /api/desktop/quit`）。
  it("精简包里给「不同意，退出」，走启动器那条纸条（HTTP）而不是 preload 桥", async () => {
    const html = renderToStaticMarkup(createElement(LegalGate, { pending: ["terms"], onAccept: () => undefined, launcher: true }));
    expect(html).toContain("不同意，退出");
    expect(html).not.toContain("关闭此标签页");

    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
    try {
      expect(await declineAndExitLauncher()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, { method: string }];
      expect(url).toBe("/api/desktop/quit");
      expect(init.method).toBe("POST");
    } finally {
      delete (globalThis as unknown as { fetch?: unknown }).fetch;
    }
  });

  // 送不到就照实说（托盘菜单），不要留一个按不动的按钮。
  it("退出请求送不到时，按钮换成托盘菜单那句说明", async () => {
    expect(await (async () => {
      (globalThis as unknown as { fetch: unknown }).fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 });
      try { return await declineAndExitLauncher(); } finally { delete (globalThis as unknown as { fetch?: unknown }).fetch; }
    })()).toBe(false);
  });

  it("不做「已阅读」勾选框：多一次点击不会让同意更真实", () => {
    const html = renderToStaticMarkup(createElement(LegalGate, { pending: ["terms"], onAccept: () => undefined }));
    expect(html).not.toContain("checkbox");
    expect(html).not.toContain("我已阅读并同意");
  });
});

describe("关于页（G2）", () => {
  const html = renderToStaticMarkup(createElement(AboutPage, {}));

  it("身份：产品名、版本、构建号、主体、版权、支持邮箱都在", () => {
    expect(html).toContain("关于");
    expect(html).toContain("版本");
    expect(html).toContain("构建号");
    expect(html).toContain(COMPANY_NAME);
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).toContain("©");
  });

  it("只写公司名，不摆统一社会信用代码（那是条款页的事）", () => {
    expect(html).not.toContain(COMPANY_CREDIT_CODE);
    // 合规门页脚该有的还在。
    const gate = renderToStaticMarkup(createElement(LegalGate, { pending: ["terms"], onAccept: () => undefined }));
    expect(gate).toContain(COMPANY_CREDIT_CODE);
  });

  it("7 个入口（帮助不在其中：关于是叶子页，不再指回帮助）", () => {
    for (const entry of ABOUT_ENTRIES) expect(html).toContain(entry.label);
    expect(ABOUT_ENTRIES).toHaveLength(7);
    expect(ABOUT_ENTRIES.map((entry) => entry.id)).not.toContain("help");
    expect(html).not.toContain(`#/help`);
  });

  it("隐私一屏：数据目录 / 上不上传 / 遥测 / 出站三条 / 怎么带走 / 怎么删净 / 断网", () => {
    expect(html).toContain("数据目录");
    expect(html).toContain("上不上传");
    expect(html).toContain("遥测 / 崩溃上报");
    expect(html).toContain("出站路径（仅 3 条）");
    expect(html).toContain("怎么带走");
    expect(html).toContain("怎么删净");
    expect(html).toContain("断网还能用吗");
    expect(html).toContain("条款接受");
    // 后端没就绪时是占位符，不是 "undefined"。
    expect(html).not.toContain("undefined");
  });
});

describe("帮助页（G7）", () => {
  const html = renderToStaticMarkup(createElement(HelpPage, {}));

  it("上手两步 / 常见问题 / 诊断 / 法务，四块都在", () => {
    expect(html).toContain("上手两步");
    expect(html).toContain("配一个模型");
    expect(html).toContain("常见问题");
    expect(html).toContain("复制诊断信息");
    expect(html).toContain("法务");
  });

  it("FAQ 回答「要不要钱/账号」「数据去哪」「怎么备份」这几个第一分钟的问题", () => {
    expect(html).toContain("免费、无账号");
    expect(html).toContain("我的数据会被传到哪里");
    expect(html).toContain("怎么备份");
    expect(html).toContain(SUPPORT_EMAIL);
  });

  it("FAQ 是定稿的 10 条，且正文里没有字面星号（JSX 里 `**` 会原样显示）", () => {
    // 数详情块，而不是数 <details> 字面量：渲染后的 HTML 里每条只有一个。
    expect(html.match(/<details>/g) ?? []).toHaveLength(10);
    expect(html).not.toContain("**");
    expect(html).not.toContain("`");
  });

  it("能从帮助页重看首启引导与全部法务文本", () => {
    expect(html).toContain("回首页查看引导");
    for (const title of Object.values(LEGAL_DOCS).map((doc) => doc.title)) expect(html).toContain(title);
    expect(html).toContain("开源许可全文");
  });

  it("标题是「帮助」，「关于」只在页脚留一条路（页里不再有关于按钮）", () => {
    expect(html).toContain("<h2>帮助</h2>");
    expect(html).toContain("product-footer");
    expect(html).toContain("关于本程序");
    expect(html).not.toContain(">关于</button>");
  });
});

describe("开源许可页（G4）", () => {
  const html = renderToStaticMarkup(createElement(LegalPage, { doc: "licenses" }));

  it("先说清随包的运行时/系统内核口径（NOTICE 扫不到的那部分），再给全文", () => {
    for (const item of BUNDLED_COMPONENTS) expect(html).toContain(item.name);
    const joined = BUNDLED_COMPONENTS.map((item) => `${item.name} ${item.license}`).join(" ");
    // 随包的运行时与工具：Node 是后端运行时，MinGit 是唯一一个强著佐权组件（仅 Windows、未修改）。
    expect(joined).toMatch(/Node\.js/);
    expect(joined).toMatch(/MinGit/);
    expect(joined).toMatch(/GPL-2\.0-only/);
    // 窗口内核由操作系统提供，**不随包分发**：页面上必须把这句话说清楚（否则用户会以为包里
    // 塞了一整个浏览器，而许可清单里偏偏没有它）。
    expect(joined).toMatch(/系统 Edge/);
    expect(joined).toMatch(/WebKit/);
    expect(joined).toMatch(/不随包分发/);
    // 反向断言：不再宣称随包发行任何浏览器内核（Electron 线与 Chromium 已退役）。
    expect(joined).not.toMatch(/Electron/);
    expect(joined).not.toMatch(/Chromium/);
  });

  it("可搜索、可整段复制（纯文本）", () => {
    expect(html).toContain("搜索组件名");
    expect(html).toContain("复制纯文本");
  });

  it("NOTICE 还没读到时是一个明确的占位（不留空白，也不给一个能点但没作用的复制按钮）", () => {
    // SSR 不跑 useEffect，正好是"请求发出、还没回来"那一帧。
    expect(html).toContain("读取随包 NOTICE");
    expect(html).toContain("disabled");
    expect(html).not.toContain("undefined");
  });
});

describe("法务页（随包文本）", () => {
  it("正文与版本号都渲染出来，并指明这是哪一版", () => {
    const html = renderToStaticMarkup(createElement(LegalPage, { doc: "privacy" }));
    expect(html).toContain(LEGAL_DOCS.privacy.title);
    expect(html).toContain(LEGAL_DOCS.privacy.version);
    // 取正文里的实际句子，确认渲染的是真文本而不是占位。
    expect(html).toContain(LEGAL_DOCS.privacy.body.slice(0, 12));
    expect(html).toContain("在官网查看");
  });

  it("四篇 + 许可都能从侧栏互相跳过去", () => {
    const html = renderToStaticMarkup(createElement(LegalPage, { doc: "terms" }));
    for (const doc of Object.values(LEGAL_DOCS)) expect(html).toContain(`#/legal/${doc.id}`);
    expect(html).toContain("#/legal/licenses");
  });
});

describe("首页上手引导（G6）", () => {
  it("默认显示两步（依赖顺序：先有 key 才聊得动），每块一行字", () => {
    store.clear();
    expect(onboardingDone()).toBe(false);
    const html = renderToStaticMarkup(createElement(OnboardingCard, {}));
    expect(html).toContain("两步就能跑起来");
    expect(html).toContain("① 先配一个模型");
    expect(html).toContain("② 跟 ");
    // 「数据在哪」不再是首启的一步（2026-11-11 简化）：路径与备份入口在设置 / 帮助里。
    expect(html).not.toContain("知道数据在哪");
    expect(html).not.toContain("复制完整路径");
    expect(html).toContain("不用注册、不上传数据");
  });

  it("关掉之后不再显示，且状态记在本机", () => {
    setOnboardingDone(true);
    expect(onboardingDone()).toBe(true);
    expect(renderToStaticMarkup(createElement(OnboardingCard, {}))).toBe("");
    setOnboardingDone(false);
    expect(renderToStaticMarkup(createElement(OnboardingCard, {}))).toContain("两步就能跑起来");
  });
});

describe("崩溃面板（G10）", () => {
  const html = renderToStaticMarkup(createElement(CrashPanel, { error: new Error("界面炸了"), onRetry: () => undefined }));

  it("给出能自救的三件东西：错误原文、诊断、日志在哪", () => {
    expect(html).toContain("复制错误");
    expect(html).toContain("复制诊断信息");
    expect(html).toContain("日志");
    expect(html).toContain("重试");
  });

  it("明确隐私边界：不自动上报，但内容可能含本地路径", () => {
    expect(html).toContain("可能包含本地路径");
    expect(html).toContain("不会自动上报");
    // 正式口径：不用口语（「自己看一眼」），也不推诿。
    expect(html).not.toContain("看一眼");
  });

  it("浏览器里没有壳的桥时，指明 F12 而不是给一个点了没反应的按钮", () => {
    expect(html).toContain("F12");
    expect(html).not.toContain("打开开发者工具");
  });
});

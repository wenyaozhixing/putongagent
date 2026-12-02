import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Home } from "./src/views/home";
import { AgentSettings } from "./src/views/agent-settings";
import { Settings } from "./src/views/settings";
import { TabBar } from "./src/components/tabbar";
import { LiteProvider } from "./src/lite";
import { zh } from "./src/i18n/dict.zh";
import { UpdaterProvider } from "./src/use-updater";
import type { UpdaterBridge } from "./src/desktop";
import type { Agent, AgentUiData } from "./src/types";

/**
 * 锁住「设置」的分层与位置：**全局的归「全部」那一层，agent 自己的归 agent**；
 * 入口统一在 **tab 栏右侧**，不再是首页顶栏里的一枚按钮。
 *
 * 背景：原先每个 agent 侧栏里的「设置」直接渲染平台页（模型提供商/出站代理/渠道/运行时目录），
 * 而「模型提供商」又是首页顶栏一个独立弹窗 —— 在某个 agent 里点「设置」，改的却是全平台共享的配置，
 * 很容易被当成"只影响当前 agent"。现在：平台设置在 `#/settings`，agent 的「设置」只留它自己的
 * **默认运行配置**（展示名/描述/背景图在首页卡片的「编辑信息」里）。
 *
 * 位置：导航只留 tab 栏一条。平台设置的入口与换肤都在 tab 栏右端（见 `components/tabbar.tsx`）：
 * 顶栏里原来那四枚（智能体 / 导入 / 创建 / 设置 / 换肤）长得一样却分属两件事，现在顶栏只剩动作。
 * tab 栏右端那两枚是**无文字、无底的图标**（齿轮 + 调色板）——带框的药丸会跟旁边的页签混成一类。
 * 「设置」点开是**一页**（占 tab 内容区），所以它在 tab 栏里也高亮、且「全部」不再算当前页。
 */
const noop = () => undefined;
// AgentCatalog 读 localStorage（浏览器里才有），Node 下补一个空的。
(globalThis as unknown as { localStorage: unknown }).localStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };

const agent = {
  name: "meta-agent",
  revision: "abc1234",
  root: "/tmp/agents/meta-agent",
  description: "平台自己",
  runtime: { provider: "claude", model: "claude-sonnet-4-5" },
} as unknown as Agent;

const homeProps = {
  agents: [],
  runtimes: [],
  connections: [],
  agentUi: {} as AgentUiData,
  runningAgents: new Set<string>(),
  onCreate: async () => undefined,
  onOpen: noop,
  onDelete: noop,
  onManagePassword: noop,
  onEditInfo: noop,
  upgradeCount: 0,
  onUpgrade: noop,
  onImport: async () => undefined,
  onExport: noop,
  error: null,
};

const tabProps = {
  tabNames: ["meta-agent"],
  activeName: null,
  runningAgents: new Set<string>(),
  settingsActive: false,
  onSelectHome: noop,
  onOpenSettings: noop,
  onSelect: noop,
  onClose: noop,
  onReorder: noop,
};

describe("帮助入口", () => {
  it("顶栏右端只剩设置 + 换肤两个控件（帮助不再在顶栏：它是导航，不是控件）", () => {
    const html = renderToStaticMarkup(createElement(TabBar, tabProps));
    // 入口文案必须写清作用域：两处都叫「设置」时，用户只能点进去才知道自己改的是哪一层（issue #26）
    expect(html).toContain('aria-label="平台设置"');
    expect(html).toContain("skin");
    // 导航只能出现在侧栏（文字项），顶栏不出现帮助、也不拿 aria-current 冒充页面。
    expect(html).not.toContain("帮助");
    expect(html).not.toContain('aria-current="page"');
  });
});

describe("设置分层", () => {
  it("平台设置页渲染平台项，不渲染智能体目录", () => {
    const html = renderToStaticMarkup(createElement(Settings, {}));
    expect(html).toContain("平台设置");
    expect(html).toContain("模型提供商");
    expect(html).not.toContain("你的智能体，都在这里。");
  });

  it("两个「设置」入口不同名：侧栏是智能体设置，齿轮是平台设置（同图标同名＝作用域看不出来）", () => {
    expect(zh["nav.settings"]).not.toBe(zh["tabbar.settings"]);
    expect(zh["nav.settings"]).toContain("智能体");
    expect(zh["tabbar.settings"]).toContain("平台");
  });

  it("平台设置是一整页，必须自带回来的路：给了 onBack 就渲染返回按钮", () => {
    // 不给 onBack（例如别处复用它）不出按钮；给了就必须有——否则整窗替换后侧栏与工作区都没了，
    // 用户只能靠点页签切走，而「切走」不是「回到刚才那条会话」（issue #27）
    expect(renderToStaticMarkup(createElement(Settings, {}))).not.toContain("page-back");
    const withBack = renderToStaticMarkup(createElement(Settings, { onBack: () => undefined }));
    expect(withBack).toContain("page-back");
    expect(withBack).toContain(zh["settings.back"]);
  });

  it("平台设置的第一段是全局默认运行配置（在模型提供商之前），带左侧目录", () => {
    const html = renderToStaticMarkup(createElement(Settings, {}));
    expect(html).toContain("settings-nav");
    expect(html).toContain('id="defaults"');
    expect(html).toContain("默认运行配置");
    // 默认值还在读时给的是加载态，而不是一组看着像"默认丢了"的空选择器
    expect(html).toContain("正在读取平台默认");
    expect(html.indexOf('id="defaults"')).toBeLessThan(html.indexOf('id="providers"'));
  });

  it("平台设置里没有「记忆上限」这一段（连目录项都没有）", () => {
    const html = renderToStaticMarkup(createElement(Settings, {}));
    expect(html).not.toContain("记忆上限");
    expect(html).not.toContain('id="memory"');
  });

  /**
   * P0（界面内部信息外泄整改）：平台这一段只说"版本 + 我的东西在哪"。
   *
   * 以前这里摆着 `Node v22 · linux · 端口 8091 · PID 1234` 和安装目录——那是开发者视角，
   * 用户既看不懂也会被截进产品截图。它们仍在「复制诊断信息」里（排障时最要紧），只是不摆在界面上。
   */
  it("平台段不摆进程信息、安装目录与本机绝对路径，诊断内容并进这一段", () => {
    const html = renderToStaticMarkup(createElement(Settings, {}));
    expect(html).not.toContain("运行环境");
    expect(html).not.toContain("PID");
    // 「常见安装目录」说的是去哪找程序（人话），这里挡的是那一行路径
    expect(html).not.toContain(">安装目录<");
    // 启动变量名只属于启动方式，不属于界面
    expect(html).not.toContain("PROTO_AGENT_HOME");
    expect(html).not.toContain("RUNTIME_PROVIDERS");
    expect(html).not.toContain("RUNTIME_");
    // 这一段仍然给得出自救手段
    expect(html).toContain("数据目录");
    expect(html).toContain("后端日志");
    // 诊断信息只有一处（`#/help`）：同页两份「复制诊断」按钮，用户不知道该点哪个。
    expect(html).toContain("帮助与诊断");
    expect(html).not.toContain("复制诊断信息</button>");
  });

  it("平台设置的第二段是模型提供商（在运行时之前）：provider 配好了，下面才列得出模型", () => {
    const html = renderToStaticMarkup(createElement(Settings, {}));
    expect(html.indexOf('id="providers"')).toBeLessThan(html.indexOf('id="runtimes"'));
  });

  it("语言开关住在 tab 栏最右端，设置页里不再有这一段", () => {
    const tabs = renderToStaticMarkup(createElement(TabBar, tabProps));
    expect(tabs).toContain("tab-lang");
    // 贴着窗口右上角：排在设置/换肤之后
    expect(tabs.indexOf("tab-lang")).toBeGreaterThan(tabs.indexOf("skin-switch"));
    // 设置页不再渲染语言段（两个原生 radio + 一整段说明就是被搬走的那坨）
    const html = renderToStaticMarkup(createElement(Settings, {}));
    expect(html).not.toContain('id="language"');
    expect(html).not.toContain("ui-locale");
  });

  it("「设置」与换肤在 tab 栏右端、都是无文字的图标键，不在首页顶栏里", () => {
    const tabs = renderToStaticMarkup(createElement(TabBar, tabProps));
    // 两枚偏好控件都在 tab 栏，且「设置」在前、换肤收尾
    expect(tabs).toContain("tab-settings");
    expect(tabs.indexOf("tab-settings")).toBeLessThan(tabs.indexOf("skin-switch"));
    // 都是图标键：不写名字（名字进 aria-label / title），也不带那枚「当前配色预览」
    expect(tabs).toContain('aria-label="平台设置"');
    expect(tabs).not.toContain(">设置<");
    expect(tabs).not.toContain(">平台设置<");
    expect(tabs).toContain("skin-trigger");
    expect(tabs.match(/skin-swatch/g)).toBeNull(); // 预览色块只留在菜单里，不在触发器上
    expect(tabs).not.toContain("skin-caret");
    // 自绘下拉：菜单静态渲染下是关着的，这里只断言触发器还在（且 aria-haspopup 没丢）
    expect(tabs).toContain("skin-switch");
    // 原生 <select>（没法把皮肤长什么样画出来）与三枚按钮（看不出差别）都换掉了
    expect(tabs).not.toContain("skin-select");
    expect(tabs).not.toContain("skin-chip");
    // 首页顶栏只剩动作：设置/换肤/「智能体」导航都不在这里
    const home = renderToStaticMarkup(createElement(Home, homeProps));
    expect(home).not.toContain("skin-switch");
    expect(home).not.toContain("topbar-settings");
    expect(home).not.toContain("topbar-link");
    expect(home).toContain("导入智能体");
    expect(home).toContain("创建智能体");
  });

  it("首页（智能体目录）不渲染平台设置页的内容", () => {
    const html = renderToStaticMarkup(createElement(Home, homeProps));
    // 首页不再有「你的智能体，都在这里。」那一块大标题（用户明确要去掉），列表直接顶上来
    expect(html).not.toContain("你的智能体，都在这里。");
    expect(html).not.toContain('class="intro"');
    expect(html).toContain("catalog");
    // 平台设置是一页独立的 tab 页，目录页不渲染它
    expect(html).not.toContain('id="providers"');
    expect(html).not.toContain("模型提供商<");
  });

  it("设置页打开时，tab 栏那枚按钮标出当前页、「全部」不再是当前页", () => {
    const html = renderToStaticMarkup(createElement(TabBar, { ...tabProps, settingsActive: true }));
    expect(html).toContain('class="tab-settings active"');
    // 「设置」占着内容区时，「全部」那颗 tab 不该同时亮着
    expect(html).not.toContain('class="tab active"');
  });

  it("agent 的「设置」= 运行时/模型 + 一个保存键（作用域只决定能不能写，不决定显不显示）", () => {
    const html = renderToStaticMarkup(createElement(AgentSettings, {
      agent,
      runtimes: [],
      runtimesLoaded: true,
      connections: [],
      onChanged: async () => undefined,
    }));
    expect(html).toContain("运行时与模型");
    // 作用域写在脸上：用户必须知道这一页只影响这个智能体，全平台设置在哪。
    expect(html).toContain("只影响这个智能体");
    // 代理与「重启平台」**不在**这一页（用户 2026-10-25 明确要求去掉）。代理是 undici 的进程级
    // dispatcher、只能全平台改；重启是平台级动作，不改变这个智能体的任何东西。曾经的"这一页也必须
    // 列出来"结论被这条要求覆盖，所以断言反过来：连影子都不许有。
    expect(html).not.toContain("代理");
    expect(html).not.toContain("重启");
    // 帮助在 agent 设置页底部有一个**带文字**的入口（那枚纯图标问号已被否决，见 tabbar.tsx）。
    expect(html).toContain("帮助与诊断");
    // 整页只有**一个**保存键：两个保存键是同一份语义，用户得分别点两次（本次合并的起因）。
    expect(html.match(/保存<\/button>/g) ?? []).toHaveLength(1);
    // 保存键为什么不能省：没覆盖过时保存**就是**固定成本智能体的选择（从此不跟全平台默认联动）。
    // 这句话现在**只在这一下真会发生时**出现（草稿与生效值不同且来源是全平台），所以初始渲染里没有。
    expect(html).not.toContain("保存后这个智能体就固定用这一组");
    // 这页只留标题 + 表单：解释"它属于谁 / 存在哪"的整段废话不许回来
    expect(html).not.toContain("这个智能体新建的会话从这里起步");
    expect(html).not.toContain("权限与思考强度属于会话");
    expect(html).not.toContain("connection:");
    // 只有一段，不需要目录
    expect(html).not.toContain("settings-nav");
    // 别的都不许出现在 agent 自己的设置里：基本信息（首页卡片「编辑信息」改）、身份与位置
    expect(html).not.toContain("<h2>基本信息</h2>");
    expect(html).not.toContain("<h2>身份与位置</h2>");
    // 记忆上限不放开（用户 2026-11-09：这个参数还是不要放开的好）：每轮注入多少字是平台判断，
    // 调小会静默丢掉智能体自己写过的经验，所以两个设置页都不留输入框。
    expect(html).not.toContain("记忆上限");
    expect(html).not.toContain("memory.hot");
    // 平台级的三段不能出现在 agent 自己的设置里
    expect(html).not.toContain("<h2>模型提供商</h2>");
    expect(html).not.toContain("<h2>出站代理</h2>");
    expect(html).not.toContain("<h2>渠道</h2>");
  });
});

/**
 * 精简包与「升级」段的收敛（用户反馈：精简包里只剩模型还叫「默认运行配置」，以及不能升级的机器上
 * 摆一整段「还没检查过」）。两件事都以**用户看到的那一屏**为准来断言。
 */
describe("设置页的收敛", () => {
  // 桥的存在只表示「这台机器有升级能力入口」；能不能升看 state.supported。
  const bridge = {} as unknown as UpdaterBridge;
  const renderSettings = (options: { lite?: boolean; supported: boolean }) => renderToStaticMarkup(
    createElement(LiteProvider, { value: Boolean(options.lite) },
      createElement(UpdaterProvider, {
        value: {
          bridge,
          state: { supported: options.supported, currentVersion: "0.1.30", feedUrl: "https://example.com/latest.yml", status: "idle" as const, logPath: "/tmp/updater.log" },
        },
      }, createElement(Settings, { onActivateRuntime: noop }))),
  );

  it("精简包里这一段叫「默认模型」：只剩模型可选，不再解释运行时", () => {
    const html = renderSettings({ lite: true, supported: true });
    expect(html).toContain("默认模型");
    expect(html).not.toContain("默认运行配置");
    expect(html).not.toContain('id="runtimes"');
  });

  it("不能在线升级的机器上，「升级」整段不出现（导航里也没有）", () => {
    const html = renderSettings({ supported: false });
    expect(html).not.toContain('id="updates"');
    expect(html).not.toContain("检查并安装应用自身的新版本");
  });

  it("能升级时照旧摆出来", () => {
    const html = renderSettings({ supported: true });
    expect(html).toContain('id="updates"');
    expect(html).toContain("检查更新");
  });
});

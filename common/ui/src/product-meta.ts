/**
 * 产品元信息：**名字 / 主体 / 版本 / 链接的唯一出口**。
 *
 * 为什么集中到一处：品牌名仍在冻结中（Gate-T1），主域（`putongagent.com`）还在 clientHold，
 * 而「关于」「帮助」「首启条款」「桌面菜单」「升级提示」全都要引用这些东西。散落硬编码的下场是
 * 品牌定稿那天要在 8 个文件里找漏（`common/ui/legal.test.ts` 会直接拦下漏网的那几处）。
 *
 * 链接基址还能被**构建期环境变量**覆盖，因为正式域名还没落地：
 *
 *   VITE_PRODUCT_BASE_URL=https://example.com npm run build
 *
 * `npm run build` 会经 `common/scripts/build-ui.mjs` 把默认基址注进去，**不靠人手敲**；
 * 所以域名定稿那天只需要改这里的默认值（或改那一个脚本里的默认值）。
 *
 * 应用内的法务文本**不在这里**，也不重写：文本随包（`legal/*.md`，由 Vite 的 `?raw` 打进 bundle），
 * 应用内只渲染、不联网拉，因此离线也打得开。
 */

// 版本号来自随包文本（改文本升 `updated`，这里自动跟着变），没有第二处需要同步。
import { resolveProductLinks } from "../product-links";
import { LEGAL_DOCS } from "./legal";
import { currentLocale, translate, type Locale, type MsgKey } from "./i18n";

/** 界面上显示的产品名。品牌定稿后只改这一行（连同 {@link PRODUCT_NAME_TEXTUAL} 一起）。 */
export const PRODUCT_NAME = "Proto-Agent";

/**
 * 当前语言下的产品名：中文界面「扑通智能体」（字典键 `product.name`），英文界面 `Proto-Agent`。
 *
 * 为啥界面不复用 {@link PRODUCT_NAME}：它是**机器名**——包子目录名、systemd 单元、
 * `product-meta.json`、法务正文里的 “Proto Agent” 都引用它，跟着语言变会一路漂到安装与域名。
 */
export function productName(locale: Locale = currentLocale()): string {
  return translate(locale, "product.name");
}
/** 法务文本里的写法（网站那 4 篇正文用的是带空格的这个名字；正文是基线，不跟着改）。 */
export const PRODUCT_NAME_TEXTUAL = "Proto Agent";

/**
 * 主体（与服务条款/隐私政策里写的一致）。
 *
 * **这是全仓唯一一处「英文界面里也是中文」的文案**：它是工商注册名，翻译过去就成了另一家公司。
 * 英文页面上照写中文全称，必要时后面跟一个拼音括注（那属于文案决定，不在这里改写死）。
 * 所以 `product-meta.ts` 不会降到 0 处，锁里给它留 1（见 `i18n.lock.json`）。
 */
export const COMPANY_NAME = "西安文鳐知行科技有限公司";
/** 统一社会信用代码：法务页脚、关于页要用它把主体说到唯一。 */
export const COMPANY_CREDIT_CODE = "91610131MAKCMQYJ7C";
/** `主体（信用代码）`——**只给首启条款门页脚用**：合规说法要落到唯一主体，用户还在门外时得看得见。
 * 关于页只显示 {@link COMPANY_NAME}，不摆信用代码（那是对外披露，不是产品内的必要信息）。 */
export const COMPANY_FULL = `${COMPANY_NAME}（${COMPANY_CREDIT_CODE}）`;
/** 支持与法务联系邮箱（同网站）。 */
export const SUPPORT_EMAIL = "988152321@qq.com";
/** 版权起始年；展示时用 `© {年}`。 */
export const COPYRIGHT_YEAR = 2026;

/**
 * 本包界面实际使用的对外链接（站点基址 + 远程反馈端点）。
 *
 * **解析规则在 `../product-links.ts`，这里只是取用**：同一份规则也被 `vite.config.ts` 用来写
 * 产物里的 `product-meta.json`，服务端读它决定 CSP 的 `connect-src`——界面发到哪，浏览器就放行到哪。
 * 默认值与推导不许在两处各写一遍（写两遍的结局就是「界面敢发、CSP 拦掉」，2026-10-29 真事）。
 */
const LINKS = resolveProductLinks(import.meta.env as unknown as Record<string, string | boolean | undefined>);

/**
 * 对外站点的基址。**构建期可覆盖**（见文件头）：域名未定/临时站点时不必改代码。
 *
 * 默认值就是**今天唯一可用的基址**：`putongagent.com` 仍处 clientHold（DNS 都解析不到），
 * 指过去等于关于页 8 个入口全是死链。`venyao.cn` 上这 8 条路径实测 200。
 */
export const PUBLIC_BASE_URL = LINKS.publicBaseUrl;

/** 官网上的路径（目录式，带尾斜杠，与 `website/src/config/routes.ts` 对齐）。 */
export const SITE_PATHS = {
  home: `${PUBLIC_BASE_URL}/`,
  docs: `${PUBLIC_BASE_URL}/docs/`,
  changelog: `${PUBLIC_BASE_URL}/changelog/`,
  contact: `${PUBLIC_BASE_URL}/contact/`,
  terms: `${PUBLIC_BASE_URL}/legal/terms/`,
  privacy: `${PUBLIC_BASE_URL}/legal/privacy/`,
  thirdParty: `${PUBLIC_BASE_URL}/legal/third-party/`,
  export: `${PUBLIC_BASE_URL}/legal/export/`,
} as const;

/** 应用内的页面地址（hash 路由，见 `route.ts`）。 */
export const APP_PATHS = {
  /** 「全部」那一页（智能体目录）——帮助页「回首页查看引导」要用它。 */
  home: "#/",
  /** 「全部 → 市场」：浏览/安装市场里的 Agent（`#/market`）。 */
  market: "#/market",
  about: "#/about",
  help: "#/help",
  terms: "#/legal/terms",
  privacy: "#/legal/privacy",
  thirdParty: "#/legal/third-party",
  export: "#/legal/export",
  licenses: "#/legal/licenses",
} as const;

/** 反馈：没有表单后台时，邮箱是**唯一**靠得住的通道（不引入遥测，也不假装有个表单）。 */
export const FEEDBACK_MAILTO = feedbackMailto("zh");
/** 反馈邮件标题随界面语言走：收件人打开时看到的主题应该和写信时看到的界面是同一门语言。 */
export function feedbackMailto(locale: Locale = currentLocale()): string {
  const subject = translate(locale, "product.feedbackSubject", { name: PRODUCT_NAME });
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`;
}

/**
 * 反馈接收端（产品方实现，契约冻结于 2026-10-22）：`POST <base>/api/feedback`，multipart。
 *
 * 默认沿用 {@link PUBLIC_BASE_URL}，所以域名切换只改一处；需要单独指向时用构建期
 * `VITE_FEEDBACK_URL` 覆盖。应用内远程不可用时落到本地 `POST /api/feedback`（`feedback.ts`）。
 */
export const FEEDBACK_REMOTE_URL = LINKS.feedbackRemoteUrl;

/**
 * 一句话说清"这是什么、要不要钱、数据在哪"——首启、关于、帮助**三处共用同一句**（只维护这一处，
 * 别再写第二版：同一句产品定位在三个地方说法不同，用户第一眼就会觉得这产品心里没数）。
 */
export const PRODUCT_PITCH = translate("zh", "product.pitch");
/** 同一句话的当前语言版本。旧导出保留给还没迁的组件（首启门、引导卡）。 */
export function productPitch(locale: Locale = currentLocale()): string {
  return translate(locale, "product.pitch");
}

export interface ProductEntry {
  id: string;
  label: string;
  /** `internal` = 应用内的页面（hash 路由）；`external` = 交给系统浏览器打开。 */
  kind: "internal" | "external";
  target: string;
  hint?: string;
}

/**
 * 「关于」里的 7 个入口。**顺序即展示顺序**：前 3 个是"了解产品 / 求助"，后 4 个是"法务基线"。
 *
 * 三个刻意的取舍：
 * - **不放「帮助」**：关于页是叶子页（"这程序是谁"），帮助是"我卡住了"的出口。两者以前互相摆对方
 *   的按钮，用户在两页之间绕圈；现在关于 → 帮助没有链接，帮助 → 关于只在页脚一行。
 * - **不放开源公告独立的"第三方许可"和"全文"两个入口**：前者是随包正文（说明义务），后者是
 *   打包产物（NOTICE，实际组件的署名与许可全文）。两者不是同一份东西，合成一个入口会让人以为
 *   "许可清单只有正文里那几条"。
 * - **不放「出口合规」**（第 9/10 项不进这一页）：它是使用限制，归到 EULA 页底部一句 +
 *   链接（`views/legal.tsx`），摆在关于页会稀释真正要看的三份。
 * - **不放「文档」**：官网 `/docs/` 还是占位页。产品里出现"点进去是占位"的入口，比没有入口更糟；
 *   文档写好后加回来（`SITE_PATHS.docs` 已经留好）。
 * 法务四项一律指向**应用内**页面（文本随包）；想要网站版本时用页面里的「在官网查看」。
 */
export function aboutEntries(locale: Locale = currentLocale()): ProductEntry[] {
  const t = (key: MsgKey, vars?: Record<string, string | number>) => translate(locale, key, vars);
  return [
    { id: "website", label: t("about.entry.website"), kind: "external", target: SITE_PATHS.home, hint: PUBLIC_BASE_URL.replace(/^https?:\/\//, "") },
    { id: "changelog", label: t("about.entry.changelog"), kind: "external", target: SITE_PATHS.changelog, hint: t("about.entry.changelogHint") },
    { id: "feedback", label: t("about.entry.feedback"), kind: "external", target: feedbackMailto(locale), hint: t("about.entry.feedbackHint") },
    // 版本号取自随包文本本身：改文本升 `updated` → 这里显示的版本自动跟着变，不会出现
    // "关于页写 v2026-10-10、实际文本已经 2026-10-21"这种两处不一致。
    { id: "terms", label: t("about.entry.terms"), kind: "internal", target: APP_PATHS.terms, hint: t("about.entry.version", { version: LEGAL_DOCS.terms.version }) },
    { id: "privacy", label: t("about.entry.privacy"), kind: "internal", target: APP_PATHS.privacy, hint: t("about.entry.version", { version: LEGAL_DOCS.privacy.version }) },
    { id: "third-party", label: t("about.entry.thirdParty"), kind: "internal", target: APP_PATHS.thirdParty, hint: t("about.entry.thirdPartyHint") },
    { id: "licenses", label: t("about.entry.licenses"), kind: "internal", target: APP_PATHS.licenses, hint: t("about.entry.licensesHint") },
  ];
}

/** 中文那套（既有调用方与测试按中文断言；英文界面用 {@link aboutEntries}）。 */
export const ABOUT_ENTRIES: ProductEntry[] = aboutEntries("zh");

/**
 * 桌面版带的、**不在** npm 依赖树里的第三方组件。
 *
 * 随包的 `NOTICE` 由 `common/scripts/compliance.mjs` 扫 `node_modules` 现算（那才是权威清单），
 * 但它扫不到**捆绑的 Node、随包的 MinGit**，也说不清「窗口内核其实来自操作系统」——这几件事
 * 的署名义务/事实陈述得单独写，所以摆在应用内。版本随发行版变化，具体版本看 NOTICE 与发行包
 * 内的许可文件。
 *
 * 口径必须与随包法务文本（`legal/third-party.md`）一致：那边是基线，这里只是同一条事实的
 * 应用内呈现。**窗口内核不随包分发**是很重要的一条——本程序不自带浏览器内核，Windows 调系统
 * 自带 Edge、macOS 调系统自带 WebKit。
 */
export function bundledComponents(locale: Locale = currentLocale()): Array<{ name: string; license: string; note: string }> {
  const t = (key: MsgKey) => translate(locale, key);
  const item = (id: string) => ({ name: t(`bundled.${id}.name` as MsgKey), license: t(`bundled.${id}.license` as MsgKey), note: t(`bundled.${id}.note` as MsgKey) });
  return ["node", "mingit", "quickjs", "react", "markdown", "yaml", "croner", "undici", "icons", "os"].map(item);
}

/** 中文那套（许可页与测试按中文断言；英文界面用 {@link bundledComponents}）。 */
export const BUNDLED_COMPONENTS = bundledComponents("zh");

/** 桌面版菜单里的「关于」打开的就是这一页（`#/about`）。 */
export const ABOUT_ROUTE = APP_PATHS.about;
export const HELP_ROUTE = APP_PATHS.help;

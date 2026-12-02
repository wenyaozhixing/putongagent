/**
 * 随包法务文本（服务条款 / 隐私政策 / 第三方许可 / 出口合规）—— **中英双语**。
 *
 * 这些 `.md` 是网站 `website/src/content/legal/*.{zh,en}.md` 的**同内容副本**，用 Vite 的 `?raw`
 * 直接打进 UI bundle：条款必须在**离线**状态下打得开，不能靠联网拉（首启那一刻网络可能正好不通，
 * 而"没网所以看不到条款"在合规上等于没有条款）。
 *
 * **不在这里重写文本**：这里是引用，不是第二份真相。文本改了 → 版本号（front matter 的
 * `updated`）必须跟着改，否则 `common/ui/legal.test.ts` 会用内容摘要对不上来拦下（改文本不升版本
 * = 用户"同意"的其实不是新条款）。同步方式：
 *
 *   cp website/src/content/legal/{terms,privacy,third-party,export}.{zh,en}.md common/ui/src/legal/
 *   # 中文那份改名去掉 .zh（terms.zh.md → terms.md），英文保留 .en.md
 *   # 改 updated，并更新 common/ui/legal.lock.json（测试会打印新摘要）
 *
 * **版本号与语言无关**：`terms@2026-10-21` 中英同版本。用户同意的是"这一版条款"，不是"这一版中文
 * 条款"——切语言不该让同意失效，也不该让同一份文本出现两个同意基线（所以测试要求中英 `updated`
 * 必须一致）。
 */

import exportDocEn from "./export.en.md?raw";
import exportDoc from "./export.md?raw";
import { defaultLocale } from "../i18n";
import privacyEn from "./privacy.en.md?raw";
import privacy from "./privacy.md?raw";
import termsEn from "./terms.en.md?raw";
import terms from "./terms.md?raw";
import thirdPartyEn from "./third-party.en.md?raw";
import thirdParty from "./third-party.md?raw";

export type LegalDocId = "terms" | "privacy" | "third-party" | "export";
/** 随包语言。默认中文；英文用户必须能在首启门里读到能读的文本。 */
export type LegalLang = "zh" | "en";

export interface LegalText {
  /** 标题（来自 front matter，与网站一致）。 */
  title: string;
  /** 版本号（front matter 的 `updated`）：**它就是"用户同意的是哪一版"的标识**。 */
  version: string;
  /** 正文（不含 front matter）。 */
  body: string;
}

export interface LegalDoc extends LegalText {
  id: LegalDocId;
  /** 各语言版本；`zh` 与 `en` 的 `version` 必须相同（语言无关的同意基线）。 */
  translations: Record<LegalLang, LegalText>;
}

/** front matter 只认 `key: value`，够用就好——不为 8 个文件引入一个 YAML 解析器。 */
function parseFrontMatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { meta, body: raw.slice(match[0].length).trim() };
}

function text(id: LegalDocId, raw: string): LegalText {
  const { meta, body } = parseFrontMatter(raw);
  return { title: meta.title ?? id, version: meta.updated ?? "0", body };
}

function doc(id: LegalDocId, zhRaw: string, enRaw: string): LegalDoc {
  const zh = text(id, zhRaw);
  return { id, ...zh, translations: { zh, en: text(id, enRaw) } };
}

export const LEGAL_DOCS: Record<LegalDocId, LegalDoc> = {
  terms: doc("terms", terms, termsEn),
  privacy: doc("privacy", privacy, privacyEn),
  "third-party": doc("third-party", thirdParty, thirdPartyEn),
  export: doc("export", exportDoc, exportDocEn),
};

/** 展示顺序：先"你同意的"，再"我们能看多少"，最后是出口合规。 */
export const LEGAL_DOC_ORDER: LegalDocId[] = ["terms", "privacy", "third-party", "export"];

/**
 * 首启「我同意」必须覆盖的三份（第三方许可是署名义务、出口合规是使用限制，
 * 都写进了服务条款里；这里单列三份是让用户**看得见**最要紧的那三条）。
 */
export const ACCEPTANCE_DOCS: LegalDocId[] = ["terms", "privacy", "third-party"];

export function isLegalDocId(value: unknown): value is LegalDocId {
  return typeof value === "string" && (LEGAL_DOC_ORDER as string[]).includes(value);
}

/** 某份文本的某个语言版本。 */
export function legalText(id: LegalDocId, lang: LegalLang): LegalText {
  return LEGAL_DOCS[id].translations[lang] ?? LEGAL_DOCS[id].translations.zh;
}

/**
 * 默认语言跟随系统（`navigator.language`）：中文环境给中文，其余一律给英文——
 * 全球分发里"英文用户看到中文条款"比"中文用户看到英文条款"更糟。
 * SSR / 非浏览器环境按中文（服务端渲染的测试与离线兜底用这个分支）。
 *
 * 规则本体在 `i18n/index.ts`（界面语言与条款语言必须是同一条：切成英文的界面里蹦出一份中文条款
 * 是说不通的）；这里只做「条款语言就是界面语言」这个映射，不另写一份判断。
 */
export function defaultLegalLang(): LegalLang {
  return defaultLocale();
}

/** 当前的"同意"基线：`{ terms: "2026-10-21", privacy: "…", ... }`（与语言无关）。 */
export function legalVersions(): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const id of ACCEPTANCE_DOCS) versions[id] = LEGAL_DOCS[id].version;
  return versions;
}

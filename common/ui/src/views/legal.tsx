import { useEffect, useMemo, useState } from "react";
import { Copy, ExternalLink } from "lucide-react";
import { api } from "../api";
import { PageShell } from "../components/page-shell";
import { Markdown } from "../components/Markdown";
import { openExternal } from "../external";
import { LEGAL_DOCS, LEGAL_DOC_ORDER, defaultLegalLang, legalText, type LegalDocId, type LegalLang } from "../legal";
import { APP_PATHS, PRODUCT_NAME_TEXTUAL, SITE_PATHS, bundledComponents } from "../product-meta";
import { useLocale, useT } from "../i18n/locale";
import "../product-pages.css";

/**
 * 法务文本页（`#/legal/<doc>`）与开源许可页（`#/legal/licenses`）。
 *
 * 两条纪律，别让步：
 * 1. **不在应用里重写文本**。这里渲染的是随包的 `legal/*.md`（由 Vite `?raw` 打进 bundle），
 *    与网站上的正式版同内容；想改文本请改网站那份再同步过来（见 `legal/index.ts` 文件头）。
 *    应用内自己写第二份法务文本 = 两份真相，日后必然互相矛盾。
 * 2. **离线可打开**。首启条款、帮助页的链接都指到这里，断网时必须照常显示。
 */

const SITE_OF: Record<LegalDocId, string> = {
  terms: SITE_PATHS.terms,
  privacy: SITE_PATHS.privacy,
  "third-party": SITE_PATHS.thirdParty,
  export: SITE_PATHS.export,
};

export function LegalPage({ doc }: { doc: LegalDocId | "licenses" }) {
  if (doc === "licenses") return <LicensesPage />;
  return <DocPage doc={doc} />;
}

/**
 * 一篇随包法务文本。**中英都随包**（`legal/*.{md,en.md}`），默认跟系统语言——
 * 首启门里切到 English 同意过的用户，之后想再读一遍时不该被迫读中文。
 * 版本号与语言无关，所以两种语言下显示的 `版本` 是同一个。
 */
function DocPage({ doc }: { doc: LegalDocId }) {
  const t = useT();
  const [lang, setLang] = useState<LegalLang>(defaultLegalLang);
  const current = legalText(doc, lang);
  return (
    <PageShell
      title={current.title}
      subtitle={t("legal.version", { version: current.version })}
      actions={
        <>
          <div className="legal-lang" role="group" aria-label={t("legal.langLabel")}>
            <button type="button" className={lang === "zh" ? "active" : ""} aria-pressed={lang === "zh"} onClick={() => setLang("zh")}>{t("language.zh")}</button>
            <button type="button" className={lang === "en" ? "active" : ""} aria-pressed={lang === "en"} onClick={() => setLang("en")}>{t("language.en")}</button>
          </div>
          <button className="secondary" type="button" onClick={() => openExternal(SITE_OF[doc])}>{t("legal.viewOnSite")} <ExternalLink size={13} /></button>
        </>
      }
    >
      <div className="legal-layout">
        <nav className="legal-nav" aria-label={t("legal.navLabel")}>
          {LEGAL_DOC_ORDER.map((id) => (
            <a key={id} href={`#/legal/${id}`} className={id === doc ? "active" : ""} aria-current={id === doc ? "page" : undefined}>
              {legalText(id, lang).title}
            </a>
          ))}
          <a href="#/legal/licenses">{t("legal.licenses")}</a>
        </nav>
        <article className="legal-doc">
          <div className="legal-doc-meta">
            <span>{t("legal.version", { version: current.version })}</span>
            <span>·</span>
            <span>{PRODUCT_NAME_TEXTUAL}</span>
          </div>
          <div className="legal-body"><Markdown text={current.body} /></div>
          {/* 出口合规不是"另一份要同意的东西"，而是 EULA 里已写明的使用限制：
              摆在这里一句话 + 链接，比在关于页再开一个入口更贴近用户真正找它的时候。 */}
          {doc === "terms" && (
            <p className="crash-note" style={{ marginTop: 16 }}>
              {t("legal.exportNote")}<a href={APP_PATHS.export}>{t("legal.exportLink")}</a>。
            </p>
          )}
        </article>
      </div>
    </PageShell>
  );
}

/**
 * 开源许可（G4）：把随包的 `NOTICE` 原样渲染出来，可搜索、可整段复制。
 *
 * 这个文件在包里一直都有（`common/scripts/compliance.mjs` 在打包时扫 `node_modules` 现算），
 * 但用户在应用里看不到——等于只履行了一半义务。所以这里读的是**随包文件本身**，不是应用内
 * 另写一份清单：清单必须与这一包实际装进去的东西一致。
 */
function LicensesPage() {
  const { t, locale } = useLocale();
  const [state, setState] = useState<{ loading: boolean; available: boolean; text: string | null; error: string | null }>({ loading: true, available: false, text: null, error: null });
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    void api.notice()
      .then((next) => { if (alive) setState({ loading: false, available: next.available, text: next.text, error: null }); })
      .catch((error: unknown) => { if (alive) setState({ loading: false, available: false, text: null, error: error instanceof Error ? error.message : String(error) }); });
    return () => { alive = false; };
  }, []);

  // 搜索按**行**过滤（NOTICE 是纯文本，许可证全文里一行常是一个句子）：比高亮整篇更省事，
  // 也更实用——用户通常是在找某个包名。
  const shown = useMemo(() => {
    const text = state.text ?? "";
    const q = query.trim().toLowerCase();
    if (!q) return text;
    return text.split("\n").filter((line) => line.toLowerCase().includes(q)).join("\n");
  }, [state.text, query]);

  const copy = (): void => {
    void navigator.clipboard.writeText(state.text ?? "")
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })
      .catch(() => undefined);
  };

  return (
    <PageShell title={t("legal.licenses.title")} subtitle={t("legal.licenses.subtitle")}>
      <p className="crash-note" style={{ marginBottom: 14 }}>
        {t("legal.licenses.lead", { product: PRODUCT_NAME_TEXTUAL })}
      </p>

      <section className="settings-card" style={{ marginBottom: 18 }}>
        {bundledComponents(locale).map((item) => (
          <div className="setting-row" key={item.name} style={{ alignItems: "flex-start" }}>
            <span>{item.name}</span>
            <strong style={{ maxWidth: "60%" }}>
              {item.license}
              <div style={{ color: "var(--text-muted)", fontWeight: 400, marginTop: 4 }}>{item.note}</div>
            </strong>
          </div>
        ))}
      </section>

      <div className="notice-toolbar">
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("legal.licenses.search")} aria-label={t("legal.licenses.searchLabel")} />
        <button className="secondary" type="button" disabled={!state.text} onClick={copy}>{copied ? t("legal.licenses.copied") : <><Copy size={13} /> {t("legal.licenses.copy")}</>}</button>
      </div>

      {state.loading && <div className="page-loading">{t("legal.licenses.loading")}</div>}
      {!state.loading && !state.available && (
        <div className="crash-note">
          {state.error ? t("legal.licenses.failed", { error: state.error }) : t("legal.licenses.missing")}
          {" "}{t("legal.licenses.askSupport")}
        </div>
      )}
      {state.available && (
        <>
          <pre className="notice-document">{shown || t("legal.licenses.noMatch")}</pre>
          <p className="crash-note" style={{ marginTop: 8 }}>
            {query ? t("legal.licenses.countFiltered", { count: state.text?.length ? state.text.length.toLocaleString() : 0, query }) : t("legal.licenses.count", { count: state.text?.length ? state.text.length.toLocaleString() : 0 })}。
          </p>
        </>
      )}
    </PageShell>
  );
}

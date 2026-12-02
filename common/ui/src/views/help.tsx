import { useEffect, useState } from "react";
import { Check, Copy, LifeBuoy, MonitorPlay, RefreshCw, ShieldCheck, Sparkles } from "lucide-react";
import { api } from "../api";
import { PageShell } from "../components/page-shell";
import { CopyDiagnostics } from "../components/copy-diagnostics";
import { OnboardingSteps, resetOnboarding } from "../components/onboarding";
import { logPathOf, usePlatformInfo } from "../diagnostics";
import { usePrettyPath } from "../path-display";
import { LEGAL_DOCS, LEGAL_DOC_ORDER } from "../legal";
import { productName, PRODUCT_PITCH, SUPPORT_EMAIL, FEEDBACK_MAILTO, APP_PATHS } from "../product-meta";
import { useT } from "../i18n/locale";
import { openExternal } from "../external";
import type { ActiveRuntime } from "../types";
import "../product-pages.css";

/**
 * 「帮助」= 一个页面装完用户**卡住时真正需要的**四样东西：
 * 上手两步、常见问题、一段能贴给我们的诊断信息、全部法务链接。
 *
 * 为什么不做成文档站：文档站要联网，而用户卡住的时候往往是"这东西到底怎么开始"——
 * 那一分钟里最该出现的是**本地的**三句话，不是一篇要滚动的长文。更细的说明在官网上（外链）。
 *
 * 「关于」**不在这页里**：帮助是「我卡住了」的出口，关于是「这程序是谁」的身份证。两者
 * 以前互相摆对方的按钮，用户在两页之间绕圈；现在帮助只在页脚留一条向上的小字。
 *
 * 版式（2026-11-15 重做）：用户的原话是「帮助和诊断字体样式太丑」。病根有三个，跟配色无关：
 *   ① 区块标题是内联 `fontSize:14` 的裸 h3，和正文只差一档字号，读起来像一句加粗的段落；
 *   ② 说明文字用的是 `.crash-note`（12px 灰 + 行高 1.7），在诊断那一块连续出现四行，像脚注；
 *   ③ 全页只有一条竖排流、没有分块，FAQ 十条折起来之后是一条灰线接一条灰线。
 * 改法：统一成「一枚图标 + 区块标题 + 一句话」的块头（与设置页同一套度量），说明文字换成
 * 正文档 `--fs-md`，诊断那块从一段灰字变成一个真的面板（复制键在面板右上角），FAQ 每条
 * 前面加一个小标记位而不是一条边线。
 */
export function HelpPage() {
  const t = useT();
  const info = usePlatformInfo();
  const pretty = usePrettyPath();
  const [active, setActive] = useState<ActiveRuntime | null>(null);
  useEffect(() => {
    let alive = true;
    void api.runtime.active().then((next) => { if (alive) setActive(next); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  return (
    <PageShell title={t("help.title")} subtitle={PRODUCT_PITCH}>
      <section className="help-block">
        <header className="help-head">
          <span className="help-icon" aria-hidden="true"><Sparkles size={17} /></span>
          <div className="help-head-text">
            <h3>{t("help.onboarding.title")}</h3>
          </div>
          {/* 重置本地标记 + 直接跳回首页：只重置标记的话页面上只多一行字，用户还得自己找回去看。 */}
          <button className="secondary help-head-action" type="button" onClick={() => { resetOnboarding(); window.location.hash = APP_PATHS.home; }}>
            <RefreshCw size={13} /> {t("help.onboarding.replay")}
          </button>
        </header>
        <OnboardingSteps />
      </section>

      <section className="help-block">
        <header className="help-head">
          <span className="help-icon" aria-hidden="true"><LifeBuoy size={17} /></span>
          <div className="help-head-text">
            <h3>{t("help.faq.title")}</h3>
          </div>
        </header>
        {/* `<details>` 的展开箭头保留（原生、键盘可达），只是把每条之间的分隔换成卡片间距：
            十条折起来的灰线叠在一起，看着像同一个表格的十行，而不是十个可以单独打开的问题。 */}
        <div className="help-faq">
          <details>
            <summary>{t("help.faq.cost.q")}</summary>
            <p>{t("help.faq.cost.a")}</p>
          </details>
          <details>
            <summary>{t("help.faq.data.q")}</summary>
            <p>{t("help.faq.data.a")}</p>
          </details>
          <details>
            <summary>{t("help.faq.storage.q")}</summary>
            <p>{t("help.faq.storage.a.pre")}<a href={APP_PATHS.about}>{t("help.faq.storage.a.link")}</a>{t("help.faq.storage.a.post")}</p>
          </details>
          <details>
            <summary>{t("help.faq.nokey.q")}</summary>
            <p>{t("help.faq.nokey.a")}</p>
          </details>
          <details>
            <summary>{t("help.faq.git.q")}</summary>
            <p>{t("help.faq.git.a")}</p>
          </details>
          <details>
            <summary>{t("help.faq.selfedit.q")}</summary>
            <p>{t("help.faq.selfedit.a.lead")}<code>agent.md</code> / <code>skills</code> / <code>knowledge</code> / <code>workflows</code>{t("help.faq.selfedit.a.tail")}</p>
          </details>
          <details>
            <summary>{t("help.faq.move.q")}</summary>
            <p>{t("help.faq.move.a")}</p>
          </details>
          <details>
            <summary>{t("help.faq.upgrade.q")}</summary>
            <p>{t("help.faq.upgrade.a")}</p>
          </details>
          <details>
            <summary>{t("help.faq.os.q")}</summary>
            <p>{t("help.faq.os.a")}</p>
          </details>
          <details>
            <summary>{t("help.faq.feedback.q")}</summary>
            <p>{t("help.faq.feedback.a", { email: SUPPORT_EMAIL })}<button className="link" type="button" onClick={() => openExternal(FEEDBACK_MAILTO)}>{t("help.faq.feedback.mail")}</button></p>
          </details>
        </div>
      </section>

      <section className="help-block">
        {/* 「诊断」原来是设置里的一个一级导航项：那一页只有几行只读信息，用户排障时反而不知道去哪找。
            它并入这里——出问题时人会先来帮助页，复制一段贴给我们是最省事的一步。
            反馈面板不在这里：入口是 tab 栏右端（任何页面都能随手写），重复一份只会让用户不知道该填哪个。 */}
        <header className="help-head">
          <span className="help-icon" aria-hidden="true"><ShieldCheck size={17} /></span>
          <div className="help-head-text">
            <h3>{t("help.troubleshoot.title")}</h3>
            <p>
              {t("help.troubleshoot.note.pre")}<b>{t("help.troubleshoot.note.strong")}</b>{t("help.troubleshoot.note.post")}
            </p>
          </div>
        </header>
        {/* 诊断面板：左边是「这段里有什么」，右边是唯一的动作（复制）。以前是一段灰字 + 一枚
            孤零零的按钮浮在下面，看不出按钮和那段文字是一件事。 */}
        <div className="help-diag">
          <div className="help-diag-body">
            <p className="help-diag-line">
              <Check size={14} aria-hidden="true" />
              {t("help.troubleshoot.note.strong")}
            </p>
            {logPathOf(info) && (
              <p className="help-diag-line">
                <Copy size={14} aria-hidden="true" />
                {t("help.log")}<code title={logPathOf(info) ?? undefined}>{pretty(logPathOf(info))}</code>
              </p>
            )}
          </div>
          <div className="help-diag-action"><CopyDiagnostics info={info} active={active} /></div>
        </div>
      </section>

      {/* 帮助页的主线是「我卡住了」，法务只是顺带：压成一行紧凑链接，不再占一屏卡片。
          名称与版本号都取自随包文本（`legal/`），不在这里另写一份。 */}
      <section className="help-block">
        <header className="help-head">
          <span className="help-icon" aria-hidden="true"><MonitorPlay size={17} /></span>
          <div className="help-head-text">
            <h3>{t("help.legal.title")}</h3>
            <p>{t("help.legal.note", { product: productName(), email: SUPPORT_EMAIL })}</p>
          </div>
        </header>
        <nav className="legal-inline" aria-label={t("help.legal.navLabel")}>
          {LEGAL_DOC_ORDER.map((id) => (
            <a key={id} href={`#/legal/${id}`} title={t("help.legal.docTitle", { title: LEGAL_DOCS[id].title, version: LEGAL_DOCS[id].version })}>
              {LEGAL_DOCS[id].title}
            </a>
          ))}
          <a href={APP_PATHS.licenses} title={t("help.legal.noticeTitle")}>{t("help.legal.notice")}</a>
        </nav>
      </section>

      {/* 页脚是**唯一**一条去「关于」的路：帮助是「我卡住了」的出口，关于是「这程序是谁」的身份证。
          关于页不再指回帮助（它是叶子页，用户从哪进来就返回哪）。 */}
      <footer className="product-footer">
        <a href={APP_PATHS.about}>{t("settings.platform.about")}{info?.version ? ` · v${info.version}` : ""}</a>
      </footer>
    </PageShell>
  );
}

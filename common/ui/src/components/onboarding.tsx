import { useState } from "react";
import { X } from "lucide-react";
import { productPitch } from "../product-meta";
import { useLocale, useT } from "../i18n/locale";
import "../product-pages.css";

/**
 * 首启的两步上手卡片。
 *
 * 为什么需要：新装机器上只有一个 `meta-agent`，首页原本的空态是一句「没有匹配的智能体」——
 * 用户看到的是"这里什么都没有"，而不是"这东西怎么开始用"。两步按**依赖顺序**排：
 * 没有模型 key 什么都跑不起来（①），有了 key 才有得聊（②）。
 *
 * 每块只有**一行**字：首启这一刻用户只想问"先点哪"。原来的写法是标题 + 两行正文，第三块还带
 * 数据目录路径与「打开 / 复制」两个按钮——那是备份与排障时要的东西，属于设置页（2026-11-11 简化）。
 *
 * 可关闭、记本地、**随时能从帮助页重看**（`resetOnboarding()`）——引导不该是一次性的谜题。
 */

const ONBOARD_KEY = "onboarding.done.v1";

export function onboardingDone(): boolean {
  try { return localStorage.getItem(ONBOARD_KEY) === "1"; } catch { return false; }
}

export function setOnboardingDone(done: boolean): void {
  try {
    if (done) localStorage.setItem(ONBOARD_KEY, "1");
    else localStorage.removeItem(ONBOARD_KEY);
  } catch { /* 存不下只是下次还会出现，不是故障 */ }
}

/** 帮助页的「重新显示上手引导」用它。 */
export function resetOnboarding(): void {
  setOnboardingDone(false);
}

export function OnboardingSteps() {
  const t = useT();
  return (
    <ol className="onboard-steps">
      <li>
        <span>{t("onboarding.step1.pre")}<a href="#/settings">{t("onboarding.step1.link")}</a>{t("onboarding.step1.post")}</span>
      </li>
      <li>
        <span>{t("onboarding.step2.pre")}<a href="#/a/meta-agent/chat">{t("onboarding.step2.link")}</a>{t("onboarding.step2.post")}</span>
      </li>
    </ol>
  );
}

/** 首页顶部那张 2 步卡片。关掉即记录（`onboarding.done.v1`），帮助页可重开。 */
export function OnboardingCard() {
  const { t, locale } = useLocale();
  const [done, setDone] = useState(onboardingDone);
  if (done) return null;
  return (
    <section className="onboard-card">
      <div className="onboard-head">
        <strong>{t("onboarding.title")}</strong>
        <button className="secondary" type="button" onClick={() => { setOnboardingDone(true); setDone(true); }} aria-label={t("onboarding.dismiss")}>
          <X size={13} /> {t("onboarding.hide")}
        </button>
      </div>
      <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12 }}>{productPitch(locale)}</p>
      <OnboardingSteps />
    </section>
  );
}

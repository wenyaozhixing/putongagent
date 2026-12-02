import { useEffect, useMemo, useState } from "react";
import { Check } from "lucide-react";
import { api } from "../api";
import { desktop, requestLauncherQuit } from "../desktop";
import { ACCEPTANCE_DOCS, LEGAL_DOCS, defaultLegalLang, legalText, type LegalDocId, type LegalLang } from "../legal";
import { cacheAcceptance, outdatedDocs, readAcceptance, writeAcceptance, type AcceptanceStore } from "../legal/acceptance";
import { COMPANY_FULL, COPYRIGHT_YEAR, SUPPORT_EMAIL, productName, productPitch } from "../product-meta";
import { useLocale } from "../i18n/locale";
import { Markdown } from "./Markdown";
import "../product-pages.css";

/**
 * 首启的「欢迎 + 条款」。
 *
 * 为什么是**不可跳过**的一屏：全球分发里"用户从未接受条款"是硬伤——网站上的条款页只能算
 * browse-wrap，站不住；真正立得住的是安装后让用户点一次「我同意」，并且**记住是哪一版**。
 *
 * 四个刻意选择：
 * 1. 文本随包（`legal/*.md` 已经打进 bundle），不联网拉——首启时网络可能正好不通，而
 *    "没网所以看不到条款"在合规上等于没有条款。
 * 2. 不设"曾经同意过就再也不问"的永久布尔值：按**文档版本**判断，改文本才再问一次
 *    （见 `legal/acceptance.ts`）。条款改版后重弹时，只列**改过的那几份**。
 * 3. 只有两条路：「我同意并继续」和「不同意，退出」。没有"稍后"，也不做"我已阅读"勾选框——
 *    多一个勾不增加法律效力，只多一道会被随手划过的仪式。不同意的正解是退出并卸载，所以那个
 *    次要按钮必须真的能退出（桌面壳里点 ✗ 只会藏进托盘，见 {@link declineAndExit}）。
 * 4. 中文 / English 切换默认跟系统语言：英文用户点了同意却读不到能读的文本，等于没有条款。
 *    同意基线仍按**语言无关的版本号**记（`terms@2026-10-21` 中英同版本）。
 *
 * 记录存在**服务端数据目录**（`<dataRoot>/legal-acceptance.json`），`localStorage` 只是缓存——
 * 见 `legal/acceptance.ts` 的说明（origin 带端口，换端口就丢记录）。
 */

/** localStorage 在某些上下文（隐私模式、被策略禁用）里会抛；抛了就当"没缓存"——宁可再问一次。 */
function defaultStore(): AcceptanceStore | null {
  try {
    const store = window.localStorage;
    const probe = "__proto_agent_probe__";
    store.setItem(probe, "1");
    store.getItem(probe);
    return store;
  } catch { return null; }
}

/** App 里挂一次：`pending` 非空就渲染 {@link LegalGate}。 */
export function useLegalAcceptance(): { pending: LegalDocId[]; accept: () => void } {
  // 先用本机缓存垫一下（首帧不该因为"等服务端"而闪一下空白或闪一下门）。
  const [pending, setPending] = useState<LegalDocId[]>(() => outdatedDocs(readAcceptance(defaultStore())));

  useEffect(() => {
    let alive = true;
    // 服务端记录是**真相**：答上来了就以它为准覆盖缓存。
    // 答不上来（后端还没起 / 离线）就先用缓存兜住——不能因为一次网络抖动把已同意的人锁在门外。
    void api.legalAcceptance()
      .then(({ acceptance }) => {
        if (!alive) return;
        cacheAcceptance(defaultStore(), acceptance);
        setPending(outdatedDocs(acceptance));
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  const accept = (): void => {
    const store = defaultStore();
    const record = writeAcceptance(store);
    setPending([]);
    // 服务端写失败也不拦人（本机已经点过同意），只是下次启动会再问一次——宁可再问，不假装记住了。
    void api.saveLegalAcceptance(record).catch(() => undefined);
  };
  return { pending, accept };
}

/**
 * 「不同意，退出」到底能做什么——按运行环境分三种，**不能糊成一个按钮**：
 *
 * - 桌面壳（Electron）：走 preload 已有的 `quit` 桥（`ipcMain.handle("quit")` → `app.quit()`），
 *   真退出进程。这一步必须绕开"关窗"：壳里 `hideOnClose=true`（托盘可用时），点 ✗ 只是把窗口
 *   藏进托盘，再点开还是这张门——用户按界面上写的话去做（退出并卸载），却退不出去。
 * - 精简包（Windows 上系统 Edge + 后端，没有 preload 桥）：点 ✗ 同样只是收进托盘（退出走托盘菜单），
 *   所以这里走同源 `POST /api/desktop/quit`——后端写 `<数据目录>/quit.requested`，启动器读到就
 *   关窗、停后端、退托盘（与托盘菜单那个「退出」同一条路）。
 * - 浏览器（`http://127.0.0.1:8091`）：网页没有"退出本程序"这回事，`window.close()` 对非脚本
 *   打开的标签页也无效。所以这里**不放按钮**，改成一句说明，别给一个点不动的假按钮。
 *
 * 返回是否真的执行了退出（测试靠它区分哪种环境）。
 */
export function declineAndExit(): boolean {
  const bridge = desktop();
  if (!bridge) return false;
  void bridge.quit();
  return true;
}

/** 精简包里那条退出路：POST 成功 = 纸条已递到，启动器最迟 3 秒后收尾（轮询间隔见 launcher.js）。 */
export async function declineAndExitLauncher(): Promise<boolean> {
  try {
    await requestLauncherQuit();
    return true;
  } catch { return false; }
}

export function LegalGate({ pending, onAccept, launcher = false }: { pending: LegalDocId[]; onAccept: () => void; /** 精简版启动器在跑（`/api/platform` 的 `launcher`）：退出那条路走 HTTP 而不是 preload 桥。 */ launcher?: boolean }) {
  const { t, locale } = useLocale();
  const [lang, setLang] = useState<LegalLang>(defaultLegalLang);
  const [preview, setPreview] = useState<LegalDocId>(pending[0] ?? "terms");
  /** 退出请求没送到（后端起不来 / 启动器不在）：按钮换成一句实话，而不是留一个按不动的按钮。 */
  const [quitFailed, setQuitFailed] = useState(false);
  // 只把"还缺的那几份"摆上来：版本升级时重弹，不该让用户连带重看没改的那几篇。
  const docs = useMemo(() => (pending.length ? pending : ACCEPTANCE_DOCS), [pending]);
  const doc = legalText(preview, lang);
  // 桥在不在 = 桌面壳还是浏览器（`common/ui/src/desktop.ts`）。渲染期读一次就够：壳里永远是壳。
  const inShell = desktop() !== null;
  // 三份都没同意过 = 首启；只有一部分过期 = 条款改版后重弹（文案不同，别让老用户以为被重置了）。
  const firstRun = pending.length >= ACCEPTANCE_DOCS.length;
  return (
    <div className="legal-gate" role="dialog" aria-modal="true" aria-labelledby="legal-gate-title">
      <div className="legal-gate-card">
        <div className="legal-lang" role="group" aria-label={t("legalGate.langLabel")}>
          <button type="button" className={lang === "zh" ? "active" : ""} aria-pressed={lang === "zh"} onClick={() => setLang("zh")}>{t("language.zh")}</button>
          <button type="button" className={lang === "en" ? "active" : ""} aria-pressed={lang === "en"} onClick={() => setLang("en")}>{t("language.en")}</button>
        </div>
        <h1 id="legal-gate-title">{firstRun ? t("legalGate.welcome", { product: productName(locale) }) : t("legalGate.updated")}</h1>
        <p>{productPitch(locale)}</p>
        <p>
          {firstRun
            ? t("legalGate.firstRunBody")
            : t("legalGate.updatedBody")}
        </p>
        <div className="legal-gate-links">
          {docs.map((id) => (
            <button key={id} type="button" className={preview === id ? "active" : ""} onClick={() => setPreview(id)}>
              {legalText(id, lang).title}
              <span className="legal-gate-version">v{LEGAL_DOCS[id].version}</span>
            </button>
          ))}
        </div>
        <div className="legal-gate-doc">
          <div className="legal-doc-meta">{t("legalGate.docVersion", { version: doc.version })}</div>
          <div className="legal-body"><Markdown text={doc.body} /></div>
        </div>
        <ul className="legal-gate-points">
          <li>{t("legalGate.point1")}</li>
          <li>{t("legalGate.point2")}</li>
          <li>{t("legalGate.point3")}</li>
        </ul>
        <div className="legal-gate-actions">
          <span className="legal-gate-note">{t("legalGate.declineNote", { email: SUPPORT_EMAIL })}</span>
          <div className="legal-gate-buttons">
            {inShell ? (
              <button className="secondary" type="button" onClick={() => declineAndExit()}>{t("legalGate.decline")}</button>
            ) : launcher && !quitFailed ? (
              <button className="secondary" type="button" onClick={() => { void declineAndExitLauncher().then((ok) => { if (!ok) setQuitFailed(true); }); }}>{t("legalGate.decline")}</button>
            ) : launcher ? (
              // 精简包里 ✗ 只是收进托盘：让用户照着他真能做的事去做。
              <span className="legal-gate-note">{t("legalGate.quitFailed")}</span>
            ) : (
              <span className="legal-gate-note">{t("legalGate.closeTab")}</span>
            )}
            <button className="primary" type="button" onClick={onAccept}><Check size={15} /> {t("legalGate.accept")}</button>
          </div>
        </div>
        <p className="legal-gate-note">{COMPANY_FULL} · © {COPYRIGHT_YEAR}</p>
      </div>
    </div>
  );
}

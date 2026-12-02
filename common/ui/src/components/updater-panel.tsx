import { useEffect, useState } from "react";
import type { UpdaterState } from "../desktop";
import { useUpdater } from "../use-updater";
import { currentLocale, localeTag, translate, type Locale } from "../i18n";
import { useLocale } from "../i18n/locale";
import { PRODUCT_NAME_TEXTUAL } from "../product-meta";

/**
 * 应用自身的在线升级（安装态桌面版：Windows 精简包 / macOS 精简包）。
 *
 * 它只做一件事：把升级状态如实摆出来，并给几个动作——检查、下载、跳过此版、安装。
 * **不强制更新**：这台机器上常跑着 Agent 与定时任务，什么时候重启该由用户决定，所以这里
 * 出现的永远是可选项，而不是一个挡在路上的弹窗。
 *
 * **下载是用户点出来的**：检查只报结果（弹窗里说「发现 0.1.57，要不要下载」），
 * 下载完再问一次「现在装吗」。自动检查同样只报告——不在用户不知情时吃掉几十 MB 流量。
 *
 * 状态本身不在这里取：它由 App 顶层取一份（见 `use-updater.ts`），因为顶部提示条也要用
 * （「有新版本」摆在那儿，带 ✗）。这里只读 context。
 */
export function UpdaterPanel() {
  const { t, locale } = useLocale();
  const { bridge, state } = useUpdater();
  const [busy, setBusy] = useState(false);
  // 点了「安装」后安装向导已打开：只是本地提示（装没装成不看这个，看安装目录里的版本号）。
  const [handedOff, setHandedOff] = useState(false);
  // 手点的「检查更新」结果，用弹窗说清楚——在设置页里点一下却什么都没弹，用户只能靠猜。
  const [dialog, setDialog] = useState<Dialog | null>(null);
  // 手点了检查、结果还没回来。两种桥的节奏不一样（见 `checkForResult`），统一在这里等。
  const [awaiting, setAwaiting] = useState(false);

  useEffect(() => {
    if (!awaiting || !state) return;
    if (state.status === "checking" || state.status === "downloading" || state.status === "idle") return;
    setAwaiting(false);
    const next = dialogFor(state, locale);
    if (next) setDialog(next);
  }, [awaiting, state, locale]);

  if (!bridge) return null;
  if (!state) return <div className="settings-card"><div className="setting-hint">{t("updater.loading")}</div></div>;

  const run = async (action: () => Promise<unknown>) => {
    try { setBusy(true); await action(); } catch { /* 失败原因由壳写进状态与日志 */ }
    finally { setBusy(false); }
  };

  const checkForResult = async () => {
    setBusy(true);
    try {
      const next = await bridge.check();
      // 精简版的 HTTP 桥直接返回最终状态，就地弹窗；Electron 的 IPC 桥立刻回一句「正在检查」，
      // 真正结果靠上面的 effect 等推送——两条路都要落到同一个弹窗上。
      if (next.status === "checking" || next.status === "idle") { setAwaiting(true); return; }
      const nextDialog = dialogFor(next, locale);
      if (nextDialog) setDialog(nextDialog);
    } catch (error) {
      setDialog({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    } finally { setBusy(false); }
  };

  const download = async () => {
    if (!bridge.download) return;
    setBusy(true);
    try {
      const next = await bridge.download();
      setDialog({ kind: "ready", version: next.availableVersion ?? t("updater.newVersion") });
    } catch (error) {
      setDialog({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    } finally { setBusy(false); }
  };

  const install = async () => {
    if (!bridge.install) return;
    setDialog(null);
    setBusy(true);
    try {
      // 先等后端真的把安装器拉起来，再说「已交给安装向导」。
      // 反过来写（先宣布再请求）会让用户在什么都没发生的时候看到一句"安装向导已打开"。
      await bridge.install();
      setHandedOff(true);
    } catch (error) {
      setHandedOff(false);
      setDialog({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    } finally { setBusy(false); }
  };

  const skippedHere = Boolean(state.availableVersion && state.skippedVersion === state.availableVersion);
  const downloading = busy && state.status === "downloading";
  return (
    <div className="settings-card">
      <div className="setting-row"><span>{t("updater.currentVersion")}</span><strong>{state.currentVersion}</strong></div>
      <div className="setting-row">
        <span>{t("updater.status")}</span>
        <strong className={state.status === "error" || !state.supported ? "status-warn" : "status-ok"}>{describe(state, locale)}</strong>
      </div>
      <div className="setting-row">
        <span>{t("updater.lastCheck")}</span>
        <strong>{state.lastCheckAt ? new Date(state.lastCheckAt).toLocaleString(localeTag(locale)) : t("updater.neverChecked")}</strong>
      </div>
      {state.supported && (
        <div className="settings-actions">
          <button className="secondary" disabled={busy || state.status === "checking"} onClick={() => void checkForResult()}>
            {state.status === "checking" ? t("updater.checking") : t("updater.check")}
          </button>
          {state.status === "available" && bridge.download && (
            <button className="primary" disabled={busy} onClick={() => void download()}>
              {downloading ? (typeof state.percent === "number" ? t("updater.downloadingPct", { pct: state.percent }) : t("updater.downloading")) : t("updater.download", { version: state.availableVersion ?? t("updater.newVersion") })}
            </button>
          )}
          {state.status === "ready" && <button className="primary" disabled={busy} onClick={() => void install()}>{state.installMode === "restart" ? t("updater.restartInstall", { version: state.availableVersion ?? t("updater.newVersion") }) : t("updater.install", { version: state.availableVersion ?? t("updater.newVersion") })}</button>}
          {state.availableVersion && !skippedHere && state.status !== "ready" && (
            <button className="secondary" disabled={busy} onClick={() => void run(() => bridge.skip(state.availableVersion ?? null))}>{t("updater.skipVersion")}</button>
          )}
          {skippedHere && <button className="secondary" disabled={busy} onClick={() => void run(() => bridge.skip(null))}>{t("updater.unskip", { version: state.availableVersion ?? "" })}</button>}
          {/* 装失败的出口只有用户自己点：不自动重试（自动重试会把"装不上"变成"每隔一会儿装一次"）。 */}
          {state.status === "failed" && <button className="primary" disabled={busy} onClick={() => void checkForResult()}>{t("updater.retry")}</button>}
          {state.status === "failed" && <button className="secondary" disabled={busy} onClick={() => void run(async () => { await bridge.skip(state.failedVersion ?? null); })}>{t("updater.skipThis")}</button>}
          <button className="secondary" onClick={() => void bridge.openLog()}>{t("updater.openLog")}</button>
        </div>
      )}
      {state.releaseNotes && state.status !== "idle" && state.status !== "latest" && state.status !== "checking" && (
        <details className="setting-hint">
          <summary>{t("updater.notesSummary", { version: state.availableVersion ?? t("updater.newVersion") })}</summary>
          <div style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>{state.releaseNotes}</div>
        </details>
      )}
      {!state.supported && <div className="setting-hint">{state.reason ?? t("updater.unsupported")}</div>}
      {/* 「这一步要你做什么」：只有降级为手动时才有内容（安装位置不可写 / 包不是 zip）。 */}
      {state.supported && state.installMode === "manual" && state.installHint && <div className="setting-hint">{state.installHint}</div>}
      {state.supported && handedOff && <div className="setting-hint">{handedOffText(state, locale)}</div>}
      {dialog && (
        <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) setDialog(null); }}>
          <div className="modal" role="dialog" aria-modal="true" aria-label={t("updater.aria")}>
            <div className="modal-title">
              <strong>{dialogTitle(dialog, locale)}</strong>
              <span>{dialogText(dialog, locale)}</span>
            </div>
            {dialog.kind === "available" && dialog.notes && (
              <div className="modal-content" style={{ whiteSpace: "pre-wrap" }}>{dialog.notes}</div>
            )}
            <div className="modal-actions">
              {dialog.kind === "available" && (
                <>
                  <button className="secondary" onClick={() => setDialog(null)}>{t("updater.cancel")}</button>
                  <button className="primary" disabled={busy || !bridge.download} onClick={() => void download()}>
                    {busy ? (typeof state.percent === "number" ? t("updater.downloadingPct", { pct: state.percent }) : t("updater.downloading")) : t("updater.download", { version: dialog.version })}
                  </button>
                </>
              )}
              {dialog.kind === "ready" && (
                <>
                  <button className="secondary" onClick={() => setDialog(null)}>{t("updater.later")}</button>
                  <button className="primary" disabled={busy} onClick={() => void install()}>{t("updater.installNow")}</button>
                </>
              )}
              {dialog.kind !== "available" && dialog.kind !== "ready" && (
                <button className="primary" onClick={() => setDialog(null)}>{t("updater.ok")}</button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 检查/下载的结果，用一句话说清，再让用户点。 */
export type Dialog =
  | { kind: "latest"; version: string }
  | { kind: "available"; version: string; notes?: string }
  | { kind: "skipped"; version: string }
  | { kind: "ready"; version: string }
  | { kind: "error"; message: string };

/**
 * 一次检查/下载之后该弹什么（`null` = 不打扰，比如还在下载中）。
 *
 * `locale` 只影响**兜底文案**（源上没写版本号时那句「新版本」）：版本号与更新说明是数据，原样带过。
 */
export function dialogFor(state: UpdaterState, locale: Locale = currentLocale()): Dialog | null {
  switch (state.status) {
    case "latest": return { kind: "latest", version: state.currentVersion };
    case "available": return { kind: "available", version: state.availableVersion ?? translate(locale, "updater.newVersion"), ...(state.releaseNotes ? { notes: state.releaseNotes } : {}) };
    case "ready": return { kind: "ready", version: state.availableVersion ?? translate(locale, "updater.newVersion") };
    case "skipped": return { kind: "skipped", version: state.availableVersion ?? translate(locale, "updater.thisVersion") };
    case "error": return { kind: "error", message: state.error ?? translate(locale, "updater.reasonInLog") };
    case "failed": return { kind: "error", message: state.failedReason ?? translate(locale, "updater.reasonInLog") };
    default: return null;
  }
}

function dialogTitle(dialog: Dialog, locale: Locale): string {
  switch (dialog.kind) {
    case "latest": return translate(locale, "updater.title.latest");
    case "available": return translate(locale, "updater.title.available", { version: dialog.version });
    case "skipped": return translate(locale, "updater.title.skipped", { version: dialog.version });
    case "ready": return translate(locale, "updater.title.ready", { version: dialog.version });
    case "error": return translate(locale, "updater.title.error");
  }
}

function dialogText(dialog: Dialog, locale: Locale): string {
  switch (dialog.kind) {
    case "latest": return translate(locale, "updater.text.latest", { version: dialog.version });
    case "available": return translate(locale, "updater.text.available");
    case "skipped": return translate(locale, "updater.text.skipped");
    case "ready": return translate(locale, "updater.text.ready");
    case "error": return dialog.message;
  }
}

/** 点了「安装」之后该说什么：Windows 是「向导已打开」，macOS 是「应用即将重启」，降级是「请你手动拖」。 */
function handedOffText(state: UpdaterState, locale: Locale): string {
  if (state.installMode === "manual") return state.installHint ?? translate(locale, "updater.handoff.manual");
  const version = state.availableVersion ?? translate(locale, "updater.newVersion");
  if (state.installMode === "restart") return translate(locale, "updater.handoff.restart", { version });
  return translate(locale, "updater.handoff.wizard", { product: PRODUCT_NAME_TEXTUAL });
}

/** 把状态翻成一句人话。宁可直接说"暂时没法升级"，也不要显示"检查中"骗人。 */
function describe(state: UpdaterState, locale: Locale): string {
  const version = state.availableVersion ?? translate(locale, "updater.newVersion");
  switch (state.status) {
    case "checking": return translate(locale, "updater.checking");
    case "latest": return translate(locale, "updater.describe.latest");
    case "available": return translate(locale, "updater.describe.available", { version: state.availableVersion ?? "" });
    case "downloading": return translate(locale, "updater.describe.downloading", {
      version,
      pct: typeof state.percent === "number" ? translate(locale, "updater.pct", { pct: state.percent }) : "",
    });
    case "ready": return translate(locale, "updater.describe.ready", { version: state.availableVersion ?? "" });
    case "installing": return state.installMode === "manual"
      ? translate(locale, "updater.describe.installingManual")
      : state.installMode === "restart"
        ? translate(locale, "updater.describe.installingRestart", { version })
        : translate(locale, "updater.describe.installing", { version });
    case "failed": return translate(locale, "updater.describe.failed", { reason: state.failedReason ?? translate(locale, "updater.reasonInLog") });
    case "skipped": return translate(locale, "updater.describe.skipped", { version });
    case "error": return translate(locale, "updater.describe.error", { reason: state.error ?? translate(locale, "updater.reasonInLog") });
    default: return translate(locale, "updater.neverChecked");
  }
}

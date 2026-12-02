import { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, FolderOpen } from "lucide-react";
import { api } from "../api";
import { PageShell } from "../components/page-shell";
import { usePlatformInfo } from "../diagnostics";
import { usePrettyPath } from "../path-display";
import { openExternal } from "../external";
import { acceptanceSummary, readAcceptance } from "../legal/acceptance";
import type { LegalAcceptance } from "../legal/acceptance";
import {
  COMPANY_NAME,
  COPYRIGHT_YEAR,
  SUPPORT_EMAIL,
  aboutEntries,
  productName,
  productPitch,
} from "../product-meta";
import { useLocale, useT } from "../i18n/locale";
import type { ProductEntry } from "../product-meta";
import "../product-pages.css";

/**
 * 「关于」：一处说清**这是什么、哪一版、谁做的、去哪找人、我的数据在哪**。
 *
 * 以前"关于"= 设置页里 4 行（版本 / 端口 / 目录）+ 桌面菜单一个弹框。用户从这里既拿不到
 * 支持邮箱，也找不到条款。这一页按「身份 → 入口 → 数据在本机」排，入口清单在
 * `product-meta.ts`（前 4 个了解产品 / 求助，后 4 个是法务基线）。
 *
 * 「数据在本机」那一段是**隐私一屏**：七问七答，用用户会问的原话做标签。它不是政策复述——
 * 政策是法务文本，这里回答的是"我现在该怎么办"（怎么备份、怎么删净、断网能不能用）。
 */

/** 缓存先垫一帧，服务端答上来再覆盖（服务端记录才是真相，见 `legal/acceptance.ts`）。 */
function readCached(): LegalAcceptance | null {
  try { return readAcceptance(localStorage); } catch { return null; }
}

export function AboutPage() {
  const { t, locale } = useLocale();
  const info = usePlatformInfo();
  const pretty = usePrettyPath();
  const [opening, setOpening] = useState(false);
  const [copied, setCopied] = useState(false);
  const [accepted, setAccepted] = useState<LegalAcceptance | null>(readCached);
  // 构建号取 UI 构建指纹（index.html 的摘要，见 `server/main.ts`）：版本号是人写的，构建号是**这一包**。
  const build = info?.buildId ? info.buildId.slice(0, 12) : null;

  useEffect(() => {
    let alive = true;
    void api.legalAcceptance()
      .then(({ acceptance }) => { if (alive) setAccepted(acceptance); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  const copyEmail = (): void => {
    void navigator.clipboard.writeText(SUPPORT_EMAIL)
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })
      .catch(() => undefined);
  };
  const openDataDir = async (): Promise<void> => {
    try { setOpening(true); await api.openDataDir(); }
    catch { /* 打不开就复制路径（见下面的路径行） */ }
    finally { setOpening(false); }
  };

  return (
    <PageShell title={t("about.title")} subtitle={`${productName(locale)} · ${info?.version ? `v${info.version}` : t("about.reading")}`}>
      <section className="settings-card" style={{ marginBottom: 18 }}>
        <div className="setting-row"><span>{t("about.field.product")}</span><strong>{productName(locale)}</strong></div>
        <div className="setting-row"><span>{t("about.field.version")}</span><strong>{info?.version ? `v${info.version}` : "—"}</strong></div>
        <div className="setting-row"><span>{t("about.field.build")}</span><strong title={info?.buildId ?? undefined}>{build ?? "—"}</strong></div>
        <div className="setting-row"><span>{t("about.field.company")}</span><strong>{COMPANY_NAME}</strong></div>
        <div className="setting-row"><span>{t("about.field.copyright")}</span><strong>© {COPYRIGHT_YEAR} {COMPANY_NAME}</strong></div>
        <div className="setting-row">
          <span>{t("about.field.email")}</span>
          <strong>
            <button className="secondary" type="button" onClick={copyEmail} title={t("about.copyEmail")}>
              {copied ? t("about.copied") : SUPPORT_EMAIL} <Copy size={12} />
            </button>
          </strong>
        </div>
        <div className="setting-row"><span>{t("about.field.pitch")}</span><strong>{productPitch(locale)}</strong></div>
        <div className="setting-row"><span>{t("about.field.acceptance")}</span><strong>{acceptanceSummary(accepted)}</strong></div>
      </section>

      <h3 style={{ margin: "0 0 10px", fontSize: 14 }}>{t("about.section.entries")}</h3>
      <div className="entry-grid" style={{ marginBottom: 20 }}>
        {aboutEntries(locale).map((entry) => <EntryCard key={entry.id} entry={entry} />)}
      </div>

      <h3 style={{ margin: "0 0 10px", fontSize: 14 }}>{t("about.section.local")}</h3>
      <section className="settings-card">
        <div className="setting-row">
          <span>{t("about.field.dataDir")}</span>
          <strong>
            {/* 主目录写成 `~`：这一页最容易被截图发出去，`/home/<用户名>` 不该跟着走；悬停与复制仍是完整路径。 */}
            <code title={info?.dataRoot ?? undefined} style={{ fontSize: 11, wordBreak: "break-all" }}>{info?.dataRoot ? pretty(info.dataRoot) : "—"}</code>
            <button className="secondary" type="button" style={{ marginLeft: 8 }} disabled={!info?.dataRoot || opening} onClick={() => void openDataDir()}>
              <FolderOpen size={13} /> {t("about.open")}
            </button>
            <CopyPathButton value={info?.dataRoot ?? null} />
          </strong>
        </div>
        <div className="setting-row"><span>{t("about.field.upload")}</span><strong>{t("about.field.uploadValue")}</strong></div>
        <div className="setting-row"><span>{t("about.field.telemetry")}</span><strong>{t("about.field.telemetryValue")}</strong></div>
        <div className="setting-row">
          <span>{t("about.field.egress")}</span>
          <strong>{t("about.field.egressValue")}</strong>
        </div>
        <div className="setting-row"><span>{t("about.field.backup")}</span><strong>{t("about.field.backupValue")}</strong></div>
        <div className="setting-row"><span>{t("about.field.wipe")}</span><strong>{t("about.field.wipeValue")}</strong></div>
        <div className="setting-row"><span>{t("about.field.offline")}</span><strong>{t("about.field.offlineValue")}</strong></div>
      </section>
    </PageShell>
  );
}

/** 复制**完整**路径（显示的是脱敏后的 `~`，带走的是真路径）。 */
function CopyPathButton({ value }: { value: string | null }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(value ?? "")
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })
      .catch(() => undefined);
  };
  return (
    <button className="secondary" type="button" style={{ marginLeft: 8 }} disabled={!value} title={t("about.copyPath")} onClick={copy}>
      {copied ? <><Check size={13} /> {t("about.copied")}</> : <><Copy size={13} /> {t("about.copyPathShort")}</>}
    </button>
  );
}

/**
 * 一个入口。应用内的用**真链接**（能中键新开、能复制地址）；外部的走 `openExternal`
 * ——桌面壳里必须交给系统浏览器，否则会开一个没有地址栏的 Electron 窗口。
 */
function EntryCard({ entry }: { entry: ProductEntry }) {
  const t = useT();
  const inner = (
    <>
      <span>{entry.label} {entry.kind === "external" ? <ExternalLink size={12} /> : null}</span>
      <small>{entry.hint ?? (entry.kind === "internal" ? t("about.entry.internal") : entry.target)}</small>
    </>
  );
  if (entry.kind === "internal") return <a className="entry-card" href={entry.target}>{inner}</a>;
  return (
    <button className="entry-card" type="button" onClick={() => openExternal(entry.target)}>{inner}</button>
  );
}

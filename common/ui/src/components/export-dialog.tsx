import { useState } from "react";
import { api } from "../api";
import { downloadBlob } from "../download";
import type { SessionSummary } from "../types";
import { useT } from "../i18n/locale";
import type { MsgKey } from "../i18n";

/**
 * 导出会话：选格式、选时间范围，可选把附件原件一并打包。
 *
 * 条数说明直接用列表投影里的 `messageCount`，不再为了一句提示去拉整份 transcript
 * （messages 占会话文件约 99%，而这里只需要一个数字）。
 */

type ExportFormat = "md" | "html" | "json";
type RangeId = "all" | "today" | "7d" | "30d" | "custom";

const FORMATS: Array<{ id: ExportFormat; label: string; hintKey: MsgKey }> = [
  { id: "md", label: "Markdown", hintKey: "export.format.mdHint" },
  { id: "html", label: "HTML", hintKey: "export.format.htmlHint" },
  { id: "json", label: "JSON", hintKey: "export.format.jsonHint" },
];

const RANGES: Array<{ id: RangeId; labelKey: MsgKey }> = [
  { id: "all", labelKey: "export.range.all" },
  { id: "today", labelKey: "export.range.today" },
  { id: "7d", labelKey: "export.range.7d" },
  { id: "30d", labelKey: "export.range.30d" },
  { id: "custom", labelKey: "export.range.custom" },
];

/** 本地当天 00:00:00.000。用年月日构造，跨时区/夏令时都不会偏。 */
function startOfDay(daysAgo = 0): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 0, 0, 0, 0);
}

/**
 * `<input type="date">` 的 `YYYY-MM-DD` → 本地当天的起点或终点。
 * 绝不能把它直接交给 `Date.parse`（那按 UTC 解，CST 下整体偏 8 小时、静默漏消息）。
 */
function parseDateInput(value: string, endOfDay: boolean): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const at = endOfDay
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999)
    : new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** 把选项换算成请求参数；`null` = 当前选择还不成立（自定义缺日期或起止颠倒）。 */
function rangeQuery(range: RangeId, customFrom: string, customTo: string): { from?: string; to?: string } | null {
  if (range === "all") return {};
  if (range === "today") return { from: startOfDay().toISOString() };
  if (range === "7d") return { from: startOfDay(6).toISOString() };
  if (range === "30d") return { from: startOfDay(29).toISOString() };
  const from = parseDateInput(customFrom, false);
  const to = parseDateInput(customTo, true);
  if (!from || !to || from.getTime() > to.getTime()) return null;
  return { from: from.toISOString(), to: to.toISOString() };
}

export function ExportDialog({ session, onClose }: { session: SessionSummary; onClose: () => void }) {
  const t = useT();
  const [format, setFormat] = useState<ExportFormat>("md");
  const [range, setRange] = useState<RangeId>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [withAttachments, setWithAttachments] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bounds = rangeQuery(range, customFrom, customTo);
  const run = async (): Promise<void> => {
    if (busy || !bounds) return;
    setBusy(true);
    setError(null);
    try {
      const file = await api.sessions.export(session.id, { format, ...bounds, attachments: withAttachments });
      downloadBlob(file.blob, file.filename);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <div className="modal confirm-modal export-modal">
        <div className="modal-title">
          <strong>{t("export.title")}</strong>
          <span>{t("export.subtitle", { count: session.messageCount })}</span>
        </div>
        <div className="export-group">
          <span className="export-label">{t("export.label.format")}</span>
          {FORMATS.map((item) => (
            <label className="export-option" key={item.id}>
              <input type="radio" name="export-format" checked={format === item.id} onChange={() => setFormat(item.id)} disabled={busy} />
              <span><strong>{item.label}</strong><em>{t(item.hintKey)}</em></span>
            </label>
          ))}
        </div>
        <div className="export-group">
          <span className="export-label">{t("export.label.range")}</span>
          <div className="export-ranges">
            {RANGES.map((item) => (
              <label className="export-pill" key={item.id}>
                <input type="radio" name="export-range" checked={range === item.id} onChange={() => setRange(item.id)} disabled={busy} />
                {t(item.labelKey)}
              </label>
            ))}
          </div>
          {range === "custom" && (
            <div className="export-custom">
              <label>{t("export.custom.from")}<input type="date" value={customFrom} max={customTo || undefined} onChange={(event) => setCustomFrom(event.target.value)} disabled={busy} /></label>
              <label>{t("export.custom.to")}<input type="date" value={customTo} min={customFrom || undefined} onChange={(event) => setCustomTo(event.target.value)} disabled={busy} /></label>
            </div>
          )}
          {range === "custom" && !bounds && <p className="export-hint">{t("export.custom.invalid")}</p>}
        </div>
        <label className="export-check">
          <input type="checkbox" checked={withAttachments} onChange={(event) => setWithAttachments(event.target.checked)} disabled={busy} />
          <span>{t("export.attachments")}<em>{t("export.attachmentsHint")}</em></span>
        </label>
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions">
          <button className="secondary" type="button" disabled={busy} onClick={onClose}>{t("export.cancel")}</button>
          <button className="primary" type="button" disabled={busy || !bounds} onClick={() => void run()}>{busy ? t("export.busy") : t("export.submit")}</button>
        </div>
      </div>
    </div>
  );
}

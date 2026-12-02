import { useEffect, useState } from "react";
import { CircleDot, X } from "lucide-react";
import type { ReactNode } from "react";
import type { Session } from "../types";
import { useT } from "../i18n/locale";
import { currentLocale, translate, type Locale, type MsgKey } from "../i18n";
import { describeError } from "../error-text";

export function PageTitle({ eyebrow, title, sub }: { eyebrow: string; title: string; sub?: string }) {
  return (
    <div className="page-title">
      <p className="eyebrow">{eyebrow}</p>
      <h1>{title}</h1>
      {sub && <p className="sub">{sub}</p>}
    </div>
  );
}

export function RuntimeBadge({ runtime }: { runtime: { runtime: string; healthy: boolean; provider?: string } | null }) {
  return (
    <div className="runtime-badge">
      <span className={runtime?.healthy ? "status-dot" : "status-dot offline"} />
      {runtime?.runtime || runtime?.provider || "—"}
    </div>
  );
}

export function Empty({ text }: { text: string }) {
  return <div className="empty-state"><CircleDot size={22} /><span>{text}</span></div>;
}

/**
 * 顶部那条红色错误条。
 *
 * 给了 `onClose` 就带 ✗：这是**一次操作失败**的报错，不是需要一直盯着的外部事实（那种放顶部提示条，
 * 见 `notices.ts`）。没有 ✗ 时它只能等下一条报错把它顶掉——用户明知这条已经过期也关不掉。
 *
 * 文案先过 `describeError`：英文 / 技术原文换成人话（带下一步），原文收在「技术详情」里；
 * 已经是中文成品文案的报错原样透传。
 */
export function ErrorBanner({ text, onClose }: { text: string; onClose?: () => void }) {
  const t = useT();
  const failure = describeError(text);
  return (
    <div className="error-banner" role="alert">
      <div className="error-banner-text">
        {failure.body}
        {failure.detail && (
          <details className="error-detail">
            <summary>{t("error.detail.label")}</summary>
            <pre>{failure.detail}</pre>
          </details>
        )}
      </div>
      {onClose && (
        <button type="button" className="error-banner-close" title={t("notice.close")} aria-label={t("notice.close")} onClick={onClose}>
          <X size={13} />
        </button>
      )}
    </div>
  );
}

/** In-app confirmation dialog so every destructive action shares one styled modal. */
export function ConfirmDialog({ title, message, confirmLabel, busy, onCancel, onConfirm }: { title: string; message: string; confirmLabel?: string; busy?: boolean; onCancel: () => void; onConfirm: () => void; }) {
  const t = useT();
  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="modal confirm-modal">
        <div className="modal-title"><strong>{title}</strong><span>{message}</span></div>
        <div className="modal-actions">
          <button className="secondary" type="button" disabled={busy} onClick={onCancel}>{t("shared.cancel")}</button>
          <button className="danger" type="button" disabled={busy} onClick={onConfirm}>{busy ? t("shared.processing") : confirmLabel ?? t("shared.delete")}</button>
        </div>
      </div>
    </div>
  );
}

/**
 * 一次性告知弹窗：操作做完以后把结果（以及必须读一遍的警告）说清楚。
 *
 * 替代原生 `window.alert`：那个框的标题栏由浏览器写（`127.0.0.1:8091 显示`），字体、圆角、按钮全不受控，
 * 叠在壳内弹窗上像两套程序拼在一起。警告逐条列出——导入这种动作里，警告往往就是用户下一步要处理的事
 * （例如「本机没有这个模型，已在设置里退回默认」）。
 */
export function MessageDialog({ title, message, warnings = [], confirmLabel, onClose }: { title: string; message?: string; warnings?: string[]; confirmLabel?: string; onClose: () => void; }) {
  const t = useT();
  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal confirm-modal message-modal" role="dialog" aria-modal="true">
        <div className="modal-title"><strong>{title}</strong>{message && <span>{message}</span>}</div>
        {warnings.length > 0 && <ul className="modal-warnings">{warnings.map((line) => <li key={line}>{line}</li>)}</ul>}
        <div className="modal-actions"><button className="primary" type="button" autoFocus onClick={onClose}>{confirmLabel ?? t("shared.ok")}</button></div>
      </div>
    </div>
  );
}

/** Modal for renaming a conversation. Enter submits; Escape/overlay cancels. */
export function RenameDialog({ initial, busy, onCancel, onConfirm }: { initial: string; busy?: boolean; onCancel: () => void; onConfirm: (value: string) => void; }) {
  const t = useT();
  const [value, setValue] = useState(initial);
  const submit = (): void => { if (!busy) onConfirm(value); };
  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="modal confirm-modal">
        <div className="modal-title"><strong>{t("shared.renameTitle")}</strong><span>{t("shared.renameHint")}</span></div>
        <label className="modal-field">{t("shared.name")}<input autoFocus value={value} maxLength={120} onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submit(); }} placeholder={t("shared.renamePlaceholder")} /></label>
        <div className="modal-actions">
          <button className="secondary" type="button" disabled={busy} onClick={onCancel}>{t("shared.cancel")}</button>
          <button className="primary" type="button" disabled={busy} onClick={submit}>{busy ? t("shared.saving") : t("shared.save")}</button>
        </div>
      </div>
    </div>
  );
}

/** Read-only modal for long asset text (SKILL.md, workflow.yaml). Body scrolls; content is rendered by the caller. */
export function ContentModal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal content-modal">
        <div className="modal-title"><strong>{title}</strong></div>
        <div className="modal-content">{children}</div>
      </div>
    </div>
  );
}

export function short(value: string, length = 7): string {
  return value.slice(0, length);
}
export function date(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

export function executionLabel(value: Session["executionStatus"], locale: Locale = currentLocale()): string {
  const key: MsgKey = `status.${value}`;
  return translate(locale, key);
}

/**
 * One-line sidebar label for a session: the opening message, collapsed to a single line.
 * Width truncation is left to CSS (`text-overflow: ellipsis`) so it adapts to the sidebar.
 */
export function sessionTitle(text: string | undefined): string {
  const line = (text ?? "").trim().split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
  if (!line) return translate(currentLocale(), "session.new");
  // A leading path is usually context noise ("/home/me/proj/agent 改一下这里"); keep it only
  // when it is all the message has.
  const withoutPath = line.replace(/^(?:\/|~\/|\.\.?\/)\S*\s+/, "");
  return withoutPath || line;
}

/**
 * Cap a string for a native `title` tooltip: the browser renders it verbatim, so a wall of pasted
 * text as an opening message would cover the screen. Counts code points rather than UTF-16 units,
 * so a cut never lands between the halves of a surrogate pair.
 */
export function tooltipLabel(text: string, max = 40): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/** Sidebar session label. An explicit user title wins; otherwise the opening message is used. The
 * sidebar text is left to CSS to truncate; the tooltip is capped. */
export function SessionTitle({ text, title }: { text?: string; title?: string }) {
  const label = title?.trim() || sessionTitle(text);
  return <span className="session-title" title={tooltipLabel(label)}>{label}</span>;
}

/**
 * Whether a session list item survives the sidebar search box. Matches the explicit rename first,
 * but also the opening message, so a conversation is findable by what it was about even when it was
 * never renamed. Case-insensitive; an empty query matches everything.
 */
export function sessionMatchesQuery(item: { title?: string; preview?: string }, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return `${item.title ?? ""}\n${item.preview ?? ""}`.toLowerCase().includes(needle);
}

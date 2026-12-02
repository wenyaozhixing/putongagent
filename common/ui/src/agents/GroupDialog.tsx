import { useState } from "react";
import { useT } from "../i18n/locale";

export interface GroupNameDialogProps {
  title: string;
  hint?: string;
  initial?: string;
  confirmLabel?: string;
  placeholder?: string;
  onConfirm: (name: string) => Promise<void>;
  onClose: () => void;
}

/**
 * 分组命名弹窗（新建 / 重命名共用）。
 * 替代原生 `window.prompt`：那个在各平台外观都由浏览器决定、没法样式化，和平台其余弹窗完全不是一套。
 * onConfirm 抛错时留在弹窗内展示错误；成功与否由调用方决定是否关闭。
 */
export function GroupNameDialog({ title, hint, initial = "", confirmLabel, placeholder, onConfirm, onClose }: GroupNameDialogProps) {
  const t = useT();
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();

  const submit = async () => {
    if (!trimmed || busy) return;
    try {
      setBusy(true);
      setError(null);
      await onConfirm(trimmed);
      onClose();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <div className="modal group-dialog">
        <div className="modal-title"><strong>{title}</strong>{hint && <span>{hint}</span>}</div>
        <label className="modal-field">{t("group.field.name")}
          <input
            autoFocus
            value={name}
            maxLength={24}
            placeholder={placeholder ?? t("group.placeholder")}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
              else if (event.key === "Escape" && !busy) onClose();
            }}
          />
        </label>
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t("group.cancel")}</button>
          <button type="button" className="primary" disabled={busy || !trimmed} onClick={() => void submit()}>{busy ? t("group.processing") : confirmLabel ?? t("group.confirm")}</button>
        </div>
      </div>
    </div>
  );
}

export interface GroupConfirmDialogProps {
  title: string;
  hint?: string;
  confirmLabel?: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/** 分组删除确认弹窗：与命名弹窗同一套外观，替代原生 `window.confirm`。 */
export function GroupConfirmDialog({ title, hint, confirmLabel, onConfirm, onClose }: GroupConfirmDialogProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    try {
      setBusy(true);
      setError(null);
      await onConfirm();
      onClose();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <div className="modal group-dialog">
        <div className="modal-title"><strong>{title}</strong>{hint && <span>{hint}</span>}</div>
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t("group.cancel")}</button>
          <button type="button" className="danger" disabled={busy} onClick={() => void submit()}>{busy ? t("group.processing") : confirmLabel ?? t("group.confirmDelete")}</button>
        </div>
      </div>
    </div>
  );
}

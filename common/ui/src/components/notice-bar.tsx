import { X } from "lucide-react";
import type { Notice } from "../notices";
import { useT } from "../i18n/locale";

/**
 * 顶部提示条（tab 栏下面那一条）。
 *
 * 所有「该告知、但不该打断操作」的提示都挂在这里（见 notices.ts），每条都能关掉：
 * 常驻、置顶、不挡操作。高度由 CSS 定死 38px/条，外壳按 `--notice-h` 把下面的区域减掉。
 */
export function NoticeBar({ notices, onDismiss }: { notices: Notice[]; onDismiss: (id: string) => void }) {
  const t = useT();
  if (!notices.length) return null;
  return (
    <div className="notice-stack">
      {notices.map((notice) => {
        const action = notice.action;
        return (
          <div key={notice.id} className={`notice ${notice.tone}`} role="status">
            <strong>{notice.title}</strong>
            <span className="notice-text">{notice.text}</span>
            {action && (action.href
              ? <a className="notice-action" href={action.href} target="_blank" rel="noreferrer">{action.label}</a>
              : <button type="button" className="notice-action" onClick={() => void action.run?.()}>{action.label}</button>)}
            {notice.dismissible !== false && (
              <button type="button" className="notice-close" title={t("notice.close")} aria-label={t("notice.closeLabel", { title: notice.title })} onClick={() => onDismiss(notice.id)}>
                <X size={14} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

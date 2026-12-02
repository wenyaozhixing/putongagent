import { useEffect, useRef, useState } from "react";
import { LayoutPanelTop } from "lucide-react";
import { api } from "../api";
import { useT } from "../i18n/locale";
import { openPanel } from "../preview-store";
import { pickerPlacement } from "./picker-placement";
import type { PanelSummary } from "../types";

/**
 * 顶栏的「面板」入口（设计 32）：这个 Agent 做过的面板，一格一个。
 *
 * 为什么入口在顶栏而不是抽屉里：抽屉只有在「已经开着某个东西」时才有，而面板的第一句永远是
 * 「它有哪些面板」——一个只能从抽屉里进的入口，用户永远走不到第一步。
 *
 * 没有面板时按钮仍然在，点开是一句说明：不存在的入口比空态更难理解。
 */
export function PanelMenu({ agent }: { agent: string }) {
  const t = useT();
  const [panels, setPanels] = useState<PanelSummary[] | null>(null);
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState({ dropUp: false, maxHeight: 400 });
  const wrapRef = useRef<HTMLDivElement | null>(null);

  // 列表在挂载时取一次，展开时再取一次：Agent 是边聊边写面板的，缓存住就等于要用户刷新页面。
  useEffect(() => {
    if (!agent) return;
    let cancelled = false;
    void api.panels.list(agent)
      .then((result) => { if (!cancelled) setPanels(result.panels); })
      // 读不到就当没有面板：这里不该弹红条，顶栏一个次要入口的失败不值得打断对话。
      .catch(() => { if (!cancelled) setPanels([]); });
    return () => { cancelled = true; };
  }, [agent, open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const count = panels?.length ?? 0;

  return (
    <div className="panel-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`secondary panel-menu-button${open ? " is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={count ? t("panel.openCount", { n: count }) : t("panel.openHint")}
        onClick={() => {
          const next = !open;
          if (next && wrapRef.current) setPlacement(pickerPlacement(wrapRef.current));
          setOpen(next);
        }}
      >
        <LayoutPanelTop size={14} />
        <span>{t("panel.title")}</span>
        {count > 0 && <span className="panel-menu-count">{count}</span>}
      </button>
      {open && (
        <div
          className="panel-menu"
          role="menu"
          style={{ maxHeight: placement.maxHeight, ...(placement.dropUp ? { top: "auto", bottom: "calc(100% + 8px)" } : {}) }}
        >
          {count === 0 ? (
            <div className="panel-menu-empty">
              <strong>{t("panel.empty.title")}</strong>
              <p>{t("panel.empty.hint")}</p>
            </div>
          ) : (
            (panels ?? []).map((panel) => (
              <button
                type="button"
                role="menuitem"
                key={panel.id}
                className="menu-item"
                onClick={() => { setOpen(false); openPanel(agent, panel); }}
              >
                <span className="menu-item-text">
                  <strong>{panel.title || panel.id}</strong>
                  <small>{panel.broken ?? (panel.description || panel.id)}</small>
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

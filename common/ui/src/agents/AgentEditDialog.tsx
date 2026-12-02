import { useState } from "react";
import { api } from "../api";
import { agentLabel, agentTitle } from "../catalog";
import type { MsgKey } from "../i18n";
import { useT } from "../i18n/locale";
import type { Agent, AgentUiEntry } from "../types";
import { AGENT_TINTS, tintByKey, tintForName } from "./appearance";
import { DEFAULT_MASCOT_PLACEMENT, MASCOT_PLACEMENTS } from "./shape";
import { mascotItems } from "./appearance";

export interface AgentEditDialogProps {
  agent: Agent;
  entry: AgentUiEntry | undefined;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * 编辑一个 Agent 的信息：展示名（只改显示）、描述（写 manifest，随导出走）、卡片外观（图标/颜色，平台元数据）。
 * 外观改的是「卡片左上角那块」，所以挑的同时就把选中的图标按当前颜色画出来——所见即所得。
 * 展示名与描述点「保存」才提交；外观也一起提交，免得这里一半即时一半延后。
 * 锁定 Agent 由上层先解锁再打开本弹窗。
 */
export function AgentEditDialog({ agent, entry, onClose, onSaved }: AgentEditDialogProps) {
  const t = useT();
  /**
   * 输入框的初值 = **现在生效的名字**：资产里的 `display_name`，空 = 用身份名。
   * 它同时是“有没有改过”的基准：只改了图标就点保存，不应该顺手把显示名重写一遍（那会多出一条提交）。
   * 不再回退平台侧旧值：那份已由启动迁移搬进资产，两个来源就是两个真相。
   */
  const currentName = agent.displayName ?? "";
  const [displayName, setDisplayName] = useState(currentName);
  const [description, setDescription] = useState(agent.description ?? "");
  // `icon` 是旧字段名，值与 `mascot` 同义；写入时两个一起发，老平台与老版本界面都能读懂。
  const [mascot, setMascot] = useState<string | null>(entry?.mascot ?? entry?.icon ?? null);
  const [placement, setPlacement] = useState<string>(entry?.placement ?? DEFAULT_MASCOT_PLACEMENT);
  const [color, setColor] = useState<string | null>(entry?.color ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const message = (value: unknown) => (value instanceof Error ? value.message : String(value));
  // 选中的形象自己就是预览：底色用当前颜色画出来。没挑颜色时跟卡片一样按名称哈希，所见即所得。
  const tint = tintByKey(color) ?? tintForName(agent.name);

  const save = async () => {
    try {
      setBusy(true); setError(null);
      const nextName = displayName.trim();
      // 三项各自比一次再提交：没改的那项不写盘，就不会产生“空提交”与丢字段。
      if (nextName !== currentName.trim()) await api.agentUi.setDisplayName(agent.name, nextName || null);
      const nextMascot = mascot && mascot !== (entry?.mascot ?? entry?.icon ?? null) ? mascot : (entry?.mascot ?? entry?.icon ?? null);
      const nextPlacement = placement === DEFAULT_MASCOT_PLACEMENT ? null : placement;
      if (nextMascot !== (entry?.mascot ?? entry?.icon ?? null) || nextPlacement !== (entry?.placement ?? null) || color !== (entry?.color ?? null)) {
        await api.agentUi.setAppearance(agent.name, { mascot: nextMascot, placement: nextPlacement, color });
      }
      if (description !== agent.description) await api.agents.setDescription(agent.name, description);
      onSaved(); onClose();
    } catch (value) { setError(message(value)); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal agent-edit-modal">
        <div className="modal-title"><strong>{t("agentEdit.title", { name: agentTitle(agent.name, agent.displayName) })}</strong><span>{t("agentEdit.subtitle")}</span></div>
        <label className="modal-field">{t("agentEdit.field.name")}<input autoFocus value={displayName} maxLength={32} onChange={(event) => setDisplayName(event.target.value)} placeholder={agentLabel(agent.name)} /><span className="modal-hint">{t("agentEdit.hint.name")}</span></label>
        <label className="modal-field">{t("agentEdit.field.description")}<textarea value={description} onChange={(event) => setDescription(event.target.value)} rows={3} placeholder={t("agentEdit.placeholder.description")} /></label>
        <div className="modal-field">
          <span>{t("agentEdit.field.icon")}</span>
          <div className="agent-edit-icons" role="radiogroup" aria-label={t("agentEdit.field.icon")}>
            {mascotItems().map(({ key, Mascot }) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={mascot === key}
                aria-label={t(`agentEdit.icon.${key}` as MsgKey)}
                title={t(`agentEdit.icon.${key}` as MsgKey)}
                className={`agent-icon-choice ${mascot === key ? "active" : ""}`}
                /* 选中＝高亮：族色实底 + 反白形象，跟卡片悬停、进到 Agent 里看到的是同一个样子。 */
                style={mascot === key ? { borderColor: tint.ink, background: tint.ink, color: tint.tint } : undefined}
                onClick={() => setMascot(key)}
              >
                {/* `mascot` 是动效的挂点：鼠标移到格子上，里面的小动物就动一下（见 AgentCatalog.css）。 */}
                <Mascot size={24} className="mascot" />
              </button>
            ))}
          </div>
        </div>
        <div className="modal-field">
          {/* 形象画在哪：今天只有「方块里」和「整张卡当画布」两种，数据格式一样，选哪个都存得下。 */}
          <span>{t("agentEdit.field.placement")}</span>
          <div className="agent-edit-placements" role="radiogroup" aria-label={t("agentEdit.field.placement")}>
            {MASCOT_PLACEMENTS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={placement === item.id}
                className={`agent-placement-choice ${placement === item.id ? "active" : ""}`}
                onClick={() => setPlacement(item.id)}
              >
                {t(item.labelKey as MsgKey)}
              </button>
            ))}
          </div>
          <span className="modal-hint">{t("agentEdit.hint.placement")}</span>
        </div>
        <div className="modal-field">
          <span>{t("agentEdit.field.color")}</span>
          <div className="agent-edit-colors" role="radiogroup" aria-label={t("agentEdit.field.color")}>
            {AGENT_TINTS.map((item) => (
              <button
                key={item.key}
                type="button"
                role="radio"
                aria-checked={color === item.key}
                aria-label={t(`agentEdit.color.${item.key}` as MsgKey)}
                title={t(`agentEdit.color.${item.key}` as MsgKey)}
                className={`agent-color-choice ${color === item.key ? "active" : ""}`}
                style={{ background: item.tint, borderColor: color === item.key ? item.ink : `${item.ink}2e`, color: item.ink }}
                onClick={() => setColor(item.key)}
              >
                <span className="agent-color-dot" />
              </button>
            ))}
            {/* 撤销回「系统按名称挑色」，不是空白选项：清掉以后卡片仍有颜色，只是不由用户决定。 */}
            <button type="button" className={`agent-color-choice reset ${color === null ? "active" : ""}`} aria-checked={color === null} role="radio" onClick={() => setColor(null)}>{t("agentEdit.color.auto")}</button>
          </div>
        </div>
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t("agentEdit.cancel")}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void save()}>{busy ? t("agentEdit.saving") : t("agentEdit.save")}</button>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Check, Download, FolderInput, FolderMinus, Lock, LockOpen, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import type { Agent, AgentUiBackground, AgentUiGroup } from "../types";
import { useT } from "../i18n/locale";
import { tintVars } from "./appearance";
import { AgentGlyph, AgentMascotLayer, agentTintOf } from "./AgentGlyph";
import { resolveMascot } from "./shape";

export interface AgentCardProps {
  agent: Agent;
  title: string;
  background: AgentUiBackground | null;
  /** 这次画哪个形象（形象 key）与画在哪（落点）；都没设则用默认形象 + `icon` 落点。 */
  mascot?: string | null;
  placement?: string | null;
  color?: string | null;
  running: boolean;
  isMeta: boolean;
  /** 这台机器还有东西可升（只有元智能体自己 + 共享池算）——只有元智能体那张卡会用到。 */
  upgradeAvailable: boolean;
  /** 全部分组（菜单里可选）；平台元数据，来自 `/api/agent-ui`。 */
  groups: AgentUiGroup[];
  /** 所属分组 id 列表——一个 Agent 可以同时在多个组，所以这里不是单个 id。 */
  groupIds: string[];
  onOpen: () => void;
  onDelete: () => void;
  onExport: () => void;
  onManagePassword: () => void;
  onEdit: () => void;
  onUpgrade: () => void;
  /** 加入/退出某一个分组（`member` 是点完之后的状态）；其它组不受影响。 */
  onToggleGroup: (groupId: string, member: boolean) => void;
  /** 退出所有分组。 */
  onLeaveAllGroups: () => void;
  /** 新建分组并把本 Agent 加进去。 */
  onNewGroup: () => void;
}

/**
 * 一个高密度 Agent 卡片：主区只放背景/头像/名称/一行描述，其余操作收进「…」菜单。
 * 卡片仍是 `div[role=button]`（内部菜单按钮必须可聚焦，不能是 `<button>` 的后代）——与旧卡片一致。
 */
export function AgentCard({ agent, title, background, mascot, placement, color, running, isMeta, upgradeAvailable, groups, groupIds, onOpen, onDelete, onExport, onManagePassword, onEdit, onUpgrade, onToggleGroup, onLeaveAllGroups, onNewGroup }: AgentCardProps) {
  const t = useT();
  // 用户挑过就用挑的；没挑过才回退到「名称哈希 → 族色 + 默认形象」，目录页因此不会整片同色。
  const tint = tintVars(agentTintOf(agent.name, color));
  // 解析一次就够：落点决定卡片长什么样（方块 vs 整卡画布），画哪只形象由同一个结果给出。
  const shape = resolveMascot({ mascot, placement });
  const [menuOpen, setMenuOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const handler = (event: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(event.target as Node)) { setMenuOpen(false); setMoveOpen(false); } };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [menuOpen]);
  const close = () => { setMenuOpen(false); setMoveOpen(false); };
  const item = (label: string, icon: React.ReactNode, action: () => void, danger = false) => (
    <button type="button" className={`menu-item ${danger ? "danger" : ""}`} onClick={(event) => { event.stopPropagation(); close(); action(); }}>
      {icon}{label}
    </button>
  );

  return (
    <div
      className={`tile ${isMeta ? "system" : ""}${menuOpen ? " menu-open" : ""}${running ? " is-running" : ""}`}
      role="button"
      tabIndex={0}
      style={{ "--tile-tint": tint.background, "--tile-accent": tint.accent, "--tile-ink": tint.ink, "--tile-ring": tint.ring, "--tile-glow": tint.glow, "--tile-glow-deep": tint.glowDeep, "--tile-band": tint.tintBand, "--tile-band-deep": tint.tintBandDeep } as CSSProperties}
      onClick={onOpen}
      onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(); } }}
    >
      {background && <div className="tile-media" style={{ backgroundImage: `url(${background.url})` }} />}
      {/* 落点 `card`：整张卡当画布（形象是背景水印）。落点不是 card 时它自己不渲染。 */}
      <AgentMascotLayer name={agent.name} mascot={mascot} placement={placement} color={color} busy={running} />
      <div className="tile-head">
        {/* 形象与侧栏、工作区头部共用同一个解析器：卡片上看到的，就是点进去看到的那个。
            落点 `card` 时方块不画：同一只形象已经在卡面上了，再画一个空色块只会像"没加载完"。 */}
        {shape.placement === "icon" && <AgentGlyph className="tile-avatar" name={agent.name} mascot={mascot} color={color} size={36} band iconClassName={running ? "mascot-busy" : ""} />}
        <div className="tile-name" title={agent.name === title ? agent.name : `${title}（${agent.name}）`}>{title}</div>
      </div>
      <div className="tile-body">
        <div className="tile-desc">{agent.description || t("card.noDescription")}</div>
        {running && <div className="tile-run"><span className="run-dot" />{t("card.running")}</div>}
        {isMeta && upgradeAvailable && (
          <button type="button" className="tile-upgrade" title={t("card.upgradeAvailable")} onClick={(event) => { event.stopPropagation(); onUpgrade(); }}>{t("card.upgradeBadge")}</button>
        )}
      </div>
      {/* 这里以前印 `版本 6d6e3f4`（git 提交号）：那是排障用的，用户读了也不知道该干什么，还让截图带上仓库内部状态。 */}
      {(isMeta || agent.locked) && <div className="tile-meta">{isMeta ? t("card.meta") : t("card.locked")}</div>}
      <div className="tile-menu" ref={menuRef}>
        <button
          type="button"
          className="icon-button"
          aria-label={t("card.more")}
          title={t("card.more")}
          onClick={(event) => { event.stopPropagation(); setMenuOpen((open) => !open); setMoveOpen(false); }}
        >
          <MoreHorizontal size={16} />
        </button>
        {menuOpen && (
          <div className="menu-panel" role="menu" onClick={(event) => event.stopPropagation()}>
            {item(t("card.editInfo"), <Pencil size={14} />, onEdit)}
            <button type="button" className="menu-item" onClick={(event) => { event.stopPropagation(); setMoveOpen((open) => !open); }}>
              <FolderInput size={14} />{t("card.groups")}
            </button>
            {moveOpen && (
              <>
                <div className="menu-label">{t("card.chooseGroups")}</div>
                {/* 勾选式：一行一个组，点一行只切换这一个组，勾着的就是已经在的组。 */}
                {groups.map((group) => {
                  const member = groupIds.includes(group.id);
                  return (
                    <button
                      key={group.id}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={member}
                      className={`menu-item ${member ? "current" : ""}`}
                      onClick={(event) => { event.stopPropagation(); onToggleGroup(group.id, !member); }}
                    >{member ? <Check size={14} /> : <span className="menu-check-space" />}{group.name}</button>
                  );
                })}
                {!groups.length && <div className="menu-label">{t("card.noGroups")}</div>}
                <button type="button" className="menu-item" onClick={(event) => { event.stopPropagation(); close(); onNewGroup(); }}><Plus size={14} />{t("card.newGroup")}</button>
                <div className="menu-sep" />
              </>
            )}
            {groupIds.length > 0 && item(t("card.leaveAllGroups"), <FolderMinus size={14} />, onLeaveAllGroups)}
            <div className="menu-sep" />
            {item(t("card.export"), <Download size={14} />, onExport)}
            {item(agent.locked ? t("card.changePassword") : t("card.setPassword"), agent.locked ? <Lock size={14} /> : <LockOpen size={14} />, onManagePassword)}
            {!isMeta && item(t("card.delete"), <Trash2 size={14} />, onDelete, true)}
          </div>
        )}
      </div>
    </div>
  );
}

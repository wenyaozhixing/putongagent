import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { Check, ChevronDown, Eye, EyeOff, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { api } from "../api";
import { agentTitle } from "../catalog";
import { ErrorBanner } from "../components/shared";
import type { Agent, AgentUiData, AgentUiGroup } from "../types";
import { useT } from "../i18n/locale";
import type { MsgKey } from "../i18n";
import { AgentCard } from "./AgentCard";
import { GroupConfirmDialog, GroupNameDialog } from "./GroupDialog";
import "./AgentCatalog.css";

export interface AgentCatalogProps {
  agents: Agent[];
  runningAgents: Set<string>;
  ui: AgentUiData;
  upgradeAvailable: boolean;
  onOpen: (agent: Agent) => void;
  onDelete: (agent: Agent) => void;
  onExport: (agent: Agent) => void;
  onManagePassword: (agent: Agent) => void;
  onEditInfo: (agent: Agent) => void;
  onUpgrade: () => void;
  /** 网格末尾那颗「＋ 创建智能体」格；与顶栏的主按钮同一个动作。 */
  onCreate: () => void;
  /** 市场地址；给了就在「一个都还没有」时多一条出路（不给 = 市场关着，别把死链接画出来）。 */
  marketHref?: string;
  /** 分组/成员变更后让上层重拉（都是服务端状态）。 */
  onUiChanged: () => void;
}

type SortMode = "recent" | "newest" | "name";

const SORTS: Array<{ id: SortMode; labelKey: MsgKey }> = [
  { id: "recent", labelKey: "catalog.sort.recent" },
  { id: "newest", labelKey: "catalog.sort.newest" },
  { id: "name", labelKey: "catalog.sort.name" },
];

function readSort(): SortMode {
  const saved = localStorage.getItem("catalog.sort");
  return saved === "name" || saved === "newest" || saved === "recent" ? saved : "recent";
}

/** 「全部」那一页的哨兵值；分组 id 一律是 `g_…`，不会撞车。 */
const ALL = "all";

function readTab(): string {
  return localStorage.getItem("catalog.group") ?? ALL;
}

/**
 * 元智能体（`meta-agent`）**固定第一**，不参与排序。
 * 它不是一个"某个领域的 agent"，而是这层目录的来源（建/升/进化其他 agent）；
 * 按最近/最新/名称排都能把它挤到中间——找一个「刚建过的 agent」时总得先找到它，那就别让它挪窝。
 * 只影响排序：搜索框与分组页签仍然是过滤器，不匹配就不显示。
 */
const PINNED = "meta-agent";

/**
 * 「全部 Agent」目录：顶部分组页签（全部 + 各分组 + 新建）+ 右上搜索/排序 + 高密度网格 + 每卡「…」菜单。
 * 搜索/排序/分组都是纯前端过滤（列表本就全量加载）；分组、展示名与背景图是平台元数据，来自 `/api/agent-ui`。
 */
export function AgentCatalog({ agents, runningAgents, ui, upgradeAvailable, onOpen, onDelete, onExport, onManagePassword, onEditInfo, onUpgrade, onCreate, onUiChanged, marketHref }: AgentCatalogProps) {
  const t = useT();
  const [query, setQuery] = useState(() => localStorage.getItem("catalog.query") ?? "");
  const [sortMode, setSortMode] = useState<SortMode>(readSort);
  // 排序用自绘菜单，不用原生 <select>：原生下拉的选项层是操作系统的（白底、蓝块、方角），
  // 和胶囊样式的触发器完全不搭，截图里一眼就能看出断层。
  const [sortOpen, setSortOpen] = useState(false);
  const sortRef = useRef<HTMLDivElement>(null);
  const [activeGroup, setActiveGroup] = useState<string>(readTab);
  const [error, setError] = useState<string | null>(null);
  // 分组弹窗：新建 / 重命名 / 删除各一个（原生 prompt/confirm 太丑且不可样式化）。null = 不显示。
  const [groupDialog, setGroupDialog] = useState<
    | { mode: "create"; afterCreate?: (id: string) => void }
    | { mode: "rename"; group: AgentUiGroup }
    | { mode: "delete"; group: AgentUiGroup }
    | null
  >(null);
  // 页签区弹出的浮层菜单：坐标跟着点击位置（fixed）。两种 body——某个组（重命名/隐藏/删除）、
  // 或者「已隐藏」列表（把组一个个放回来）。合成一个 state 是为了共用一套关闭逻辑与外框。
  const [tabMenu, setTabMenu] = useState<
    | { kind: "group"; group: AgentUiGroup; x: number; y: number }
    | { kind: "hidden"; x: number; y: number }
    | null
  >(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => { localStorage.setItem("catalog.query", query); }, [query]);
  useEffect(() => { localStorage.setItem("catalog.sort", sortMode); }, [sortMode]);
  useEffect(() => {
    if (!sortOpen) return;
    const outside = (event: MouseEvent) => { if (sortRef.current && !sortRef.current.contains(event.target as Node)) setSortOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setSortOpen(false); };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", outside); document.removeEventListener("keydown", escape); };
  }, [sortOpen]);
  useEffect(() => {
    if (!tabMenu) return;
    // 右键菜单也要能用键盘：打开就把焦点送进第一项，否则只能靠鼠标点。
    tabMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const close = () => setTabMenu(null);
    const outside = (event: MouseEvent) => { if (!tabMenuRef.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    // 页签会跟着页面横滚/窗口变化移动，而 fixed 菜单不会——坐标一失效就关掉，别让它飘在原地。
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [tabMenu]);

  // 切页签只在「用户真的点了」时落盘：不能用 effect 跟着 state 写——
  // 首屏元数据没拿到（拉取失败）时 groups 为空，effect 会把用户记住的页签默默改写成「全部」。
  const chooseGroup = (id: string) => { setActiveGroup(id); localStorage.setItem("catalog.group", id); };

  // 读来的元数据可能是旧版本或还没加载完：缺字段一律回退空，界面不能因为少一个字段就崩。
  const groups = ui.groups ?? [];
  // 隐藏的组不进页签条（组与成员关系仍在服务端，随时可恢复）；它们只出现在「已隐藏」浮层里。
  const shownGroups = useMemo(() => groups.filter((group) => !group.hidden), [groups]);
  const hiddenGroups = useMemo(() => groups.filter((group) => group.hidden), [groups]);
  const membership = ui.membership ?? {};
  /** 一个 Agent 所属的全部组（可多个；没有就是空数组）。 */
  const groupIdsOf = (name: string): string[] => membership[name] ?? [];
  const groupById = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups]);

  // 选中的分组被删掉（本端或别的端）→ 当成「全部」渲染，不留在一个点不开的页签上。
  // 被隐藏的组同理：页签条上根本没有它（比如隐藏后刷新，localStorage 还记着那个 id），
  // 留在「内容在、却没有任何页签高亮」的状态会让人以为界面坏了。
  const selectedGroup = activeGroup === ALL ? null : groupById.get(activeGroup);
  const selected = selectedGroup && !selectedGroup.hidden ? activeGroup : ALL;
  useEffect(() => {
    if (activeGroup !== selected) setActiveGroup(selected);
  }, [activeGroup, selected]);

  const message = (value: unknown) => (value instanceof Error ? value.message : String(value));
  const entryOf = (name: string) => ui.agents[name];
  // 名字只有一个来源：Agent 资产里的 display_name（服务端 agent-ui 视图回填同一值）。
  const titleOf = (agent: Agent) => agentTitle(agent.name, agent.displayName);
  /** 「最近」= 最近一次会话写入；从未用过回退创建时间。 */
  const activityOf = (agent: Agent) => ui.activity?.[agent.name] ?? ui.createdAt?.[agent.name] ?? 0;
  /** 「最新」= 工作区创建时间。 */
  const createdOf = (agent: Agent) => ui.createdAt?.[agent.name] ?? 0;

  const q = query.trim().toLowerCase();
  const matches = (agent: Agent): boolean => {
    if (!q) return true;
    return agent.name.toLowerCase().includes(q)
      || (titleOf(agent) ?? "").toLowerCase().includes(q)
      || (agent.description ?? "").toLowerCase().includes(q);
  };
  const compare = (a: Agent, b: Agent): number => {
    if (a.name === PINNED || b.name === PINNED) return a.name === PINNED ? -1 : 1;
    if (sortMode === "recent") {
      const diff = activityOf(b) - activityOf(a);
      if (diff) return diff;
    } else if (sortMode === "newest") {
      const diff = createdOf(b) - createdOf(a);
      if (diff) return diff;
    }
    return titleOf(a).localeCompare(titleOf(b), "zh");
  };

  const sorted = useMemo(() => [...agents].sort(compare), [agents, sortMode, ui]);
  const visible = useMemo(
    () => sorted.filter((agent) => (selected === ALL || groupIdsOf(agent.name).includes(selected)) && matches(agent)),
    [sorted, selected, query, ui],
  );
  const countIn = (groupId: string) => agents.filter((agent) => groupIdsOf(agent.name).includes(groupId)).length;

  // 组是页签标签，不是文件夹：一次点击只改变「这一个组」的成员关系，其它组不动。
  const toggleGroup = async (agent: Agent, groupId: string, member: boolean) => {
    try { setError(null); await (member ? api.agentUi.addToGroup(agent.name, groupId) : api.agentUi.removeFromGroup(agent.name, groupId)); onUiChanged(); }
    catch (value) { setError(message(value)); }
  };
  /** 隐藏 / 显示一个组。隐藏当前正看着的那个组时退回「全部」，否则留下一个点不开的页签。 */
  const setGroupHidden = async (group: AgentUiGroup, hidden: boolean) => {
    try {
      setError(null);
      await api.agentUi.setGroupHidden(group.id, hidden);
      // 只在真的改成功之后才切页签：请求失败时组还在，不该把用户从当前分组里蹬出来。
      if (hidden && selected === group.id) chooseGroup(ALL);
      onUiChanged();
    } catch (value) { setError(message(value)); }
  };
  const clearGroups = async (agent: Agent) => {
    try { setError(null); await api.agentUi.clearGroups(agent.name); onUiChanged(); }
    catch (value) { setError(message(value)); }
  };
  const createAndAdd = (agent: Agent) => setGroupDialog({ mode: "create", afterCreate: (id) => void toggleGroup(agent, id, true) });
  /** 弹窗确认：抛错会回到弹窗内展示，成功由弹窗自行关闭。 */
  const submitGroupName = async (name: string) => {
    if (!groupDialog) return;
    if (groupDialog.mode === "create") {
      const group = await api.agentUi.createGroup(name);
      onUiChanged();
      groupDialog.afterCreate?.(group.id);
    } else if (groupDialog.mode === "rename") {
      if (name === groupDialog.group.name) return;
      await api.agentUi.renameGroup(groupDialog.group.id, name);
      onUiChanged();
    }
  };
  const submitGroupDelete = async () => {
    if (groupDialog?.mode !== "delete") return;
    const group = groupDialog.group;
    if (selected === group.id) chooseGroup(ALL);
    await api.agentUi.removeGroup(group.id);
    onUiChanged();
  };

  /**
   * 打开页签区浮层菜单，坐标收在视口内（fixed 不会自己换边）。
   * 高度按条款估：每项约 34px，外加面板内边距。
   */
  const openFloatingMenu = (event: ReactMouseEvent, body: { kind: "group"; group: AgentUiGroup } | { kind: "hidden" }) => {
    event.preventDefault();
    const MENU_W = 200;
    const MENU_H = (body.kind === "group" ? 3 : Math.max(hiddenGroups.length, 1)) * 34 + 12;
    const PAD = 8;
    setTabMenu({
      ...body,
      x: Math.max(PAD, Math.min(event.clientX, window.innerWidth - MENU_W - PAD)),
      y: Math.max(PAD, Math.min(event.clientY, window.innerHeight - MENU_H - PAD)),
    });
  };
  /** 右键某个分组页签 = 「重命名 / 隐藏 / 删除」。右键只可能落在看得见的页签上。 */
  const openTabMenu = (event: ReactMouseEvent, group: AgentUiGroup) => openFloatingMenu(event, { kind: "group", group });

  const activeGroupData = selected === ALL ? null : groupById.get(selected) ?? null;
  const title = q ? t("catalog.title.search") : activeGroupData ? activeGroupData.name : t("catalog.title.all");
  const card = (agent: Agent) => (
    <AgentCard
      key={agent.name}
      agent={agent}
      title={titleOf(agent)}
      background={entryOf(agent.name)?.background ?? null}
      mascot={entryOf(agent.name)?.mascot ?? entryOf(agent.name)?.icon ?? null}
      placement={entryOf(agent.name)?.placement ?? null}
      color={entryOf(agent.name)?.color ?? null}
      running={runningAgents.has(agent.name)}
      isMeta={agent.name === PINNED}
      upgradeAvailable={upgradeAvailable}
      groups={shownGroups}
      groupIds={groupIdsOf(agent.name)}
      onOpen={() => onOpen(agent)}
      onDelete={() => onDelete(agent)}
      onExport={() => onExport(agent)}
      onManagePassword={() => onManagePassword(agent)}
      onEdit={() => onEditInfo(agent)}
      onUpgrade={onUpgrade}
      onToggleGroup={(groupId, member) => void toggleGroup(agent, groupId, member)}
      onLeaveAllGroups={() => void clearGroups(agent)}
      onNewGroup={() => createAndAdd(agent)}
    />
  );

  return (
    <div className="catalog">
      {error && <ErrorBanner text={error} />}
      {/* 一行两簇：左边是分组页签（全部 / 各组 / ＋新建），右边是「怎么看列表」的控件（搜索 + 排序）。
          控件永远贴右端，页签再多也不会把它们挤下去 —— 这是需求点，别把两簇混排。 */}
      <div className="catalog-toolbar">
        <div className="catalog-tabs" role="group" aria-label={t("catalog.tabs.label")}>
          <button
            type="button"
            aria-pressed={selected === ALL}
            className={`catalog-tab ${selected === ALL ? "active" : ""}`}
            onClick={() => chooseGroup(ALL)}
          >{t("catalog.tab.all")}</button>
          {shownGroups.map((group) => (
            <button
              key={group.id}
              type="button"
              aria-pressed={selected === group.id}
              className={`catalog-tab ${selected === group.id ? "active" : ""}`}
              onClick={() => chooseGroup(group.id)}
              onContextMenu={(event) => openTabMenu(event, group)}
            >{group.name}<span className="catalog-tab-count">{countIn(group.id)}</span></button>
          ))}
          <button type="button" className="catalog-tab-add" aria-label={t("catalog.group.new")} title={t("catalog.group.new")} onClick={() => setGroupDialog({ mode: "create" })}><Plus size={15} /></button>
          {/* 隐藏组不占页签，但必须留一个看得见的归处——否则「暂时收起来」就变成了找不回来。 */}
          {hiddenGroups.length > 0 && (
            <button
              type="button"
              className="catalog-tab-hidden"
              aria-haspopup="menu"
              aria-expanded={tabMenu?.kind === "hidden"}
              aria-label={t("catalog.group.hiddenTrigger", { n: hiddenGroups.length })}
              title={t("catalog.group.hiddenTrigger", { n: hiddenGroups.length })}
              onClick={(event) => openFloatingMenu(event, { kind: "hidden" })}
            ><EyeOff size={13} aria-hidden />{hiddenGroups.length}</button>
          )}
        </div>
        <div className="catalog-toolbar-right">
          <label className="catalog-search">
            <Search size={15} />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("catalog.search.placeholder")} aria-label={t("catalog.search.label")} />
          </label>
          <div className="catalog-sort" ref={sortRef}>
            <button
              type="button"
              className={`catalog-sort-trigger ${sortOpen ? "open" : ""}`}
              aria-haspopup="menu"
              aria-expanded={sortOpen}
              aria-label={t("catalog.sort.label")}
              onClick={() => setSortOpen((open) => !open)}
            >
              {t(SORTS.find((sort) => sort.id === sortMode)!.labelKey)}
              <ChevronDown size={15} aria-hidden />
            </button>
            {sortOpen && (
              <div className="menu-panel catalog-sort-panel" role="menu">
                {SORTS.map((sort) => (
                  <button
                    key={sort.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={sortMode === sort.id}
                    className={`menu-item ${sortMode === sort.id ? "current" : ""}`}
                    onClick={() => { setSortMode(sort.id); setSortOpen(false); }}
                  >
                    <span className="catalog-sort-check">{sortMode === sort.id && <Check size={14} />}</span>
                    {t(sort.labelKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <section>
        <h2 className="catalog-section-title">
          {title}
          {activeGroupData && (
            <>
              <button type="button" className="icon-button" aria-label={t("catalog.group.rename")} title={t("catalog.group.rename")} onClick={() => setGroupDialog({ mode: "rename", group: activeGroupData })}><Pencil size={13} /></button>
              <button type="button" className="icon-button" aria-label={t("catalog.group.delete")} title={t("catalog.group.delete")} onClick={() => setGroupDialog({ mode: "delete", group: activeGroupData })}><Trash2 size={13} /></button>
            </>
          )}
        </h2>
        {visible.length
          ? <div className="catalog-grid">
              {visible.map(card)}
              {/* 末格：「＋ 创建智能体」。只在「全部」且没在搜索时出现——
                  分组视图里它跟当前分组无关，搜索结果里插一格动作会让人以为搜到了东西。 */}
              {selected === ALL && !q && (
                <button type="button" className="tile ghost" onClick={onCreate}>
                  <Plus size={16} />
                  {t("home.createAgent")}
                </button>
              )}
            </div>
          : <div className="catalog-empty">
              {/* 空态要分清两种情况：「搜不到」是临时状态（给一条退路），「还没有」才是真的从头开始。
                  以前两者都写「没有匹配的智能体」，新用户会以为东西没装上。 */}
              {q
                ? <>{t("catalog.empty.search", { q })}<button className="link" type="button" onClick={() => setQuery("")}>{t("catalog.empty.clear")}</button></>
                : activeGroupData
                  ? t("catalog.empty.group")
                  : <>
                      {t("catalog.empty.all")}
                      {/* 新机器上目录里只有元智能体，真正想问的是「还有没有别的」——给一条去市场的路，
                          不给的话这个空态就只是一句「还没有」。 */}
                      {marketHref && <> {t("catalog.empty.market")} <a className="link" href={marketHref}>{t("catalog.empty.marketLink")}</a></>}
                    </>}
            </div>}
      </section>

      {tabMenu && (
        <div
          ref={tabMenuRef}
          className="menu-panel catalog-tab-menu"
          role="menu"
          aria-label={tabMenu.kind === "group" ? tabMenu.group.name : t("catalog.group.hiddenMenu")}
          style={{ left: tabMenu.x, top: tabMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {tabMenu.kind === "group" ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                onClick={() => { setTabMenu(null); setGroupDialog({ mode: "rename", group: tabMenu.group }); }}
              ><Pencil size={13} aria-hidden />{t("catalog.group.rename")}</button>
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                onClick={() => { const group = tabMenu.group; setTabMenu(null); void setGroupHidden(group, true); }}
              ><EyeOff size={13} aria-hidden />{t("catalog.group.hide")}</button>
              <button
                type="button"
                role="menuitem"
                className="menu-item danger"
                onClick={() => { const group = tabMenu.group; setTabMenu(null); setGroupDialog({ mode: "delete", group }); }}
              ><Trash2 size={13} aria-hidden />{t("catalog.group.delete")}</button>
            </>
          ) : (
            hiddenGroups.map((group) => (
              <button
                key={group.id}
                type="button"
                role="menuitem"
                className="menu-item"
                title={t("catalog.group.show")}
                onClick={() => { setTabMenu(null); void setGroupHidden(group, false); }}
              ><Eye size={13} aria-hidden />{group.name}<span className="catalog-tab-count">{countIn(group.id)}</span></button>
            ))
          )}
        </div>
      )}

      {groupDialog?.mode === "create" && (
        <GroupNameDialog title={t("catalog.dialog.createTitle")} hint={t("catalog.dialog.createHint")} confirmLabel={t("catalog.dialog.confirmCreate")} onConfirm={submitGroupName} onClose={() => setGroupDialog(null)} />
      )}
      {groupDialog?.mode === "rename" && (
        <GroupNameDialog title={t("catalog.dialog.renameTitle")} initial={groupDialog.group.name} confirmLabel={t("catalog.dialog.confirmSave")} onConfirm={submitGroupName} onClose={() => setGroupDialog(null)} />
      )}
      {groupDialog?.mode === "delete" && (
        <GroupConfirmDialog title={t("catalog.dialog.deleteTitle", { name: groupDialog.group.name })} hint={t("catalog.dialog.deleteHint")} onConfirm={submitGroupDelete} onClose={() => setGroupDialog(null)} />
      )}
    </div>
  );
}

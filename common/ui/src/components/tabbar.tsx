import { useRef, useState } from "react";
import type { DragEvent } from "react";
import { LayoutGrid, MessageSquare, Settings, X } from "lucide-react";
import { agentLabel } from "../catalog";
import { LanguageSwitch } from "./language-switch";
import { SkinSwitch } from "./skin-switch";
import { useT } from "../i18n/locale";
import "./tabbar.css";

interface TabBarProps {
  tabNames: string[];
  /** 身份名 → 界面标题（显示名，缺省回退身份名）。tab 上显示哪一个都跟着它，不另算一套。 */
  titles?: Record<string, string>;
  activeName: string | null;
  /** Agent names with a running session; a tab shows a pulsing dot so background work is visible. */
  runningAgents: Set<string>;
  /** 「设置」那一页是不是正在看（决定它的高亮，也决定「全部」是否还算当前页）。 */
  settingsActive: boolean;
  onSelectHome: () => void;
  /** 打开「设置」页（`#/settings`）—— 与 agent tab 平级的另一页，不是首页的子页。 */
  onOpenSettings: () => void;
  /** 打开「反馈」弹窗。入口放在这一簇而不是某个页的顶栏：反馈对**任何**页都成立。 */
  onOpenFeedback: () => void;
  onSelect: (name: string) => void;
  onClose: (name: string) => void;
  /** 拖到 `target` 的前面（`after=false`）或后面（`after=true`）。「全部」那一页固定在头，不参与排序。 */
  onReorder: (dragged: string, target: string, after: boolean) => void;
}

/** 落点在目标的左半还是右半 —— 决定是插到它前面还是后面。 */
const dropAfter = (event: DragEvent<HTMLElement>): boolean => {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientX > rect.left + rect.width / 2;
};

export function TabBar({ tabNames, titles, activeName, runningAgents, settingsActive, onSelectHome, onOpenSettings, onOpenFeedback, onSelect, onClose, onReorder }: TabBarProps) {
  const t = useT();
  /**
   * 拖动中的 tab。state 只用来上样式，判定走 ref：`dragover` 可能在任何一次重渲染之前就到达，
   * 那时候读 state 还是旧值（null），整个拖放会静默失效。
   */
  const draggedRef = useRef<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ name: string; after: boolean } | null>(null);
  const clear = () => { draggedRef.current = null; setDragging(null); setDropTarget(null); };
  const setDrag = (event: DragEvent<HTMLElement>, name: string) => {
    draggedRef.current = name;
    setDragging(name);
    event.dataTransfer.effectAllowed = "move";
    // 有些浏览器（含 Firefox）不设 data 就不开始拖。
    event.dataTransfer.setData("text/plain", name);
  };
  return (
    <div className="tab-bar">
      {/* tab 条：可横滚。它只装「页」（全部 / 各个智能体 / 设置），右侧那簇是控件，不跟着滚。 */}
      <div className="tab-strip">
        <button className={`tab ${activeName === null && !settingsActive ? "active" : ""}`} onClick={onSelectHome} title={t("tabbar.allAgents")}>
          <LayoutGrid size={14} />
          <span>{t("tabbar.all")}</span>
        </button>
        {tabNames.map((name) => {
          const isDropTarget = dropTarget?.name === name && dragging !== null && dragging !== name;
          return (
            <button
              className={`tab ${activeName === name ? "active" : ""}${dragging === name ? " dragging" : ""}${isDropTarget ? (dropTarget!.after ? " drop-after" : " drop-before") : ""}`}
              key={name}
              draggable
              onDragStart={(event) => setDrag(event, name)}
              onDragOver={(event) => {
                const from = draggedRef.current;
                if (!from || from === name) return; // 拖到自己身上：不认，也不改样式
                event.preventDefault(); // 不 preventDefault 就没有 drop
                event.dataTransfer.dropEffect = "move";
                // 左右半边必须在事件派发期间就读 —— React 派发完会把 `currentTarget` 置空（上面 setState 的
                // 更新函数是稍后才跑的，那时候读就是 null，一读就抛）。
                const after = dropAfter(event);
                setDropTarget((prev) => prev && prev.name === name && prev.after === after ? prev : { name, after });
              }}
              onDrop={(event) => {
                event.preventDefault();
                const from = draggedRef.current;
                if (from && from !== name) onReorder(from, name, dropAfter(event));
                clear();
              }}
              onDragEnd={clear}
              onClick={() => onSelect(name)}
            >
              {runningAgents.has(name) && <span className="run-dot" role="img" aria-label={t("tabbar.running")} title={t("tabbar.running")} />}
              <span>{titles?.[name] ?? agentLabel(name)}</span>
              <span
                className="tab-close"
                role="button"
                title={t("tabbar.close")}
                onClick={(event) => { event.stopPropagation(); onClose(name); }}
              >
                <X size={12} />
              </span>
            </button>
          );
        })}
      </div>
      {/* 右侧：两枚「偏好」图标。设置是**一页**（点开就在内容区，与 agent tab 平级、高亮可辨），
          换肤是一个下拉（不改任何数据，只是换个配色）。它们原来挤在首页顶栏里，跟「导入/创建」
          两个动作混在一起，导航与操作不分；搬到 tab 栏后，导航只剩这一条，任何一层都点得到。

          为什么是**无文字、无底、无框**的两枚图标：这里一不是导航（不用文字说清去哪，齿轮/调色板
          是通用符号），二不是主操作（抢视觉没必要）。带边框的药丸跟旁边那排**页签**长得太像，
          会让人以为它俩也是页；图标落在一列页签的右端、只在悬停/当前时才浮出一层浅底，才读得出
          「这俩是控件，不是页」。名字进 aria-label 与 title —— 对读屏和悬停提示都还在。

          这里**不再有「帮助」**：那一枚是「跳去一整页」（会把当前对话顶掉），跟设置/换肤这两个
          只改程序行为的控件不是一类；纯图标又没说清是导航，卡住的人不会去猜那个问号。
          帮助唯一的家在侧栏左下（见 `app.tsx` 的 footerLinks），首页由页脚一行兜住。 */}
      <div className="tab-bar-actions">
        {/* 反馈与设置/换肤同类：都是「跟哪一页无关」的控件，所以放在这一簇的最左，而不是
            某个页的顶栏里 —— 之前它在对话页头部，跟运行时、模型、刷新、继承挤在一排，
            既是全局入口却只在对话页出现，又跟「刷新当前页」这种就地动作混在一起。 */}
        <button
          className="tab-feedback"
          type="button"
          aria-label={t("tabbar.feedback")}
          title={t("tabbar.feedbackTitle")}
          onClick={onOpenFeedback}
        >
          <MessageSquare size={15} />
        </button>
        <button
          className={`tab-settings${settingsActive ? " active" : ""}`}
          type="button"
          aria-current={settingsActive ? "page" : undefined}
          aria-label={t("tabbar.settings")}
          title={t("tabbar.settingsTitle")}
          onClick={onOpenSettings}
        >
          {/* 齿轮（`Settings`），不是滑块（`Settings2`）：这一枚代表「设置」这一页，齿轮是最通用的那个符号。 */}
          <Settings size={16} />
        </button>
        <SkinSwitch />
        {/* 语言在最右（贴着窗口右上角）：它是「当前界面是什么语言」的一枚状态标签兼开关，
            切一次就换、没有菜单。以前它占着设置页的第一段，别人问「怎么切英文」。 */}
        <LanguageSwitch />
      </div>
    </div>
  );
}

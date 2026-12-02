import { useEffect, useState, type ReactNode } from "react";
import { useT } from "../i18n/locale";

/**
 * 设置页的一段（全平台设置与单个智能体的设置共用）。
 *
 * 以前是「一个 h2 + 一张卡 + 卡后一段灰字」，标题和说明分家、也不好在长页面里定位；
 * 现在统一成：左侧一枚图标 + 标题 + 一句话说明，下面是卡片，末尾才是补充说明。
 * `id` 供页面侧边的目录跳转（`scrollIntoView`，不走 hash——路由本身就是 hash）。
 */
export function SettingsSection({ id, icon, title, desc, note, children }: {
  id?: string;
  icon?: ReactNode;
  title: string;
  desc?: ReactNode;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="settings-section" id={id}>
      <header className="settings-head">
        {icon && <span className="settings-icon" aria-hidden="true">{icon}</span>}
        <div className="settings-head-text">
          <h2>{title}</h2>
          {desc && <p>{desc}</p>}
        </div>
      </header>
      {children}
      {note && <p className="settings-note">{note}</p>}
    </section>
  );
}

/** 目录里的一项。`icon` 只作图示（`aria-hidden`），文字仍然是唯一的语义来源。 */
export interface SettingsNavItem {
  id: string;
  label: string;
  icon?: ReactNode;
  /** 给「跳去另一页」的项（目前只有帮助）：有它就不再是滚动，而是真的换页。 */
  href?: string;
}

/**
 * 一行设置的**标题**（卡片里的 `setting-row` 用）。
 *
 * 为什么不每行都摆图标：图标一多就成装饰墙，用户读形状不读字。所以由调用方决定给不给，
 * 给了就统一套一层 22px 的圆角底 —— 行与行的图标方阵才会对齐；不给就是原来的纯文字。
 *
 * 放在这里而不是各页各写一份：全平台设置、升级面板、智能体设置都用同一份度量。
 */
export function SettingLabel({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <span className="setting-label">
      {icon && <span className="setting-label-icon" aria-hidden="true">{icon}</span>}
      {children}
    </span>
  );
}

/**
 * 长设置页左侧的目录：按钮点一下滚到对应段，不改 URL（路由用的是 hash）。
 *
 * `href` 的一项不滚而是**真的跳走**：目录末项是「帮助与诊断 →」，它属于另一页。以前帮助只有一个
 * 侧栏图标可点，卡住的人不会去猜那个问号（见 `components/tabbar.tsx` 的同一条原则），所以这里留
 * 一行带文字的常驻入口——在设置里找不到想要的东西时，它就是出口。
 *
 * **当前段有选中态**：一屏只看得见一段多一点，目录却不跟着走的话，用户既不知道自己现在在哪一段，
 * 也看不出这目录是可点的。选中判定不用 IntersectionObserver（段落高度差很大时比例阈值不可靠），
 * 直接按「顶端已越过参考线的最后一段」算，滚动时算一次——8 段，代价可以忽略。
 */
export function SettingsNav({ items }: { items: SettingsNavItem[] }) {
  const t = useT();
  const jump = (id: string): void => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  // 依赖用 id 串而不是 items 数组本身：上层每次渲染都会新建数组，按引用依赖会每帧重订阅。
  const key = items.map((item) => item.id).join(",");
  const [activeId, setActiveId] = useState<string | null>(items.find((item) => !item.href)?.id ?? null);

  useEffect(() => {
    const sections = items.filter((item) => !item.href).map((item) => document.getElementById(item.id)).filter((el): el is HTMLElement => Boolean(el));
    if (!sections.length) return;
    // 参考线：tab 栏 46 + 内容区上留白。段顶一旦越过它，就算「用户正看着这一段」。
    const LINE = 140;
    const update = (): void => {
      let current = sections[0].id;
      for (const el of sections) if (el.getBoundingClientRect().top <= LINE) current = el.id;
      setActiveId(current);
    };
    const scroller = scrollParent(sections[0]);
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      scroller.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
    // items 只按 id 变化重订阅（见上面的 key）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return (
    <nav className="settings-nav" aria-label={t("settings.navLabel")}>
      {items.map((item) => {
        const body = <>
          {item.icon && <span className="settings-nav-icon" aria-hidden="true">{item.icon}</span>}
          <span>{item.label}</span>
        </>;
        return item.href
          ? <a key={item.id} href={item.href}>{body}</a>
          : <button key={item.id} type="button" className={activeId === item.id ? "active" : undefined} aria-current={activeId === item.id ? "true" : undefined} onClick={() => jump(item.id)}>{body}</button>;
      })}
    </nav>
  );
}

/** 最近的、真的能滚的祖先（设置页在「全部」层挂在 `.home-content`，在智能体层挂在 `.page-content`）。 */
function scrollParent(from: HTMLElement): HTMLElement | Window {
  for (let node = from.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (/(auto|scroll)/.test(overflowY) && node.scrollHeight > node.clientHeight + 4) return node;
  }
  return window;
}

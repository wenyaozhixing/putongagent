import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { useT } from "../i18n/locale";

/**
 * 「帮助 / 关于 / 法务 / 开源许可」这几页共用的外壳。
 *
 * 它们都是**平台级**页面（不属于某个智能体），所以走「全部」那一层的版式：`home-shell` +
 * 顶栏 + 内容区，与设置页对齐。顶栏左边一枚「返回」，右边留给调用方放动作。
 *
 * 为什么返回用 `history.back()`：这些页的入口既在首页（帮助图标），也在某个智能体的侧栏里
 * （「帮助与关于」）。从智能体里点进来，退回去该回到那个智能体，而不是被扔回「全部」。
 */
export function PageShell({ title, subtitle, actions, children }: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  const back = (): void => {
    // 直接粘贴链接进来时没有可退的历史，退到「全部」。
    if (window.history.length > 1) window.history.back();
    else window.location.hash = "#/";
  };
  return (
    <div className="shell home-shell">
      <header className="topbar">
        <div className="topbar-left product-page-head">
          <button className="secondary" type="button" onClick={back}><ArrowLeft size={14} /> {t("pageShell.back")}</button>
          <h2>{title}</h2>
          {subtitle && <span>{subtitle}</span>}
        </div>
        {actions && <div className="topbar-actions">{actions}</div>}
      </header>
      {/* 内容宽度由 .home-content-inner 收口：滚动区本身要铺满整窗，滚动条才会贴在窗口最右边。 */}
      <main className="home-content"><div className="home-content-inner">{children}</div></main>
    </div>
  );
}

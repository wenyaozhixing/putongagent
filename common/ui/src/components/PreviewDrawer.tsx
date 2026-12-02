import { useCallback, useEffect, useRef, useState } from "react";
import { AppWindow, ChevronLeft, ChevronRight, Download, ExternalLink, Maximize2, Minimize2, RefreshCw, X } from "lucide-react";
import { api, attachmentUrl, localFileUrl, panelFileUrl } from "../api";
import { useT } from "../i18n/locale";
import { MarkdownUncached } from "./Markdown";
import { locksScripts, PREVIEW_TEXT_LIMIT, previewKind, readableSize } from "../preview";
import { previewStore, openLocalPath, usePreviewNav, usePreviewTarget, urlTarget, type PreviewTarget } from "../preview-store";
import type { AttachmentMeta, LocalFileMeta } from "../types";

/**
 * 右侧预览抽屉：回答里产出的东西在**第二块屏幕**上打开。
 *
 * 三条硬约束（都是设计 31 里踩过坑才写下的）：
 *
 * 1. **宽度不进会话状态**：拖动时每一帧都重渲染整列消息/输入框是真实卡顿，所以宽度只写在自己身上
 *    （CSS 变量 + 内联 width），并 localStorage 记住。
 * 2. **加列还是覆盖看容器宽度，不看视口**：侧栏固定 264px，用 `@media` 判视口会在 1101–1263 之间
 *    把聊天正文压到 320px 出头。
 * 3. **自动刷新只探测当前这一个文件**：1.5s 一次 `/meta`（只 stat），抽屉关掉、页面隐藏、文件没了
 *    立刻停——不做常驻监听。
 */

const META_POLL_MS = 1500;
/** 检测到变化后等一小会儿再看一眼：Agent 写大文件时中间态是截断的，别把半页画上去。 */
const SETTLE_MS = 500;
const SETTLE_TRIES = 6;
const MIN_WIDTH = 320;
/** 聊天列的最小宽度：低于它就不是"一边聊一边看"了。 */
const MIN_CHAT = 640;
const MAX_WIDTH = 760;
const OVERLAY_BELOW = 1000;
const SHEET_BELOW = 560;
/** 父页面（`PreviewDrawer`）认的消息类型，与服务端 `preview-link.ts` 里注入的那段共用这一个字符串。 */
const PREVIEW_LINK_MESSAGE = "proto-agent:preview-link";
const WIDTH_KEY = "proto-agent:preview-width";
const AUTO_KEY = "proto-agent:preview-autorefresh";

/** `agent` = 当前这一页属于谁：抽屉按 Agent 分桶，切回来各自还原（见 preview-store.ts）。 */
export function PreviewDrawer({ agent, locked = false }: { agent: string; locked?: boolean }) {
  const target = usePreviewTarget(agent);
  return target ? <Drawer agent={agent} target={target} locked={locked} key={`${target.source}:${target.sessionId}:${target.id ?? target.filePath ?? target.href ?? target.url ?? ""}`} /> : null;
}

/** 服务端说这个网址拒绝被嵌 → `false`；拿不到结论 → `true`（照旧在抽屉里开，那条路至少有“在新标签打开”的按钮）。 */
async function canEmbedUrl(href: string): Promise<boolean> {
  try {
    return (await api.previews.embed(href)).embeddable;
  } catch {
    return true;
  }
}

type Mode = "side" | "overlay" | "sheet";

function Drawer({ target, agent, locked }: { target: PreviewTarget; agent: string; locked: boolean }) {
  const t = useT();
  const nav = usePreviewNav(agent);
  // 本机文件与网址的 `mime` 都不是开抽屉时就有的：文件要问一次 `/api/local-file/meta`（服务端是唯一的
  // 类型判定点），网址一律当 HTML 文档。`kind` 因此要在拿到 meta 之后再算。
  const isAttachment = target.source === "attachment";
  const isPanel = target.source === "panel";
  const isFile = target.source === "file";
  const isUrl = target.source === "url";
  /**
   * 锁着的 Agent：属它范围的附件/面板不能在抽屉里读。
   *
   * `iframe` 的导航请求带不了 `x-agent-token`，服务端 `app.ts` 的锁会回 401——用户看到的是一坨原始 JSON。
   * **不能**把令牌拼进 `?token=`：被预览的页面能读自己的 `location.href`，那就等于把解锁令牌交给页面（设计 31 §7
   * 已定「不做一次性 ticket」）。所以这条就是比特设计里写的降级：说清原因 + 用能带头的两条出口。
   */
  const lockedOut = locked && (isAttachment || isPanel);
  const base = isAttachment ? attachmentUrl(target.sessionId, target.id!)
    : isPanel ? panelFileUrl(target.agent ?? agent, target.id!, target.entry)
    : isFile ? localFileUrl(target.filePath ?? "")
    : isUrl ? target.href ?? ""
    : target.url ?? "";
  // `?inline=1` 才走"可内嵌"的那条通道（摘掉 X-Frame-Options、换预览 CSP、允许 Range）。
  // 面板 / 本机文件路由自己就允许内嵌（响应头里是自己的 CSP），不要这个参数。
  // 锁着的 Agent 那条路已经把 `?token=` 拼上去了，这里不能无脑再加一个 `?`。
  const inlineUrl = isAttachment ? `${base}${base.includes("?") ? "&" : "?"}inline=1` : base;

  const rootRef = useRef<HTMLDivElement | null>(null);
  /** 当前这个预览 iframe（桥接消息靠它认来源）。 */
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const etagRef = useRef<string | undefined>(undefined);

  const [width, setWidth] = useState(() => readNumber(WIDTH_KEY));
  const [layoutWidth, setLayoutWidth] = useState(0);
  const [mode, setMode] = useState<Mode>("side");
  const [full, setFull] = useState(false);
  const [auto, setAuto] = useState(() => readFlag(AUTO_KEY, true));
  const [version, setVersion] = useState(0);
  // 附件与本机文件同一份形状（都只要 mime/size/etag 这些），差异在 `id` 与 `path` 上。
  const [meta, setMeta] = useState<AttachmentMeta | LocalFileMeta | null>(null);
  const [missing, setMissing] = useState(false);
  const [stale, setStale] = useState(false);
  const [body, setBody] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  /** 网址迟迟不出图像：正常应已被服务端探测拦下，这里是探测失准时的兼底（拿不准就进了抽屉）。 */
  const [slow, setSlow] = useState(false);
  // 本机文件：`mime` / 大小从服务端取一次；`null` = 还没回来（抽屉先显加载骨架）。
  const [fileReady, setFileReady] = useState(!isFile);
  const kind = isUrl ? "html" : previewKind(isFile ? meta?.mime ?? "" : target.mime);
  /** 本机路径是个文件夹：抽屉里没有“预览一个目录”这回事，给一个交给文件管理器的出口。 */
  const isDir = isFile && Boolean((meta as LocalFileMeta | null)?.isDirectory);

  const autoRef = useRef(auto);
  autoRef.current = auto;
  // 版本号只加在**我们自己的**地址上：给外部网址多塞一个 `?v=` 就是改人家的查询串。
  const src = isUrl ? inlineUrl : `${inlineUrl}${inlineUrl.includes("?") ? "&" : "?"}v=${version}`;
  const maxWidth = layoutWidth ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, layoutWidth - MIN_CHAT)) : MAX_WIDTH;

  // --- 预览页里的外链：就地换页（用户 2026-11-17：「可以都这样吗」）-------------------------
  //
  // 沙箱 iframe 不给 `allow-popups`（设计 31/32），页面里 `target="_blank"` 的外链被浏览器静默拦掉，
  // 用户看到的是「点了没反应」。服务端在 HTML 预览里注入了一段桥接（`server/preview-link.ts`），
  // 把点击回传到父页面；这里接住，换掉抽屉里的目标——与 Markdown 里的链接行为一致。
  //
  // 只认 `event.source === 自己这个 iframe` 的内容窗口：平台上可能同时有多个 iframe，凭类型字符串
  // 谁都能发一条；认来源才能保证改的是“我正在看的这一页”的导航。
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: unknown; href?: unknown } | null;
      if (!data || data.type !== PREVIEW_LINK_MESSAGE || typeof data.href !== "string") return;
      const href = data.href;
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const next = urlTarget(href);
      if (!next) return;
      // 文件夹链接（预览页里点到的）：直接交给文件管理器，不拿一个“预览不了”的目录换掉正在看的这一页。
      if (next.source === "file") { void openLocalPath(next.filePath ?? ""); return; }
      // 被对方拒框的页面在 iframe 里只会是一张空白，浏览器不给任何信号——先问服务端，不能嵌就用新标签开。
      void (async () => {
        if (!(await canEmbedUrl(href))) { window.open(href, "_blank", "noopener,noreferrer"); return; }
        previewStore.open({ ...next, agent });
      })();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [agent]);

  // --- 容器宽度 → 形态（加列 / 覆盖层 / 全屏 sheet）------------------------
  useEffect(() => {
    const container = rootRef.current?.parentElement;
    if (!container) return;
    const apply = (value: number): void => {
      setLayoutWidth(value);
      setMode(value < SHEET_BELOW ? "sheet" : value < OVERLAY_BELOW ? "overlay" : "side");
      setWidth((current) => (current ? current : Math.min(value * 0.42, MAX_WIDTH)));
    };
    apply(container.clientWidth);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) apply(entry.contentRect.width);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // --- 焦点：打开时把焦点放进抽屉 -----------------------------------------------
  // 关闭时**不再**把焦点还给触发它的那张卡片：用户是用鼠标点的，还回去会让那张卡片凭空
  // 空出一圈可见焦点环（tile:focus-visible），看着像「莫名选中了某个元素」（2026-11-17 用户反馈）。
  // Esc 关抽屉不依赖焦点位置（下面的处理器挂在 window 上），所以不给回位也不会失灵。
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // --- Esc 只关最上层（大图灯箱开着时别把两个一起关掉）-------------------------
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector(".image-lightbox")) return;
      event.preventDefault();
      event.stopPropagation();
      previewStore.close(agent);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // --- Alt+← / Alt+→：抽屉自己的前进后退（不抢浏览器/页面的其他快捷键）----------------
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      if (event.key === "ArrowLeft") previewStore.back(agent);
      else previewStore.forward(agent);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [agent]);

  // 网址的"拒框"没有任何事件可听（浏览器只给我们一个空白 iframe），只能按时间去猜。
  useEffect(() => {
    if (!isUrl || loaded) return;
    const timer = window.setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(timer);
  }, [isUrl, loaded, version]);

  const applyChange = useCallback(() => {
    setStale(false);
    setVersion((current) => current + 1);
    setLoaded(false);
  }, []);

  const applyChangeRef = useRef(applyChange);
  applyChangeRef.current = applyChange;

  // --- 变更探测：只针对消息上的附件，抽屉关掉/页面隐藏/文件没了就停 ------------
  useEffect(() => {
    if (!isAttachment || !target.id) return;
    let cancelled = false;
    let timer: number | undefined;
    const schedule = (): void => { if (!cancelled) timer = window.setTimeout(poll, META_POLL_MS); };
    const poll = async (): Promise<void> => {
      if (document.hidden) { schedule(); return; }
      try {
        const next = await api.sessions.attachmentMeta(target.sessionId, target.id!);
        if (cancelled) return;
        setMeta(next);
        if (etagRef.current === undefined) { etagRef.current = next.etag; schedule(); return; }
        if (next.etag !== etagRef.current) {
          const settled = await settle(target.sessionId, target.id!, next.etag);
          if (cancelled) return;
          if (settled !== etagRef.current) {
            etagRef.current = settled;
            // 关掉自动更新时只挂一条提示，不擅自刷新：用户可能正看着一段、或在选中复制。
            if (!autoRef.current) setStale(true);
            else applyChangeRef.current();
          }
        }
      } catch (error) {
        if (cancelled) return;
        // 文件没了：停轮询，抽屉切"文件已不在"，不自动关闭（用户可能只是删了个旧的）。
        if ((error as { status?: number }).status === 404) { setMissing(true); return; }
      }
      schedule();
    };
    schedule();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [isAttachment, target.sessionId, target.id, kind]);

  // --- 本机文件：先问一次类型（服务端是唯一的类型判定点）--------------------------
  useEffect(() => {
    if (!isFile || !target.filePath) return;
    let cancelled = false;
    void (async () => {
      try {
        const next = await api.localFile.meta(target.filePath!);
        if (cancelled) return;
        setMeta(next);
        setFileReady(true);
      } catch (error) {
        if (cancelled) return;
        // 404 = 文件不在了；403 = 不是本机请求（局域网打开）或是被拒的路径。
        const status = (error as { status?: number }).status;
        if (status === 404) setMissing(true);
        else setFailed(true);
        setFileReady(true);
      }
    })();
    return () => { cancelled = true; };
  }, [isFile, target.filePath, version]);

  // --- 文本/Markdown 的内容（HTML 走 iframe，不需要这一段）-------------------
  useEffect(() => {
    if (!(isAttachment || isFile) || (kind !== "text" && kind !== "markdown")) return;
    let cancelled = false;
    void (async () => {
      try {
        // 先 Range 取前 512KB：路由支持 206，一个 20MB 的 .md 不会整个进内存再截断。
        const response = await fetch(`${inlineUrl}${inlineUrl.includes("?") ? "&" : "?"}v=${version}`, { headers: { range: `bytes=0-${PREVIEW_TEXT_LIMIT - 1}` }, cache: "no-cache" });        if (!response.ok) { if (!cancelled && response.status === 404) setMissing(true); return; }
        const text = await response.text();
        if (cancelled) return;
        setBody(text);
        setTruncated(response.status === 206);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [isAttachment, isFile, kind, inlineUrl, version]);

  const close = (): void => previewStore.close(agent);
  /**
   * 手动刷新 = 真的重来一次。
   *
   * 只重置 `loaded` 是不够的：先前点了一个不存在的文件（`missing`）或嵌了个拒框的站点（`failed`），
   * 之后条件满足了，抽屉却还停在那个结论上——用户看到的按钮就成了"点了没反应"。
   */
  const refresh = (): void => {
    setStale(false);
    setLoaded(false);
    setMissing(false);
    setFailed(false);
    setSlow(false);
    setVersion((current) => current + 1);
  };
  const toggleAuto = (): void => {
    const next = !auto;
    setAuto(next);
    writeFlag(AUTO_KEY, next);
  };
  const download = (): void => {
    const link = document.createElement("a");
    link.href = isAttachment ? base : src;
    link.download = target.name;
    link.click();
  };
  const openWithSystem = async (): Promise<void> => {
    if (!isAttachment || !target.id) return;
    try {
      const result = await api.sessions.openAttachment(target.sessionId, target.id);
      if (!result.opened) download();
    } catch { download(); }
  };
  /** 本机路径（文件或文件夹）交给系统：文件夹 → 文件管理器，文件 → 默认程序。 */
  const openLocal = async (): Promise<void> => {
    if (!isFile || !target.filePath) return;
    await api.localFile.open(target.filePath).catch(() => undefined);
  };
  const newTab = (): void => {
    window.open(inlineUrl, "_blank", "noopener,noreferrer");
  };

  // --- 拖宽（只在加列形态可用；触屏上横向拖拽会和返回手势打架）----------------
  const dragging = useRef(false);
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (mode !== "side") return;
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragging.current) return;
    const right = (rootRef.current?.parentElement?.getBoundingClientRect().right ?? window.innerWidth);
    const next = Math.min(Math.max(right - event.clientX, MIN_WIDTH), maxWidth);
    setWidth(next);
  };
  const onPointerUp = (): void => {
    if (!dragging.current) return;
    dragging.current = false;
    writeNumber(WIDTH_KEY, width);
  };
  const onHandleKey = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    // 抽屉在右边：向左（ArrowLeft）＝变宽。步长按键盘习惯给 32px。
    const next = Math.min(Math.max(width + (event.key === "ArrowLeft" ? 32 : -32), MIN_WIDTH), maxWidth);
    setWidth(next);
    writeNumber(WIDTH_KEY, next);
  };

  const style = mode === "side"
    ? { width: full ? layoutWidth : width || undefined }
    : {};

  const header = (
    <div className="preview-drawer-head">
      {/* 后退/前进：抽屉里的每次换页都是「导航」（页面内点链接、点另一个文件），像浏览器那样能回去。
          一格都没有就画成禁用而不是隐藏：按钮一跳出来一跳出去比灰着更让人以为坏了。 */}
      <button type="button" className="icon-button preview-nav" onClick={() => previewStore.back(agent)} disabled={!nav.canBack} title={t("preview.back")} aria-label={t("preview.back")}>
        <ChevronLeft size={15} />
      </button>
      <button type="button" className="icon-button preview-nav" onClick={() => previewStore.forward(agent)} disabled={!nav.canForward} title={t("preview.forward")} aria-label={t("preview.forward")}>
        <ChevronRight size={15} />
      </button>
      <span className="preview-drawer-name" title={target.name}>{target.name}</span>
      <span className="preview-drawer-meta">
        {target.source === "snippet" ? t("preview.kind.snippet")
          : isPanel ? t("preview.kind.panel")
          : isUrl ? t("preview.kind.url")
          : readableSize(meta?.size ?? 0)}
      </span>
      <div className="preview-drawer-actions">
        {isAttachment && (kind === "html" || kind === "text" || kind === "markdown") && (
          <button type="button" className="icon-button" onClick={toggleAuto} aria-pressed={auto} title={t("preview.autoRefresh")} aria-label={t("preview.autoRefresh")}>
            <span className={`preview-auto-dot${auto ? " is-on" : ""}`} aria-hidden="true" />
          </button>
        )}
        {/* 新标签与"用本机程序打开"直接外露：抽屉是预览（方便看），真正动手时用户要的是原样打开。
            文件夹没有“在新标签/下载”这回事（字节流路由对目录回 400），不给这两个按钮。 */}
        {!isDir && (
          <button type="button" className="icon-button" onClick={newTab} title={t("preview.newTab")} aria-label={t("preview.newTab")}>
            <ExternalLink size={15} />
          </button>
        )}
        {isAttachment && (
          <button type="button" className="icon-button" onClick={() => void openWithSystem()} title={t("chat.attachment.openWithApp")} aria-label={t("chat.attachment.openWithApp")}>
            <AppWindow size={15} />
          </button>
        )}
        {/* 面板不做变更探测（它不落盘成“一个附件”那样的一条消息），所以刷新按钮对它常显：
            否则自动更新开着就等于没有任何手动刷新的办法。 */}
        {(!auto || isPanel || isFile || isUrl) && (
          <button type="button" className="icon-button" onClick={refresh} title={t("preview.refresh")} aria-label={t("preview.refresh")}>
            <RefreshCw size={15} />
          </button>
        )}
        <button type="button" className="icon-button" onClick={() => setFull((value) => !value)} title={full ? t("preview.exitFull") : t("preview.fullScreen")} aria-label={full ? t("preview.exitFull") : t("preview.fullScreen")}>
          {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        {!isPanel && !isUrl && !isDir && (
          <button type="button" className="icon-button" onClick={download} title={t("chat.attachment.download")} aria-label={t("chat.attachment.download")}>
            <Download size={15} />
          </button>
        )}
        <button ref={closeRef} type="button" className="icon-button" onClick={close} title={t("preview.close")} aria-label={t("preview.close")}>
          <X size={16} />
        </button>
      </div>
    </div>
  );

  let content: React.ReactNode;
  if (lockedOut) {
    // 锁着的 Agent：字节要过服务端那道锁，而 iframe / 新标签都带不了令牌（解锁令牌也不会被拼进地址，
    // 见上面 `lockedOut` 那段）。与其把 401 JSON 画进抽屉，就说明白，并给一条**真能过锁**的出口：
    // 「用本机程序打开」走 `api.sessions.openAttachment`（XHR，带得上 `x-agent-token`）。
    content = (
      <div className="preview-panel">
        <strong>{t("preview.locked.title")}</strong>
        <p>{t("preview.locked.hint")}</p>
        <div className="preview-panel-actions">
          {isAttachment && <button type="button" className="preview-button primary" onClick={() => void openWithSystem()}>{t("chat.attachment.openWithApp")}</button>}
        </div>
      </div>
    );
  } else if (isFile && !fileReady) {
    // 类型还没问回来：别按 `unsupported` 先画一块"看不了"，那会在打开的一瞬间闪一下假结论。
    content = <div className="preview-loading" aria-hidden="true" />;
  } else if (missing) {
    content = (
      <div className="preview-panel">
        <strong>{t("preview.missing.title")}</strong>
        <p>{t("preview.missing.hint")}</p>
      </div>
    );
  } else if (isDir) {
    content = (
      <div className="preview-panel">
        <strong>{t("preview.directory.title")}</strong>
        <p>{t("preview.directory.hint")}</p>
        <div className="preview-panel-actions">
          <button type="button" className="preview-button primary" onClick={() => void openLocal()}>{t("preview.directory.open")}</button>
        </div>
      </div>
    );
  } else if (kind === "unsupported") {
    content = (
      <div className="preview-panel">
        <strong>{t("preview.unsupported.title")}</strong>
        <p>{t("preview.unsupported.hint")}</p>
        <div className="preview-panel-actions">
          {isAttachment && <button type="button" className="preview-button primary" onClick={() => void openWithSystem()}>{t("chat.attachment.openWithApp")}</button>}
          <button type="button" className="preview-button" onClick={download}>{t("chat.attachment.download")}</button>
        </div>
      </div>
    );
  } else if (kind === "html") {
    content = (
      <>
        {isAttachment && locksScripts(target.direction) && (
          <div className="preview-note" role="status">{t("preview.scriptsOff")}</div>
        )}
        {!loaded && !failed && <div className="preview-loading" aria-hidden="true" />}
        {isUrl && (failed || slow) && <div className="preview-note" role="status">{t("preview.urlNote")}</div>}
        {failed ? (
          <div className="preview-panel">
            <strong>{t("preview.failed.title")}</strong>
            {/* 网址加载不上是**对方**的 `X-Frame-Options` / `frame-ancestors` 拒框，我们这边能做只有给出口。 */}
            <p>{isUrl ? t("preview.urlNote") : t("preview.failed.hint")}</p>
            <div className="preview-panel-actions">
              <button type="button" className="preview-button primary" onClick={newTab}>{t("preview.newTab")}</button>
              {!isPanel && !isUrl && <button type="button" className="preview-button" onClick={download}>{t("chat.attachment.download")}</button>}
            </div>
          </div>
        ) : (
          <iframe
            ref={frameRef}
            className="preview-frame"
            title={target.name}
            src={src}
            // 网址的地址里不能塞 `&v=`（那是改人家的查询串），刷新只能靠重挂。
            key={isUrl ? version : undefined}
            /*
             * 附件不给 allow-same-origin → 不透明源：读不到平台存储与接口响应，`parent` 也不通。
             *
             * 面板反过来**要给**（用户 2026-11-16 定：「不要搞成完全隔离」）。不透明源会让
             * `style.css` / `app.js` / `data.json` 全加载不了，面板只能退化成一坨内联 HTML——那和
             * 代码块预览就没区别了。代价：面板能读 `parent.document` 与平台 `localStorage`。接受的理由
             * 是本机 Agent 本来就同一信任级别（有 shell、能读写工作区）；真正被收紧的是“这个显示面只跑
             * 同源脚本、不加载任何远程代码”（CSP 在服务端，见 `panelCsp()`）。
             */
            /*
             * 面板与本机文件同一档（都是这台机器上的东西，`style.css`/`app.js` 要能加载）；
             * **网址反过来不给 `allow-same-origin`**：跨站时这个 token 本来就不生效，而同源网址
             * （例如另一个本机平台）拿到它就是 opaque→同源，等于把平台 `localStorage` 交出去。
             * 多给 `allow-popups` 让站内新窗口能开；不给 `allow-top-navigation`，它改不了我们这一页。
             */
            sandbox={isUrl ? "allow-scripts allow-forms allow-popups"
              : isPanel || isFile ? "allow-scripts allow-same-origin allow-forms allow-popups"
              : "allow-scripts allow-forms"}
            referrerPolicy="no-referrer"
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
          />
        )}
      </>
    );
  } else if (kind === "markdown") {
    content = <div className="preview-doc">{body === null ? <div className="preview-loading" aria-hidden="true" /> : <MarkdownUncached text={body} />}</div>;
  } else if (kind === "text") {
    content = body === null
      ? <div className="preview-loading" aria-hidden="true" />
      : <pre className="preview-text">{body}</pre>;
  } else if (kind === "image") {
    content = <div className="preview-media"><img src={src} alt={target.name} /></div>;
  } else if (kind === "pdf") {
    content = <iframe className="preview-frame" title={target.name} src={src} />;
  } else if (kind === "audio") {
    content = <div className="preview-media"><audio src={src} controls preload="metadata" /></div>;
  } else {
    content = (
      <div className="preview-media">
        <video key={version} src={src} controls playsInline preload="metadata" onError={() => setFailed(true)} />
      </div>
    );
  }

  return (
    <>
      {mode !== "side" && <button type="button" className="preview-backdrop" aria-label={t("preview.close")} onClick={close} />}
      <aside
        ref={rootRef}
        className={`preview-drawer is-${mode}${full ? " is-full" : ""}`}
        style={style}
        role="complementary"
        aria-label={t("preview.title")}
      >
        {mode === "side" && !full && (
          <div
            className="preview-resize"
            role="separator"
            aria-orientation="vertical"
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={maxWidth}
            aria-valuenow={Math.round(width)}
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onKeyDown={onHandleKey}
          />
        )}
        {header}
        {stale && (
          <div className="preview-stale">
            <span>{t("preview.stale")}</span>
            <button type="button" onClick={refresh}>{t("preview.reload")}</button>
          </div>
        )}
        {truncated && <div className="preview-note" role="status">{t("preview.truncated", { size: readableSize(PREVIEW_TEXT_LIMIT) })}</div>}
        <div className="preview-body">{content}</div>
      </aside>
    </>
  );
}

/** 等文件写完再画：写大文件时中间态是截断的，抖一下就当新版本会闪一屏半成品。 */
async function settle(sessionId: string, id: string, expected: string): Promise<string> {
  let etag = expected;
  for (let attempt = 0; attempt < SETTLE_TRIES; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    const meta = await api.sessions.attachmentMeta(sessionId, id).catch(() => null);
    if (!meta) return etag;
    if (meta.etag === etag) return etag;
    etag = meta.etag;
  }
  return etag;
}

function readFlag(key: string, fallback: boolean): boolean {
  try { const value = localStorage.getItem(key); return value === null ? fallback : value === "1"; } catch { return fallback; }
}

function writeFlag(key: string, value: boolean): void {
  try { localStorage.setItem(key, value ? "1" : "0"); } catch { /* 隐私模式：忽略 */ }
}

function readNumber(key: string): number {
  try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; }
}

function writeNumber(key: string, value: number): void {
  try { localStorage.setItem(key, String(Math.round(value))); } catch { /* 同上 */ }
}

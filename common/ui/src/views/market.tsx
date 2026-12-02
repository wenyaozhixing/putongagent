import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CompositionEvent, type CSSProperties, type KeyboardEvent } from "react";
import { AlertTriangle, ArrowLeft, Bot, ChevronLeft, ChevronRight, Code, Download, LogIn, LogOut, MessageSquare, PenLine, RefreshCw, Search, Sparkles, Store, Wrench, X } from "lucide-react";
import { api, ApiError } from "../api";
import { tintForName, tintVars } from "../agents/appearance";
import { APP_PATHS } from "../product-meta";
import { ContentModal, ErrorBanner, date } from "../components/shared";
import { Markdown } from "../components/Markdown";
import { useT } from "../i18n/locale";
import type { MarketAccount, MarketCategory, MarketConfig, MarketDetail, MarketInstallResult, MarketItem, MarketUser } from "../types";
import { openExternal } from "../external";
import { MarketAuthorPanel, MarketLoginModal, type MarketAgentOption } from "./market-author";
import "../agents/AgentCatalog.css";
import "./market.css";

/**
 * 「全部 → 市场」：浏览市场里的 Agent，看详情，装到本机。
 *
 * 三层职责分得很清：
 * - 这个页面**什么都直连不到外网**：所有数据都来自 `/api/market/*`（服务端代理，走用户配的代理）。
 * - 安装也在服务端完成（下载 + 校验 + 导入）；这里只负责把「用户选了什么」说清楚。
 * - 默认**不覆盖**任何东西：撞名时服务端回 409，这里弹一次选择（推荐「改名安装」）。
 */

/** 搜索按回车才发请求：不再“边打边搜”（逐字发出去会把拼音也当查询词）。 */
/** `merge` = 更新：资产盖上来，本机的会话与记忆原地保留（记录丢了也能选到它）。 */
type Conflict = "replace" | "rename" | "merge";

interface ConflictAsk {
  slug: string;
  title: string;
  /** 撞到的本机 Agent（身份名 / 显示名），由服务端 `409 market_conflict` 给出。 */
  existing: string;
  /** 服务端已经下好的那个包的句柄：带上它重放，不用再下一遍。过期了服务端会让我们重来。 */
  pending?: string;
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/**
 * 卡片外观：同一套族色 / 微光机制（`agents/appearance.ts`），只是颜色由 slug 哈希决定。
 * 市场里没有「用户挑过的颜色」，所以不做存证——同一个商品每次看到都长一个样就够了。
 * 图标同理：固定几个里按 slug 取一个，避免一屏十几张卡全是同一个机器人头像。
 */
const GLYPHS = [Bot, Code, PenLine, Wrench, Sparkles, MessageSquare];

function tintStyle(seed: string): CSSProperties {
  const tint = tintVars(tintForName(seed));
  return { "--tile-tint": tint.background, "--tile-accent": tint.accent, "--tile-ink": tint.ink, "--tile-ring": tint.ring, "--tile-glow": tint.glow, "--tile-glow-deep": tint.glowDeep, "--tile-band": tint.tintBand, "--tile-band-deep": tint.tintBandDeep } as CSSProperties;
}

function glyphFor(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return GLYPHS[hash % GLYPHS.length];
}

/**
 * 金额展示：分 → 「¥9.90」。
 *
 * 只支持 CNY（上游 `currency` 恒为 CNY，别的币种会被拒收）：画一个「$9.90」而实际扣人民币，
 * 是这类界面最容易造成纠纷的地方，所以不退化成通用符号。
 */
function price(cents: number, currency = "CNY"): string {
  const amount = (cents / 100).toFixed(cents % 100 === 0 ? 0 : 2);
  return currency === "CNY" ? `¥${amount}` : `${amount} ${currency}`;
}

/** 字节数 → 人读的大小。市场里小包居多，一位小数够用。 */
function humanSize(bytes: number): string {
  if (!bytes) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export interface MarketPageProps {
  /** 装好一个 Agent 之后让上层重拉目录（新卡片要立刻出现）。 */
  onInstalled: () => void;
  /** 打开刚装好的 Agent（对话页）。 */
  onOpenAgent: (name: string) => void;
  /** 开关变了：首页顶栏的入口要跟着显隐（这里也能就地开启，不必绕去设置页）。 */
  onMarketChanged?: () => void;
  /** 本机目录：上架时在这里选要提交哪个 Agent（只传身份名与显示名）。 */
  agents: MarketAgentOption[];
}

export function MarketPage({ onInstalled, onOpenAgent, onMarketChanged, agents }: MarketPageProps) {
  const t = useT();
  const [config, setConfig] = useState<MarketConfig | null>(null);
  const [items, setItems] = useState<MarketItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [sort, setSort] = useState<"new" | "hot">("new");
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  /** 输入法拼写中（拼音还没落成汉字）：这时的 `text` 是 `qian d` 这种中间态，拿它去搜必然空。 */
  const [composing, setComposing] = useState(false);
  /** 当前分类 key；`null` = 全部。点同名分类再点一次就回到全部。 */
  const [category, setCategory] = useState<string | null>(null);
  /** 分类导航（上游给的 key/中文名/条数）。拉不到就空着——页面照常用，只是没有导航。 */
  const [categories, setCategories] = useState<MarketCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailSlug, setDetailSlug] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictAsk | null>(null);
  /** 非空 = 这批是离线快照（值是快照时间），界面上要说明「可能不是最新」。 */
  const [stale, setStale] = useState<string | null>(null);
  const [result, setResult] = useState<MarketInstallResult | null>(null);
  /** 关掉开关后再点「去设置」：不做跳转，直接把开关打开（少一次导航，也不丢当前搜索结果）。 */
  const [enabling, setEnabling] = useState(false);
  /**
   * 市场账号。`null` = 还没有答案（不渲染登录入口，避免闪一下登录按钮）。
   * 账号接口不受市场开关影响：作者关掉市场页也该能上架、能退出。
   */
  const [account, setAccount] = useState<MarketAccount | null>(null);
  /** `mine` = 作者自己的「我的上架」；未登录时页头不给这个切换。 */
  const [view, setView] = useState<"market" | "mine">("market");
  const [loginOpen, setLoginOpen] = useState(false);
  /** 用户还没对「会在本机跑哪些脚本」点过头（03#3）：服务端回 `market_scripts`，这里弹确认。 */
  const [scriptsAsk, setScriptsAsk] = useState<{ slug: string; title: string; scripts: string[]; unknown: boolean } | null>(null);
  /** 安装成功后 +1：详情弹窗据此重取，按钮从「安装」变成「打开」（02#10）。 */
  const [detailEpoch, setDetailEpoch] = useState(0);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  /**
   * 请求序号：先发的请求可能后到（上游与代理耗时抖动），迟到的响应用旧结果覆盖新结果，
   * 现场就是「搜「前端」第一遍空、再点一次才出来 5 个」——晚到的空结果把 5 个盖掉了。
   * 只认最后一次请求的响应，其余的到站即丢。
   */
  const requestId = useRef(0);
  const nextRequest = () => (requestId.current += 1);
  const isCurrent = (id: number) => alive.current && id === requestId.current;

  /**
   * 分类一行装不下（窗口窄、分类多）。滚动条藏了看不见，所以两侧各给一个箭头：
   * 只有该方向还有内容时才出箭头，滚到头就消失。
   */
  const railRef = useRef<HTMLElement | null>(null);
  const [rail, setRail] = useState({ left: false, right: false });
  const syncRail = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setRail((current) => (current.left === left && current.right === right ? current : { left, right }));
  }, []);
  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    syncRail();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncRail);
    observer?.observe(el);
    window.addEventListener("resize", syncRail);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncRail);
    };
  }, [syncRail, categories.length]);
  const scrollRail = (direction: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(240, el.clientWidth * 0.7), behavior: "smooth" });
  };

  // 搜索不再“边打边搜”：输入只改草稿（text），按回车才换成查询词（query）去请求。
  // 拼写中（拼音没上屏）按回车不算：那次回车是给输入法确认词用的，交出去的会是 `qian d`。
  const submitSearch = () => {
    if (composing) return;
    setQuery(text.trim());
  };

  // 清空草稿 = 取消搜索，马上回到全部结果（以前靠防抖自动归位，现在得显式给）。
  const clearSearch = () => {
    setText("");
    setQuery("");
  };

  useEffect(() => { void api.market.config().then(setConfig).catch(() => undefined); }, []);

  /**
   * 登录态：服务端会顺路问一次上游，被吊销就在这里回到未登录（01#2）。
   * 只在切换市场开关与点刷新时重拉，不轮询——变化一定是本页自己登录/退出。
   */
  const loadAccount = useCallback(async () => {
    try {
      const next = await api.market.account();
      if (!alive.current) return;
      setAccount(next);
      if (next.expired) setError(t("market.account.expired"));
    } catch {
      // 市场关着或离线：不显示账号，也不因此报错——浏览照样能用。
    }
  }, [t]);
  useEffect(() => { void loadAccount(); }, [loadAccount, config?.enabled]);

  const signedIn = account?.signedIn === true;
  /** 本地登出：上游吊销是尽力而为，本地不再留 token 就算退出了。 */
  const signOut = useCallback(() => {
    setAccount({ available: true, signedIn: false });
    setView("market");
  }, []);
  const logout = async () => {
    try {
      await api.market.logout();
    } catch (value) {
      // 上游吊销失败也要清本地状态：token 已经没用了，界面不能装作还在登录。
      if (alive.current) setError(message(value));
    } finally {
      signOut();
    }
  };
  const onSignedIn = (user: MarketUser) => {
    setAccount({ available: true, signedIn: true, user });
    setLoginOpen(false);
    setView("mine");
  };

  /**
   * 分类导航（02#2：以前只拉一次，拉失败就永远空着）。
   * 刷新按钮与开关切换都会重拉；失败就安静地留着上次那份，不挡浏览。
   */
  const loadCategories = useCallback(async () => {
    try {
      const data = await api.market.categories();
      if (alive.current) setCategories((data.items ?? []).filter((item) => item.count > 0));
    } catch {
      /* 拉不到就不显示导航——页面照常用。 */
    }
  }, []);
  useEffect(() => { if (config?.enabled !== false) void loadCategories(); }, [config?.enabled, loadCategories]);

  /**
   * 当前筛选条件：搜索词 + 排序 + 分类。**三处请求共用这一份**——
   * 各写各的很容易让「加载更多」丢掉分类，翻到第二页突然混进别的类目。
   */
  const filters = useMemo(() => ({
    ...(query ? { q: query } : {}),
    sort,
    ...(category ? { category } : {}),
  }), [query, sort, category]);

  const load = useCallback(async (options: { append?: boolean } = {}) => {
    const id = nextRequest();
    if (options.append) setLoadingMore(true); else setLoading(true);
    setError(null);
    try {
      const page = await api.market.list({ ...filters, ...(options.append && cursor ? { cursor } : {}) });
      // 序号变了 = 又开始了新一轮：这一份是旧筛选的结果，丢掉（02#1）。
      if (!isCurrent(id)) return;
      setStale(page.stale ? page.fetchedAt ?? "" : null);
      setItems((prev) => (options.append ? [...prev, ...page.items.filter((item) => !prev.some((old) => old.slug === item.slug))] : page.items));
      setCursor(page.nextCursor);
    } catch (value) {
      if (isCurrent(id)) setError(message(value));
    } finally {
      if (isCurrent(id)) { setLoading(false); setLoadingMore(false); }
    }
  }, [filters, cursor]);

  // 搜索词/排序/分类变了就从头拉（cursor 归零），不要在同一次里带上旧游标。
  const resetAndLoad = useCallback(async () => {
    const id = nextRequest();
    setCursor(null);
    setLoading(true);
    setError(null);
    try {
      const page = await api.market.list(filters);
      if (!isCurrent(id)) return;
      setStale(page.stale ? page.fetchedAt ?? "" : null);
      setItems(page.items);
      setCursor(page.nextCursor);
    } catch (value) {
      if (isCurrent(id)) setError(message(value));
    } finally {
      if (isCurrent(id)) setLoading(false);
    }
  }, [filters]);

  useEffect(() => { void resetAndLoad(); }, [resetAndLoad]);

  /**
   * 安装中每 2.5 秒同步一次进度。
   *
   * 大包要几十秒到几分钟，只有一个转圈会让人怀疑是不是卡死了；服务端本来就在列表响应里
   * 带 `installing: {received,total}`，照读即可——这里不再单独开一个轮询接口。
   * 只在这一段时间内覆盖 `items`（会丢掉已「加载更多」的页），装完 `install()` 会重新拉。
   */
  useEffect(() => {
    if (!installing) return;
    const timer = setInterval(() => {
      void api.market.list(filters)
        .then((page) => { if (alive.current) setItems(page.items); })
        .catch(() => undefined);
    }, 2500);
    return () => clearInterval(timer);
  }, [installing, filters]);

  const install = async (slug: string, onConflict?: Conflict, pending?: string, confirmScripts?: boolean) => {
    setInstalling(slug);
    setError(null);
    try {
      const done = await api.market.install(slug, onConflict, pending, confirmScripts);
      if (!alive.current) return;
      setConflict(null);
      setScriptsAsk(null);
      setResult(done);
      setDetailEpoch((value) => value + 1);
      onInstalled();
      await resetAndLoad();
    } catch (value) {
      if (!alive.current) return;
      if (value instanceof ApiError && value.code === "market_scripts") {
        // 脚本确认：这是最后一次问人「它会在你机器上跑什么」，点过头才继续（03#3）。
        const scripts = (value.details?.scripts as string[] | undefined) ?? [];
        setDetailSlug(null);
        setScriptsAsk({ slug, title: items.find((item) => item.slug === slug)?.title ?? slug, scripts, unknown: value.details?.unknown === true });
      } else if (value instanceof ApiError && value.code === "market_conflict") {
        const payload = value.details?.conflict as { existing?: string | null; identity?: string | null; display?: string | null; title?: string } | undefined;
        // 详情弹窗先让位：两个弹窗叠着，「选一个动作」会看不见自己选的是哪个包。
        setDetailSlug(null);
        const handle = value.details?.pending;
        setConflict({ slug, title: payload?.title ?? slug, existing: payload?.existing ?? payload?.identity ?? payload?.display ?? "", ...(typeof handle === "string" ? { pending: handle } : {}) });
      } else if (value instanceof ApiError && value.code === "market_pending_gone") {
        // 那个包已经被清掉了（服务重启或超过 30 分钟）：重来一次，这次会正常下载。
        await install(slug, onConflict);
        return;
      } else {
        setError(message(value));
      }
    } finally {
      if (alive.current) setInstalling(null);
    }
  };

  const enable = async () => {
    setEnabling(true);
    setError(null);
    try {
      const next = await api.market.setEnabled(true);
      if (!alive.current) return;
      setConfig(next);
      await onMarketChanged?.();
      await resetAndLoad();
    } catch (value) {
      if (alive.current) setError(message(value));
    } finally {
      if (alive.current) setEnabling(false);
    }
  };

  const empty = !loading && items.length === 0;
  const activeCategory = categories.find((item) => item.key === category);
  const sortOptions = useMemo(() => ([
    { id: "new" as const, label: t("market.sort.new") },
    { id: "hot" as const, label: t("market.sort.hot") },
  ]), [t]);

  return (
    <div className="shell home-shell">
      <main className="home-content">
        <div className="home-content-inner market">
          <header className="market-head">
            <div className="market-title">
              <a className="icon-button" href={APP_PATHS.home} title={t("market.back")}><ArrowLeft size={16} /></a>
              <span className="market-mark"><Store size={17} /></span>
              <h1>{t("market.title")}</h1>
            </div>
            <div className="market-head-actions">
              {view === "market" && (
                <>
              <label className="market-search">
                <Search size={14} aria-hidden="true" />
                <input
                  maxLength={80}
                  value={text}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setText(event.target.value)}
                  // 回车提交搜索；拼写中的回车交给输入法确认词，不提交（否则搜出去的是拼音）。
                  onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                    if (event.key === "Enter" && !composing) {
                      event.preventDefault();
                      submitSearch();
                    }
                  }}
                  onCompositionStart={() => setComposing(true)}
                  onCompositionEnd={(event: CompositionEvent<HTMLInputElement>) => {
                    setComposing(false);
                    setText((event.target as HTMLInputElement).value);
                  }}
                  placeholder={t("market.search")}
                  spellCheck={false}
                />
                {text && (
                  <button type="button" className="market-search-clear" onClick={clearSearch} aria-label={t("market.cancel")}><X size={13} /></button>
                )}
              </label>
              {/* 排序只有两项：分段控件比原生下拉少一次点击，也不用为它造一个弹层。 */}
              <div className="market-sort" role="group" aria-label={t("market.sort")}>
                {sortOptions.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={`market-sort-item${sort === option.id ? " active" : ""}`}
                    aria-pressed={sort === option.id}
                    onClick={() => setSort(option.id)}
                  >{option.label}</button>
                ))}
              </div>
              <button className={`icon-button market-refresh${loading ? " spinning" : ""}`} onClick={() => { void resetAndLoad(); void loadCategories(); void loadAccount(); }} disabled={loading} title={t("market.refresh")}><RefreshCw size={15} /></button>
                </>
              )}
              {/* 账号区：未配置市场账号（精简构建）时整块不渲染，别给一个点了报错的入口。 */}
              {account?.available && (
                signedIn ? (
                  <div className="market-account">
                    <span className="market-account-user" title={account.unverified ? t("market.account.unverified") : t("market.account.signedInAs", { email: account.user?.email ?? "" })}>
                      {account.user?.email ?? ""}
                    </span>
                    <button
                      type="button"
                      className={`market-tab${view === "mine" ? " active" : ""}`}
                      aria-pressed={view === "mine"}
                      onClick={() => setView((current) => (current === "mine" ? "market" : "mine"))}
                    >{view === "mine" ? t("market.author.back") : t("market.account.mine")}</button>
                    <button className="icon-button" title={t("market.account.logout")} aria-label={t("market.account.logout")} onClick={() => void logout()}><LogOut size={15} /></button>
                  </div>
                ) : (
                  <button className="secondary market-login" onClick={() => setLoginOpen(true)}><LogIn size={14} /> {t("market.account.loginButton")}</button>
                )
              )}
            </div>
          </header>

          {view === "mine" ? (
            <MarketAuthorPanel agents={agents} onSignedOut={signOut} />
          ) : (
          <>
          {/* 分类导航：名字用人话（上游 `name`），角标是该类商品数，与点进去的条数同口径。 */}
          {config?.enabled !== false && categories.length > 0 && (
            <div className={`market-category-rail${rail.left ? " can-left" : ""}${rail.right ? " can-right" : ""}`}>
              <nav
                ref={railRef}
                className="market-categories"
                aria-label={t("market.categories")}
                onScroll={syncRail}
              >
                <button
                  type="button"
                  className={`market-category${category === null ? " active" : ""}`}
                  aria-pressed={category === null}
                  onClick={() => setCategory(null)}
                >{t("market.category.all")}</button>
                {categories.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className={`market-category${category === item.key ? " active" : ""}`}
                    aria-pressed={category === item.key}
                    // 再点一次同一类 = 取消筛选，省掉一个「全部」的来回。
                    onClick={() => setCategory((current) => (current === item.key ? null : item.key))}
                  >
                    {item.name}
                    <span className="market-category-count">{item.count}</span>
                  </button>
                ))}
              </nav>
              {rail.left && (
                <button
                  type="button"
                  className="market-category-arrow left"
                  aria-label={t("market.categories.prev")}
                  onClick={() => scrollRail(-1)}
                ><ChevronLeft size={14} aria-hidden="true" /></button>
              )}
              {rail.right && (
                <button
                  type="button"
                  className="market-category-arrow right"
                  aria-label={t("market.categories.next")}
                  onClick={() => scrollRail(1)}
                ><ChevronRight size={14} aria-hidden="true" /></button>
              )}
            </div>
          )}

          {error && <ErrorBanner text={error} onClose={() => setError(null)} />}

          {/* 断网时服务端回落上次的快照：说出来，别让「停在上周的 60 条」看起来像今天的事实。 */}
          {stale !== null && (
            <p className="market-callout">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {t("market.stale", { at: stale ? date(stale) : "" })}
                {" "}
                {t("market.stale.sort", { sort: sortOptions.find((option) => option.id === sort)?.label ?? sort })}
              </span>
            </p>
          )}

          {config && !config.enabled && (
            <div className="market-off">
              <div>
                <strong>{t("market.disabled.title")}</strong>
                <p>{t("market.disabled.body")}</p>
              </div>
              <button className="secondary" onClick={() => void enable()} disabled={enabling}>{enabling ? t("market.enabling") : t("market.enable")}</button>
            </div>
          )}

          {config?.enabled !== false && (
            <>
              {loading && items.length === 0 ? (
                <div className="catalog-grid market-grid">
                  {Array.from({ length: 6 }).map((_, index) => <div className="market-card skeleton" key={index} aria-hidden="true" />)}
                </div>
              ) : empty ? (
                <div className="market-empty">
                  <Store size={22} aria-hidden="true" />
                  <p>
                    {query
                      ? t("market.empty.query", { q: query })
                      : activeCategory
                        ? t("market.empty.category", { category: activeCategory.name })
                        : error
                          ? message(error)
                          : t("market.empty")}
                  </p>
                  {/* 空态要给出下一步：重试、清空搜索（02#4）。 */}
                  {query && <p className="market-empty-hint">{t("market.empty.scope")}</p>}
                  <div className="market-empty-actions">
                    {(error || !query) && (
                      <button className="secondary" onClick={() => { void resetAndLoad(); void loadCategories(); }}>{t("market.retry")}</button>
                    )}
                    {query && (
                      <button className="secondary" onClick={() => setText("")}>{t("market.empty.clear")}</button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="catalog-grid market-grid">
                  {items.map((item) => (
                    <MarketCard
                      key={item.slug}
                      item={item}
                      installing={installing === item.slug}
                      busy={installing !== null}
                      onOpenDetail={() => setDetailSlug(item.slug)}
                      onInstall={() => (item.installed ? onOpenAgent(item.installed.installedName) : void install(item.slug))}
                      onUpdate={() => void install(item.slug)}
                    />
                  ))}
                </div>
              )}
              {cursor && !loading && (
                <div className="market-more">
                  <button className="secondary" onClick={() => void load({ append: true })} disabled={loadingMore}>
                    {loadingMore ? t("market.loadingMore") : t("market.loadMore")}
                  </button>
                </div>
              )}
            </>
          )}
          </>
          )}
        </div>
      </main>

      {loginOpen && (
        <MarketLoginModal onClose={() => setLoginOpen(false)} onSignedIn={onSignedIn} />
      )}

      {detailSlug && (
        <MarketDetailModal
          slug={detailSlug}
          epoch={detailEpoch}
          installing={installing === detailSlug}
          busy={installing !== null}
          onClose={() => setDetailSlug(null)}
          onInstall={() => void install(detailSlug)}
          onUpdate={() => void install(detailSlug)}
          onOpenAgent={(name) => { setDetailSlug(null); onOpenAgent(name); }}
        />
      )}

      {/* 脚本确认（03#3）：把服务端判出来的清单摆到人眼前，点过头才装。 */}
      {scriptsAsk && (
        <ContentModal title={t("market.scripts.title", { name: scriptsAsk.title })} onClose={() => setScriptsAsk(null)}>
          <p className="market-conflict-text">{t("market.scripts.body")}</p>
          {scriptsAsk.unknown && <p className="market-conflict-text">{t("market.scripts.unknown")}</p>}
          {scriptsAsk.scripts.length > 0 && (
            <ul className="market-scripts">{scriptsAsk.scripts.slice(0, 12).map((file) => <li key={file}>{file}</li>)}</ul>
          )}
          <div className="market-conflict-actions">
            <button className="secondary" onClick={() => setScriptsAsk(null)}>{t("market.cancel")}</button>
            <button className="primary" onClick={() => void install(scriptsAsk.slug, undefined, undefined, true)} disabled={installing !== null}>{t("market.scripts.confirm")}</button>
          </div>
        </ContentModal>
      )}

      {conflict && (
        <ContentModal
          title={t("market.conflict.title", { name: conflict.title })}
          // 取消就是真的放弃：让服务端把那个已下好的包删掉，不养着占盘（03#1）。
          onClose={() => { const id = conflict.pending; setConflict(null); if (id) void api.market.cancelPending(id).catch(() => undefined); }}
        >
          <p className="market-conflict-text">{t("market.conflict.body", { name: conflict.existing || conflict.title })}</p>
          <ul className="market-conflict-options">
            <li><strong>{t("market.conflict.merge.label")}</strong><span>{t("market.conflict.merge.hint")}</span></li>
            <li><strong>{t("market.conflict.rename.label")}</strong><span>{t("market.conflict.rename.hint")}</span></li>
            <li><strong>{t("market.conflict.replace.label")}</strong><span>{t("market.conflict.replace.hint")}</span></li>
          </ul>
          <div className="market-conflict-actions">
            <button className="secondary" onClick={() => { const id = conflict.pending; setConflict(null); if (id) void api.market.cancelPending(id).catch(() => undefined); }}>{t("market.cancel")}</button>
            <button className="secondary" onClick={() => void install(conflict.slug, "replace", conflict.pending)} disabled={installing !== null}>{t("market.conflict.replace.action")}</button>
            <button className="secondary" onClick={() => void install(conflict.slug, "merge", conflict.pending)} disabled={installing !== null}>{t("market.conflict.merge.action")}</button>
            <button className="primary" onClick={() => void install(conflict.slug, "rename", conflict.pending)} disabled={installing !== null}>{t("market.conflict.rename.action")}</button>
          </div>
        </ContentModal>
      )}

      {result && (
        <ContentModal title={t("market.done.title", { name: result.displayName || result.name })} onClose={() => setResult(null)}>
          {/* 说的是「你刚装的那个东西」，所以用显示名（市场卡片上那个名字），不是工作区目录的身份名。 */}
          <p className="market-conflict-text">{t("market.done.body", { name: result.displayName || result.name, version: result.version })}</p>
          {result.renamed && <p className="market-conflict-text">{t("market.done.renamed")}</p>}
          {result.replaced && <p className="market-conflict-text">{t("market.done.replaced", { where: result.replaced })}</p>}
          {result.warnings.length > 0 && (
            <ul className="market-warnings">{result.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
          )}
          <div className="market-conflict-actions">
            <button className="secondary" onClick={() => setResult(null)}>{t("market.close")}</button>
            <button className="primary" onClick={() => { const name = result.name; setResult(null); onOpenAgent(name); }}>{t("market.open")}</button>
          </div>
        </ContentModal>
      )}
    </div>
  );
}

function MarketCard({ item, installing, busy, onOpenDetail, onInstall, onUpdate }: {
  item: MarketItem;
  installing: boolean;
  busy: boolean;
  /** 已购买：付费商品的按钮从「购买」变成「下载」。 */
  onOpenDetail: () => void;
  onInstall: () => void;
  onUpdate: () => void;
}) {
  const t = useT();
  const installed = item.installed;
  const Glyph = glyphFor(item.slug);
  const percent = item.installing && item.installing.total > 0
    ? Math.min(100, Math.round((item.installing.received / item.installing.total) * 100))
    : null;
  return (
    /* 整张卡可点（开详情），动作区用 stopPropagation 隔开：
       以前只有标题/摘要是按钮，剩下半张卡是死的，点着没反应。
       用 div[role=button] 而不是 <button>：里面还要放按钮，嵌套按钮不合法。 */
    <article
      className={`market-card${installed ? " is-installed" : ""}`}
      style={tintStyle(item.slug)}
      role="button"
      tabIndex={0}
      aria-label={item.title}
      onClick={onOpenDetail}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpenDetail(); }
      }}
    >
      <div className="market-card-head">
        <span className="market-avatar"><Glyph size={18} aria-hidden="true" /></span>
        <div className="market-card-name">
          <strong title={item.title}>{item.title}</strong>
          <span className="market-slug" title={item.slug}>{item.slug}</span>
        </div>
      </div>
      {/* 摘要与标签放在同一个可收缩区：定高 200px（与目录页卡片一致）时，
          内容多出来的部分裁在这里，底部动作区才不会被顶出卡片。 */}
      <div className="market-card-body">
        <p className="market-card-summary">{item.summary}</p>
        {item.tags.length > 0 && (
          <div className="market-card-tags">
            {item.tags.slice(0, 3).map((tag) => <span className="market-chip" key={tag}>{tag}</span>)}
            {/* 标签多于三枚时给个 +N，鼠标悬停能看到其余（以前后几个直接消失）。 */}
            {item.tags.length > 3 && (
              <span className="market-chip" title={item.tags.slice(3).join("、")}>{t("market.tagsMore", { count: item.tags.length - 3 })}</span>
            )}
          </div>
        )}
      </div>
      <div className="market-card-foot" onClick={(event) => event.stopPropagation()}>
        {/* 状态胶囊从右上角搬到这一行：右上角挂着两校标签时标题只剩半截，
            而且它们属于「这个包在本机的情况」，和版本 / 大小同一类信息。 */}
        <div className="market-facts">
          <span className="market-version">v{item.version}</span>
          <span>{humanSize(item.size)}</span>
          {installed && <span className="market-chip installed">{t("market.installed")}</span>}
          {item.updateAvailable && <span className="market-chip update">{t("market.updateAvailable")}</span>}
          {/* 付费商品不再重复一枚「付费」chip：右下角那个禁用按钮已经说了同一句话。 */}
          {item.free ? <span className="market-chip free">{t("market.free")}</span> : null}
        </div>
        {installing ? (
          /* 进度用一根细条：只有一个转圈时，大包装到 80% 和卡在 5% 长得一模一样。 */
          <div className="market-progress" role="status" aria-live="polite">
            <div className="market-progress-bar"><span style={{ width: `${percent ?? 8}%` }} /></div>
            <span className="market-progress-text">{percent !== null ? `${percent}%` : t("market.installing")}</span>
          </div>
        ) : (
          <div className="market-card-actions">
            {installed ? (
              <>
                {item.updateAvailable && (
                  /* 更新走同一条安装路径：撞名 → 409 → 用户选「替换」。不另开一条静默覆盖的旁路。 */
                  <button className="secondary" onClick={onUpdate} disabled={busy}>{t("market.update")}</button>
                )}
                <button className="primary" onClick={onInstall}>{t("market.open")}</button>
              </>
            ) : item.priceCents > 0 ? (
              /* 社区版不收钱：付费商品照常列出、也照常能点进去看，安装时服务端回 402。 */
              <button className="primary" disabled={busy} title={t("market.paid.unavailable")}>{t("market.paid.label")}</button>
            ) : (
              <button className="primary" onClick={onInstall} disabled={busy}><Download size={14} /> {t("market.install")}</button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

function MarketDetailModal({ slug, epoch, installing, busy, onClose, onInstall, onUpdate, onOpenAgent }: {
  slug: string;
  /** 已经买过（或本来免费）：付费商品买过之后按钮要变成「下载」，不能还挂着「购买」。 */
  /** 安装成功后由外层 +1：重取详情，按钮从「安装」变成「打开」（02#10）。 */
  epoch: number;
  installing: boolean;
  busy: boolean;
  onClose: () => void;
  onInstall: () => void;
  /** 已安装且市场上有新版：详情里也要有升级入口（从分类/搜索点进来的用户看不到卡片上的按钮）。 */
  onUpdate: () => void;
  onOpenAgent: (name: string) => void;
}) {
  const t = useT();
  const [detail, setDetail] = useState<MarketDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setError(null);
    void api.market.detail(slug)
      .then((value) => { if (alive) setDetail(value); })
      .catch((value) => { if (alive) setError(message(value)); });
    return () => { alive = false; };
  }, [slug, epoch]);

  return (
    /* 弹窗标题只写「详情」：商品名在下面的头图里，同一个名字出现两遍像是两行标题。 */
    <ContentModal title={t("market.detail")} onClose={onClose}>
      {error && <ErrorBanner text={error} />}
      {!detail && !error && <p className="market-conflict-text">{t("market.loading")}</p>}
      {detail && (
        <div className="market-detail" style={tintStyle(detail.slug)}>
          <header className="market-detail-hero">
            <span className="market-avatar large">
              {(() => { const Glyph = glyphFor(detail.slug); return <Glyph size={21} aria-hidden="true" />; })()}
            </span>
            <div className="market-detail-id">
              <strong>{detail.title}</strong>
              <span className="market-slug">{detail.slug}</span>
            </div>
            <div className="market-card-flags">
              {detail.free ? <span className="market-chip free">{t("market.free")}</span> : <span className="market-chip paid">{t("market.paid")}</span>}
              {detail.installed && <span className="market-chip installed">{t("market.installed")}</span>}
              {detail.updateAvailable && <span className="market-chip update">{t("market.updateAvailable")}</span>}
            </div>
          </header>
          {detail.updateAvailable && detail.installed && (
            <p className="market-conflict-text">{t("market.detailUpdateHint", { mine: detail.installed.version, market: detail.version })}</p>
          )}
          <div className="market-facts">
            <span className="market-version">v{detail.version}</span>
            <span>{humanSize(detail.size)}</span>
            <span>{t("market.downloads", { count: detail.downloads })}</span>
            <span>{date(detail.updatedAt)}</span>
          </div>
          {detail.tags.length > 0 && (
            <div className="market-card-tags">{detail.tags.map((tag) => <span className="market-chip" key={tag}>{tag}</span>)}</div>
          )}
          {/* 上游判不了（`null`）时不能显示「无脚本」：那是把未知当安全。 */}
          {detail.hasScripts !== false && (
            <p className="market-callout">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{t("market.scripts")}</span>
            </p>
          )}
          {detail.scriptFiles && detail.scriptFiles.length > 0 && (
            <ul className="market-scripts">{detail.scriptFiles.slice(0, 6).map((file) => <li key={file}>{file}</li>)}</ul>
          )}
          <div className="market-detail-body">
            {detail.descriptionMd ? <Markdown text={detail.descriptionMd} /> : <p className="market-conflict-text">{detail.summary}</p>}
          </div>
          {/* 这版改了什么（02#9）：以前只有简介，用户升级前看不到变更日志。 */}
          {detail.changelog && (
            <section className="market-versions">
              <h3>{t("market.changelog")}</h3>
              <p className="market-changelog">{detail.changelog}</p>
            </section>
          )}
          {detail.versions.length > 1 && (
            <section className="market-versions">
              <h3>{t("market.versions")}</h3>
              <ul>
                {detail.versions.slice(0, 5).map((version) => (
                  <li key={version.version}><span>v{version.version}</span><span>{date(version.created_at)}</span><span>{humanSize(version.size)}</span></li>
                ))}
              </ul>
            </section>
          )}
          <div className="market-detail-actions">
            <button className="secondary" onClick={onClose}>{t("market.close")}</button>
            {detail.installed ? (
              <>
                {detail.updateAvailable && (
                  <button className="secondary" onClick={onUpdate} disabled={busy}>{t("market.update")}</button>
                )}
                <button className="primary" onClick={() => onOpenAgent(detail.installed!.installedName)}>{t("market.open")}</button>
              </>
            ) : installing ? (
              <span className="market-installing"><span className="run-spinner small" aria-hidden="true" />{t("market.installing")}</span>
            ) : detail.priceCents > 0 ? (
              <button className="primary" disabled={busy} title={t("market.paid.unavailable")}>{t("market.paid.label")}</button>
            ) : (
              <button className="primary" onClick={onInstall} disabled={busy}><Download size={14} /> {t("market.install")}</button>
            )}
          </div>
        </div>
      )}
    </ContentModal>
  );
}


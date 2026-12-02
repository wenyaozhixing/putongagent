import { ArrowLeft, Ban, Boxes, Check, Clock, Copy, Cpu, Database, Folder, Globe, HelpCircle, Info, MessageSquare, Plug, RefreshCw, SlidersHorizontal, Store } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { runtimeCovers, runtimeLabel } from "../catalog";
import { desktop } from "../desktop";
import { useLite } from "../lite";
import { usePrettyPath } from "../path-display";
import { ModelConnections } from "../components/model-connections";
import { Channels } from "../components/channels";
import { RuntimeModelForm } from "../components/runtime-model-form";
import { SettingLabel, SettingsNav, SettingsSection, type SettingsNavItem } from "../components/settings-section";
import { UpdaterPanel } from "../components/updater-panel";
import { useUpdater } from "../use-updater";
import { APP_PATHS } from "../product-meta";
import { ErrorBanner, PageTitle, date } from "../components/shared";
import { useLocale } from "../i18n/locale";
import type { MsgKey } from "../i18n";
import type { ActiveRuntime, MarketConfig, ModelConnection, NetworkSettings, PlatformDefaults, PlatformInfo, RuntimeInfo } from "../types";

/** 页面左侧目录，顺序与下面各段一致。`labelKey` 走 `i18n/` 字典（界面语言可切）。 */
const NAV: Array<{ id: string; labelKey: MsgKey }> = [
  { id: "defaults", labelKey: "settings.nav.defaults" },
  { id: "providers", labelKey: "settings.nav.providers" },
  { id: "runtimes", labelKey: "settings.nav.runtimes" },
  { id: "channels", labelKey: "settings.nav.channels" },
  { id: "network", labelKey: "settings.nav.network" },
  { id: "market", labelKey: "settings.nav.market" },
  { id: "updates", labelKey: "settings.nav.updates" },
  { id: "platform", labelKey: "settings.nav.platform" },
];

/**
 * 每一段的那枚图标**只在这里定义一次**：目录项与段头共用同一个，改需求时不会出现「目录是齿轮、
 * 段头是插头」这种两套说法。尺寸统一 15（目录里靠 CSS 缩到 14），线宽跟随 lucide 默认。
 */
const ICON = {
  defaults: <SlidersHorizontal size={17} />,
  providers: <Plug size={17} />,
  runtimes: <Cpu size={17} />,
  channels: <MessageSquare size={17} />,
  network: <Globe size={17} />,
  market: <Store size={17} />,
  updates: <RefreshCw size={17} />,
  platform: <Info size={17} />,
  help: <HelpCircle size={17} />,
} as const;

/**
 * 行内小图标。
 *
 * 「每一行都自带一枚图标」有代价：图标一多就变成装饰墙，用户读的是形状不是文字。所以只在**三类行**上放：
 * 只读的事实行（版本/路径/时间）、有明确对象的行（代理、代理例外）、确有必要区分的状态行。
 * 纯动作行（一个开关、一个保存键）不放：那里已经有文字动词。
 */
const ROW_ICON = {
  version: <Boxes size={14} />,
  appDir: <Folder size={14} />,
  dataDir: <Database size={14} />,
  log: <Clock size={14} />,
  baseUrl: <Globe size={14} />,
  lastFetched: <Clock size={14} />,
  proxy: <Globe size={14} />,
  noProxy: <Ban size={14} />,
} as const;

/** 行标题：把行内图标表接到共用的 `SettingLabel` 上（见 `components/settings-section.tsx`）。 */
function RowLabel({ icon, children }: { icon?: keyof typeof ROW_ICON; children: ReactNode }) {
  return <SettingLabel icon={icon ? ROW_ICON[icon] : undefined}>{children}</SettingLabel>;
}



/**
 * **平台设置**（「全部」这一层的 `#/settings`）= 全平台共享的**配置**与**状态**，不属于任何单个智能体。
 *
 * 摆法按"先能改、后只读"，并按**依赖顺序**排：默认运行配置（要跑什么）→ 模型提供商（从哪拿模型）
 * → 运行时（provider 配好后这里才列得出模型）→ 渠道 → 出站代理，然后是只读的平台构成与诊断信息。
 *
 * 「外观」（换皮肤）**不在这里**：它是"看一眼就想换"的东西，藏在设置页里要先记住路径再滚过去，
 * 所以搬到顶栏上做一个下拉（`components/skin-switch.tsx`）——它仍然是全平台生效的偏好。
 *
 * 为什么摆在「全部」而不是每个 agent 的「设置」里：这里改的是**同一份文件**，跟你在哪个 agent 里
 * 点进去无关；摆在 agent 里会让人以为只影响那个 agent。智能体自己的默认运行配置在
 * `views/agent-settings.tsx`，会话级的思考强度在「对话」页底部（会话级权限档仍在数据里，但 UI 不再显示选择器——见 `docs/保留问题/05-权限模型的两个缺口.md` §三）。
 */
export function Settings({ onProvidersChanged, onOpenSession, onMarketChanged, onBack }: {
  /** 模型提供商增删后让上层重拉运行时与连接列表（「创建智能体」弹窗要按它列模型）。 */
  onProvidersChanged?: () => void | Promise<void>;
  /** 市场开关变了：首页顶栏那个入口要跟着显隐（入口只在开启时渲染）。 */
  onMarketChanged?: () => void | Promise<void>;
  /**
   * 打开某个 Agent 的某条会话。「接入」用它把用户带到元智能体那条对话里去——那件事的进度与结论都在
   * 对话里，设置页只负责把它开出来（见 `server/routes/runtime.ts` 的 activate）。
   */
  onOpenSession?: (agent: string, sessionId: string) => void;
  /**
   * 回上一页。这页是整窗替换（侧栏与工作区都不在），没有它就只能靠点 tab 栏的页签逃出去。
   */
  onBack?: () => void;
}) {
  const [info, setInfo] = useState<PlatformInfo | null>(null);
  // null = 还没拿到（区别于「拿到了但是空的」[]），用来给「运行时」段一个诚实的加载态。
  const [runtimes, setRuntimes] = useState<RuntimeInfo[] | null>(null);
  const [connections, setConnections] = useState<ModelConnection[]>([]);
  const [active, setActive] = useState<ActiveRuntime | null>(null);
  const [defaults, setDefaults] = useState<PlatformDefaults | null>(null);
  /** 市场开关与基址；null = 还没读到。 */
  const [market, setMarket] = useState<MarketConfig | null>(null);
  const [marketBusy, setMarketBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 精简包没有「运行时」这一层：目录里不列、卡片不渲染、诊断不报（见 lite.tsx）。
  const lite = useLite();
  // 升级面板：Electron 壳里有 IPC 桥；Windows 精简版（系统 Edge + 普通后端）没有壳，
  // 但后端自己带着升级逻辑，所以看 `/api/platform` 的 `desktopUpdate`（见 components/updater-panel.tsx）。
  // **只在这台机器真能升级时摆这一段**：包没带更新源 / 非 Windows 时，一段只有「还没检查过 ×2」
  // 和「无法在线升级」的只读卡片除了制造疑问没有别的用处。顶栏那条「新版本 X」提示同口径——提示条上的
  // 「查看」就是滚到这一段（`id="updates"`，见 app.tsx 的 openUpgradeSettings）。
  const updater = useUpdater();
  const canUpdate = Boolean(updater.bridge || desktop()?.updater || info?.desktopUpdate) && updater.state?.supported !== false;
  /** 界面语言不在这里：它搬到了 tab 栏右端（`components/language-switch.tsx`）。 */
  const { t } = useLocale();
  // 精简包里没有「运行时」可选，这一段实际只剩模型，标题再叫「默认运行配置」就是在解释一件
  // 与用户无关的事（同 lite.tsx 的口径）。
  const nav: SettingsNavItem[] = NAV
    .filter((item) => (item.id !== "runtimes" || !lite) && (item.id !== "updates" || canUpdate))
    .map((item) => ({ id: item.id, label: t(item.id === "defaults" && lite ? "settings.defaultsLite" : item.labelKey), icon: ICON[item.id as keyof typeof ICON] }));
  // 常驻末项：帮助不再是侧栏那枚纯图标（见 `components/tabbar.tsx` 的原则），这里是它的家之一。
  nav.push({ id: "help", label: t("settings.nav.help"), href: "#/help", icon: ICON.help });

  // 「平台」段只要 `/api/platform`（本地字段，毫秒级）；「运行时」段要真去探活、列模型，
  // 冷缓存下是秒级（见 common/server/routes/runtime.ts 的 TimedCache）。两段拆开加载，
  // 别让慢的那段把「平台」段一起拖住——以前 Promise.all 一起等，平台信息要等运行时摘要出来才显示。
  const loadPlatform = async () => {
    try { setInfo(await api.platform()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const loadRuntimes = async () => {
    try {
      const [nextRuntimes, nextActive] = await Promise.all([api.runtime.runtimes(), api.runtime.active()]);
      setRuntimes(nextRuntimes); setActive(nextActive);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const loadConnections = async () => {
    try { setConnections(await api.modelConnections.list()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const loadDefaults = async () => {
    try { setDefaults(await api.defaults.get()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  // 「接入」交出去之后就只是一条普通会话了（进度在对话里），但结果要回到这一行上——所以按钮转
  // 「接入中…」期间不许连点（连点会开出第二条会话），完成后再把运行时目录重拉一遍。
  const [activating, setActivating] = useState<string | null>(null);
  const activate = async (name: string): Promise<void> => {
    setActivating(name); setError(null);
    try {
      const result = await api.runtime.activate(name);
      onOpenSession?.(result.agent, result.sessionId);
      await loadRuntimes();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActivating(null);
    }
  };
  // 按需安装（claude-acp）：POST 只负责**启动**后台安装，几十秒的 npm 不该堵在请求里。请求返回后
  // 这一行会显示 `install.state: installing`，下面这个轮询负责把结果拉回来（装完 healthy 变 true）。
  const install = async (name: string): Promise<void> => {
    setActivating(name); setError(null);
    try {
      await api.runtime.install(name);
      await loadRuntimes();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActivating(null);
    }
  };
  // 装好仍起不来（会话报 `Internal error`）：交给元智能体修——它自己摸环境、写 `runtime-commands.json`。
  // 准入看“真的坏了没”（不是诊断全绿）：诊断管不到握手/鉴权/模型链路，那些地方的失败都长成同一句
  // `Internal error`。真没坏时服务端会 409，这里如实把原因显示出来，不装作在修。
  const repair = async (name: string): Promise<void> => {
    setActivating(name); setError(null);
    try {
      const result = await api.runtime.repair(name);
      onOpenSession?.(result.agent, result.sessionId);
      await loadRuntimes();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActivating(null);
    }
  };
  // 「接入」最终失败时服务端会**自己**开一条元智能体会话（不用用户再去找按钮）。后台安装失败不会
  // 体现在刚才那个请求里，所以这里从轮询结果里认出来，并告诉用户现场去哪了（否则他只能看到四个字）。
  const reportedFailure = useRef(new Set<string>());
  useEffect(() => {
    for (const item of runtimes ?? []) {
      if (item.install?.state !== "failed" || reportedFailure.current.has(item.runtime)) continue;
      reportedFailure.current.add(item.runtime);
      setError(t("runtime.failedNotice", { name: item.runtime, reason: item.install.error ?? t("runtime.failedNoOutput") }));
    }
  }, [runtimes]);
  const installingAny = (runtimes ?? []).some((item) => item.install?.state === "installing");
  useEffect(() => {
    if (!installingAny) return;
    const timer = setInterval(() => { void loadRuntimes(); }, 2000);
    return () => clearInterval(timer);
    // loadRuntimes 每次渲染都是新函数，但只用到 setState；依赖 `installingAny` 就够。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installingAny]);
  // 市场开关：`GET /api/market/config` 在关闭时**仍然可读**（否则这里读不到状态，开关就成了单向门）。
  const loadMarket = async () => {
    try { setMarket(await api.market.config()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const setMarketEnabled = async (enabled: boolean): Promise<void> => {
    setMarketBusy(true); setError(null);
    try {
      setMarket(await api.market.setEnabled(enabled));
      await onMarketChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMarketBusy(false);
    }
  };
  // 模型连接改动会影响「下次列模型」，所以那个回调要把这几段都重拉。
  const load = async () => { await Promise.all([loadPlatform(), loadRuntimes(), loadConnections(), loadDefaults(), loadMarket()]); };
  useEffect(() => { void loadPlatform(); void loadRuntimes(); void loadConnections(); void loadDefaults(); void loadMarket(); }, []);

  const dataDir = info?.dataRoot ?? null;
  const startup = defaults?.startup ? `${defaults.startup.runtime}${defaults.startup.model ? ` · ${defaults.startup.model}` : ""}` : null;

  return (
    <section>
      {onBack && (
        <button type="button" className="page-back" onClick={onBack} title={t("settings.backTitle")}>
          <ArrowLeft size={14} /> {t("settings.back")}
        </button>
      )}
      <PageTitle eyebrow={t("settings.eyebrow")} title={t("settings.title")} sub={t("settings.sub")} />
      {error && <ErrorBanner text={error} />}

      <div className="settings-layout">
        <SettingsNav items={nav} />
        <div className="settings-body">

          <SettingsSection
            id="defaults"
            icon={ICON.defaults}
            title={t(lite ? "settings.defaults.titleLite" : "settings.defaults.title")}
            desc={t(lite ? "settings.defaults.descLite" : "settings.defaults.desc")}
            note={lite
              ? <>{t("settings.defaults.note.pre")}<strong>{t("settings.defaults.note.strong")}</strong>{t("settings.defaults.note.post")}</>
              : <>{t("settings.defaults.noteFull.pre")}<strong>{t("settings.defaults.noteFull.strong")}</strong>{t("settings.defaults.noteFull.post1")}<code>.agent/runtime.yaml</code>{t("settings.defaults.noteFull.post2")}{startup && <>{t("settings.defaults.startupPre")}<code>{startup}</code>{t("settings.defaults.startupPost")}</>}</>}
          >
            <div className="settings-card">
              {defaults
                ? <RuntimeModelForm
                    runtimeId={defaults.runtime}
                    model={defaults.model}
                    runtimes={runtimes ?? []}
                    runtimesLoaded={runtimes !== null}
                    connections={connections}
                    savedText={t("settings.defaults.saved")}
                    hint={t("settings.defaults.hint")}
                    onSave={async (runtimeId, model) => { setDefaults(await api.defaults.save({ runtime: runtimeId, model })); }}
                  />
                : <div className="setting-hint">{t("settings.defaults.loading")}</div>}
            </div>
          </SettingsSection>

          <SettingsSection
            id="providers"
            icon={ICON.providers}
            title={t("settings.providers.title")}
            desc={t("settings.providers.desc")}
          >
            <div className="settings-card"><ModelConnections onChanged={async () => { await load(); await onProvidersChanged?.(); }} /></div>
          </SettingsSection>

          {!lite && <SettingsSection
            id="runtimes"
            icon={ICON.runtimes}
            title={t("settings.runtimes.title")}
            desc={t("settings.runtimes.desc")}
            note={<>{t("settings.runtimes.note.pre")}<strong>{t("settings.runtimes.note.strong")}</strong>{t("settings.runtimes.note.post")}</>}
          >
            <RuntimeSettings runtimes={runtimes} active={active} activating={activating} onActivate={activate} onInstall={install} onRepair={repair} canActivate={Boolean(onOpenSession)} />
          </SettingsSection>}

          <SettingsSection
            id="channels"
            icon={ICON.channels}
            title={t("settings.channels.title")}
            desc={t("settings.channels.desc")}
            note={<>{t("settings.channels.note.pre")}<a href="https://q.qq.com/" target="_blank" rel="noreferrer">{t("settings.channels.qq")}</a> · <a href="https://open.feishu.cn/" target="_blank" rel="noreferrer">{t("settings.channels.feishu")}</a>。</>}
          >
            <Channels />
          </SettingsSection>

          <SettingsSection
            id="network"
            icon={ICON.network}
            title={t("settings.network.title")}
            desc={t("settings.network.desc")}
            note={<>{t("settings.network.note.pre")}<strong>{t("settings.network.note.strong")}</strong>{t("settings.network.note.post")}</>}
          >
            <div className="settings-card"><OutboundProxy onChanged={load} /></div>
          </SettingsSection>

          <SettingsSection
            id="market"
            icon={ICON.market}
            title={t("settings.market.title")}
            desc={t("settings.market.desc")}
            note={<>{t("settings.market.note.pre")}<strong>{t("settings.market.note.strong")}</strong>{t("settings.market.note.post")}</>}
          >
            <div className="settings-card">
              <label className="setting-row">
                <span>{t("settings.market.enable")}</span>
                {/* 正向开关：关掉之后平台不再访问市场，首页那个入口也不渲染；已装好的 Agent 不受影响。 */}
                <input
                  type="checkbox"
                  checked={market?.enabled !== false}
                  disabled={!market || marketBusy}
                  onChange={(event) => void setMarketEnabled(event.target.checked)}
                />
              </label>
              <div className="setting-row"><RowLabel icon="baseUrl">{t("settings.market.baseUrl")}</RowLabel><code>{market?.baseUrl ?? "—"}</code></div>
              <div className="setting-row"><RowLabel icon="lastFetched">{t("settings.market.lastFetched")}</RowLabel><strong>{market?.lastFetchedAt ? date(market.lastFetchedAt) : t("settings.market.never")}</strong></div>
              <div className="setting-hint">{t("settings.market.privacy")}</div>
            </div>
          </SettingsSection>

          {canUpdate && <SettingsSection
            id="updates"
            icon={ICON.updates}
            title={t("settings.updates.title")}
            desc={t("settings.updates.desc")}
          >
            <UpdaterPanel />
          </SettingsSection>}

          <SettingsSection
            id="platform"
            icon={ICON.platform}
            title={t("settings.platform.title")}
            desc={t("settings.platform.desc")}
            note={<>{t("settings.platform.note.pre")}<strong>{t("settings.platform.note.strong")}</strong>{t("settings.platform.note.post")}</>}
          >
            <div className="settings-card">
              <div className="setting-row"><RowLabel icon="version">{t("settings.platform.version")}</RowLabel><strong>{info?.version ?? "—"}</strong></div>
              {/* 正在跑的这份程序装在哪：机器上留着旧副本时，这一行能立刻说明白你点开的是哪一份。 */}
              <PathRow icon="appDir" label={t("settings.platform.appDir")} value={info?.repoRoot ?? null} />
              {/* 主目录在界面上写成 `~`（见 `path-display.ts`）：截图发出去不该顺带把系统用户名发出去；复制键仍是完整路径。 */}
              <PathRow icon="dataDir" label={t("settings.platform.dataDir")} value={dataDir} />
              <PathRow icon="log" label={t("settings.platform.log")} value={dataDir ? `${dataDir}/backend.log` : null} />
            </div>
            {/* 进程与路径的完整信息（Node 版本、端口、PID、安装目录、内部连接串、运行时二进制路径）
                全在复制出来的文本里，界面上不再逐条摆：那些是排障用的，不是用户要读的。 */}
            <div className="settings-actions">{/* 诊断信息只有一处：`#/help`。同一页摆两份「复制诊断」按钮，用户不知道该点哪个。 */}
              <button className="secondary" type="button" onClick={() => { window.location.hash = "#/help"; }}>{t("settings.platform.helpLink")}</button><button className="secondary" type="button" onClick={() => { window.location.hash = APP_PATHS.about; }} title={t("settings.platform.aboutTitle")}><Info size={14} /> {t("settings.platform.about")}{info?.version ? ` · v${info.version}` : ""}{info?.buildId ? ` · ${t("settings.platform.buildLabel")} ${info.buildId.slice(0, 12)}` : ""}</button></div>
          </SettingsSection>

        </div>
      </div>
    </section>
  );
}


/**
 * 一行运行时的状态文字。**三态**，不是两态：不可用（二进制不在）、未接入（在，但平台还不知道该怎么
 * 调用它）、可用。把后两者混成一句「不可用」，用户就会对着一个明明装好了的 CLI 找不到下手的地方；
 * 「未接入」旁边才有那枚能点的按钮，`title` 里也写清了"为什么"。
 */
function runtimeState(item: RuntimeInfo, t: ReturnType<typeof useLocale>["t"]): { label: string; ok: boolean; title?: string } {
  // 可由平台按需安装的运行时（claude-acp）：没装不是故障，是"等你点接入"。三态照旧，但措辞不同。
  // 顺序很重要：`healthy` 永远优先——用户手动装好/装完的那一刻，不该还挂着上一次的失败记录。
  if (item.install && !item.healthy) {
    if (item.install.state === "installing") return { label: t("runtime.connecting"), ok: false, title: t("runtime.state.installingTitle", { pkg: item.install.package, version: item.install.version }) };
    // 前置条件不在（`blocked`）：目录已经不再列这种行（`routes/runtime.ts` 的 `keep`）——它描述的是
    // “本机没扫到、平台也补不上”，不是运行时可用性。这里留着只是兑底：页面开着的时候前置条件被
    // 撤掉（claude 被卸了，状态会立即从 available 变 blocked），行上就不会还指着“未接入 + 一笔点点”。
    if (item.install.state === "blocked") {
      const missing = item.install.blockedBy?.missing;
      return { label: missing ? t("runtime.state.missing", { name: missing }) : t("runtime.state.blocked"), ok: false, title: t("runtime.state.blockedTitle", { message: item.install.blockedBy?.message ?? t("runtime.state.blockedFallback") }) };
    }
    if (item.install.state === "failed") return { label: t("runtime.state.failed"), ok: false, title: item.install.error ?? t("runtime.state.failedFallback") };
    return { label: t("runtime.state.idle"), ok: false, title: t("runtime.state.idleTitle", { pkg: item.install.package, version: item.install.version }) };
  }
  if (!item.healthy) return { label: t("runtime.state.unavailable"), ok: false, title: t("runtime.state.unavailableTitle", { name: runtimeLabel(item.runtime) }) };
  const contract = item.contract;
  if (contract && contract.state !== "ready") {
    const recorded = contract.cliVersion ? t("runtime.state.recorded", { version: contract.cliVersion }) : "";
    const live = contract.liveVersion && contract.liveVersion !== contract.cliVersion ? t("runtime.state.live", { version: contract.liveVersion }) : "";
    const why = contract.state === "stale" ? t("runtime.state.stale", { recorded, live }) : contract.state === "invalid" ? t("runtime.state.invalid", { problems: (contract.problems ?? []).join(" / ") }) : t("runtime.state.noContract");
    return { label: t("runtime.state.idle"), ok: false, title: t("runtime.state.contractTitle", { why }) };
  }
  // 模型数不摆在行里（一屏四行「可用 · 1709 个模型」是噪声），进 title；只在**一个模型都没有**时
  // 才写进行内——那是个该被看见的故障，不是细节。
  const models = item.models.length ? t("runtime.state.models", { n: item.models.length }) : t("runtime.state.noModels");
  return {
    label: item.models.length ? t("runtime.state.available") : t("runtime.state.availableNoModels"),
    ok: true,
    title: contract ? `${t("runtime.state.contractLine", { version: contract.cliVersion ?? "", by: contract.derivedBy ?? "", at: contract.derivedAt ?? "" })} · ${models}` : models,
  };
}

/**
 * 运行时一览：**一行一个扫到的运行时**，状态和该做的事摆在一起。
 *
 * 「运行时不在这里写、而是扫出来的」：平台自己只带 pi-sdk，其余（claude / dsh / codex / opencode）
 * 都去这台机器上找——**找得到才列**，列出来的行才知道自己能不能用。所以这里不再有「没装也先占一行、
 * 等你填绝对路径」的卡片，也不再有用同一套名字列两遍的路径区（见 06 §运行时段）。
 *
 * 探测本身慢（要起子进程问 --version、列模型），所以由外层并行发起、这块只负责渲染：扫的过程中
 * 界面照常可用，只多一行「正在探测运行时…」。
 */
function RuntimeSettings({ runtimes, active, activating, onActivate, onInstall, onRepair, canActivate }: {
  runtimes: RuntimeInfo[] | null;
  active: ActiveRuntime | null;
  activating: string | null;
  onActivate: (name: string) => Promise<void>;
  /** 按需安装：点「接入」时下载并装到数据目录（目前只有 claude-acp）。 */
  onInstall: (name: string) => Promise<void>;
  /** 装好仍起不来时把「修」交出去：开一条元智能体会话（诊断全绿才算修好）。 */
  onRepair: (name: string) => Promise<void>;
  /** 有没有「接入」这个动作可给：没有 `onOpenSession` 时就只展示状态，不给按钮。 */
  canActivate: boolean;
}) {
  const t = useLocale().t;
  return (
    <div className="settings-card">
      {(runtimes ?? []).map((info) => {
        const state = runtimeState(info, t);
        const contract = info.contract;
        return (
          <div className="setting-row" key={info.runtime}>
            <span>{runtimeLabel(info.runtime)}{active?.runtime && runtimeCovers(info, active.runtime) ? t("runtime.current") : ""}</span>
            <span className="setting-value">
              <strong className={state.ok ? "status-ok" : "status-off"} title={state.title}>{state.label}</strong>
              {/*
                「平台到底认到了哪个文件」——以前直接把绝对路径摆在这一行，那是本机信息，也带着系统用户名。
                现在只说认到没认到；完整路径进「复制诊断信息」里的运行时那一行（排障时用得着）。
              */}
              {info.install?.prerequisite && (
                <code title={info.install.prerequisite.path ? t("runtime.foundTitle") : t("runtime.notFoundTitle")}>
                  {info.install.prerequisite.command} {info.install.prerequisite.path ? t("runtime.found") : t("runtime.notFound")}
                </code>
              )}
              {canActivate && info.install && !info.healthy && info.install.state !== "installing" && info.install.state !== "blocked" && (
                <button className="secondary" type="button" disabled={Boolean(activating)} onClick={() => void onInstall(info.runtime)}>
                  {activating === info.runtime ? t("runtime.connecting") : info.install.state === "failed" ? t("runtime.reconnect") : t("runtime.connect")}
                </button>
              )}
              {/*
                「诊断修复」在 `blocked` 时也留着：`blocked` 的意思是“平台自己补不上”（没扫到 claude、或没有 npm），
                而元智能体正好能干这件事的下一步——现场看机器、写 `runtime-commands.json`、或告诉你到底缺什么。
                `installing` 时不给（正在装，等它装完；失败会自己转进去）。
              */}
              {canActivate && !info.healthy && info.install && info.install.state !== "installing" && (
                <button className="secondary" type="button" disabled={Boolean(activating)} onClick={() => void onRepair(info.runtime)} title={t("runtime.repairTitle")}>
                  {activating === info.runtime ? t("runtime.repairing") : t("runtime.repair")}
                </button>
              )}
              {canActivate && info.healthy && contract && contract.state !== "ready" && (
                <button className="secondary" type="button" disabled={Boolean(activating)} onClick={() => void onActivate(info.runtime)}>
                  {activating === info.runtime ? t("runtime.connecting") : contract.state === "missing" ? t("runtime.connect") : t("runtime.reconnect")}
                </button>
              )}
            </span>
          </div>
        );
      })}
      {runtimes === null && <div className="setting-hint">{t("runtime.probing")}</div>}
      {runtimes?.length === 0 && <div className="setting-hint">{t("runtime.none")}</div>}
    </div>
  );
}

/** 出站代理：两行输入 + 保存。保存即让服务端重装全局 dispatcher（见 server/routes/platform.ts）。 */
function OutboundProxy({ onChanged }: { onChanged: () => void }) {
  const t = useLocale().t;
  const [proxy, setProxy] = useState("");
  const [noProxy, setNoProxy] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void api.network.get()
      .then((settings: NetworkSettings) => { setProxy(settings.proxy); setNoProxy(settings.noProxy); })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const save = async (): Promise<void> => {
    setSaving(true); setError(null); setStatus(null);
    try {
      const saved = await api.network.save({ proxy, noProxy });
      setProxy(saved.proxy); setNoProxy(saved.noProxy);
      setStatus(saved.proxy ? t("proxy.savedProxy", { proxy: saved.effective ?? saved.proxy }) : t("proxy.savedDirect"));
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {error && <ErrorBanner text={error} />}
      <div className="setting-row stacked">
        <RowLabel icon="proxy">{t("proxy.label")}</RowLabel>
        <input aria-label={t("proxy.label")} value={proxy} onChange={(e) => setProxy(e.target.value)} placeholder={t("proxy.placeholder")} />
      </div>
      <div className="setting-row stacked">
        <RowLabel icon="noProxy">{t("proxy.noProxyLabel")}</RowLabel>
        <input aria-label={t("proxy.noProxyLabel")} value={noProxy} onChange={(e) => setNoProxy(e.target.value)} placeholder={t("proxy.noProxyPlaceholder")} />
      </div>
      <div className="setting-row">
        <span className={status ? "setting-saved" : undefined}>{status ?? t("proxy.idle")}</span>
        <button className="primary" type="button" onClick={() => void save()} disabled={saving}>{saving ? t("proxy.saving") : t("proxy.save")}</button>
      </div>
    </>
  );
}

/**
 * 一行"路径 + 复制"。路径常常是要贴进终端/工单的，所以复制键就放在值旁边。
 *
 * 显示走 `prettyPath`（主目录写成 `~`），复制与悬停仍是**完整路径**：界面上不留本机用户名，要带走时一键带走。
 */
export function PathRow({ label, value, icon }: { label: string; value: string | null; icon?: keyof typeof ROW_ICON }) {
  const t = useLocale().t;
  const pretty = usePrettyPath();
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(value ?? "").then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); }).catch(() => undefined);
  };
  return (
    <div className="setting-row">
      <RowLabel icon={icon}>{label}</RowLabel>
      <strong className="setting-value">
        {value ? <code title={value}>{pretty(value)}</code> : "—"}
        {value && <button className="icon-button" type="button" title={t("path.copy")} onClick={copy}>{copied ? <Check size={13} /> : <Copy size={13} />}</button>}
      </strong>
    </div>
  );
}


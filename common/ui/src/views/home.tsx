import "./home.css";
import { useEffect, useRef, useState } from "react";
import { Boxes, ChevronRight, MessagesSquare, Package, Paperclip, Plus, Store, Upload } from "lucide-react";
import { agentTitle, buildProviderGroups, modelsLocked, runtimeCovers, runtimeLabel } from "../catalog";
import { useLite } from "../lite";
import { ModelPicker } from "../components/model-picker";
import { BrandMark } from "../components/brand-mark";
import { api } from "../api";
import { AgentCatalog } from "../agents/AgentCatalog";
import type { Agent, AgentExportEstimate, AgentExportSelection, AgentRuntime, AgentUiData, ModelConnection, RuntimeInfo } from "../types";
import { ErrorBanner } from "../components/shared";
import { OnboardingCard } from "../components/onboarding";
import { usePlatformInfo } from "../diagnostics";
import { APP_PATHS, productName } from "../product-meta";
import { useT } from "../i18n/locale";
import type { MsgKey } from "../i18n";

interface HomeProps {
  agents: Agent[];
  runtimes: RuntimeInfo[];
  connections: ModelConnection[];
  /** 展示层元数据（展示名/背景图）；还没取到时用空数据渲染。 */
  agentUi: AgentUiData;
  onCreate: (name: string, goal: string, runtime?: AgentRuntime, displayName?: string) => Promise<void>;
  onOpen: (agent: Agent) => void;
  onDelete: (agent: Agent) => void;
  /** 打开「设置/修改密码」弹窗。已锁定时调用方会先要求解锁。 */
  onManagePassword: (agent: Agent) => void;
  /** 打开「编辑信息」弹窗（名称/描述/背景图）。已锁定时调用方会先要求解锁。 */
  onEditInfo: (agent: Agent) => void;
  /** 平台元数据（分组/成员/展示名/背景图）变更后重拉。 */
  onAgentUiChanged: () => void;
  /** 这台机器还有东西可升（元智能体自己 / 共享池）——true 时元智能体卡片上给个标记。 */
  upgradeAvailable: boolean;
  /** 点那个标记：进元智能体的对话，把这件事交给它 —— 明细与进度都在对话里，平台只给这个数字。 */
  onUpgrade: () => void;
  /** 选好一个 .zip 后交给调用方导入；`restoreState` 决定是否连会话/记忆一起导。 */
  onImport: (file: File, restoreState: boolean) => Promise<void>;
  /**
   * 把某个 Agent 导出成 .zip。勾了什么由用户定（资产 / 会话 / 附件），资产永远是**单提交快照**：
   * 不含 git 历史，artifacts/ 等产物不进包。
   */
  onExport: (agent: Agent, selection: AgentExportSelection) => Promise<void>;
  /** 正在跑的 Agent 名集合；卡片上显示「运行中」。 */
  runningAgents: Set<string>;
  /**
   * 没有 git 的机器上，创建/导入/继承都要用它来解释（非 null = 不可用）。文案由 app.tsx 给，
   * 与后端 409 的 `gitRequiredMessage` 同一套说法。
   */
  gitHint?: string | null;
  /** 市场开着吗（`runtime/settings.json`）。关掉时顶栏不渲染那个入口——它就是「去市场」的全部入口。 */
  marketEnabled?: boolean;
  error: string | null;
  /** 关掉顶部错误条（`ErrorBanner` 的 ✗）。不给就不画 ✗。 */
  onDismissError?: () => void;
}

export function Home({ agents, runtimes, connections, agentUi, runningAgents, gitHint, marketEnabled, onCreate, onOpen, onDelete, onManagePassword, onEditInfo, onAgentUiChanged, upgradeAvailable, onUpgrade, onImport, onExport, error, onDismissError }: HomeProps) {
  const [openCreate, setOpenCreate] = useState(false);
  /** 选好文件但还没定「要不要带会话与记忆」；弹窗里选了才真正上传。 */
  const [pendingImport, setPendingImport] = useState<File | null>(null);
  /** 点了导出但还没定「要不要带会话与记忆」。 */
  const [exportTarget, setExportTarget] = useState<Agent | null>(null);
  /**
   * 正在跑的那一项：`withState` / `assets`。只让被点的那张卡片显示进度，另一张连同「取消」一起禁用——
   * 连点会开出两个下载 / 两次上传（导入以前只靠一个 `importing` 布尔，看不出点的是哪一项）。
   */
  const [picked, setPicked] = useState<StatePick>(null);
  /** 导入 / 导出正在跑：顶栏的「导入智能体」与弹窗里的另一张卡片一起禁用，避免并行开两条。 */
  const busy = picked !== null;
  // 页脚的版本号取平台真实信息（不硬编码：精简包/桌面版/源码检出的版本不一样）。
  const info = usePlatformInfo();
  const t = useT();
  const importInput = useRef<HTMLInputElement>(null);
  const pickImport = (file: File | undefined) => {
    if (!file) return;
    // 先把 input 清空，否则连续选同一个文件不会触发 change。
    if (importInput.current) importInput.current.value = "";
    setPendingImport(file);
  };
  const runImport = async (withState: boolean) => {
    const file = pendingImport;
    if (!file || picked) return;
    try { setPicked(withState ? "withState" : "assets"); await onImport(file, withState); }
    catch { /* 错误提示由调用方统一给出 */ }
    finally { setPicked(null); setPendingImport(null); }
  };
  const runExport = async (selection: Omit<AgentExportSelection, "memory">) => {
    const target = exportTarget;
    if (!target || picked) return;
    try { setPicked("withState"); await onExport(target, { ...selection, memory: selection.sessions }); }
    catch { /* 错误提示由调用方统一给出 */ }
    finally { setPicked(null); setExportTarget(null); }
  };

  return (
    <div className="shell home-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <div className="brand-mark"><BrandMark size={30} /></div>
            <span>{productName()}</span>
          </div>
        </div>
        {/* 顶栏只剩「对智能体做什么」两个动作（导入 / 创建）：看的是哪一页、去哪儿改配置
            全交给上面那条 tab 栏（见 `components/tabbar.tsx`）—— 一条导航，不再两处分说。 */}
        <div className="topbar-actions">
          <input ref={importInput} type="file" accept=".zip,.agentpack" hidden onChange={(e) => void pickImport(e.target.files?.[0])} />
          {/* 市场在「导入」左侧：两者都是「把一个 Agent 弄到本机」，市场只是「从外部挑一个」这条捷径。
              用站内链接而不是按钮：它是一次导航（`#/market`），和页脚的帮助/条款同一口径。 */}
          {marketEnabled !== false && <a className="secondary" href={APP_PATHS.market} title={t("home.marketHint")}><Store size={15} /> {t("home.market")}</a>}
          <button className="secondary" onClick={() => importInput.current?.click()} disabled={busy || Boolean(gitHint)} title={gitHint ?? undefined}><Upload size={15} /> {busy ? t("home.importing") : t("home.importAgent")}</button>
          {/* 没有 git 时这两枚按钮点下去只会拿到报错（后端 409）：直接禁用，把原因挂在 title 上。
              可见的引导是顶部那条提示条（带下载链接），这里不重复一遍。 */}
          <button className="primary" onClick={() => setOpenCreate(true)} disabled={Boolean(gitHint)} title={gitHint ?? undefined}><Plus size={16} /> {t("home.createAgent")}</button>
        </div>
      </header>
      <main className="home-content">
        <div className="home-content-inner">
        {error && <ErrorBanner text={error} onClose={onDismissError} />}
        {/* 首启引导放最上面：新装的机器上目录里只有元智能体，光看卡片不知道从哪下手。
            可关、记本地、帮助页能重开（见 components/onboarding.tsx）。 */}
        <OnboardingCard />
        <AgentCatalog
          agents={agents}
          runningAgents={runningAgents}
          ui={agentUi}
          upgradeAvailable={upgradeAvailable}
          onOpen={onOpen}
          onDelete={onDelete}
          onExport={(agent) => setExportTarget(agent)}
          onManagePassword={onManagePassword}
          onEditInfo={onEditInfo}
          onUpgrade={onUpgrade}
          onCreate={() => setOpenCreate(true)}
          onUiChanged={onAgentUiChanged}
          marketHref={marketEnabled !== false ? APP_PATHS.market : undefined}
        />
        {/* 首页没有侧栏，所以「帮助」在这里落一条页脚：四个链接都是站内 hash，断网也打得开。
            onboarding 卡可以关掉，而关掉以后首页不能一个"我不会用怎么办"的入口都不剩。 */}
        <footer className="home-footer">
          <span>{productName()}{info?.version ? ` v${info.version}` : ""}</span>
          <span className="home-footer-sep" aria-hidden="true">·</span>
          <a href={APP_PATHS.help}>{t("home.help")}</a>
          <span className="home-footer-sep" aria-hidden="true">·</span>
          <a href={APP_PATHS.about}>{t("home.about")}</a>
          <span className="home-footer-sep" aria-hidden="true">·</span>
          <a href={APP_PATHS.terms}>{t("home.terms")}</a>
          <span className="home-footer-sep" aria-hidden="true">·</span>
          <a href={APP_PATHS.privacy}>{t("home.privacy")}</a>
        </footer>
        </div>
      </main>
      {openCreate && <CreateAgentModal runtimes={runtimes} connections={connections} onClose={() => setOpenCreate(false)} onCreate={onCreate} />}
      {pendingImport && <ImportStateDialog
        title={t("home.import.title", { name: pendingImport.name })}
        picked={picked}
        onCancel={() => setPendingImport(null)}
        onPick={(withState) => void runImport(withState)}
      />}
      {exportTarget && <ExportPackDialog
        agent={exportTarget}
        busy={picked !== null}
        onCancel={() => setExportTarget(null)}
        onExport={(selection) => void runExport(selection)}
      />}
    </div>
  );
}

type StatePick = "withState" | "assets" | null;

/**
 * 导入前的二选一：包里的会话与记忆要不要一起恢复。
 *
 * 以前是三枚按钮挤在同一行（「仅资产（不含会话/记忆）」这种长标签 + 一个 12px 的解释句），
 * 520px 的弹窗里读不出重点、也不知道哪个是常用路径。改成两张大卡片：图标 + 标题 + 一句话，
 * 主路径（连会话与记忆一起搬）用品牌色块标出来，点卡片即执行；「取消」退成底部一枚低调按钮。
 */
const importChoiceCopy = {
  prompt: "home.import.prompt",
  withState: "home.import.withState",
  assetsOnly: "home.import.assetsOnly",
  busy: "home.import.busy",
} as const satisfies Record<string, MsgKey>;

function ImportStateDialog({ title, picked, onCancel, onPick }: { title: string; picked: StatePick; onCancel: () => void; onPick: (withState: boolean) => void; }) {
  const t = useT();
  const busy = picked !== null;
  const options = [
    { withState: true, icon: <MessagesSquare size={17} />, label: "home.import.optWithState" as MsgKey, hint: importChoiceCopy.withState },
    { withState: false, icon: <Package size={17} />, label: "home.import.optAssets" as MsgKey, hint: importChoiceCopy.assetsOnly },
  ];
  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="modal choice-modal" role="dialog" aria-modal="true" aria-busy={busy}>
        <div className="modal-title"><strong>{title}</strong><span>{t(importChoiceCopy.prompt)}</span></div>
        <div className="choice-options">
          {options.map((option) => {
            const active = picked === (option.withState ? "withState" : "assets");
            return (
              <button
                key={option.label}
                type="button"
                className={`choice-card${option.withState ? " recommended" : ""}${active ? " is-busy" : ""}`}
                disabled={busy}
                onClick={() => onPick(option.withState)}
              >
                <span className="choice-icon">{option.icon}</span>
                <span className="choice-body"><strong>{t(option.label)}</strong><span>{t(option.hint)}</span></span>
                {active ? <span className="choice-busy">{t(importChoiceCopy.busy)}</span> : <ChevronRight size={16} className="choice-arrow" />}
              </button>
            );
          })}
        </div>
        <div className="modal-actions"><button className="secondary" type="button" disabled={busy} onClick={onCancel}>{t("home.cancel")}</button></div>
      </div>
    </div>
  );
}

/** 勾上附件后，超过这个量就明说「包会很大」（和服务端 `EXPORT_SIZE_WARN_BYTES` 同一根线）。 */
const PACK_BIG_BYTES = 20 * 1024 * 1024;

/**
 * 导出弹窗：逐个勾「资产 / 会话 / 附件」，勾附件时当场给出体积估算。
 *
 * 为什么不再是「二选一」：会话正文和附件是两类完全不同的东西 —— 用户想带着对话接着聊（几 KB 的 json），
 * 却未必想把聊天里传过的几百 MB 视频、PDF 一起搬走；以前它们被同一个 `sessions/` 绑死，只能全带或全不带。
 * 现在分开勾，且**勾之前先看见要付多少 MB**（`exportEstimate`：本地遍历文件系统算原始体积，不打包，很快）。
 *
 * 资产那一项固定勾上且不可取消：包里没有 `repo.bundle` 就不是一个能导入的智能体（服务端也会拒绝导入）。
 *
 * 「共享资源」默认不勾：它是共享池里的元资产，不属于这个 Agent。勾上才会把本地没有的那部分
 * 实打实装进包（包变大，但到了没有共享池的机器上也能独立跑）。
 */
function ExportPackDialog({ agent, busy, onCancel, onExport }: { agent: Agent; busy: boolean; onCancel: () => void; onExport: (selection: Omit<AgentExportSelection, "memory">) => void; }) {
  const t = useT();
  const [selection, setSelection] = useState({ assets: true, system: false, sessions: true, attachments: false });
  const [estimate, setEstimate] = useState<AgentExportEstimate | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    api.agents.exportEstimate(agent.name)
      .then((value) => { if (alive) setEstimate(value); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [agent.name]);

  const toggle = (key: "system" | "sessions" | "attachments") => setSelection((prev) => ({ ...prev, [key]: !prev[key] }));
  const sessionsBytes = estimate ? estimate.sessions + estimate.memory : null;
  const total = estimate
    ? estimate.assets + (selection.system ? estimate.system : 0) + (selection.sessions ? estimate.sessions + estimate.memory : 0) + (selection.attachments ? estimate.attachments : 0)
    : null;
  const bigAttachments = !!estimate && selection.attachments && estimate.attachments > PACK_BIG_BYTES;

  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }}>
      <div className="modal choice-modal" role="dialog" aria-modal="true" aria-busy={busy}>
        <div className="modal-title">
          <strong>{t("home.export.title", { name: agentTitle(agent.name, agent.displayName) })}</strong>
          <span>{t("home.export.prompt")}</span>
        </div>
        <div className="pack-options">
          <label className="pack-option is-locked">
            <input type="checkbox" checked disabled readOnly />
            <span className="choice-icon"><Package size={17} /></span>
            <span className="choice-body">
              <strong>{t("home.export.assets")}</strong>
              <span>{t("home.export.assetsHint")}</span>
            </span>
            <span className="pack-size">{estimate ? formatSize(estimate.assets) : "…"}</span>
          </label>
          <label className="pack-option">
            <input type="checkbox" checked={selection.system} onChange={() => toggle("system")} />
            <span className="choice-icon"><Boxes size={17} /></span>
            <span className="choice-body">
              <strong>{t("home.export.system")}</strong>
              <span>{t("home.export.systemHint")}</span>
            </span>
            <span className="pack-size">{estimate ? formatSize(estimate.system) : "…"}</span>
          </label>
          <label className="pack-option">
            <input type="checkbox" checked={selection.sessions} onChange={() => toggle("sessions")} />
            <span className="choice-icon"><MessagesSquare size={17} /></span>
            <span className="choice-body">
              <strong>{t("home.export.sessions")}</strong>
              <span>{t("home.export.sessionsHint")}</span>
            </span>
            <span className="pack-size">{sessionsBytes === null ? "…" : formatSize(sessionsBytes)}</span>
          </label>
          <label className="pack-option">
            <input type="checkbox" checked={selection.attachments} onChange={() => toggle("attachments")} />
            <span className="choice-icon"><Paperclip size={17} /></span>
            <span className="choice-body">
              <strong>{t("home.export.attachments")}</strong>
              <span>{t("home.export.attachmentsHint")}</span>
            </span>
            <span className="pack-size">{estimate ? formatSize(estimate.attachments) : "…"}</span>
          </label>
        </div>
        {failed && <p className="pack-note">{t("home.export.estimateFailed")}</p>}
        {bigAttachments && <p className="pack-note is-warn">{t("home.export.bigAttachments", { size: formatSize(estimate!.attachments) })}</p>}
        <div className="modal-actions pack-actions">
          <span className="pack-total">{total === null ? t("home.export.totalPending") : t("home.export.total", { size: formatSize(total) })}</span>
          <span className="pack-buttons">
            <button className="secondary" type="button" disabled={busy} onClick={onCancel}>{t("home.cancel")}</button>
            <button className="primary" type="button" disabled={busy} onClick={() => onExport(selection)}>{busy ? t("home.export.packing") : t("home.export.action")}</button>
          </span>
        </div>
      </div>
    </div>
  );
}

/** 字节数给人看：1023 B / 12.3 KB / 194 MB / 1.2 GB。`null` 表示还没算出来。 */
function formatSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "…";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function CreateAgentModal({ runtimes, connections, onClose, onCreate }: { runtimes: RuntimeInfo[]; connections: ModelConnection[]; onClose: () => void; onCreate: (name: string, goal: string, runtime?: AgentRuntime, displayName?: string) => Promise<void>; }) {
  const [name, setName] = useState("");
  // 可选：英文标识当目录名、中文当卡片名，一次填清——留空就是历史行为（显示名 = 名称）。
  const [displayName, setDisplayName] = useState("");
  const [goal, setGoal] = useState("");
  const [runtimeId, setRuntimeId] = useState("");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = useT();
  // 精简包里没有「运行时」可选：它只有一个，替用户选上，让这一步从界面上消失（见 lite.tsx）。
  const lite = useLite();
  // 不可用运行时（扫描不到 / 装了没登录）不列出来——只让人从当下真能跑的引擎里挑，不摆一排"不可用"。
  const availableRuntimes = runtimes.filter((item) => item.healthy);
  useEffect(() => {
    if (!lite || runtimeId) return;
    const only = runtimes.find((item) => item.healthy) ?? runtimes[0];
    if (only) setRuntimeId(only.runtime);
  }, [lite, runtimes, runtimeId]);
  // No implicit defaults: the user picks the Runtime engine and the model it should resolve.
  const providerGroups = buildProviderGroups(runtimeId || undefined, runtimes, connections);
  const modelCount = providerGroups.reduce((sum, group) => sum + group.choices.length, 0);
  const chosen = providerGroups.flatMap((group) => group.choices).find((choice) => choice.id === model);
  // 这个运行时只能「运行时默认模型」（Claude 家族）时，模型不用选也选不了：替用户填上 default，
  // 否则「模型必填」这条会让创建永远按不下去。
  const locked = modelsLocked(providerGroups);
  const effectiveModel = locked ? (providerGroups.flatMap((group) => group.choices)[0]?.id ?? "default") : model;
  const canSubmit = Boolean(name.trim() && goal.trim() && runtimeId && modelCount > 0 && effectiveModel && !busy);
  const runtimeConfig = { provider: runtimeId, model: effectiveModel };
  const submit = async () => {
    if (!canSubmit) return;
    try { setBusy(true); setError(null); await onCreate(name.trim(), goal.trim(), runtimeConfig, displayName.trim() || undefined); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return (
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal create-agent-modal">
        <div className="modal-title"><strong>{t("home.createAgent")}</strong><span>{t("home.create.subtitle")}</span></div>
        <label className="modal-field">{t("home.create.name")}<input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} placeholder={t("home.create.namePlaceholder")} /><span className="modal-hint">{t("home.create.hint.name")}</span></label>
        <label className="modal-field">{t("home.create.displayName")}<input value={displayName} maxLength={32} onChange={(e) => setDisplayName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} placeholder={t("home.create.displayNamePlaceholder")} /><span className="modal-hint">{t("home.create.hint.displayName")}</span></label>
        <label className="modal-field">{t("home.create.goal")}<textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={3} placeholder={t("home.create.goalPlaceholder")} /></label>
        {!lite && <div className="modal-field"><span>{t("home.create.runtime")}</span><div className="runtime-picker">{availableRuntimes.map((item) => <button type="button" key={item.runtime} className={`runtime-option ${runtimeCovers(item, runtimeId) ? "selected" : ""}`} onClick={() => { setRuntimeId(item.runtime); setModel(""); }}><span className="runtime-dot" /><span className="runtime-name">{runtimeLabel(item.runtime)}</span></button>)}{availableRuntimes.length === 0 && <div className="model-note">{t("home.create.noRuntime")}</div>}</div></div>}
        <div className="modal-field"><span>{t("home.create.model")}</span>{runtimeId ? (modelCount > 0 ? <ModelPicker groups={providerGroups} value={effectiveModel} currentLabel={chosen ? `${chosen.provider} · ${chosen.label}` : locked ? t("home.create.lockedModel") : t("home.create.pickModel")} probe={(connectionId) => api.modelConnections.models(connectionId)} onSelect={setModel} /> : <div className="model-note">{t(lite ? "home.create.noModel" : "home.create.noModelSwitch")}</div>) : <div className="model-note">{t("home.create.preparing")}</div>}{chosen && <div className="model-note">{t("home.create.using", { target: `${lite ? "" : `${runtimeLabel(runtimeId)} · `}${chosen.provider} · ${chosen.label}` })}</div>}</div>
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions"><button className="secondary" onClick={onClose} disabled={busy}>{t("home.cancel")}</button><button className="primary" onClick={() => void submit()} disabled={!canSubmit}>{busy ? t("home.create.creating") : t("home.create.action")}</button></div>
      </div>
    </div>
  );
}

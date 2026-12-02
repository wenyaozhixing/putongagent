import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { api } from "../api";
import { agentTitle, buildProviderGroups, configLabel, runtimeLabel } from "../catalog";
import { useLite } from "../lite";
import type { Agent, ModelConnection, RuntimeInfo, ScheduleTask } from "../types";
import { ModelPicker } from "../components/model-picker";
import { ConfirmDialog, Empty, ErrorBanner, date } from "../components/shared";
import { usePrettyText } from "../path-display";
import { useLocale } from "../i18n/locale";
import { currentLocale, translate, type Locale, type MsgKey } from "../i18n";
import { productErrorMessage } from "../error-text";

interface SchedulesProps {
  agent: Agent;
  runtimes: RuntimeInfo[];
  connections: ModelConnection[];
  onOpenSession: (sessionId: string) => void;
}

/** One-tap cron presets — cron syntax is the main barrier for anyone who doesn't write it often. */
const CRON_PRESETS: Array<{ labelKey: MsgKey; cron: string }> = [
  { labelKey: "schedules.preset.every5m", cron: "*/5 * * * *" },
  { labelKey: "schedules.preset.hourly", cron: "0 * * * *" },
  { labelKey: "schedules.preset.daily9", cron: "0 9 * * *" },
  { labelKey: "schedules.preset.daily18", cron: "0 18 * * *" },
  { labelKey: "schedules.preset.monday9", cron: "0 9 * * 1" },
  { labelKey: "schedules.preset.monthly9", cron: "0 9 1 * *" },
];

const WEEKDAYS: MsgKey[] = [
  "schedules.weekday.0", "schedules.weekday.1", "schedules.weekday.2", "schedules.weekday.3",
  "schedules.weekday.4", "schedules.weekday.5", "schedules.weekday.6",
];

/**
 * cron 表达式的**人话**版本：`0 9 * * *` → 「每天 09:00」。
 *
 * 卡片上直接印 `0 9 * * *`，等于要求用户会读 cron 才知道这条任务什么时候跑。原始表达式不丢——
 * 放进悬停提示（`title`），要核对的人照样能看到。
 *
 * 语言按当前界面语言（`locale` 参数只为测试与复用留口，默认跟随全局）。
 */
export function cronLabel(cron: string, locale: Locale = currentLocale()): string {
  const tr = (key: MsgKey, vars?: Record<string, string | number>): string => translate(locale, key, vars);
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return cron;
  const [minute, hour, day, month, weekday] = fields;
  const isNum = (value: string): boolean => /^\d+$/.test(value);
  const pad = (value: string): string => value.padStart(2, "0");
  // 每 n 分钟 / 每小时：小时、日、月、周都任意。
  if (/^\*(\/\d+)?$/.test(minute) && hour === "*" && day === "*" && month === "*" && weekday === "*") {
    const step = minute.includes("/") ? Number(minute.split("/")[1]) : 1;
    return step === 1 ? tr("schedules.cron.everyMinute") : tr("schedules.cron.everyNMinutes", { n: step });
  }
  // 每小时（整点 / 某分钟）。
  if (isNum(minute) && hour === "*" && day === "*" && month === "*" && weekday === "*") {
    return minute === "0" ? tr("schedules.cron.hourly") : tr("schedules.cron.hourlyAt", { minute });
  }
  if (!isNum(minute) || !isNum(hour)) return cron;
  const at = `${pad(hour)}:${pad(minute)}`;
  if (day === "*" && month === "*" && weekday === "*") return tr("schedules.cron.daily", { at });
  if (day === "*" && month === "*" && isNum(weekday)) return tr("schedules.cron.weekly", { day: tr(WEEKDAYS[Number(weekday) % 7]), at });
  if (isNum(day) && month === "*" && weekday === "*") return tr("schedules.cron.monthly", { day: Number(day), at });
  return cron;
}

/**
 * 卡片上显示的 `id`。界面新建的任务 id 是后端生成的 UUID（`randomUUID()`），命令行建的才是
 * 人起的名（`dsh-track`）。UUID 完整 36 位没法看，截前 8 位；人起的名原样显示。
 * 完整值留在悬停提示里，复制粘贴时仍拿得到——它是 `schedule.js enable|run|delete` 的唯一凭据。
 */
export function taskIdLabel(id: string): string {
  return id.length > 12 && /^[0-9a-f-]+$/i.test(id) ? id.slice(0, 8) : id;
}

/** One representative zone per UTC offset — the full IANA list (400+) is noise for a schedule form. */
const TIMEZONES: Array<{ value: string; offset: string; city?: MsgKey }> = [
  { value: "Pacific/Honolulu", offset: "UTC-10", city: "schedules.tz.honolulu" },
  { value: "America/Anchorage", offset: "UTC-9", city: "schedules.tz.anchorage" },
  { value: "America/Los_Angeles", offset: "UTC-8", city: "schedules.tz.losAngeles" },
  { value: "America/Denver", offset: "UTC-7", city: "schedules.tz.denver" },
  { value: "America/Chicago", offset: "UTC-6", city: "schedules.tz.chicago" },
  { value: "America/New_York", offset: "UTC-5", city: "schedules.tz.newYork" },
  { value: "America/Halifax", offset: "UTC-4", city: "schedules.tz.halifax" },
  { value: "America/Sao_Paulo", offset: "UTC-3", city: "schedules.tz.saoPaulo" },
  { value: "Atlantic/Azores", offset: "UTC-1", city: "schedules.tz.azores" },
  { value: "UTC", offset: "UTC±0" },
  { value: "Europe/London", offset: "UTC+0", city: "schedules.tz.london" },
  { value: "Europe/Paris", offset: "UTC+1", city: "schedules.tz.paris" },
  { value: "Europe/Athens", offset: "UTC+2", city: "schedules.tz.athens" },
  { value: "Europe/Moscow", offset: "UTC+3", city: "schedules.tz.moscow" },
  { value: "Asia/Dubai", offset: "UTC+4", city: "schedules.tz.dubai" },
  { value: "Asia/Karachi", offset: "UTC+5", city: "schedules.tz.karachi" },
  { value: "Asia/Kolkata", offset: "UTC+5:30", city: "schedules.tz.newDelhi" },
  { value: "Asia/Dhaka", offset: "UTC+6", city: "schedules.tz.dhaka" },
  { value: "Asia/Bangkok", offset: "UTC+7", city: "schedules.tz.bangkok" },
  { value: "Asia/Shanghai", offset: "UTC+8", city: "schedules.tz.beijing" },
  { value: "Asia/Tokyo", offset: "UTC+9", city: "schedules.tz.tokyo" },
  { value: "Australia/Sydney", offset: "UTC+10", city: "schedules.tz.sydney" },
  { value: "Pacific/Noumea", offset: "UTC+11", city: "schedules.tz.noumea" },
  { value: "Pacific/Auckland", offset: "UTC+12", city: "schedules.tz.auckland" },
];

/** The browser's own zone — the sensible default for a new task. */
const BROWSER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Browser zone first when it isn't already in the list, so the default always has a matching option. */
const SELECT_TIMEZONES = TIMEZONES.some((zone) => zone.value === BROWSER_TIMEZONE) ? TIMEZONES : [{ value: BROWSER_TIMEZONE, offset: "" }, ...TIMEZONES];

/**
 * Per-Agent scheduled tasks. The page owns its data (like `Overview`): it lists only this
 * Agent's tasks and refetches while something is running.
 */
export function Schedules({ agent, runtimes, connections, onOpenSession }: SchedulesProps) {
  const t = useLocale().t;
  const [tasks, setTasks] = useState<ScheduleTask[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<ScheduleTask | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ScheduleTask | null>(null);
  const [pendingRun, setPendingRun] = useState<Set<string>>(new Set());
  const disposed = useRef(false);

  const show = (e: unknown): void => setError(e instanceof Error ? e.message : String(e));
  const refetch = useCallback(async () => {
    try { const next = await api.schedules.list(agent.name); if (!disposed.current) setTasks(next); }
    catch (e) { if (!disposed.current) show(e); }
  }, [agent.name]);

  useEffect(() => {
    disposed.current = false;
    void refetch();
    return () => { disposed.current = true; };
  }, [refetch]);

  // Poll only while a run is in flight — a task's `running` flag is set by the Scheduler, and
  // `pendingRun` covers the gap before the first refetch reports it.
  const anyRunning = pendingRun.size > 0 || tasks.some((task) => task.running);
  useEffect(() => {
    if (!anyRunning) return;
    const timer = window.setInterval(() => { void refetch(); }, 2000);
    return () => window.clearInterval(timer);
  }, [anyRunning, refetch]);

  // `run` blocks until the whole turn finishes (minutes), so never await it in the click handler.
  const run = (id: string) => {
    setPendingRun((prev) => new Set(prev).add(id));
    void api.schedules.run(id).catch(show).finally(() => {
      setPendingRun((prev) => { const next = new Set(prev); next.delete(id); return next; });
      void refetch();
    });
  };
  const toggleEnabled = async (task: ScheduleTask) => {
    try { await api.schedules.update(task.id, { enabled: !task.enabled }); await refetch(); } catch (e) { show(e); }
  };
  const resetCount = async (task: ScheduleTask) => {
    try { await api.schedules.resetCount(task.id); await refetch(); } catch (e) { show(e); }
  };
  const confirmDelete = async () => {
    if (!pendingDelete) return;
    try { await api.schedules.remove(pendingDelete.id); setPendingDelete(null); await refetch(); } catch (e) { show(e); }
  };

  const failed = tasks.filter((task) => task.lastRunStatus === "failed").length;
  const lastRun = tasks.map((task) => task.lastRunAt).filter((value): value is string => !!value).sort().slice(-1)[0];

  return (
    <section>
      <div className="hero-row">
        <div>
          <p className="eyebrow">{t("schedules.title")}</p>
          <h1>{t("schedules.title")}</h1>
          <p className="sub wide">{t("schedules.sub", { agent: agentTitle(agent.name, agent.displayName) })}</p>
        </div>
        <div className="hero-buttons">
          <button className="primary" onClick={() => setCreating(true)}><Plus size={16} /> {t("schedules.new")}</button>
        </div>
      </div>
      {error && <ErrorBanner text={error} />}
      <div className="stat-grid schedule-stats">
        <div className="stat-card"><span>{t("schedules.stat.total")}</span><strong>{tasks.length}</strong></div>
        <div className="stat-card"><span>{t("schedules.stat.enabled")}</span><strong>{tasks.filter((task) => task.enabled).length}</strong></div>
        <div className="stat-card"><span>{t("schedules.stat.failed")}</span><strong className={failed ? "bad" : ""}>{failed}</strong></div>
        <div className="stat-card"><span>{t("schedules.stat.lastRun")}</span><strong>{lastRun ? date(lastRun) : "—"}</strong></div>
      </div>
      {tasks.length
        ? <div className="list-grid">{tasks.map((task) => (
            <ScheduleCard key={task.id} task={task} root={agent.root} running={pendingRun.has(task.id)} onRun={run} onEdit={setEditing} onToggle={toggleEnabled} onDelete={setPendingDelete} onOpenSession={onOpenSession} onResetCount={resetCount} />
          ))}</div>
        : <Empty text={t("schedules.empty")} />}
      {(creating || editing) && <ScheduleModal agent={agent} runtimes={runtimes} connections={connections} initial={editing ?? undefined} onClose={() => { setCreating(false); setEditing(null); }} onSaved={async () => { setCreating(false); setEditing(null); await refetch(); }} />}
      {pendingDelete && <ConfirmDialog title={t("schedules.delete.title")} message={t("schedules.delete.message", { prompt: `「${pendingDelete.prompt.slice(0, 40)}」` })} confirmLabel={t("schedules.delete.confirm")} onCancel={() => setPendingDelete(null)} onConfirm={() => void confirmDelete()} />}
    </section>
  );
}

function ScheduleCard({ task, root, running, onRun, onEdit, onToggle, onDelete, onOpenSession, onResetCount }: {
  task: ScheduleTask;
  /** 这个智能体的工作区：描述里的绝对路径改成相对路径显示（完整内容在悬停里）。 */
  root: string;
  running: boolean;
  onRun: (id: string) => void;
  onEdit: (task: ScheduleTask) => void;
  onToggle: (task: ScheduleTask) => void;
  onDelete: (task: ScheduleTask) => void;
  onOpenSession: (id: string) => void;
  onResetCount: (task: ScheduleTask) => void;
}) {
  // 次数用尽：调度器已摘掉作业（nextRunAt 为空），只能改大上限或重置次数才能继续跑。
  const spent = task.maxRuns !== undefined && (task.runCount ?? 0) >= task.maxRuns;
  const pretty = usePrettyText(root);
  const { t, locale } = useLocale();
  return (
    <article className="panel schedule-card">
      <div className="schedule-head">
        <span className={`schedule-badge ${task.enabled ? "on" : "off"}`}>{task.enabled ? t("schedules.badge.on") : t("schedules.badge.off")}</span>
        {spent && <span className="schedule-badge warn">{t("schedules.badge.spent")}</span>}
        <code className="schedule-cron" title={t("schedules.cron.raw", { cron: task.schedule })}>{cronLabel(task.schedule, locale)}{task.timezone ? ` · ${task.timezone}` : ""}</code>
      </div>
      <code className="schedule-id" title={task.id}>{taskIdLabel(task.id)}</code>
      {/* 描述里常带绝对路径（`/home/<用户名>/…/artifacts/x.md`）：显示成工作区相对路径，
          完整内容留在悬停里（复制粘贴时仍拿得到原文）。 */}
      <p className="schedule-prompt" title={task.prompt}>{pretty(task.prompt)}</p>
      <div className="schedule-status">
        {task.running ? <span className="warn">{t("schedules.status.running")}</span>
          : task.lastRunStatus === "success" ? <span className="ok">{t("schedules.status.success")}</span>
          : task.lastRunStatus === "failed" ? <span className="bad">{t("schedules.status.failed")}</span>
          : <span className="muted">{t("schedules.status.never")}</span>}
        {task.runCount ? <span className="muted">{t("schedules.count", { count: task.runCount, max: task.maxRuns !== undefined ? ` / ${task.maxRuns}` : "" })}</span> : null}
        {task.lastRunAt && <span className="muted">{date(task.lastRunAt)}</span>}
        {task.enabled && task.nextRunAt && <span className="muted">{t("schedules.nextRun", { at: date(task.nextRunAt) })}</span>}
        {(task.runtime || task.model) && <span className="muted">{configLabel(task.runtime, task.model)}</span>}
        <span className="muted">{task.sessionMode === "reuse" ? t("schedules.sessionMode.reuse") : t("schedules.sessionMode.new")}</span>
      </div>
      {task.lastError && <div className="schedule-error">{productErrorMessage(task.lastError)}</div>}
      <div className="schedule-actions">
        <button className="secondary" disabled={running || task.running || !task.enabled || spent} title={!task.enabled ? t("schedules.action.runDisabled") : spent ? t("schedules.action.runSpent") : undefined} onClick={() => onRun(task.id)}>{running || task.running ? t("schedules.status.running") : t("schedules.action.run")}</button>
        {task.runCount ? <button className="secondary" onClick={() => onResetCount(task)} title={t("schedules.action.resetTitle")}>{t("schedules.action.reset")}</button> : null}
        <button className="secondary" disabled={!task.lastSessionId} title={task.lastSessionId ? t("schedules.action.viewTitle") : t("schedules.action.viewEmpty")} onClick={() => task.lastSessionId && onOpenSession(task.lastSessionId)}>{t("schedules.action.view")}</button>
        <button className="secondary" onClick={() => onEdit(task)}>{t("schedules.action.edit")}</button>
        <button className="secondary" onClick={() => onToggle(task)}>{task.enabled ? t("schedules.action.disable") : t("schedules.action.enable")}</button>
        <button className="secondary schedule-remove" onClick={() => onDelete(task)}>{t("schedules.action.delete")}</button>
      </div>
    </article>
  );
}

/** New/edit form. `initial` switches to edit; the Agent is fixed (the page is per-Agent). */
function ScheduleModal({ agent, runtimes, connections, initial, onClose, onSaved }: { agent: Agent; runtimes: RuntimeInfo[]; connections: ModelConnection[]; initial?: ScheduleTask; onClose: () => void; onSaved: () => void | Promise<void>; }) {
  // 精简包没有「运行时」可选，这一行不渲染（见 lite.tsx）。
  const lite = useLite();
  const t = useLocale().t;
  const [schedule, setSchedule] = useState(initial?.schedule ?? "");
  // New tasks default to the browser's zone; editing keeps the task's own (possibly empty) value.
  const [timezone, setTimezone] = useState(initial ? initial.timezone ?? "" : BROWSER_TIMEZONE);
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  // Runtime/model override: empty = follow the Agent's own preference. Model is tied to a Runtime,
  // so changing the Runtime resets the model (a model only means something for its Runtime).
  const [runtimeId, setRuntimeId] = useState(initial?.runtime ?? "");
  const [model, setModel] = useState(initial?.model ?? "");
  // 会话模式：默认 new = 每次触发新建一条；reuse = 接着上一次执行的会话追加。
  const [sessionMode, setSessionMode] = useState<"new" | "reuse">(initial?.sessionMode ?? "new");
  // 总次数上限：0 / 空 = 不限制。留字符串，提交前才校验，免得边输边被格式化。
  const [maxRuns, setMaxRuns] = useState(initial?.maxRuns !== undefined ? String(initial.maxRuns) : "0");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const providerGroups = buildProviderGroups(runtimeId || undefined, runtimes, connections);
  const modelCount = providerGroups.reduce((sum, group) => sum + group.choices.length, 0);
  const chosenModel = providerGroups.flatMap((group) => group.choices).find((choice) => choice.id === model);
  // 0 / 空 = 不限制；其余必须是非负整数（后端也会再校验一次）。
  const maxRunsText = maxRuns.trim();
  const maxRunsValue = maxRunsText === "" ? 0 : Number(maxRunsText);
  const maxRunsValid = Number.isInteger(maxRunsValue) && maxRunsValue >= 0;
  const canSubmit = Boolean(schedule.trim() && prompt.trim() && maxRunsValid && !busy);
  // The backend can set a timezone but not clear one, so a blank field means "leave as is".
  const tz = timezone.trim() ? { timezone: timezone.trim() } : {};
  // runtime/model are sent verbatim: blank clears the override (backend drops blanks), non-blank sets it.
  const run = { runtime: runtimeId, model, maxRuns: maxRunsValue };
  const submit = async () => {
    if (!canSubmit) return;
    try {
      setBusy(true); setError(null);
      if (initial) await api.schedules.update(initial.id, { schedule: schedule.trim(), prompt: prompt.trim(), enabled, sessionMode, ...tz, ...run });
      else await api.schedules.create({ agent: agent.name, schedule: schedule.trim(), prompt: prompt.trim(), enabled, sessionMode, ...tz, ...run });
      await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return (
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal schedule-modal">
        <div className="modal-title"><strong>{initial ? t("schedules.modal.edit") : t("schedules.modal.new")}</strong><span>{t("schedules.modal.agent", { agent: agentTitle(agent.name, agent.displayName) })}</span></div>
        <div className="schedule-form">
          <label className="modal-field wide">{t("schedules.field.cron")}<input autoFocus value={schedule} onChange={(e) => setSchedule(e.target.value)} placeholder="0 9 * * *" /></label>
          <div className="cron-presets wide">
            {CRON_PRESETS.map((preset) => (
              <button type="button" key={preset.cron} className={`cron-preset ${schedule === preset.cron ? "active" : ""}`} onClick={() => setSchedule(preset.cron)}>{t(preset.labelKey)}</button>
            ))}
          </div>
          {/* cron 语法说明常年占三行，却是「偶尔查一次」的内容：折进可展开的 details，
              新建/编辑弹窗在 14 寸笔记本（1440×812 视口）里才不用滚动。预置按钮已经把常用写法
              摆在眼前，说明留给出问题的人自己展开。 */}
          <details className="cron-help-wrap wide">
            <summary>{t("schedules.cronHelp.toggle")}</summary>
            <div className="cron-help">
              <div>{t("schedules.cronHelp.fields")}<code>{t("schedules.cronHelp.f1")}</code> <code>{t("schedules.cronHelp.f2")}</code> <code>{t("schedules.cronHelp.f3")}</code> <code>{t("schedules.cronHelp.f4")}</code> <code>{t("schedules.cronHelp.f5")}</code>{t("schedules.cronHelp.fields2")}</div>
              <div><code>*</code> {t("schedules.cronHelp.syntax1")}<code>*/n</code> {t("schedules.cronHelp.syntax2")}<code>1-5</code> {t("schedules.cronHelp.syntax3")}<code>1,3,5</code> {t("schedules.cronHelp.syntax4")}</div>
              <div>{t("schedules.cronHelp.examplePre")}<code>30 14 5 * *</code></div>
            </div>
          </details>
          <div className="modal-section wide">{t("schedules.section.execution")}</div>
          <label className="modal-field row">{t("schedules.field.timezone")}<select value={timezone} onChange={(e) => setTimezone(e.target.value)}><option value="">{t("schedules.field.utc")}</option>{SELECT_TIMEZONES.map((zone) => <option key={zone.value} value={zone.value}>{zone.city ? `${zone.offset} ${t(zone.city)}` : `${zone.offset} ${zone.value}`} · {zone.value}</option>)}</select>{initial?.timezone && <span className="modal-hint">{t("schedules.field.timezoneSet", { tz: initial.timezone })}</span>}</label>
          <label className="modal-field row">{t("schedules.field.maxRuns")}<input type="number" min={0} step={1} value={maxRuns} onChange={(e) => setMaxRuns(e.target.value)} placeholder="0" /><span className="modal-hint">{maxRunsValid ? (maxRunsValue > 0 ? t("schedules.field.maxRunsLimit", { n: maxRunsValue, done: initial?.runCount ?? 0 }) : t("schedules.field.maxRunsZero")) : t("schedules.field.maxRunsInvalid")}</span></label>
          <label className="modal-field wide row">{t("schedules.field.sessionMode")}<select value={sessionMode} onChange={(e) => setSessionMode(e.target.value === "reuse" ? "reuse" : "new")}><option value="new">{t("schedules.field.sessionModeNew")}</option><option value="reuse">{t("schedules.field.sessionModeReuse")}</option></select><span className="modal-hint">{t("schedules.field.sessionModeHint")}</span></label>
          {!lite && <label className="modal-field wide row">{t("schedules.field.runtime")}<select value={runtimeId} onChange={(e) => { setRuntimeId(e.target.value); setModel(""); }}><option value="">{t("schedules.field.runtimeDefault", { config: configLabel(agent.runtime?.provider, agent.runtime?.model) })}</option>{runtimes.map((item) => <option key={item.runtime} value={item.runtime} disabled={!item.healthy}>{runtimeLabel(item.runtime)}{item.healthy ? "" : t("schedules.field.runtimeUnavailable")}</option>)}</select></label> }
          {runtimeId && <div className="modal-field wide"><span>{t("schedules.field.model")}</span>{modelCount > 0 ? <ModelPicker groups={providerGroups} value={model} currentLabel={chosenModel ? `${chosenModel.provider} · ${chosenModel.label}` : t("schedules.field.modelDefault")} probe={(connectionId) => api.modelConnections.models(connectionId)} onSelect={setModel} /> : <div className="model-note">{t("schedules.field.modelNone")}</div>}{chosenModel && <div className="model-note">{t("schedules.field.modelWillUse", { runtime: runtimeLabel(runtimeId), provider: chosenModel.provider, model: chosenModel.label })}</div>}</div>}
          <label className="modal-field wide">{t("schedules.field.prompt")}<textarea className="schedule-prompt-input" value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={5} placeholder={t("schedules.field.promptPlaceholder")} /></label>
        </div>
        <label className="modal-check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> {t("schedules.field.enabled")}</label>
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions"><button className="secondary" onClick={onClose} disabled={busy}>{t("schedules.action.cancel")}</button><button className="primary" onClick={() => void submit()} disabled={!canSubmit}>{busy ? t("schedules.action.saving") : t("schedules.action.save")}</button></div>
      </div>
    </div>
  );
}

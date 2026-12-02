import { useEffect, useRef, useState } from "react";
import { MessageSquare, Plus, QrCode, Trash2 } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { api } from "../api";
import { agentTitle } from "../catalog";
import { ConfirmDialog } from "./shared";
import type { Agent, Channel, ChannelInput, ChannelKind, ChannelScopePolicy, QrSession } from "../types";
import { currentLocale, localeTag, translate, type Locale, type MsgKey } from "../i18n";
import { productErrorMessage } from "../error-text";
import { useT, useLocale } from "../i18n/locale";

/**
 * 渠道编辑器：把平台的 Agent 接到外部 IM（QQ 机器人 / 飞书自建应用 / 微信）。
 *
 * 它与「模型提供商」同性质：全平台共享、**运行期就能改**的平台级配置，所以放在「设置」页，
 * 而不是某个 Agent 里。
 *
 * 排版照搬设置页本来的样子——卡片里一行一个渠道，配一个开关；新增/编辑走弹窗。
 * 一屏摆十几个输入框的表单不属于这个界面：渠道绝大多数时候只需要"看一眼通没通"，
 * 只有真要改的时候才该展开那堆字段。
 *
 * 另外两件事是刻意做给人看的：
 * 1. **开关就是总闸**（启用 = 开机自动连、改配置自动重连，见 engine/channel/manager.ts 的 reconcile）；
 *    连接状态另有状态点/徽章，不跟开关抢位置。
 * 2. **默认收口** —— 新渠道私聊是空白名单、群聊是关闭的。这不是麻烦，是让"随手建个渠道"
 *    不等于"把能跑 shell 的 Agent 交给所有人"。
 *
 * 扫码连接：手抄 AppID/AppSecret 是容易出错又容易泄密的一步，所以给了官方扫码通道
 * （QQ 见 engine/channel/qr.ts，微信见 weixin-qr.ts）。它顺带解决一个先有鸡还是先有蛋的问题——
 * 空白名单收不到消息，收不到消息就永远拿不到自己的 openid；而扫码能直接告诉我们谁是扫码的人。
 * 飞书没有扫码：自建应用的 App ID / Secret 只在开发者后台看得到，填进来就是了。
 */

/** 渠道类型 → 给人看的名字。加一种要同时加一个适配器（engine/channel/）。 */
const KIND_LABEL: Record<ChannelKind, MsgKey> = { qqbot: "channels.kind.qqbot", feishu: "channels.kind.feishu", weixin: "channels.kind.weixin" };

/** 各渠道的接入方式，写在弹窗一句提示里——免得用户拿着微信的号去 QQ 后台找 AppID。 */
const KIND_HINT: Record<ChannelKind, MsgKey> = {
  qqbot: "channels.kindHint.qqbot",
  feishu: "channels.kindHint.feishu",
  weixin: "channels.kindHint.weixin",
};

const STATE_LABEL: Record<Channel["status"]["state"], { textKey: MsgKey; className: string }> = {
  stopped: { textKey: "channels.state.stopped", className: "off" },
  connecting: { textKey: "channels.state.connecting", className: "warn" },
  connected: { textKey: "channels.state.connected", className: "on" },
  error: { textKey: "channels.state.error", className: "err" },
};

const MODE_LABEL: Record<ChannelScopePolicy["mode"], MsgKey> = {
  open: "channels.mode.open", allowlist: "channels.mode.allowlist", disabled: "channels.mode.disabled",
};

/** 列表里的一行摘要，形如「私聊 白名单（1）」。空白名单要说清楚"谁都进不来"，别让人以为配好了。 */
function describeScope(scope: ChannelScopePolicy, locale: Locale = currentLocale()): string {
  if (scope.mode !== "allowlist") return translate(locale, MODE_LABEL[scope.mode]);
  return scope.allow.length
    ? translate(locale, "channels.scope.allow", { n: scope.allow.length })
    : translate(locale, "channels.scope.allowEmpty");
}

/** 逗号 / 空格 / 换行分隔的输入 → openid 数组。 */
function parseList(value: string): string[] {
  return value.split(/[\s,，]+/).map((entry) => entry.trim()).filter(Boolean);
}

export function Channels() {
  const { t, locale } = useLocale();
  const [channels, setChannels] = useState<Channel[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Channel | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Channel | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const [nextChannels, nextAgents] = await Promise.all([api.channels.list(), api.agents.list()]);
    setChannels(nextChannels);
    setAgents(nextAgents);
  };
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : String(e))); }, []);

  /** 渠道存的是身份名（路径/派发的键），界面一律显示智能体的显示名；没设显示名时 `agentTitle` 自己回退。 */
  const titleOf = (name: string) => agentTitle(name, agents.find((entry) => entry.name === name)?.displayName);

  /** 只切总闸。其余字段的改动（改完自动重连）走弹窗里的保存。 */
  const toggleEnabled = async (channel: Channel) => {
    try {
      setBusyId(channel.id); setError(null);
      await api.channels.update(channel.id, { enabled: !channel.enabled });
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyId(null); }
  };

  /** 手动重连：只在出错时露出（正常连接由开关和 reconcile 负责）。 */
  const reconnect = async (channel: Channel) => {
    try {
      setBusyId(channel.id); setError(null);
      await api.channels.start(channel.id);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyId(null); }
  };

  const forget = async (channel: Channel) => {
    try {
      setBusyId(channel.id); setError(null);
      await api.channels.forget(channel.id);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyId(null); }
  };

  const remove = async (id: string) => {
    try {
      setBusy(true); setError(null);
      await api.channels.remove(id);
      setPending(null);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <div className="settings-card">
        {channels.map((channel) => {
          const state = channel.enabled ? STATE_LABEL[channel.status.state] : { textKey: "channels.state.disabled" as MsgKey, className: "off" };
          const conversations = channel.status.conversations ?? 0;
          return (
            <div key={channel.id} className={`channel-row${channel.enabled ? "" : " disabled"}`}>
              <div className="channel-icon"><MessageSquare size={16} /></div>
              <div className="channel-main">
                <div className="channel-head">
                  <span className={channel.status.state === "connected" && channel.enabled ? "status-dot" : "status-dot offline"} />
                  <strong>{channel.name}</strong>
                  <span className={`schedule-badge ${state.className}`}>{t(state.textKey)}</span>
                </div>
                <p>
                  {t("channels.row.dm", { dm: describeScope(channel.dm, locale) })} · {t("channels.row.group", { group: describeScope(channel.group, locale) })}
                  {channel.group.mode !== "disabled" ? (channel.requireMentionInGroup ? t("channels.row.mention") : t("channels.row.free")) : ""}
                  {channel.rateLimitPerMinute > 0 ? t("channels.row.rate", { n: channel.rateLimitPerMinute }) : ""}
                </p>
                <p>
                  <span title={titleOf(channel.agent) === channel.agent ? undefined : channel.agent}>{t("channels.row.agent", { agent: titleOf(channel.agent), kind: t(KIND_LABEL[channel.kind]) })}</span>{channel.kind === "weixin" ? "" : t("channels.row.appId", { id: channel.appId })}{t("channels.row.counts", { in: channel.status.messagesIn ?? 0, out: channel.status.messagesOut ?? 0, conversations })}
                  {channel.status.lastMessageAt ? t("channels.row.last", { at: new Date(channel.status.lastMessageAt).toLocaleString(localeTag(locale)) }) : ""}
                </p>
                {channel.status.warning && (
                  <div className="channel-warning">{channel.status.warning}</div>
                )}
                {channel.status.state === "error" && channel.status.lastError && (
                  <div className="channel-error">{productErrorMessage(channel.status.lastError)}</div>
                )}
              </div>
              <div className="channel-actions">
                {channel.enabled && channel.status.state === "error" && (
                  <button className="secondary" type="button" disabled={busyId === channel.id} onClick={() => void reconnect(channel)}>{t("channels.row.retry")}</button>
                )}
                {conversations > 0 && (
                  <button className="secondary" type="button" title={t("channels.row.forgetTitle")} disabled={busyId === channel.id} onClick={() => void forget(channel)}>{t("channels.row.forget")}</button>
                )}
                <button className="secondary" type="button" disabled={busy} onClick={() => setEditing(channel)}>{t("channels.row.edit")}</button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={channel.enabled}
                  aria-label={t("channels.row.switchLabel", { name: channel.name, state: channel.enabled ? t("channels.state.connected") : t("channels.state.disabled") })}
                  title={channel.enabled ? t("channels.row.switchOnTitle") : t("channels.row.switchOffTitle")}
                  className={`switch${channel.enabled ? " on" : ""}`}
                  disabled={busyId === channel.id}
                  onClick={() => void toggleEnabled(channel)}
                />
                <button className="icon-button" type="button" title={t("channels.row.delete")} disabled={busy} onClick={() => setPending(channel)}><Trash2 size={14} /></button>
              </div>
            </div>
          );
        })}
        {!channels.length && (
          <div className="channel-empty">
            <p>{t("channels.empty.title")}</p>
            <p>{t("channels.empty.body")}</p>
          </div>
        )}
        <div className="channel-toolbar">
          <button className="primary" type="button" onClick={() => setCreating(true)}><Plus size={14} /> {t("channels.add")}</button>
        </div>
      </div>
      {error && <div className="modal-error">{error}</div>}

      {(creating || editing) && (
        <ChannelModal
          agents={agents}
          initial={editing ?? undefined}
          onClose={() => { setCreating(false); setEditing(null); }}
          onSaved={async () => { setCreating(false); setEditing(null); await load(); }}
        />
      )}
      {pending && (
        <ConfirmDialog
          title={t("channels.delete.title", { name: pending.name })}
          message={t("channels.delete.message")}
          confirmLabel={t("channels.delete.confirm")}
          busy={busy}
          onCancel={() => setPending(null)}
          onConfirm={() => void remove(pending.id)}
        />
      )}
    </>
  );
}

/** 新增 / 编辑表单。字段多，但只在真要改的时候出现。 */
function ChannelModal({ agents, initial, onClose, onSaved }: {
  agents: Agent[];
  initial?: Channel;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const t = useT();
  const [kind, setKind] = useState<ChannelKind>(initial?.kind ?? "qqbot");
  const [name, setName] = useState(initial?.name ?? "");
  const [appId, setAppId] = useState(initial?.appId ?? "");
  const [appSecret, setAppSecret] = useState("");
  /** 飞书的品牌域名；中文版留空就是 feishu，国际版选 lark。 */
  const [domain, setDomain] = useState(initial?.baseUrl === "lark" ? "lark" : "feishu");
  /** 扫码会话 id：有了它就不需要密钥（服务端自己会去取）。 */
  const [qrId, setQrId] = useState<string | undefined>(undefined);
  const [qrOpen, setQrOpen] = useState(false);
  const [agent, setAgent] = useState(initial?.agent ?? "");
  const [dmMode, setDmMode] = useState<ChannelScopePolicy["mode"]>(initial?.dm.mode ?? "allowlist");
  const [dmAllow, setDmAllow] = useState(initial?.dm.allow.join(", ") ?? "");
  const [groupMode, setGroupMode] = useState<ChannelScopePolicy["mode"]>(initial?.group.mode ?? "disabled");
  const [groupAllow, setGroupAllow] = useState(initial?.group.allow.join(", ") ?? "");
  const [requireMention, setRequireMention] = useState(initial?.requireMentionInGroup ?? true);
  const [rateLimit, setRateLimit] = useState(String(initial?.rateLimitPerMinute ?? 6));
  // 轮换策略：引擎默认开启（48h / 80 条）。以前界面上没有任何入口，用户只会在聊天里突然看到
  // 「（已开启新会话 #2）」，却找不到这个开关。
  const [rotationEnabled, setRotationEnabled] = useState(initial?.rotation?.enabled ?? true);
  const [rotationIdleHours, setRotationIdleHours] = useState(String(initial?.rotation?.idleHours ?? 48));
  const [rotationMaxMessages, setRotationMaxMessages] = useState(String(initial?.rotation?.maxMessages ?? 80));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 微信只有扫码一条路（没有手填的 bot_id/密钥），所以它必须扫完才能存。
  const hasCredentials = kind === "weixin" ? Boolean(qrId || initial) : Boolean(appId.trim());
  // 编辑时留空密钥 = 不改密钥，所以只有新建才强制填；扫码拿到的也算"有密钥"。
  const canSave = Boolean(name.trim() && agent && hasCredentials) && (Boolean(initial) || kind === "weixin" || Boolean(appSecret.trim()) || Boolean(qrId)) && !busy;

  /** 扫码成功：把 AppID 填上，并把扫码人自己写进私聊白名单（他就是这台机器人的主人）。 */
  const onScanned = (scanned: QrSession) => {
    setQrOpen(false);
    setQrId(scanned.id);
    if (scanned.appId) setAppId(scanned.appId);
    if (scanned.userOpenid && dmMode === "allowlist") {
      setDmAllow((current) => (parseList(current).includes(scanned.userOpenid!) ? current : [...parseList(current), scanned.userOpenid!].join(", ")));
    }
  };

  const save = async () => {
    if (!canSave) return;
    const input: ChannelInput = {
      name: name.trim(), appId: appId.trim(), agent,
      dm: { mode: dmMode, allow: parseList(dmAllow) },
      group: { mode: groupMode, allow: parseList(groupAllow) },
      requireMentionInGroup: requireMention,
      rateLimitPerMinute: Number(rateLimit) || 0,
      // 整份发上去（路由按整份替换）：只发改过的字段会让「关掉轮换」变成无效改动。
      rotation: {
        ...(initial?.rotation ?? {}),
        enabled: rotationEnabled,
        idleHours: Math.max(1, Number(rotationIdleHours) || 48),
        maxMessages: Math.max(1, Number(rotationMaxMessages) || 80),
      },
    };
    if (!initial) input.kind = kind;
    if (kind === "feishu") input.baseUrl = domain;
    if (appSecret.trim()) input.appSecret = appSecret.trim();
    if (qrId) input.qrId = qrId;
    try {
      setBusy(true); setError(null);
      if (initial) await api.channels.update(initial.id, input);
      else await api.channels.create(input);
      await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal channel-modal">
        <div className="modal-title">
          <strong>{initial ? t("channels.modal.edit") : t("channels.modal.add")}</strong>
          <span>{t(KIND_LABEL[kind])} · {t(KIND_HINT[kind])}</span>
        </div>
        <div className="channel-form">
          {!initial && (
            <label className="modal-field wide">
              {t("channels.field.kind")}
              <select value={kind} onChange={(e) => setKind(e.target.value as ChannelKind)}>
                <option value="qqbot">{t("channels.kind.qqbot")}</option>
                <option value="feishu">{t("channels.kind.feishuApp")}</option>
                <option value="weixin">{t("channels.kind.weixinBots")}</option>
              </select>
              <span className="modal-hint">{t("channels.field.kindHint")}</span>
            </label>
          )}
          <label className="modal-field wide">{t("channels.field.name")}<input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === "weixin" ? t("channels.placeholder.nameWeixin") : kind === "feishu" ? t("channels.placeholder.nameFeishu") : t("channels.placeholder.nameQq")} /></label>
          {kind !== "weixin" && (
            <label className="modal-field wide">
              {kind === "feishu" ? t("channels.field.appIdFeishu") : t("channels.field.appIdQq")}
              <div className="modal-inline">
                <input autoComplete="off" name="channel-app-id" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder={kind === "feishu" ? t("channels.placeholder.appIdFeishu") : t("channels.placeholder.appIdQq")} />
                {kind === "qqbot" && <button className="secondary" type="button" onClick={() => setQrOpen(true)}><QrCode size={14} /> {t("channels.scan")}</button>}
              </div>
              {kind === "qqbot" && !qrId && <span className="modal-hint">{t("channels.field.appIdHint")}</span>}
              {kind === "feishu" && <span className="modal-hint">{t("channels.field.feishuHint")}</span>}
            </label>
          )}
          {kind === "feishu" && (
            <label className="modal-field wide">
              {t("channels.field.domain")}
              <select value={domain} onChange={(e) => setDomain(e.target.value)}>
                <option value="feishu">{t("channels.domain.feishu")}</option>
                <option value="lark">{t("channels.domain.lark")}</option>
              </select>
            </label>
          )}
          {kind === "weixin" ? (
            qrId || initial ? (
              <label className="modal-field wide">
                {t("channels.field.credentials")}
                <div className="channel-qr-note">{t("channels.qrNote")}</div>
              </label>
            ) : (
              <label className="modal-field wide">
                {t("channels.field.credentialsRequired")}
                <button className="secondary" type="button" onClick={() => setQrOpen(true)}><QrCode size={14} /> {t("channels.scanBind")}</button>
                <span className="modal-hint">{t("channels.field.weixinCredHint")}</span>
              </label>
            )
          ) : qrId ? (
            <label className="modal-field wide">
              AppSecret
              <div className="channel-qr-note">{t("channels.qrNote")}</div>
            </label>
          ) : (
            <label className="modal-field wide">
              AppSecret {initial ? "" : "*"}
              {/* new-password：浏览器才肯认这不是登录框，否则会把模型 API Key 当账号密码自动填进来。 */}
              <input type="password" autoComplete="new-password" name="channel-app-secret" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} placeholder={initial ? t("channels.placeholder.secretKeep") : kind === "feishu" ? t("channels.placeholder.secretFeishu") : t("channels.placeholder.secretQq")} />
              {initial && <span className="modal-hint">{t("channels.field.secretHint")}</span>}
            </label>
          )}
          <label className="modal-field wide">
            {t("channels.field.agent")}
            <select value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">{t("channels.field.agentPick")}</option>
              {agents.map((entry) => <option key={entry.name} value={entry.name}>{agentTitle(entry.name, entry.displayName)}</option>)}
            </select>
          </label>

          <div className="modal-section">{t("channels.section.who")}</div>
          <label className="modal-field">
            {t("channels.field.dmMode")}
            <select value={dmMode} onChange={(e) => setDmMode(e.target.value as ChannelScopePolicy["mode"])}>
              <option value="allowlist">{t("channels.mode.allowlistOnly")}</option>
              <option value="open">{t("channels.mode.open")}</option>
              <option value="disabled">{t("channels.mode.disabled")}</option>
            </select>
          </label>
          {kind !== "weixin" && (
            <label className="modal-field">
              {t("channels.field.groupMode")}
              <select value={groupMode} onChange={(e) => setGroupMode(e.target.value as ChannelScopePolicy["mode"])}>
                <option value="disabled">{t("channels.mode.disabled")}</option>
                <option value="allowlist">{t("channels.mode.allowlistOnly")}</option>
                <option value="open">{t("channels.mode.open")}</option>
              </select>
            </label>
          )}
          {dmMode === "allowlist" && (
            <label className="modal-field wide">
              {t("channels.field.dmAllow")}
              <input value={dmAllow} onChange={(e) => setDmAllow(e.target.value)} placeholder={t("channels.placeholder.dmAllow")} />
              <span className="modal-hint">{kind === "weixin" ? t("channels.dmAllowHint.weixin") : t("channels.dmAllowHint.other")}</span>
            </label>
          )}
          {kind !== "weixin" && groupMode === "allowlist" && (
            <label className="modal-field wide">{t("channels.field.groupAllow")}<input value={groupAllow} onChange={(e) => setGroupAllow(e.target.value)} placeholder={t("channels.placeholder.groupAllow")} /></label>
          )}
          {kind !== "weixin" && groupMode !== "disabled" && (
            <label className="modal-check"><input type="checkbox" checked={requireMention} onChange={(e) => setRequireMention(e.target.checked)} /> {t("channels.field.requireMention")}</label>
          )}
          {kind === "weixin" && <span className="modal-hint wide">{t("channels.weixinOnlyDm")}</span>}
          <div className="modal-section">{t("channels.section.rotation")}</div>
          <label className="modal-check">
            <input type="checkbox" checked={rotationEnabled} onChange={(e) => setRotationEnabled(e.target.checked)} /> {t("channels.field.rotationEnabled")}
          </label>
          <span className="modal-hint wide">{t("channels.rotationHint")}</span>
          {rotationEnabled && (
            <>
              <label className="modal-field">
                {t("channels.field.rotationIdle")}
                <input type="number" min={1} max={720} value={rotationIdleHours} onChange={(e) => setRotationIdleHours(e.target.value)} />
              </label>
              <label className="modal-field">
                {t("channels.field.rotationMessages")}
                <input type="number" min={1} max={1000} value={rotationMaxMessages} onChange={(e) => setRotationMaxMessages(e.target.value)} />
              </label>
            </>
          )}
          <label className="modal-field">
            {t("channels.field.rateLimit")}
            <input type="number" min={0} max={600} value={rateLimit} onChange={(e) => setRateLimit(e.target.value)} placeholder={t("channels.placeholder.rateLimit")} title={t("channels.rateLimitTitle")} />
          </label>
        </div>

        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions">
          <button className="secondary" type="button" disabled={busy} onClick={onClose}>{t("channels.action.cancel")}</button>
          <button className="primary" type="button" disabled={!canSave} onClick={() => void save()}>{busy ? t("channels.action.saving") : t("channels.action.save")}</button>
        </div>
      </div>
      {qrOpen && <QrConnectDialog kind={kind} onScanned={onScanned} onClose={() => setQrOpen(false)} />}
    </div>
  );
}

/**
 * 扫码连接：拿一张二维码，等用户用手机扫完。
 *
 * 会话在服务端，UI 只做两件事——轮询进度、关掉时取消。二维码过期时服务端会换一张新的，
 * 新的 `url` 会随轮询回来，所以这里每次拿到 `url` 就重画。
 */
function QrConnectDialog({ kind, onScanned, onClose }: { kind: ChannelKind; onScanned: (session: QrSession) => void; onClose: () => void; }) {
  const t = useT();
  const [session, setSession] = useState<QrSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const idRef = useRef<string | null>(null);
  // 回调放进 ref：它是父组件里的内联函数，写进依赖数组会让轮询每次渲染都重来。
  const scannedRef = useRef(onScanned);
  scannedRef.current = onScanned;

  useEffect(() => {
    let stop = false;
    let timer: number | undefined;
    const poll = async (id: string): Promise<void> => {
      try {
        const next = await api.channels.qrStatus(id);
        if (stop) return;
        setSession(next);
        if (next.state === "pending") { timer = window.setTimeout(() => void poll(id), 1500); return; }
        if (next.state === "ready") { idRef.current = null; scannedRef.current(next); return; }
        setError(next.error ?? t("channels.qr.failed"));
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void (async () => {
      try {
        const started = await api.channels.qrStart(kind);
        if (stop) { void api.channels.qrCancel(started.id).catch(() => undefined); return; }
        idRef.current = started.id;
        setSession(started);
        void poll(started.id);
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      // 关掉弹层就结束会话：没人看的二维码不该让服务端一直替它轮询。
      if (idRef.current) void api.channels.qrCancel(idRef.current).catch(() => undefined);
    };
  }, []);

  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal qr-modal">
        <div className="modal-title">
          <strong>{t("channels.qr.title", { kind: t(KIND_LABEL[kind]) })}</strong>
          <span>{kind === "weixin" ? t("channels.qr.hintWeixin") : t("channels.qr.hintQq")}</span>
        </div>
        <div className="qr-body">
          {error ? (
            <div className="modal-error">{error}</div>
          ) : session?.url ? (
            <div className="qr-code"><QRCodeSVG value={session.url} size={188} level="M" marginSize={1} /></div>
          ) : (
            <div className="qr-code qr-waiting">{t("channels.qr.waiting")}</div>
          )}
          {!error && <p className="modal-hint">{t("channels.qr.after")}</p>}
        </div>
        <div className="modal-actions">
          <button className="secondary" type="button" onClick={onClose}>{t("channels.action.cancel")}</button>
        </div>
      </div>
    </div>
  );
}

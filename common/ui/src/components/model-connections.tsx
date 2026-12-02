import { useEffect, useState } from "react";
import { ChevronRight, ExternalLink, Plus, Server, Trash2 } from "lucide-react";
import { api } from "../api";
import { ConfirmDialog } from "./shared";
import type { ConnectionToolKind, ModelConnection } from "../types";
import { currentLocale, translate } from "../i18n";
import { useT } from "../i18n/locale";
import { openExternal } from "../external";

/**
 * 模型提供商编辑器：列表（一行一个提供商）+ 新增/编辑表单 + 删除确认。
 *
 * 「设置」页和首页的弹窗**共用这一个**，免得两处各写一份、各自漂移（提供商是全平台共享的配置，
 * 两处编辑的是同一份数据）。
 *
 * 它也是整个设置页里唯一真正能在运行期改的东西；其余平台配置都是启动期决定的（见 `/api/platform`
 * 与 `views/settings.tsx` 的说明）。
 *
 * 页面布局上几条刻意的取舍（都是"少让人猜"）：
 * - **表单默认收起**：九成的时候用户是来给某一家**填一个 Key**，不是来新建提供商的。常驻一张
 *   五行表单会让「填 Key」看起来比它实际复杂，还要先在一堆空输入框里找准位置。现在默认只有列表。
 * - **一行里把状态说完**：`已连接 / 待填 Key` 是一枚 pill，不再用「已连接」+「API Key 已配置」
 *   两行讲同一件事。
 * - **主按钮跟着状态变**：没配 Key 的那条，主按钮就是「填 Key」，点了直接进编辑。
 * - **高级字段收进 `<details>` 且默认收起**：Anthropic 协议地址、官网地址与手写模型列表是少数人才用的，
 *   而且它们都来自预填——不能拿「有值」当展开条件，否则永远展开。值在 state 里，**不展开也照原样保存**。
 * - **「官网」是列表里的一个链接**：用户下一个问题永远是「Key 去哪拿」，所以只要有官网地址就摆在
 *   提供商名字旁边，点一下直接到取 Key / 充值那一页；没填就干脆不显示，不留一个点了没反应的链接。
 * - **保存按钮不静默变灰**：还差哪一项直接写在按钮旁边，而不是让人对着灰按钮猜。
 * - **工具端点（搜索 / TTS / ASR）单独一块，一项一行、点开才展开**：三项同属这个商家（共用一个 Key 与
 *   同一个域名），所以留在同一张表单里、不另开页面；但三组字段全摊开是十几个输入框，会把「填一个 Key」
 *   这件事淹掉。现在每项只占一行：能力名 +「已启用 / 未启用」+ 地址摘要，点这一行才展开它的字段；
 *   默认一律收起（预填了三条的 DeepSeek 也不例外，否则一打开就是一屏半的输入框）。
 * - **列表行上的「已配哪几项」并进地址那一行**：它以前自己占第三行，把行高撑起来；现在接在地址后面，
 *   一项都没配就一个标记都不出现——没配工具项时那一行与以前一模一样。
 */
export function ModelConnections({ onChanged }: { onChanged: () => Promise<void> }) {
  const t = useT();
  const [connections, setConnections] = useState<ModelConnection[]>([]);
  const [editingId, setEditingId] = useState<string | undefined>();
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [anthropicBaseUrl, setAnthropicBaseUrl] = useState("");
  /** 取 Key / 充值的官网地址；留空 = 列表里不显示「官网」。 */
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  /** 手写模型：每行（或逗号）一个 id，保存时拆成数组。 */
  const [models, setModels] = useState("");
  /** 三组工具端点的表单值；`baseUrl` 为空 = 这项不启用（保存时对应「清掉」）。 */
  const [tools, setTools] = useState<ToolForms>(() => emptyToolForms());
  /** 这次打开表单时，那几项**原本就有**端点：用来区分「清空」与「从来没配过」（后者不该提交空墓碑）。 */
  const [originalTools, setOriginalTools] = useState<Record<ConnectionToolKind, boolean>>(() => emptyToolFlags());
  /** 哪几项工具展开了字段：**一律默认收起**（DeepSeek 三条预填若默认展开，弹窗又变回一屏半）。 */
  const [openTools, setOpenTools] = useState<Record<ConnectionToolKind, boolean>>(() => emptyToolFlags());
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<ModelConnection | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => setConnections(await api.modelConnections.list());
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : String(e))); }, []);

  const closeForm = () => { setEditingId(undefined); setFormOpen(false); setName(""); setBaseUrl(""); setAnthropicBaseUrl(""); setWebsiteUrl(""); setApiKey(""); setModels(""); setTools(emptyToolForms()); setOriginalTools(emptyToolFlags()); setOpenTools(emptyToolFlags()); };
  const startAdd = () => { closeForm(); setFormOpen(true); };
  const edit = (connection: ModelConnection) => {
    setEditingId(connection.id); setFormOpen(true);
    setName(connection.name); setBaseUrl(connection.baseUrl); setAnthropicBaseUrl(connection.anthropicBaseUrl ?? "");
    setWebsiteUrl(connection.websiteUrl ?? "");
    setApiKey(""); setModels((connection.models ?? []).join("\n"));
    // 只回填「已配」的那几项；Key 一律留空（与主 Key 同规矩：留空 = 保留原值）。
    const next = emptyToolForms();
    const flags = emptyToolFlags();
    for (const kind of TOOL_KINDS) {
      const endpoint = connection.tools?.[kind];
      if (!endpoint?.baseUrl) continue;
      flags[kind] = true;
      next[kind] = {
        baseUrl: endpoint.baseUrl, apiKey: "", model: endpoint.model ?? "",
        voiceId: "voiceId" in endpoint ? endpoint.voiceId ?? "" : "",
        format: "format" in endpoint ? endpoint.format ?? "" : "",
      };
    }
    setTools(next); setOriginalTools(flags);
  };
  /** 表单里写了的工具端点：地址为空的不算，且从没配过又没填的不提交（不给存储塞空墓碑）。 */
  const toolPayload = (): Partial<Record<ConnectionToolKind, { baseUrl: string; apiKey?: string; model?: string; voiceId?: string; format?: string }>> | undefined => {
    const payload: Partial<Record<ConnectionToolKind, { baseUrl: string; apiKey?: string; model?: string; voiceId?: string; format?: string }>> = {};
    for (const kind of TOOL_KINDS) {
      const form = tools[kind];
      const url = form.baseUrl.trim();
      // 地址清空且原本就有：提交空串 = 明确要清掉这一项；本来就没有：一个字都不提（沿用「没有」）。
      if (!url && !originalTools[kind]) continue;
      payload[kind] = {
        baseUrl: url,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(form.model.trim() ? { model: form.model.trim() } : {}),
        ...(kind === "tts" && form.voiceId.trim() ? { voiceId: form.voiceId.trim() } : {}),
        ...(kind === "tts" && form.format.trim() ? { format: form.format.trim() } : {}),
      };
    }
    return Object.keys(payload).length ? payload : undefined;
  };
  const save = async () => {
    if (!name.trim() || (!baseUrl.trim() && !anthropicBaseUrl.trim()) || (!editingId && !apiKey.trim())) return;
    try {
      setBusy(true); setError(null);
      // 官网地址照原样提交（空串 = 用户主动清空，列表里不再显示链接）；它不参与任何校验。
      const next = await api.modelConnections.save({ id: editingId, name: name.trim(), baseUrl: baseUrl.trim(), anthropicBaseUrl: anthropicBaseUrl.trim() || undefined, websiteUrl: websiteUrl.trim(), apiKey: apiKey.trim(), models: models.split(/[\n,]/).map((id) => id.trim()).filter(Boolean), tools: toolPayload() });
      setConnections((items) => [next, ...items.filter((item) => item.id !== next.id)]);
      closeForm();
      await onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    try { setBusy(true); setError(null); await api.modelConnections.remove(id); setConnections((items) => items.filter((item) => item.id !== id)); setPending(null); await onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  /** 按钮为什么是灰的：与其让人对着灰按钮猜，不如直接说还差哪一项。 */
  const missing = !name.trim() ? t("modelConn.missing.name") : !baseUrl.trim() && !anthropicBaseUrl.trim() ? t("modelConn.missing.baseUrl") : !editingId && !apiKey.trim() ? t("modelConn.missing.key") : null;

  return (
    <>
      {/* 「添加提供商」必须一直在：以前它排在列表下面，提供商一多就滚出屏幕（用户：「按钮不见了」）。 */}
      <div className="provider-add">
        <button className="secondary" type="button" disabled={busy} onClick={startAdd}><Plus size={14} /> {t("modelConn.add")}</button>
      </div>
      <div className="provider-list">
        {connections.map((connection) => (
          <div key={connection.id} className="provider-item">
            <div className="provider-icon"><Server size={16} /></div>
            <div className="provider-main">
              <span className="provider-name">
                <strong>{connection.name}</strong>
                <WebsiteLink url={connection.websiteUrl} />
                <span className={`provider-pill${connection.hasApiKey ? " ok" : ""}`} title={connection.hasApiKey ? t("modelConn.connectedHint") : undefined}>{connection.hasApiKey ? t("modelConn.connected") : t("modelConn.keyPending")}</span>
              </span>
              {/* 地址那行是"请求会发去哪"的答案；手写模型的数量也一并说在这里，省掉第三行。 */}
              {/* 地址那行是"请求会发去哪"的答案；手写模型的数量与已配的工具能力也并进这一行，
                  省掉第三行（工具标记以前自己占一行，把行高撑起来）。 */}
              <span className="provider-url">
                <span className="provider-url-text">{endpointSummary(connection)}</span>
                <ToolMarkers connection={connection} />
              </span>
            </div>
            <button className={connection.hasApiKey ? "secondary" : "primary"} type="button" disabled={busy} onClick={() => edit(connection)}>
              {connection.hasApiKey ? t("modelConn.edit") : t("modelConn.fillKey")}
            </button>
            <button className="icon-button" type="button" title={t("modelConn.delete")} disabled={busy} onClick={() => setPending(connection)}><Trash2 size={14} /></button>
          </div>
        ))}
        {!connections.length && <div className="setting-hint">{t("modelConn.empty")}</div>}
      </div>
      {error && !formOpen && <div className="modal-error">{error}</div>}

      {/* 表单走弹窗：它以前内嵌在列表下面，一打开整页就被顶长、想再改另一个还得先滚回去。 */}
      {formOpen && (
        <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) closeForm(); }}>
          <div className="modal provider-modal" role="dialog" aria-modal="true">
            <div className="modal-title">
              <strong>{editingId ? t("modelConn.editTitle", { name: name || t("modelConn.provider") }) : t("modelConn.add")}</strong>
              <span>{t("modelConn.formHint")}</span>
            </div>
            {error && <div className="modal-error">{error}</div>}
            {/* 真 `<form>` 而不是一堆 div：回车提交不用自己实现。
                但不能让浏览器把它当登录表单——否则「名称 + API Key」会被存成账号密码，
                以后别的表单（如渠道 AppID/AppSecret）会被自动填上 DeepSeek 这类值。 */}
            <form className="provider-form" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label className="provider-field">
            <span>{t("modelConn.field.name")}</span>
            <input autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("modelConn.placeholder.name")} />
          </label>
          <label className="provider-field">
            <span>API Key</span>
            <input type="password" autoComplete="new-password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={editingId ? t("modelConn.placeholder.keyKeep") : t("modelConn.placeholder.key")} />
          </label>
          <label className="provider-field provider-field-wide">
            <span>{t("modelConn.field.baseUrl")}<em>{t("modelConn.field.baseUrlHint")}</em></span>
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={t("modelConn.placeholder.baseUrl")} />
          </label>
          {/* 值一直在 state 里，收起时保存也不会丢——这里只是把少数人才要看的字段挪开。 */}
          {/* 工具端点不在这块里（见下面独立的一块）：DeepSeek 预填了三条，跟着这块一起撑开的话，
              最常走的那条路（只粘一个 Key）就多出一屏输入框。 */}
          {/* 不受控、默认收起：这几项的值都来自预填（DeepSeek 的 Anthropic 地址与官网本来就是内置的），
              用 open={有值} 会让它**永远**是展开态，等于没收起。不展开也照原样保存（值在 state 里）。 */}
          <details className="provider-advanced">
            <summary>{t("modelConn.advanced")}</summary>
            <div className="provider-advanced-body">
              <label className="provider-field">
                <span>{t("modelConn.field.website")}<em>{t("modelConn.field.websiteHint")}</em></span>
                <input value={websiteUrl} onChange={(e) => setWebsiteUrl(e.target.value)} placeholder={t("modelConn.placeholder.website")} />
              </label>
              <label className="provider-field">
                <span>{t("modelConn.field.anthropic")}<em>{t("modelConn.field.anthropicHint")}</em></span>
                <input value={anthropicBaseUrl} onChange={(e) => setAnthropicBaseUrl(e.target.value)} placeholder={t("modelConn.placeholder.anthropic")} />
              </label>
              <label className="provider-field">
                <span>{t("modelConn.field.models")}<em>{t("modelConn.field.modelsHint")}</em></span>
                <textarea value={models} onChange={(e) => setModels(e.target.value)} placeholder={t("modelConn.placeholder.models")} />
              </label>
            </div>
          </details>
          {/* 工具能力（搜索 / TTS / ASR）：三项都选填、都归这个商家，所以留在这张表单里，
              但独立成一块、一项一行——三组字段全摊开是十几个输入框，会把主路径淹掉。 */}
          <section className="provider-tools-section">
            <div className="provider-tools-head">
              <span>{t("modelConn.toolsTitle")}</span>
              <em>{t("modelConn.toolsHint")}</em>
            </div>
            {TOOL_KINDS.map((kind) => (
              <ToolFields
                key={kind}
                kind={kind}
                form={tools[kind]}
                open={openTools[kind]}
                onToggle={() => setOpenTools((current) => ({ ...current, [kind]: !current[kind] }))}
                onChange={(next) => setTools((current) => ({ ...current, [kind]: next }))}
              />
            ))}
          </section>
          <div className="provider-form-foot">
            {missing && <span className="setting-hint">{t("modelConn.missingPrefix", { item: missing })}</span>}
            <div className="modal-actions">
              <button className="secondary" type="button" disabled={busy} onClick={closeForm}>{t("modelConn.cancel")}</button>
              <button className="primary" type="submit" disabled={busy || !!missing}>
                {busy ? t("modelConn.saving") : editingId ? t("modelConn.save") : <><Plus size={14} /> {t("modelConn.add")}</>}
              </button>
            </div>
          </div>
            </form>
          </div>
        </div>
      )}

      {pending && <ConfirmDialog title={t("modelConn.deleteTitle", { name: pending.name })} message={t("modelConn.deleteMessage")} confirmLabel={t("modelConn.deleteConfirm")} busy={busy} onCancel={() => setPending(null)} onConfirm={() => void remove(pending.id)} />}
    </>
  );
}

/**
 * 提供商名字旁的「官网」：点了直接在系统浏览器打开取 Key / 充值那一页。
 *
 * 两条约束：
 * - 用**真链接**而不是按钮：能中键新开、能复制地址；点击时拦下，交给 `openExternal` —— 桌面壳里
 *   `window.open` 会开一个没有地址栏的新 Electron 窗口（见 `external.ts`）；
 * - 只在地址是 http(s) 时才渲染：`javascript:` / 空值一律不出现，宁可少一个链接，也不给页面一个能点的坑。
 *
 * 导出是为了单测：这个组件以前藏在 `model-connections.tsx` 里，而那个文件带着 `api` 与全部表单状态，
 * 整块渲染要连着桥接口一起假。单拿出来，「有官网才显示链接 / 新窗口 + noopener / 点了走系统浏览器」
 * 这三条能在服务端渲染里直接断言，不用等一个跑得起来的桌面壳。
 */
export function WebsiteLink({ url }: { url?: string }) {
  const t = useT();
  if (!url || !/^https?:\/\//i.test(url)) return null;
  return (
    <a
      className="provider-site"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={t("modelConn.websiteHint")}
      onClick={(event) => { event.preventDefault(); openExternal(url); }}
    >
      {t("modelConn.website")}<ExternalLink size={11} />
    </a>
  );
}

/** 一行说清「请求会发去哪」：两种协议各自一个地址，外加手写模型的数量。 */
function endpointSummary(connection: ModelConnection, locale = currentLocale()): string {
  const parts: string[] = [];
  if (connection.baseUrl) parts.push(translate(locale, "modelConn.summary.openai", { url: connection.baseUrl }));
  if (connection.anthropicBaseUrl) parts.push(`Anthropic · ${connection.anthropicBaseUrl}`);
  if (connection.models?.length) parts.push(translate(locale, "modelConn.summary.models", { count: connection.models.length }));
  return parts.join(" ｜ ");
}

/**
 * 三项工具能力的固定顺序：表单、标记、校验都读这一份，免得三处各排一遍、各说一套。
 */
export const TOOL_KINDS: readonly ConnectionToolKind[] = ["search", "tts", "asr"];

/** 一组工具端点对应的一行输入框：`baseUrl` 空 = 这项不启用。 */
interface ToolForm { baseUrl: string; apiKey: string; model: string; voiceId: string; format: string }

/** 能下标访问的表单形状：`tools[kind]` 在 `TOOL_KINDS` 上都有值，省掉每处 `!`。 */
type ToolForms = Record<ConnectionToolKind, ToolForm>;

const emptyToolForms = (): ToolForms => ({ search: blankToolForm(), tts: blankToolForm(), asr: blankToolForm() });
const blankToolForm = (): ToolForm => ({ baseUrl: "", apiKey: "", model: "", voiceId: "", format: "" });
const emptyToolFlags = (): Record<ConnectionToolKind, boolean> => ({ search: false, tts: false, asr: false });

/**
 * 列表行上的工具标记：「已配哪几项」。
 *
 * 接在地址那一行**行内**显示（`provider-url` 里面），所以只给极短的词：搜索 / 语音 / 听写。
 * 一个都没配时**渲染空字符串**（不是三个灰标签）——没配工具项的连接看起来得和以前一模一样。
 * 导出是为了单测：整张 `ModelConnections` 带着 `api` 与全部表单状态，这一行单独拿出来才能直接断言 HTML。
 */
export function ToolMarkers({ connection }: { connection: Pick<ModelConnection, "tools"> }) {
  const t = useT();
  const configured = TOOL_KINDS.filter((kind) => !!connection.tools?.[kind]?.baseUrl);
  if (!configured.length) return null;
  return (
    <span className="provider-tools">
      {configured.map((kind) => (
        <span key={kind} className="provider-tool" title={toolLabel(kind, t)}>{toolChip(kind, t)}</span>
      ))}
    </span>
  );
}

/**
 * 一项工具端点：**默认只是一行**（能力名 + 已启用/未启用 + 地址摘要），点这一行才展开字段。
 *
 * 之所以不把三组字段常年摊开：地址 + Key + 模型（TTS 还有音色与格式）三套加起来是十几个输入框，
 * 而九成的人进这张表单只为填一个主 Key。收起时**字段仍然在 DOM 里**（用 `hidden` 而不是条件渲染），
 * 这样「在收起状态下改过的值」与浏览器的表单行为都不会因为折叠而丢。
 */
function ToolFields({ kind, form, open, onToggle, onChange }: { kind: ConnectionToolKind; form: ToolForm; open: boolean; onToggle: () => void; onChange: (next: ToolForm) => void }) {
  const t = useT();
  const set = (patch: Partial<ToolForm>) => onChange({ ...form, ...patch });
  const label = toolLabel(kind, t);
  const enabled = !!form.baseUrl.trim();
  return (
    <div className={`provider-tool-block${open ? " open" : ""}${enabled ? " enabled" : ""}`}>
      {/* 整行是按钮：一行里既有「这项叫什么」也有「现在开没开」，点哪都能展开。 */}
      <button className="provider-tool-row" type="button" aria-expanded={open} onClick={onToggle}>
        <ChevronRight size={13} className="provider-tool-chevron" />
        <span className="provider-tool-name">{label}</span>
        <span className={`provider-tool-state${enabled ? " on" : ""}`}>{enabled ? t("modelConn.toolOn") : t("modelConn.toolOff")}</span>
        {enabled && !open && <span className="provider-tool-url">{form.baseUrl}</span>}
      </button>
      <div className="provider-tool-body" hidden={!open}>
        <label className="provider-field provider-field-wide">
          <span>{t("modelConn.field.toolUrl")}</span>
          <input
            value={form.baseUrl}
            onChange={(e) => set({ baseUrl: e.target.value })}
            placeholder={t("modelConn.placeholder.toolUrl")}
          />
        </label>
        <label className="provider-field">
          <span>{t("modelConn.field.toolKey")}<em>{t("modelConn.field.toolKeyHint")}</em></span>
          <input type="password" autoComplete="new-password" value={form.apiKey} onChange={(e) => set({ apiKey: e.target.value })} placeholder={t("modelConn.placeholder.toolKey")} />
        </label>
        <label className="provider-field">
          <span>{t("modelConn.field.toolModel")}</span>
          <input value={form.model} onChange={(e) => set({ model: e.target.value })} placeholder={t("modelConn.placeholder.toolModel")} />
        </label>
        {kind === "tts" && (
          <>
            <label className="provider-field">
              <span>{t("modelConn.field.voiceId")}</span>
              <input value={form.voiceId} onChange={(e) => set({ voiceId: e.target.value })} placeholder={t("modelConn.placeholder.voiceId")} />
            </label>
            <label className="provider-field">
              <span>{t("modelConn.field.voiceFormat")}<em>{t("modelConn.field.voiceFormatHint")}</em></span>
              <input value={form.format} onChange={(e) => set({ format: e.target.value })} placeholder={t("modelConn.placeholder.voiceFormat")} />
            </label>
          </>
        )}
      </div>
    </div>
  );
}


type ToolLabelKey = "modelConn.tool.search" | "modelConn.tool.tts" | "modelConn.tool.asr";
type ToolChipKey = "modelConn.chip.search" | "modelConn.chip.tts" | "modelConn.chip.asr";

/** 能力名：搜索 / 语音合成 / 语音识别，表单里的标题用这一份。 */
function toolLabel(kind: ConnectionToolKind, t: (key: ToolLabelKey) => string): string {
  return t(`modelConn.tool.${kind}`);
}

/**
 * 列表行里的极短标签：那四个字接在地址后面，长了就把地址挤没。
 * 与 `toolLabel` 分开是因为两个位置的字数预算差一倍——行内只放得下两个字。
 */
function toolChip(kind: ConnectionToolKind, t: (key: ToolChipKey) => string): string {
  return t(`modelConn.chip.${kind}`);
}

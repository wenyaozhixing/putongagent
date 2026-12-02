import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquare, Plug, Sparkles, Workflow } from "lucide-react";
import { api } from "../api";
import { agentTitle, connectionNameOf, modelShortId, modelTooltip, runtimeLabel } from "../catalog";
import { useLite } from "../lite";
import type { ActiveRuntime, Agent, AgentMemory, Knowledge as KnowledgeItem, McpListing, ModelConnection, SkillSummary, WorkflowInfo } from "../types";
import { ContentModal, Empty, date } from "../components/shared";
import { rememberAgent } from "../diagnostics";
import { Markdown } from "../components/Markdown";
import { currentLocale, translate, type Locale } from "../i18n";
import { productErrorMessage } from "../error-text";
import { useT } from "../i18n/locale";

type OverviewTab = "prompt" | "skills" | "workflows" | "knowledge" | "memory" | "mcp";

interface OverviewProps {
  agent: Agent;
  runtime: ActiveRuntime | null;
  /** 只用来把模型上的连接 id 解成用户起过的提供商名（悬停里显示）。 */
  connections: ModelConnection[];
  onChat: () => void;
}

/** Which asset the modal is showing, and how to render its text. */
interface Viewing { title: string; kind: "markdown" | "text"; }

export function Overview({ agent, runtime, connections, onChat }: OverviewProps) {
  const lite = useLite();
  const t = useT();
  // 模型那格显示三样：短名（格子里）、提供商与完整 id（悬停里）。`agent.runtime` 是这个智能体
  // 自己配的，缺省时退回当前生效的运行时那份。
  const model = agent.runtime?.model || runtime?.model;
  const modelTitle = model ? modelTooltip(model, { connectionName: connectionNameOf(model, connections), runtime: runtimeLabel(agent.runtime?.provider || runtime?.runtime) }) : undefined;
  const [tab, setTab] = useState<OverviewTab>("prompt");
  const [prompt, setPrompt] = useState("");
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgeItem[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
  const [memory, setMemory] = useState<AgentMemory | null>(null);
  const [mcp, setMcp] = useState<McpListing | null>(null);
  const [query, setQuery] = useState("");
  const [skillQuery, setSkillQuery] = useState("");
  /** 默认不显示共享池（系统）资源：勾上才把它们算进列表与计数。 */
  const [showSystem, setShowSystem] = useState(false);
  const [viewing, setViewing] = useState<Viewing | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    Promise.allSettled([
      api.agents.prompt(agent.name),
      api.agents.skills(agent.name),
      api.agents.knowledge(agent.name),
      api.agents.workflows(agent.name),
      api.agents.memory(agent.name),
      api.agents.mcp(agent.name),
    ]).then(([p, s, k, w, m, c]) => {
      if (disposed) return;
      if (p.status === "fulfilled") setPrompt(p.value);
      if (s.status === "fulfilled") setSkills(s.value);
      if (k.status === "fulfilled") setKnowledge(k.value);
      if (w.status === "fulfilled") setWorkflows(w.value);
      if (m.status === "fulfilled") setMemory(m.value);
      if (c.status === "fulfilled") setMcp(c.value);
    });
    return () => { disposed = true; };
  }, [agent.name]);

  // Content is fetched on demand — 32 SKILL.md bodies are far too much to preload.
  // `requestRef` guards the race: a slow response must not overwrite a newer pick.
  const requestRef = useRef(0);
  const open = async (title: string, kind: Viewing["kind"], load: () => Promise<string>) => {
    const request = ++requestRef.current;
    setViewing({ title, kind });
    setContent(null);
    setContentError(null);
    setContentLoading(true);
    try { const text = await load(); if (request === requestRef.current) setContent(text); }
    catch (error) { if (request === requestRef.current) setContentError(error instanceof Error ? error.message : String(error)); }
    finally { if (request === requestRef.current) setContentLoading(false); }
  };
  const closeModal = () => { requestRef.current += 1; setViewing(null); setContent(null); setContentError(null); };

  const visibleSkills = useMemo(() => (showSystem ? skills : skills.filter((item) => !item.inherited)), [skills, showSystem]);
  const visibleWorkflows = useMemo(() => (showSystem ? workflows : workflows.filter((item) => !item.inherited)), [workflows, showSystem]);
  const visibleKnowledge = useMemo(() => (showSystem ? knowledge : knowledge.filter((item) => !item.inherited)), [knowledge, showSystem]);
  const filteredKnowledge = useMemo(
    () => visibleKnowledge.filter((item) => `${item.title} ${item.statement}`.toLowerCase().includes(query.toLowerCase().trim())),
    [visibleKnowledge, query],
  );
  const filteredSkills = useMemo(
    () => visibleSkills.filter((item) => `${item.name} ${item.description ?? ""} ${item.category ?? ""}`.toLowerCase().includes(skillQuery.toLowerCase().trim())),
    [visibleSkills, skillQuery],
  );
  const hasSystemAssets = skills.some((item) => item.inherited) || workflows.some((item) => item.inherited) || knowledge.some((item) => item.inherited);
  const assetTabs: OverviewTab[] = ["skills", "workflows", "knowledge"];

  // 同一排页签不能一半中文一半英文：知识/记忆一直是中文，这四个也照它们的写法。
  const tabs: Array<{ id: OverviewTab; label: string }> = [
    { id: "prompt", label: t("overview.tab.prompt") },
    { id: "skills", label: t("overview.tab.skills", { n: visibleSkills.length }) },
    { id: "workflows", label: t("overview.tab.workflows", { n: visibleWorkflows.length }) },
    { id: "knowledge", label: t("overview.tab.knowledge", { n: visibleKnowledge.length }) },
    { id: "memory", label: t("overview.tab.memory", { n: memory?.count ?? 0 }) },
    { id: "mcp", label: `MCP (${mcp?.servers.length ?? 0})` },
  ];
  // 状态条里那一格改成用户能读懂的东西：资产一共几项。提交号（`agent.revision`）收进诊断文本，
  // 界面上不再出现——它只对开发者有意义，却会被截进任何一次产品截图（见 `diagnostics.ts` 的 rememberAgent）。
  const assetCount = visibleSkills.length + visibleWorkflows.length + visibleKnowledge.length;
  const assetTitle = t("overview.assetTitle", { skills: visibleSkills.length, workflows: visibleWorkflows.length, knowledge: visibleKnowledge.length });
  useEffect(() => { rememberAgent({ name: agent.name, revision: agent.revision }); }, [agent.name, agent.revision]);

  // The Agent writes memory with its own file tools; this tab only reads it back. A freshly
  // created Agent has nothing yet, so "empty" is the normal state, not an error.

  return (
    <section>
      <div className="hero-row">
        <div>
          <p className="eyebrow">{t("overview.eyebrow")}</p>
          <h1>{agentTitle(agent.name, agent.displayName)}</h1>
          <p className="sub wide">{agent.description || t("overview.fallbackDesc")}</p>
        </div>
        <div className="hero-buttons">
          <button className="primary" onClick={onChat}><MessageSquare size={16} /> {t("overview.startChat")}</button>
        </div>
      </div>
      <div className="state-strip">
        <div><span className="muted">{t("overview.label.assets")}</span><strong title={assetTitle}>{t("overview.assetCount", { n: assetCount })}</strong></div>
        {!lite && <div><span className="muted">{t("overview.label.runtime")}</span><strong title={t("overview.runtimeTitle")}>{runtimeLabel(agent.runtime?.provider || runtime?.runtime) || "—"}</strong></div>}
        <div><span className="muted">{t("overview.label.model")}</span><strong title={modelTitle}>{model ? modelShortId(model) : t("overview.default")}</strong></div>
        <div><span className="muted">{t("overview.label.status")}</span><strong className={runtime?.healthy ? "ok" : "warn"} title={t("overview.statusTitle")}>{runtime?.healthy ? t("overview.available") : t("overview.unavailable")}</strong></div>
      </div>
      <div className="seg-tabs">
        {tabs.map((item) => (
          <button key={item.id} className={`tab-btn ${tab === item.id ? "active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>
        ))}
        {assetTabs.includes(tab) && hasSystemAssets && (
          <label className="system-toggle" title={t("overview.systemHint")}>
            <input type="checkbox" checked={showSystem} onChange={() => setShowSystem((value) => !value)} />
            {t("overview.system")}
          </label>
        )}
      </div>
      {tab === "prompt" && <div className="panel"><div className="prompt-box">{prompt || <Empty text={t("overview.empty.prompt")} />}</div></div>}
      {tab === "skills" && (visibleSkills.length
        ? <>
            <input className="search-input" value={skillQuery} onChange={(e) => setSkillQuery(e.target.value)} placeholder={t("overview.searchSkills")} />
            {filteredSkills.length
              ? <SkillGrid skills={filteredSkills} onOpen={(name) => void open(name, "markdown", () => api.agents.skillContent(agent.name, name))} />
              : <Empty text={t("overview.empty.skillsNoMatch")} />}
          </>
        : <Empty text={t("overview.empty.skills")} />)}
      {tab === "workflows" && (visibleWorkflows.length
        ? <div className="list-grid">{visibleWorkflows.map((item) => (
            <article className={`workflow-card clickable${item.invalid ? " invalid" : ""}`} key={item.id} onClick={() => void open(item.name, "text", () => api.agents.workflowContent(agent.name, item.id))}>
              <Workflow size={20} />
              <h3>{item.name}</h3>
              {/* 加载不了的流程必须先说出来：以前它长得和能跑的一模一样，点「运行」才发现。 */}
              <p>{item.invalid ? `⚠ ${item.error || t("overview.workflow.invalid")}` : (item.description || item.id)}</p>
              {item.version !== undefined && <span className="card-foot">v{item.version}</span>}
              {/* 共用元智能体那一份：本地没有副本，元智能体升级它就跟着变。 */}
              {item.inherited && <span className="skill-badge">{t("overview.asset.shared")}</span>}
            </article>
          ))}</div>
        : <Empty text={t("overview.empty.workflows")} />)}
      {tab === "knowledge" && <>
        <input className="search-input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("overview.searchKnowledge")} />
        {filteredKnowledge.length
          ? <div className="list-grid">{filteredKnowledge.map((item) => (
              <article className="knowledge-card" key={item.id}>
                <h3>{item.title}{item.inherited && <span className="skill-badge">{t("overview.asset.shared")}</span>}</h3>
                <p>{item.statement}</p>
                <div className="card-foot"><span>{item.kind === "doc" ? t("overview.kind.doc") : t("overview.kind.evidence", { n: item.evidence.length })}</span><span>{date(item.updatedAt)}</span></div>
              </article>
            ))}</div>
          : <Empty text={query ? t("overview.empty.knowledgeNoMatch") : t("overview.empty.knowledge")} />}
      </>}
      {tab === "memory" && (!memory || (!memory.hot && !memory.index && memory.entries.length === 0)
        ? <Empty text={t("overview.empty.memory")} />
        : <div className="memory-view">
            {memory.hot && <div className="panel">
              <div className="panel-title">{t("overview.memory.hot")} <span className="muted">{t("overview.memory.hotNote", { note: limitNote(memory, "hot") })}</span></div>
              <div className="memory-body"><Markdown text={memory.hot} /></div>
            </div>}
            {memory.index && <div className="panel">
              <div className="panel-title">{t("overview.memory.index")} <span className="muted">{t("overview.memory.indexNote", { note: limitNote(memory, "index") })}</span></div>
              <div className="memory-body"><Markdown text={memory.index} /></div>
            </div>}
            {memory.entries.length > 0 && <div className="panel">
              <div className="panel-title">{t("overview.memory.entries", { n: memory.entries.length })} <span className="muted">{t("overview.memory.entriesNote")}</span></div>
              <ul className="skill-list">{memory.entries.map((item) => <li key={item}><button className="clickable" onClick={() => void open(item, "markdown", () => api.agents.memoryEntry(agent.name, item))}>{item}</button></li>)}</ul>
            </div>}
          </div>)}
      {tab === "mcp" && <>
        {(mcp?.servers.length ?? 0) === 0
          ? <Empty text={mcp && mcp.errors.length ? t("overview.empty.mcpError") : t("overview.empty.mcp")} />
          : <div className="list-grid">{mcp!.servers.map((item) => (
              <article className={`workflow-card${item.enabled ? "" : " mcp-off"}`} key={item.name}>
                <Plug size={20} />
                <h3>{item.name}{!item.enabled && <span className="muted">{t("overview.mcp.disabled")}</span>}</h3>
                <p>{item.description || item.target || "—"}</p>
                <div className="card-foot">
                  <span>{item.transport === "http" ? "HTTP" : "stdio"} · {item.scope === "workspace" ? t("overview.scope.workspace") : t("overview.scope.agent")}{item.exposure ? ` · ${item.exposure}` : ""}</span>
                  <span title={item.override ? t("overview.mcp.overridden", { source: item.source, by: item.override }) : item.source}>{item.source}</span>
                </div>
              </article>
            ))}</div>}
        {mcp && mcp.errors.length > 0 && <div className="panel mcp-errors">
          <div className="panel-title">{t("overview.mcp.errors", { n: mcp.errors.length })} <span className="muted">{t("overview.mcp.errorsNote")}</span></div>
          {/* MCP 的报错是配置级原文（英文、带本机路径）：换成一句人话，原文留在后面。 */}
          <ul className="skill-list">{mcp.errors.map((error, index) => <li key={index} className="muted">{productErrorMessage(error)}</li>)}</ul>
        </div>}
      </>}
      {viewing && <ContentModal title={viewing.title} onClose={closeModal}>
        {contentLoading ? <div className="modal-loading">{t("overview.loading")}</div>
          : contentError ? <div className="modal-error">{contentError}</div>
          : viewing.kind === "markdown" ? <MarkdownAsset text={content ?? ""} />
          : <pre className="modal-pre">{content}</pre>}
      </ContentModal>}
    </section>
  );
}

/** The Skills tab body: one card per Skill, sized and spaced like the Workflow/Knowledge cards. */
export function SkillGrid({ skills, onOpen }: { skills: SkillSummary[]; onOpen: (name: string) => void }) {
  const t = useT();
  return (
    <div className="skill-grid">
      {skills.map((item) => (
        <button className="skill-card" type="button" key={item.name} onClick={() => onOpen(item.name)}>
          <span className="skill-icon"><Sparkles size={17} /></span>
          <span className="skill-body">
            <span className="skill-head">
              <strong>{item.name}</strong>
              {item.version && <span className="skill-badge">v{item.version}</span>}
              {item.inherited && <span className="skill-badge">{t("overview.asset.shared")}</span>}
            </span>
            <span className="skill-desc">{item.description || t("overview.skill.noDesc")}</span>
            {item.category && <span className="skill-cat">{item.category}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

/** SKILL.md opens with a YAML frontmatter block. Markdown collapses its newlines into one line,
 *  so the block is split off and printed verbatim; the body still renders as Markdown. */
/**
 * 「现在用了多少 / 上限多少」——概览页唯一能看到记忆体量的地方。
 *
 * 这行数字必须来自**注入侧同一份解析**（`GET /api/agents/:name/memory` 的 `limits`，由
 * `AgentSettingsService` 解析），不在前端按字符数自己算上限：两边各算一次，就会出现"这里说没超、
 * 对话里却被截断"的悬案。超了就直接说清后果（末尾那截不进对话），不说"建议精简"这种空话。
 */
function limitNote(memory: AgentMemory, key: "hot" | "index", locale: Locale = currentLocale()): string {
  const limit = memory.limits?.[key];
  const used = memory.usage?.[key];
  if (!limit || used === undefined) return "";
  return used > limit.value
    ? translate(locale, "overview.limit.over", { used, limit: limit.value, over: used - limit.value })
    : translate(locale, "overview.limit.ok", { used, limit: limit.value });
}

function splitFrontmatter(text: string): { meta: string | null; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  return match ? { meta: match[1], body: text.slice(match[0].length) } : { meta: null, body: text };
}

function MarkdownAsset({ text }: { text: string }) {
  const { meta, body } = splitFrontmatter(text);
  return <>{meta && <pre className="modal-pre modal-frontmatter">{meta}</pre>}<Markdown text={body} /></>;
}

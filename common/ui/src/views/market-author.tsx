import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { AlertTriangle, Check, Info, PackagePlus, RefreshCw, Upload } from "lucide-react";
import { api, ApiError } from "../api";
import { isNetworkError } from "../connection";
import { ContentModal, ErrorBanner, date } from "../components/shared";
import { useT } from "../i18n/locale";
import type { MsgKey } from "../i18n";
import type { MarketAuthorAgent, MarketPublishResult, MarketUser } from "../types";

/**
 * 市场账号与作者页（设计 28 §6 ~ §9）。
 *
 * 这一层只做三件事：登录、看我的商品、提交上架。
 * **包与 token 都不经过浏览器**：上架时界面只交「选哪个本机 Agent + 填了什么元数据」，
 * 导出、上传、自检全在服务端；登录态存在服务端 `runtime/market/session.json`。
 */

/** 上架时可选的本机 Agent（只要界面需要的那两个字段，别把整个 Agent 拖进来）。 */
export interface MarketAgentOption {
  name: string;
  displayName?: string | null;
}

const STATUS_KEYS = {
  draft: "market.author.status.draft",
  review: "market.author.status.review",
  live: "market.author.status.live",
  delisted: "market.author.status.delisted",
} as const;

/** 上游状态 → 文案 key。没见过的状态按草稿显示：宁可少说，不要显示一串英文枚举。 */
export function authorStatusKey(status: string): MsgKey {
  return STATUS_KEYS[status as keyof typeof STATUS_KEYS] ?? STATUS_KEYS.draft;
}

/**
 * 版本号校验：与平台服务端同一个规则（纯数字点分），并要求**严格大于**当前最新版。
 *
 * 带 `v` 前缀或 `-beta` 的写法会让「有没有新版本」永远判成相等，**装过一次就再也没法升级**，
 * 所以宁可在这里先拦下，也不要把一个永远升不上去的版本发出去。
 * 不比大小同样要本地拦：上游会回 422 `version_not_greater`，但那要等整包导出上传完才说，
 * 用户白等几分钟才看到「版本号不对」。
 */
export function versionProblem(version: string, latest?: string | null): "empty" | "format" | "notGreater" | null {
  const raw = version.trim();
  if (!raw) return "empty";
  if (!/^\d+(\.\d+)*$/.test(raw)) return "format";
  const current = (latest ?? "").trim();
  if (!current || !/^\d+(\.\d+)*$/.test(current)) return null;
  return compareParts(raw, current) > 0 ? null : "notGreater";
}

/** 按段比数字（`1.10 > 1.9`），缺的段当 0：字符串比较会把 `1.10` 判成小于 `1.9`。 */
function compareParts(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 标签：中英文逗号、顿号、空白都当分隔符；去重后只留前 8 个（上游上限）。 */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(/[,，、\s]+/).map((tag) => tag.trim()).filter(Boolean))].slice(0, 8);
}

/** 下一版：`1.0.0 → 1.0.1`；没有版本或格式不认识就从 `1.0.0` 起。 */
export function nextVersion(latest: string | null): string {
  const raw = (latest ?? "").trim();
  if (!/^\d+(\.\d+)*$/.test(raw)) return "1.0.0";
  const parts = raw.split(".").map((part) => Number(part));
  parts[parts.length - 1] += 1;
  return parts.join(".");
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/** 401 = 登录态被上游吊销（过期 / 别处退出）。界面据此回到未登录，而不是一直报错。 */
function isUnauthenticated(value: unknown): boolean {
  return value instanceof ApiError && value.status === 401;
}

// ── 登录 ────────────────────────────────────────────────────────────────────

export function MarketLoginModal({ onClose, onSignedIn }: {
  onClose: () => void;
  onSignedIn: (user: MarketUser) => void;
}) {
  const t = useT();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  // 重发冷却用本地倒计时：上游回的 `resendAfterSeconds` 是权威值，倒计时只是把它显示出来。
  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = setTimeout(() => setCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const send = async () => {
    // 回车也算一次点击：不挡 busy 就会连发两条，第二条撞上上游 60 秒冷却，
    // 于是刚说「验证码已发出」就紧跟着弹一条报错。
    if (busy) return;
    const address = email.trim();
    if (!address) { setError(t("market.author.required")); return; }
    setBusy(true);
    setError(null);
    try {
      const sent = await api.market.requestCode(address);
      setStep("code");
      setCooldown(sent.resendAfterSeconds ?? 60);
    } catch (value) {
      setError(message(value));
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    if (busy || !code.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.market.verifyCode(email.trim(), code.trim());
      // 上游一定回 user；万一只回了 signedIn，就用手上这个邮箱当身份——别让「登录成功」变成一句报错。
      onSignedIn(result.user ?? { email: email.trim() });
    } catch (value) {
      setError(message(value));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ContentModal title={t("market.account.title")} onClose={onClose}>
      {error && <ErrorBanner text={error} onClose={() => setError(null)} />}
      <p className="market-callout">
        <Info size={14} aria-hidden="true" />
        <span>{t("market.account.hint")}</span>
      </p>
      <div className="modal-field">
        <span>{t("market.account.email")}</span>
        <input
          type="email"
          value={email}
          autoFocus
          spellCheck={false}
          disabled={step === "code" || busy}
          onChange={(event: ChangeEvent<HTMLInputElement>) => setEmail(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && step === "email") void send(); }}
        />
      </div>
      {step === "code" && (
        <>
          <p className="market-login-sent">{t("market.account.codeSent", { email: email.trim() })}</p>
          <div className="modal-field">
            <span>{t("market.account.code")}</span>
            <input
              value={code}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              autoFocus
              disabled={busy}
              // 验证码是 6 位数字：把粘贴进来的空格、字母直接吃掉，别让它变成一次必然失败的请求。
              onChange={(event: ChangeEvent<HTMLInputElement>) => setCode(event.target.value.replace(/\D/g, ""))}
              onKeyDown={(event) => { if (event.key === "Enter" && code.trim()) void verify(); }}
            />
          </div>
        </>
      )}
      <div className="modal-actions">
        <button className="secondary" onClick={onClose} disabled={busy}>{t("market.cancel")}</button>
        {step === "code" && (
          <button className="secondary" onClick={() => { setStep("email"); setCode(""); setError(null); }} disabled={busy}>
            {t("market.account.changeEmail")}
          </button>
        )}
        {step === "email" ? (
          <button className="primary" onClick={() => void send()} disabled={busy}>
            {busy ? t("market.account.sendingCode") : t("market.account.sendCode")}
          </button>
        ) : (
          <>
            <button className="secondary" onClick={() => void send()} disabled={busy || cooldown > 0}>
              {cooldown > 0 ? t("market.account.resendIn", { seconds: cooldown }) : t("market.account.sendCode")}
            </button>
            <button className="primary" onClick={() => void verify()} disabled={busy || !code.trim()}>
              {busy ? t("market.account.verifying") : t("market.account.verify")}
            </button>
          </>
        )}
      </div>
    </ContentModal>
  );
}

// ── 我的商品 ────────────────────────────────────────────────────────────────

type Dialog =
  | { kind: "publish" }
  | { kind: "version"; agent: MarketAuthorAgent }
  | { kind: "unpublish"; agent: MarketAuthorAgent };

export function MarketAuthorPanel({ agents, onSignedOut }: {
  /** 本机的 Agent（上架时的候选），由市场页从目录传下来。 */
  agents: MarketAgentOption[];
  /** 登录态失效：让市场页回到未登录状态（会弹一次重新登录的入口）。 */
  onSignedOut: () => void;
}) {
  const t = useT();
  const [items, setItems] = useState<MarketAuthorAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [acting, setActing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await api.market.author.agents();
      setItems(page.items ?? []);
      // 社区版不含支付层：作者页不展示收入/分成口径（拉不到也不影响上架）。
    } catch (value) {
      if (isUnauthenticated(value)) { onSignedOut(); return; }
      setError(message(value));
    } finally {
      setLoading(false);
    }
  }, [onSignedOut]);

  useEffect(() => { void load(); }, [load]);

  const act = async (slug: string, action: "submit" | "unpublish") => {
    setActing(slug);
    setError(null);
    setNotice(null);
    try {
      await (action === "submit" ? api.market.author.submit(slug) : api.market.author.unpublish(slug));
      setDialog(null);
      setNotice(t(action === "submit" ? "market.author.submitted" : "market.author.unpublished"));
      await load();
    } catch (value) {
      if (isUnauthenticated(value)) { onSignedOut(); return; }
      setError(message(value));
    } finally {
      setActing(null);
    }
  };

  return (
    <section className="market-author">
      <div className="market-author-head">
        <div>
          <h2>{t("market.author.title")}</h2>
          <p>{t("market.author.desc")}</p>
        </div>
        <div className="market-author-actions">
          <button className="icon-button" onClick={() => void load()} disabled={loading} title={t("market.author.refresh")}>
            <RefreshCw size={15} className={loading ? "spinning" : undefined} />
          </button>
          <button className="primary" onClick={() => setDialog({ kind: "publish" })}><PackagePlus size={15} /> {t("market.author.publish")}</button>
        </div>
      </div>

      {error && <ErrorBanner text={error} onClose={() => setError(null)} />}
      {notice && (
        <p className="market-callout">
          <Check size={14} aria-hidden="true" />
          <span>{notice}</span>
        </p>
      )}

      {loading && items.length === 0 ? (
        <p className="market-author-loading">{t("market.author.loading")}</p>
      ) : items.length === 0 ? (
        <div className="market-empty">
          <PackagePlus size={22} aria-hidden="true" />
          <p>{t("market.author.empty")}</p>
        </div>
      ) : (
        <ul className="market-author-list">
          {items.map((item) => (
            <li className="market-author-row" key={item.slug}>
              <div className="market-author-main">
                <div className="market-author-title">
                  <strong>{item.title}</strong>
                  <span className="market-slug">{item.slug}</span>
                  <span className={`market-status ${item.status}`}>{t(authorStatusKey(item.status))}</span>
                </div>
                <div className="market-facts">
                  <span className="market-version">{item.latestVersion ? `v${item.latestVersion}` : t("market.author.noVersion")}</span>
                  <span>{t("market.author.downloads", { count: item.downloads })}</span>
                  <span>{date(item.updatedAt)}</span>
                </div>
                {/* 已上架/审核中的商品也会带着上一次的拒稿意见：只在「等作者动手」的状态下显示，
                    否则看起来像现在被拒了。 */}
                {item.reviewNote && (item.status === "draft" || item.status === "delisted") && (
                  <p className="market-author-note">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>{t("market.author.reviewNote", { note: item.reviewNote })}</span>
                  </p>
                )}
              </div>
              <div className="market-author-row-actions">
                {item.status === "draft" || item.status === "delisted" ? (
                  <button className="secondary" onClick={() => void act(item.slug, "submit")} disabled={acting === item.slug}>
                    {t("market.author.submit")}
                  </button>
                ) : null}
                <button
                  className="secondary"
                  onClick={() => setDialog({ kind: "version", agent: item })}
                  // 这一版还在审核里：再发一版会和正在审的那一版抢状态，等它落地更稳。
                  disabled={acting === item.slug || item.latestVersionStatus === "review"}
                  title={item.latestVersionStatus === "review" ? t("market.author.versionInReview") : undefined}
                >
                  {t("market.author.newVersion")}
                </button>
                {item.status === "live" && (
                  <button className="secondary danger" onClick={() => setDialog({ kind: "unpublish", agent: item })} disabled={acting === item.slug}>
                    {t("market.author.unpublish")}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {dialog?.kind === "publish" && (
        <PublishDialog
          agents={agents}
          mine={items}
          onClose={() => setDialog(null)}
          onDone={() => { setDialog(null); void load(); }}
        />
      )}
      {dialog?.kind === "version" && (
        <VersionDialog
          mine={dialog.agent}
          agents={agents}
          onClose={() => setDialog(null)}
          onDone={() => { setDialog(null); void load(); }}
        />
      )}
      {dialog?.kind === "unpublish" && (
        <ContentModal title={t("market.author.unpublishTitle", { title: dialog.agent.title })} onClose={() => setDialog(null)}>
          <p className="market-conflict-text">{t("market.author.unpublishConfirm", { title: dialog.agent.title })}</p>
          <div className="modal-actions">
            <button className="secondary" onClick={() => setDialog(null)} disabled={acting !== null}>{t("market.cancel")}</button>
            <button className="primary danger" onClick={() => void act(dialog.agent.slug, "unpublish")} disabled={acting !== null}>
              {t("market.author.unpublish")}
            </button>
          </div>
        </ContentModal>
      )}
    </section>
  );
}

/** 上架表单：选一个本机 Agent + 填元数据。导出 / 上传 / 自检都在服务端，等一个结果就行。 */
function PublishDialog({ agents, mine, onClose, onDone }: {
  agents: MarketAgentOption[];
  /** 已经上架过的商品：用来拦「同一个智能体再上架一次」。 */
  mine: MarketAuthorAgent[];
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [agent, setAgent] = useState(agents[0]?.name ?? "");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [descriptionMd, setDescriptionMd] = useState("");
  const [tags, setTags] = useState("");
  const [version, setVersion] = useState("1.0.0");
  const [changelog, setChangelog] = useState("");
  const [license, setLicense] = useState<"personal-use" | "commercial-use" | "custom">("personal-use");
  const [licenseText, setLicenseText] = useState("");
  const [rights, setRights] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MarketPublishResult | null>(null);

  const picked = useMemo(() => agents.find((item) => item.name === agent), [agents, agent]);
  /** 导出 / 上传要几分钟：中途被 Esc 或点遮罩关掉，结果是「传上去了但没人看得见」。 */
  const close = () => { if (!busy) onClose(); };

  // 换一个 Agent 就把标题跟着换成它的显示名（只有「还没动过标题」时才覆盖，别抢用户已经打的字）。
  const pick = (name: string) => {
    const previous = agents.find((item) => item.name === agent);
    const label = previous ? previous.displayName ?? previous.name : "";
    setAgent(name);
    const next = agents.find((item) => item.name === name);
    if (next && (!title.trim() || title === label)) setTitle(next.displayName ?? next.name);
  };

  const submit = async () => {
    if (!agent) { setError(t("market.author.pickAgent")); return; }
    if (!title.trim() || !summary.trim() || !descriptionMd.trim()) { setError(t("market.author.required")); return; }
    const problem = versionProblem(version);
    if (problem) { setError(t(problem === "empty" ? "market.author.required" : "market.author.badVersion")); return; }
    if (!rights) { setError(t("market.author.rightsRequired")); return; }
    // 商品列表里没有「来自哪个本机 Agent」，同名就是唯一的本地线索：
    // 同名再上架只会多出一件一样的商品（两件各自升级），该走「发新版本」。
    const clash = mine.find((item) => item.title.trim().toLowerCase() === title.trim().toLowerCase());
    if (clash) { setError(t("market.author.alreadyListed", { title: clash.title })); return; }
    if (license === "custom" && !licenseText.trim()) { setError(t("market.author.required")); return; }
    setBusy(true);
    setError(null);
    try {
      const done = await api.market.author.publish({
        agent,
        title: title.trim(),
        summary: summary.trim(),
        descriptionMd: descriptionMd.trim(),
        tags: parseTags(tags),
        version: version.trim(),
        changelog: changelog.trim(),
        license,
        ...(license === "custom" ? { licenseText: licenseText.trim() } : {}),
        rightsConfirmed: true,
      });
      setResult(done);
    } catch (value) {
      // 断网时服务端可能已经把包传完了：这时让人「再点一次」很容易变成两件商品。
      setError(isNetworkError(value) ? t("market.author.maybeReceived") : message(value));
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <ContentModal title={t("market.author.publishedTitle")} onClose={onDone}>
        <p className="market-conflict-text">{t("market.author.published", { title: result.agent.title })}</p>
        {result.upload.hasScripts === true && (
          <p className="market-callout">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("market.scripts")}</span>
          </p>
        )}
        {result.warnings.length > 0 && (
          <ul className="market-warnings">{result.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        )}
        <div className="modal-actions">
          <button className="primary" onClick={onDone}>{t("market.close")}</button>
        </div>
      </ContentModal>
    );
  }

  return (
    <ContentModal title={t("market.author.publishTitle")} onClose={close}>
      {error && <ErrorBanner text={error} onClose={() => setError(null)} />}
      <p className="market-callout">
        <Info size={14} aria-hidden="true" />
        <span>{t("market.author.agentHint")}</span>
      </p>
      <div className="modal-field">
        <span>{t("market.author.field.agent")}</span>
        <select value={agent} disabled={busy} onChange={(event) => pick(event.target.value)}>
          {agents.length === 0 && <option value="">{t("market.author.noAgents")}</option>}
          {agents.map((item) => (
            <option key={item.name} value={item.name}>{item.displayName && item.displayName !== item.name ? `${item.displayName}（${item.name}）` : item.name}</option>
          ))}
        </select>
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.title")}</span>
        <input value={title} disabled={busy} maxLength={80} onChange={(event) => setTitle(event.target.value)} />
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.summary")}</span>
        <input value={summary} disabled={busy} maxLength={200} onChange={(event) => setSummary(event.target.value)} />
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.description")}</span>
        <textarea value={descriptionMd} disabled={busy} rows={6} maxLength={20000} onChange={(event) => setDescriptionMd(event.target.value)} />
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.tags")}</span>
        <input value={tags} disabled={busy} onChange={(event) => setTags(event.target.value)} />
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.version")}</span>
        <input value={version} disabled={busy} spellCheck={false} onChange={(event) => setVersion(event.target.value)} />
        <small className="market-field-hint">{t("market.author.field.versionHint")}</small>
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.changelog")}</span>
        <textarea value={changelog} disabled={busy} rows={3} maxLength={4000} onChange={(event) => setChangelog(event.target.value)} />
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.license")}</span>
        <select value={license} disabled={busy} onChange={(event) => setLicense(event.target.value as typeof license)}>
          <option value="personal-use">{t("market.author.license.personal")}</option>
          <option value="commercial-use">{t("market.author.license.commercial")}</option>
          <option value="custom">{t("market.author.license.custom")}</option>
        </select>
      </div>
      {license === "custom" && (
        <div className="modal-field">
          <span>{t("market.author.field.licenseText")}</span>
          <textarea value={licenseText} disabled={busy} rows={4} onChange={(event) => setLicenseText(event.target.value)} />
        </div>
      )}
      <label className="market-check">
        <input type="checkbox" checked={rights} disabled={busy} onChange={(event) => setRights(event.target.checked)} />
        <span>{t("market.author.rights")}</span>
      </label>
      {busy && (
        <p className="market-callout">
          <span className="run-spinner small" aria-hidden="true" />
          <span>{t("market.author.uploading")}</span>
        </p>
      )}
      <div className="modal-actions">
        <button className="secondary" onClick={close} disabled={busy}>{t("market.cancel")}</button>
        <button className="primary" onClick={() => void submit()} disabled={busy || !picked}>
          <Upload size={14} /> {busy ? t("market.author.uploadingShort") : t("market.author.submit")}
        </button>
      </div>
    </ContentModal>
  );
}

/** 发新版本：走同一条「导出 → 上传 → 自检」链路，只是元数据不用再填一遍。 */
function VersionDialog({ mine, agents, onClose, onDone }: {
  mine: MarketAuthorAgent;
  agents: MarketAgentOption[];
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  /**
   * 不预选任何一个本机 Agent：商品列表里没有「这件商品是从哪个 Agent 发的」这个字段，
   * 默认取第一个等于掷骰子——选错就是把 A 的内容发成 B 的新版本。宁可多一次点击。
   */
  const [agent, setAgent] = useState("");
  const [version, setVersion] = useState(nextVersion(mine.latestVersion));
  const [changelog, setChangelog] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[] | null>(null);
  const close = () => { if (!busy) onClose(); };

  const submit = async () => {
    if (!agent) { setError(t("market.author.pickAgent")); return; }
    const problem = versionProblem(version, mine.latestVersion);
    if (problem) {
      setError(t(problem === "empty" ? "market.author.required" : problem === "format" ? "market.author.badVersion" : "market.author.versionNotGreater"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const done = await api.market.author.newVersion(mine.slug, { agent, version: version.trim(), changelog: changelog.trim() });
      // 包里有脚本之类的提示：首次上架会给，发新版本也要给，否则作者永远不知道这次变了什么。
      if (done.warnings?.length) { setWarnings(done.warnings); return; }
      onDone();
    } catch (value) {
      setError(isNetworkError(value) ? t("market.author.maybeReceived") : message(value));
    } finally {
      setBusy(false);
    }
  };

  if (warnings) {
    return (
      <ContentModal title={t("market.author.versionPublished")} onClose={onDone}>
        <p className="market-conflict-text">{t("market.author.versionPublishedDesc", { title: mine.title })}</p>
        <p className="market-callout">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t("market.author.warningsTitle")}</span>
        </p>
        <ul className="market-warnings">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        <div className="modal-actions">
          <button className="primary" onClick={onDone}>{t("market.close")}</button>
        </div>
      </ContentModal>
    );
  }

  return (
    <ContentModal title={t("market.author.versionTitle", { title: mine.title })} onClose={close}>
      {error && <ErrorBanner text={error} onClose={() => setError(null)} />}
      {mine.latestVersion && (
        <p className="market-conflict-text">{t("market.author.currentVersion", { version: mine.latestVersion })}</p>
      )}
      <div className="modal-field">
        <span>{t("market.author.field.agent")}</span>
        <select value={agent} disabled={busy} onChange={(event) => setAgent(event.target.value)}>
          {agents.length === 0 && <option value="">{t("market.author.noAgents")}</option>}
          {agents.length > 0 && <option value="">{t("market.author.chooseAgent")}</option>}
          {agents.map((item) => (
            <option key={item.name} value={item.name}>{item.displayName && item.displayName !== item.name ? `${item.displayName}（${item.name}）` : item.name}</option>
          ))}
        </select>
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.version")}</span>
        <input value={version} disabled={busy} spellCheck={false} onChange={(event) => setVersion(event.target.value)} />
        <small className="market-field-hint">{t("market.author.field.versionHint")}</small>
      </div>
      <div className="modal-field">
        <span>{t("market.author.field.changelog")}</span>
        <textarea value={changelog} disabled={busy} rows={4} maxLength={4000} onChange={(event) => setChangelog(event.target.value)} />
      </div>
      {busy && (
        <p className="market-callout">
          <span className="run-spinner small" aria-hidden="true" />
          <span>{t("market.author.uploading")}</span>
        </p>
      )}
      <div className="modal-actions">
        <button className="secondary" onClick={close} disabled={busy}>{t("market.cancel")}</button>
        <button className="primary" onClick={() => void submit()} disabled={busy || !agent}>
          <Upload size={14} /> {busy ? t("market.author.uploadingShort") : t("market.author.newVersion")}
        </button>
      </div>
    </ContentModal>
  );
}

import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../agent/atomic-write.js";
import { MarketError, type MarketClient, type MarketInstallReport } from "./client.js";

/**
 * 市场账号（登录态 + 作者接口）。
 *
 * 三条纪律：
 * 1. **token 只存在本机平台**：`<runtimeRoot>/market/session.json`，权限 0600。浏览器永远拿不到它，
 *    界面只知道「已登录为谁」——否则一次 XSS 就能把用户的账号带走。
 * 2. **不落任何 Agent 工作区**：`runtimeRoot` 是平台数据根，`exportAgentPack` 的排除清单里也没有
 *    `runtime/`，所以「把 token 打进市场包」这条路要从根上堵住（见 `tests/market-auth.test.ts` 的断言）。
 * 3. **登录用邮箱一次性验证码**：没有密码就没有找回密码、弱口令、撞库三类问题（契约 2026-11-05 定）。
 */

export interface MarketUser {
  id: number;
  email: string;
  displayName: string;
  createdAt: string;
}

export interface MarketSession {
  token: string;
  expiresAt: string;
  user: MarketUser;
}

export interface MarketUpload {
  uploadId: number;
  sha256: string;
  size: number;
  entries: number;
  hasScripts: boolean | null;
  reviewStatus: string;
  scan?: { forbiddenDirs?: string[]; missingRepoBundle?: boolean; zipBomb?: boolean };
  reused?: boolean;
}

/** 上传是长请求（契约允许 300MB）：给它独立的超时，不要用 JSON 那 20 秒。 */
const UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export class MarketAccount {
  readonly dir: string;
  private readonly sessionFile: string;
  private readonly installIdFile: string;
  /** 内存缓存：`undefined` = 还没读过；`null` = 读过但没有（或已过期）。 */
  private cached: MarketSession | null | undefined;

  constructor(
    /** 出站客户端。公开是因为支付层（`pay.ts`）要拿同一个客户端发请求：两份实例会各自缓存 ETag、各自持基址。 */
    readonly client: MarketClient,
    runtimeRoot: string,
    private readonly options: { clientName?: string } = {},
  ) {
    this.dir = path.join(runtimeRoot, "market");
    this.sessionFile = path.join(this.dir, "session.json");
    this.installIdFile = path.join(this.dir, "install-id");
  }

  /** 本机标识（UUID）：只用于上游统计与防刷，**不参与鉴权**（契约 G-5）。 */
  async installId(): Promise<string> {
    try {
      const existing = (await readFile(this.installIdFile, "utf8")).trim();
      if (/^[0-9a-fA-F-]{36}$/.test(existing)) return existing;
    } catch { /* 第一次：下面生成 */ }
    const id = randomUUID();
    await this.ensureDir();
    await writeFileAtomic(this.installIdFile, `${id}\n`);
    await chmod(this.installIdFile, 0o600).catch(() => undefined);
    return id;
  }

  /** 当前登录态；过期就当没登录（并顺手删掉那个文件，别留一份用不了的 token 在盘上）。 */
  async session(): Promise<MarketSession | null> {
    if (this.cached !== undefined) return this.cached;
    try {
      const parsed = JSON.parse(await readFile(this.sessionFile, "utf8")) as Partial<MarketSession>;
      const valid = typeof parsed?.token === "string" && parsed.token.length > 0 && typeof parsed.expiresAt === "string"
        && Number.isFinite(Date.parse(parsed.expiresAt)) && Date.parse(parsed.expiresAt) > Date.now()
        && parsed.user && typeof parsed.user.email === "string";
      if (!valid) throw new Error("session expired");
      this.cached = parsed as MarketSession;
    } catch {
      this.cached = null;
      await rm(this.sessionFile, { force: true }).catch(() => undefined);
    }
    return this.cached;
  }

  async token(): Promise<string | null> {
    return (await this.session())?.token ?? null;
  }

  async requestCode(email: string): Promise<{ sent: boolean; expiresInSeconds: number; resendAfterSeconds: number }> {
    return this.client.request("/api/v1/auth/request-code", {
      method: "POST",
      headers: { ...(await this.headers()), "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
  }

  /** 校验码换 token。**首次登录即建用户**（上游语义），所以这里成功就等于「注册 + 登录」都完成了。 */
  async verifyCode(email: string, code: string, clientName?: string): Promise<MarketSession> {
    const result = await this.client.request<MarketSession>("/api/v1/auth/verify-code", {
      method: "POST",
      headers: { ...(await this.headers()), "content-type": "application/json" },
      // 上游拿 `displayName` 当显示名（01#5）：没填就落到邮箱前缀，别让所有人叫「未命名」。
      body: JSON.stringify({
        email,
        code,
        displayName: email.split("@")[0]?.slice(0, 40) ?? "",
        clientName: clientName ?? this.options.clientName ?? "Proto Agent",
      }),
    });
    await this.save(result);
    return result;
  }

  /** 上游核对一次登录态：token 被吊销（401）就清本地，界面据此回到未登录。 */
  async me(): Promise<{ user: MarketUser; session: { expiresAt: string } }> {
    const token = await this.token();
    if (!token) throw new MarketError(401, "unauthenticated", "还没有登录市场");
    try {
      const result = await this.client.request<{ user: MarketUser; session: { expiresAt: string } }>("/api/v1/auth/me", { headers: await this.headers(token) });
      // 上游说 session 到什么时候，就以它为准（本地文件可能是旧的）。
      const current = await this.session();
      if (current && result.session?.expiresAt && result.session.expiresAt !== current.expiresAt) {
        await this.save({ ...current, expiresAt: result.session.expiresAt, user: result.user ?? current.user });
      }
      return result;
    } catch (error) {
      if (error instanceof MarketError && error.status === 401) await this.clear();
      throw error;
    }
  }

  async logout(): Promise<void> {
    const token = await this.token();
    this.cached = null;
    await rm(this.sessionFile, { force: true }).catch(() => undefined);
    if (!token) return;
    // 上游失败也不影响本地登出：本地已经没 token 了，这里只是尽力吊销。
    await this.client.request("/api/v1/auth/logout", { method: "POST", headers: await this.headers(token) }).catch(() => undefined);
  }

  async clear(): Promise<void> {
    this.cached = null;
    await rm(this.sessionFile, { force: true }).catch(() => undefined);
  }

  // ── 作者侧 ────────────────────────────────────────────────────────────────
  //
  // 契约 §A.2/A.3（2026-11-05 冻结，11-11 后只增不改）。这些接口全部要登录，
  // 所以 `requireToken()` 先挡一道：没登录就没有「作者」这个身份。

  /** 上传一个包换 `uploadId`。包坏了先在这里被拒，库里不会留下半个商品。 */
  async upload(file: string): Promise<MarketUpload> {
    const token = await this.requireToken();
    const blob = await openAsBlob(file);
    const form = new FormData();
    // 文件名只用于上游日志；`openAsBlob` 是流式的，不会把 300MB 读进内存。
    form.set("file", blob, path.basename(file));
    return this.client.request<MarketUpload>("/api/v1/author/uploads", {
      method: "POST",
      // 不手写 content-type：boundary 由 undici 生成，手写就少一段分隔符。
      headers: await this.headers(token),
      body: form,
    }, UPLOAD_TIMEOUT_MS);
  }

  myAgents(): Promise<{ items: MarketAuthorAgent[]; nextCursor: string | null }> {
    return this.author<{ items: MarketAuthorAgent[]; nextCursor: string | null }>("/api/v1/author/agents");
  }

  myAgent(slug: string): Promise<MarketAuthorAgent> {
    return this.author<MarketAuthorAgent>(`/api/v1/author/agents/${encodeURIComponent(slug)}`);
  }

  createAgent(input: MarketCreateAgentInput): Promise<{ agent: MarketAuthorAgent }> {
    return this.author<{ agent: MarketAuthorAgent }>("/api/v1/author/agents", { method: "POST", body: JSON.stringify(input) });
  }

  updateInfo(slug: string, input: Partial<MarketCreateAgentInput>): Promise<{ agent: MarketAuthorAgent }> {
    return this.author<{ agent: MarketAuthorAgent }>(`/api/v1/author/agents/${encodeURIComponent(slug)}/info`, { method: "PUT", body: JSON.stringify(input) });
  }

  newVersion(slug: string, input: { uploadId: number; version: string; changelog: string; submit?: boolean }): Promise<{ version: { version: string; status: string; createdAt: string } }> {
    return this.author(`/api/v1/author/agents/${encodeURIComponent(slug)}/versions`, { method: "POST", body: JSON.stringify(input) });
  }

  submitDraft(slug: string): Promise<{ slug: string; status: string }> {
    return this.author(`/api/v1/author/agents/${encodeURIComponent(slug)}/submit`, { method: "POST" });
  }

  unpublish(slug: string): Promise<{ slug: string; status: string }> {
    return this.author(`/api/v1/author/agents/${encodeURIComponent(slug)}/unpublish`, { method: "POST" });
  }

  /**
   * 安装上报（`POST /api/v1/market/installs`，204、匿名可用）。
   *
   * 放在这一层是因为 `x-install-id`（本机标识）与登录态都在这里：装得成的用户未必登录过，
   * 所以**匿名也报**；登录了就顺手带上 token，上游能把「谁装的」对上。调用方一律
   * fire-and-forget——统计失败不许影响安装结果。
   */
  async reportInstall(input: MarketInstallReport): Promise<void> {
    const token = await this.token().catch(() => null);
    await this.client.reportInstall(input, {
      // 契约要求 `X-Client` 能看出「哪个客户端、什么平台」，与下载用的 UA 保持同一形状。
      "x-client": this.client.clientHeader,
      "x-install-id": await this.installId(),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    });
  }

  /**
   * 带登录态的请求头（匿名时也给一份：付费商品换成 402，但免费商品照常能下）。
   *
   * 供下载/购买链路复用：这些接口在 hub 侧按 `Authorization` 认人，而 `MarketClient`
   * 本身不持有 token——所以头必须由这一层生成。
   */
  async authHeaders(): Promise<Record<string, string>> {
    const token = await this.token().catch(() => null);
    return this.headers(token);
  }

  private async author<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const token = await this.requireToken();
    return this.client.request<T>(pathname, { ...init, headers: { ...(await this.headers(token)), ...(init.body ? { "content-type": "application/json" } : {}) } });
  }

  private async requireToken(): Promise<string> {
    const token = await this.token();
    if (!token) throw new MarketError(401, "unauthenticated", "需要先登录市场");
    return token;
  }

  private async headers(token?: string | null): Promise<Record<string, string>> {
    return {
      // 契约 A.0：`X-Client` 必填，便于上游排障；形状与下载 UA **同一份**（`client.clientHeader`），
      // 以前这里手拼 `proto-agent/<版本>`，同一台机器被上游记成两个客户端（01#4）。
      "x-client": this.client.clientHeader,
      "x-install-id": await this.installId(),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  private async save(session: MarketSession): Promise<void> {
    await this.ensureDir();
    // 0600 必须建文件时就给：先写再 chmod 会留一个按 umask（常见 0644）可读的窗口，里面就是 token（01#3）。
    // Windows 上 mode 无意义，`writeFileAtomic` 里的 chmod 已容错。
    await writeFileAtomic(this.sessionFile, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
    this.cached = session;
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
  }
}

/** 作者视角的商品（契约 `GET /api/v1/author/agents` 的 item）。 */
export interface MarketAuthorAgent {
  slug: string;
  title: string;
  status: "draft" | "review" | "live" | "delisted";
  priceCents: number;
  /** 币种：金额是「分」，不带币种界面只能猜（06#5）。 */
  currency?: string;
  license?: string;
  latestVersion: string | null;
  /** 最新版本的状态：`live` 还是仍在 `review`，决定「删除/改版」按钮能不能点（06#5）。 */
  latestVersionStatus?: string | null;
  downloads: number;
  grossCents: number;
  netCents: number;
  reviewNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface MarketCreateAgentInput {
  slug?: string;
  title: string;
  summary: string;
  descriptionMd: string;
  tags: string[];
  priceCents: number;
  currency?: string;
  license: "personal-use" | "commercial-use" | "custom";
  licenseText?: string;
  version: string;
  changelog: string;
  uploadId: number;
  submit?: boolean;
  /** 作者权利声明：必填 `true`（服务端存 user_id + 文本版本 + 时间 + IP 哈希）。 */
  rightsConfirmed: true;
}

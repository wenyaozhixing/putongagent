import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { Readable } from "node:stream";

/**
 * 市场后端（`hub/`）的客户端。
 *
 * 所有外网流量都从这里出：界面永不直连（无 CORS 头、会把用户 IP/检索词暴露在页面上下文、
 * 用户配置的出站代理只作用于服务端）。契约以 `hub/hub/app.py` 为准，**不在这里重新发明**。
 *
 * 错误两套码：上游的 `{"error":{"code"}}`（bad_sort / payment_required / not_found / token_invalid）
 * 与参数越界的 FastAPI 422（只有 `detail`，没有 code）。这里统一映射成本地的
 * {@link MarketError}，路由再转成平台的 `ApiError`。
 */

/** 默认市场地址；私有部署 / 自建 hub 用 `MARKET_BASE_URL` 覆盖。 */
export const MARKET_DEFAULT_BASE_URL = "https://putongagent.com";

/** 与 `routes/agents.ts` 的导入上限一致：市场包也只能是 Agent 包。 */
export const MARKET_PACK_MAX_BYTES = 512 * 1024 * 1024;

/** 安装上报的超时：统计请求，慢一点点就该放弃，不能拖住安装流程的收尾。 */
const INSTALL_REPORT_TIMEOUT_MS = 5_000;

/** 列表/详情请求的超时。下载不设这道闸（大包要几分钟，由出站 dispatcher 的 bodyTimeout 管沉默）。 */
const JSON_TIMEOUT_MS = 20_000;

export interface MarketListItem {
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  priceCents: number;
  currency: string;
  free: boolean;
  version: string;
  size: number;
  sha256: string;
  downloads: number;
  hotScore: number;
  /** 分类 key（`office` / `ai` …）；老版本 hub 没有这个字段时是 `undefined`。 */
  category?: string;
  /** 分类的中文名（人话），由上游按 `categories.py` 翻译好；`undefined` 同理。 */
  categoryName?: string;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface MarketVersion {
  version: string;
  size: number;
  sha256: string;
  changelog: string;
  created_at: string;
}

export interface MarketDetail extends MarketListItem {
  descriptionMd: string;
  /** 上游原样给的 JSON 字符串（不要在这里 parse 后再丢回去）。 */
  manifest: string;
  changelog: string;
  versions: MarketVersion[];
  agentId: number;
  /** 上游的静态体检结论；`null` 表示无法判定（manifest 坏 / bundle 解析失败）。 */
  hasScripts: boolean | null;
}

/** 市场分类（`GET /api/v1/market/categories` 的 item）。`count` 与该分类列表的条数同口径。 */
export interface MarketCategory {
  key: string;
  name: string;
  count: number;
}

/** 安装上报的体（`POST /api/v1/market/installs`，204、匿名可用）。 */
export interface MarketInstallReport {
  slug: string;
  version: string;
  sha256: string;
  result: "ok" | "failed";
  /** 失败原因（本地错误码，如 `market_checksum`）；成功时不给。 */
  errorCode?: string;
}

/** 下载令牌响应：**这才是校验基准**（`sha256/size` 与 `version_id` 同一行，天然自洽）。 */
export interface MarketGrant {
  url: string;
  expiresAt: string;
  sha256: string;
  size: number;
  filename: string;
}

export class MarketError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** 上游 `error.fields` 原样透传（如验证码的 `attemptsLeft`）：界面据此显示「还能试几次」。 */
    readonly extra?: Record<string, string>,
  ) {
    super(message);
  }
}

const STATUS_CODES: Record<string, { status: number; code: string }> = {
  payment_required: { status: 402, code: "payment_required" },
  not_found: { status: 404, code: "market_not_found" },
  token_invalid: { status: 410, code: "token_invalid" },
  bad_sort: { status: 400, code: "market_bad_request" },
  // 「邮件通道没配」不是「市场挂了」：单独一个码，界面能说清是 SMTP 的事（2026-11-09 review 01#10）。
  mail_unavailable: { status: 503, code: "market_mail_unavailable" },
  // 上游对「拆不开的游标」与「参数越界」给了明确的业务码：原样透传，界面才能照抄那句
  // 「cursor 已失效，请从头翻」——压成笼统的 market_bad_request 会把话术丢掉。
  bad_cursor: { status: 400, code: "bad_cursor" },
  invalid_params: { status: 400, code: "invalid_params" },
};

/**
 * 上游错误 → 本地错误。没有 `code` 时按 HTTP 状态兜底（422 只有 `detail`）。
 *
 * 顺序很重要：**先看业务码，再看 5xx**。反过来的话 `503 mail_unavailable` 会被改写成
 * `market_unavailable`「市场暂不可用」，把「SMTP 没配」误报成「整个市场坏了」（01#10）。
 */
function toMarketError(status: number, payload: unknown): MarketError {
  const error = payload && typeof payload === "object" ? (payload as { error?: { code?: unknown; message?: unknown; fields?: unknown } }).error : undefined;
  const code = error?.code;
  const message = error?.message;
  const fields = error?.fields;
  const extra = fields && typeof fields === "object" && !Array.isArray(fields)
    ? Object.fromEntries(Object.entries(fields as Record<string, unknown>).map(([key, value]) => [key, String(value)]))
    : undefined;
  const withExtra = (status2: number, code2: string, message2: string) => new MarketError(status2, code2, message2, extra);
  if (typeof code === "string" && STATUS_CODES[code]) {
    const mapped = STATUS_CODES[code]!;
    return withExtra(mapped.status, mapped.code, typeof message === "string" && message ? message : code);
  }
  // 账号/作者接口的错误码（`unauthenticated`、`email_code_invalid`、`slug_taken` …）由上游定义，
  // 界面按 code 分支，所以原样透传——不要压成一个笼统的 `market_error`。
  if (typeof code === "string" && code) {
    return withExtra(status >= 400 ? status : 502, code, typeof message === "string" && message ? message : code);
  }
  if (status >= 500) return new MarketError(502, "market_unavailable", "市场暂不可用，请稍后重试");
  if (status === 422) return new MarketError(400, "invalid_params", "请求参数不合法（检查一下长度或取值）");
  return new MarketError(status >= 400 ? status : 502, "market_error", typeof message === "string" && message ? message : `市场返回 ${status}`);
}

/**
 * 市场基址归一化：必须是 `http(s)://` 且能被 `new URL()` 解析。
 *
 * 漏写 `https://` 的后果很隐蔽：`fetch("putongagent.com/…")` 抛 `Failed to parse URL`，被统一
 * 映射成「连不上市场」，用户会去查代理和网络（07#2）。所以这里当场给结论。
 */
export function normalizeBaseUrl(input: string | undefined): { baseUrl: string; error?: string } {
  const raw = (input ?? MARKET_DEFAULT_BASE_URL).trim();
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) return { baseUrl: MARKET_DEFAULT_BASE_URL, error: "市场地址不能为空" };
  if (!/^https?:\/\//i.test(trimmed)) {
    return { baseUrl: trimmed, error: `市场地址必须以 http:// 或 https:// 开头：现在是「${trimmed}」` };
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) return { baseUrl: trimmed, error: `市场地址缺少主机名：「${trimmed}」` };
    return { baseUrl: trimmed };
  } catch {
    return { baseUrl: trimmed, error: `市场地址不是一个合法的 URL：「${trimmed}」` };
  }
}

export interface MarketClientOptions {
  baseUrl?: string;
  /** 报给上游的 UA 里的产品版本；缺省 `dev`。 */
  version?: string;
  /** 平台标识（`linux` / `darwin` / `win32`）。 */
  platform?: string;
}

export class MarketClient {
  baseUrl: string;
  /** 基址配置错误（有值时所有请求直接报 `market_bad_base_url`，不再伪装成「连不上」）。 */
  baseUrlError: string | undefined;
  /** 报给上游的 UA（`Proto-Agent/<版本> (<平台>)`）。 */
  readonly userAgent: string;
  /** 产品 token（`proto-agent/<版本>`）：`x-client` 用这个，UA 用上面那个。 */
  private readonly product: string;
  /**
   * 各 GET 路径上一次的缓存凭据（`ETag → 响应体`）。
   *
   * 上游 `_json_cached`（`hub/hub/app.py:56`）给列表/详情都发了稳定 ETag：带 `If-None-Match`
   * 的重复请求只回 304、零字节（实测 86ms vs 431ms，44KB 变 0）。以前平台一次都没用过，
   * 每次打开市场都把同样的 JSON 整份重传。这里按**路径+查询串**记账，只给 GET 用：
   * 304 没有 body，必须靠上次那份原文才能还原出调用方要的值。
   */
  private readonly etagCache = new Map<string, { etag: string; body: string }>();

  constructor(options: MarketClientOptions = {}) {
    const normalized = normalizeBaseUrl(options.baseUrl);
    this.baseUrl = normalized.baseUrl;
    this.baseUrlError = normalized.error;
    const version = options.version ?? "dev";
    this.userAgent = `Proto-Agent/${version} (${options.platform ?? "unknown"})`;
    this.product = `proto-agent/${version}`;
  }

  /**
   * 换市场基址（设置页可改，见 07#1）。返回归一化后的值；不合法时不改当前值，只记错误。
   * 
   * 同一台机器只报一种客户端形状：`x-client` 以前在账号头里是 `proto-agent/<版本>`、在安装上报里
   * 是整条 UA，上游把同一台机器记成两个客户端（01#4）。现在统一用 {@link clientHeader}。
   */
  setBaseUrl(input: string | undefined): { baseUrl: string; error?: string } {
    const normalized = normalizeBaseUrl(input);
    this.baseUrl = normalized.baseUrl;
    this.baseUrlError = normalized.error;
    return normalized;
  }

  /** 契约 A.0 的 `X-Client`：一处生成（`proto-agent/<版本>`），别在别处再手拼。 */
  get clientHeader(): string {
    return this.product;
  }

  /** 相对路径（上游的 `url`、`/pkg/<token>`）一律与 baseUrl 拼接。 */
  url(pathname: string): string {
    return /^https?:\/\//i.test(pathname) ? pathname : `${this.baseUrl}${pathname.startsWith("/") ? "" : "/"}${pathname}`;
  }

  private async json<T>(pathname: string, init: RequestInit = {}, timeoutMs = JSON_TIMEOUT_MS): Promise<T> {
    if (this.baseUrlError) throw new MarketError(500, "market_bad_base_url", `市场地址配置不对：${this.baseUrlError}`);
    // 只给 GET 记账：304 只对「同一份东西」有意义，带 body 的请求本来就每次不同。
    const cacheable = (init.method ?? "GET").toUpperCase() === "GET";
    const remembered = cacheable ? this.etagCache.get(pathname) : undefined;
    let response: Response;
    try {
      response = await fetch(this.url(pathname), {
        ...init,
        headers: {
          accept: "application/json",
          "user-agent": this.userAgent,
          ...(remembered ? { "if-none-match": remembered.etag } : {}),
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new MarketError(504, "market_offline", error instanceof Error && error.name === "TimeoutError" ? "市场响应超时" : "连不上市场（内网可在「设置 → 市场」换成自建地址，或检查代理）");
    }
    // 304：东西没变，用上次那份原文顶上（零字节传输）。上游没发 ETag 时这里永远不会命中，行为与以前一样。
    if (response.status === 304 && remembered) {
      return (remembered.body ? JSON.parse(remembered.body) : null) as T;
    }
    const text = await response.text().catch(() => "");
    let payload: unknown = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    if (!response.ok) throw toMarketError(response.status, payload);
    const etag = response.headers.get("etag");
    if (cacheable) {
      // nginx 在压缩响应上会发**弱** ETag（`W/"…"`，实测生产就是这样）。
      // 上游 `_json_cached` 是拿 `if-none-match` 与自己的强 ETag 做字符串比对（`hub/hub/app.py:64`），
      // 原样回传弱值永远打不中 304（实测 200 + 5690B）。去掉 `W/` 前缀才能命中（实测 304 + 0B）。
      const strong = etag?.replace(/^W\//, "");
      if (strong && text) this.etagCache.set(pathname, { etag: strong, body: text });
      else this.etagCache.delete(pathname);
    }
    return payload as T;
  }

  /**
   * 通用请求（账号 / 作者接口用）。鉴权头、超时都由调用方给——`MarketAccount` 才是知道
   * 「谁在登录」的那一层，客户端只负责发出去、把错误映射成本地码。
   */
  request<T>(pathname: string, init: RequestInit = {}, timeoutMs = JSON_TIMEOUT_MS): Promise<T> {
    return this.json<T>(pathname, init, timeoutMs);
  }

  /**
   * 列表 / 分类筛选 / 搜索。五个参数在上游是**可叠加**的（`category`、`tag` 与 `q/sort/cursor`
   * 各有各的 AND 条件），所以这里原样透传，不在本地做「二选一」的裁剪。
   */
  list(
    params: { q?: string; sort?: "new" | "hot"; cursor?: string; limit?: number; category?: string; tag?: string } = {},
  ): Promise<{ items: MarketListItem[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    if (params.q) query.set("q", params.q);
    if (params.sort) query.set("sort", params.sort);
    if (params.cursor) query.set("cursor", params.cursor);
    if (params.category) query.set("category", params.category);
    if (params.tag) query.set("tag", params.tag);
    // 上游 `page_size_max=60` 会把更大的值静默夹住；固定 20 让「加载更多」的节奏可预期。
    query.set("limit", String(params.limit ?? 20));
    return this.json<{ items: MarketListItem[]; nextCursor: string | null }>(`/api/v1/market/agents?${query.toString()}`);
  }

  /**
   * 分类清单（key + 中文名 + 该类商品数），给界面的分类导航用。
   *
   * 不做本地缓存：导航上写着「办公效率 7」而点进去只有 6 个，就是在骗人；这张表的 TTL
   * 由上游 10 秒微缓存兜着，多问一次很便宜。
   */
  categories(): Promise<{ items: MarketCategory[]; uncategorized: number }> {
    return this.json<{ items: MarketCategory[]; uncategorized: number }>("/api/v1/market/categories");
  }

  /**
   * 安装上报：装完（或装挂）后打一发，上游用来算安装成功率。
   *
   * **调用方必须 fire-and-forget**（`void ... .catch(...)`）：这是统计，不是业务流程的一部分，
   * 上报失败绝不能把一个装好的 Agent 变成一次失败的安装。头（`x-client` / `x-install-id`）
   * 由 {@link MarketAccount} 补——它才知道本机标识与登录态。
   */
  reportInstall(input: MarketInstallReport, headers: Record<string, string> = {}): Promise<void> {
    return this.request<void>(
      "/api/v1/market/installs",
      { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(input) },
      INSTALL_REPORT_TIMEOUT_MS,
    );
  }

  detail(slug: string): Promise<MarketDetail> {
    return this.json<MarketDetail>(`/api/v1/market/agents/${encodeURIComponent(slug)}`);
  }

  /**
   * 换下载令牌。付费商品的令牌只发给「买过的人」，所以这里必须**带上登录态**：
   * 以前不带（`grant` 是匿名接口），于是付费包在 `_grant` 里必然 402——付费形同虚设。
   * 头由调用方给（只有 `MarketAccount` 知道谁登录了）。
   */
  grant(slug: string, headers: Record<string, string> = {}): Promise<MarketGrant> {
    return this.json<MarketGrant>(`/api/v1/market/agents/${encodeURIComponent(slug)}/download`, {
      method: "POST",
      headers,
    });
  }

  /**
   * 换令牌 → 流式落盘 → 边写边算 sha256。
   *
   * 令牌一次性且 `_take` 在返回文件**之前**就把 `used_at` 标掉：中途断流不能重放同一个
   * `/pkg/<token>`（只会 410），必须**重新换令牌再下一遍**。这里做且只做一次重取。
   */
  async download(
    slug: string,
    dir: string,
    options: { onProgress?: (received: number, total: number) => void; maxBytes?: number; headers?: Record<string, string> } = {},
  ): Promise<{ file: string; sha256: string; size: number; grant: MarketGrant }> {
    const maxBytes = options.maxBytes ?? MARKET_PACK_MAX_BYTES;
    const headers = options.headers ?? {};
    let grant = await this.grant(slug, headers);
    for (let attempt = 0; ; attempt += 1) {
      const file = path.join(dir, `${slug.replace(/[^\w.-]/g, "-")}-${Date.now().toString(36)}${attempt ? `-${attempt}` : ""}.zip`);
      try {
        const result = await this.writePack(grant, file, maxBytes, options.onProgress);
        return { ...result, grant };
      } catch (error) {
        if (error instanceof MarketError && error.code === "token_invalid" && attempt === 0) {
          grant = await this.grant(slug, headers);
          continue;
        }
        throw error;
      }
    }
  }

  private async writePack(
    grant: MarketGrant,
    file: string,
    maxBytes: number,
    onProgress?: (received: number, total: number) => void,
  ): Promise<{ file: string; sha256: string; size: number }> {
    let response: Response;
    try {
      response = await fetch(this.url(grant.url), { headers: { "user-agent": this.userAgent } });
    } catch {
      throw new MarketError(504, "market_offline", "下载中断，连不上市场");
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let payload: unknown = null;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
      throw toMarketError(response.status, payload);
    }
    if (!response.body) throw new MarketError(502, "market_unavailable", "市场没有返回文件");
    const hash = createHash("sha256");
    const handle = createWriteStream(file);
    const total = grant.size > 0 ? grant.size : 0;
    let received = 0;
    try {
      for await (const chunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        received += buffer.length;
        // 权威判据是实收字节，不信任 content-length 与上游 size。
        if (received > maxBytes) throw new MarketError(413, "market_pack_too_large", "这个包超过 512MB，不能安装");
        hash.update(buffer);
        if (!handle.write(buffer)) await once(handle, "drain");
        onProgress?.(received, total);
      }
      handle.end();
      await once(handle, "finish");
    } catch (error) {
      handle.destroy();
      await import("node:fs/promises").then(({ rm }) => rm(file, { force: true })).catch(() => undefined);
      throw error instanceof MarketError ? error : new MarketError(502, "market_unavailable", error instanceof Error ? error.message : String(error));
    }
    if (total > 0 && received !== total) {
      await import("node:fs/promises").then(({ rm }) => rm(file, { force: true })).catch(() => undefined);
      throw new MarketError(502, "market_incomplete", "下载内容不完整，请重试");
    }
    return { file, sha256: hash.digest("hex"), size: received };
  }
}

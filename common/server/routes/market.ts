import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentRepository } from "../../engine/agent/repository.js";
import { exportAgent, importAgentPack, type ImportResult } from "../../engine/agent/transfer.js";
import { sharedPoolRoot } from "../../engine/agent/shared-pool.js";
import { compareVersion } from "../../engine/agent/upgrade-guide.js";
import { gitAvailable } from "../../engine/storage/git.js";
import type { MarketAccount, MarketAuthorAgent, MarketUpload } from "../../engine/market/auth.js";
import type { MarketClient, MarketDetail, MarketListItem } from "../../engine/market/client.js";
import { MARKET_PACK_MAX_BYTES, MarketError } from "../../engine/market/client.js";
import { marketEnabled, syncMarketBaseUrl } from "./market-config.js";
import { installKey, type MarketInstall, type MarketStore } from "../../engine/market/store.js";
import type { ModelConnectionStore } from "../../engine/model-connections/store.js";
import type { GlobalSettingsStore } from "../../engine/settings/global.js";
import { ApiError, readJson } from "../http.js";
import { ConflictError } from "../../engine/errors.js";
import type { Route } from "../router.js";

/**
 * 市场接入（`/api/market/*`）：代理上游只读接口 + 一站式安装。
 *
 * 这里只做编排，不碰存储细节（`engine/market/store.ts`）与 HTTP 细节（`engine/market/client.ts`）。
 * 三条硬约束，改之前先看 `docs/详细设计/28-Agent市场接入设计.md` §4.3：
 * 1. 校验基准是**下载令牌响应里的 sha256**，不是详情接口的（两者可能隔一次发版）。
 * 2. `importAgentPack` 必须收到本机 `knownConnectionIds`，否则包里的模型会被静默清空。
 * 3. 默认动作是 `rename`（保住本机会话与记忆）；`replace` 只能在用户显式确认后传进来。
 */

export interface MarketRouteDeps {
  market: MarketClient;
  marketStore: MarketStore;
  agents: AgentRepository;
  modelConnections: ModelConnectionStore;
  globalSettings?: GlobalSettingsStore;
  /** 本机磁盘余量的基准目录（安装前自检）。缺省跳过自检。 */
  runtimeRoot?: string;
  /** 市场账号：登录态与作者接口。没给就不注册 `/api/market/account*` 与作者路由。 */
  marketAccount?: MarketAccount;
}

/** 契约 §A.3：单包上限 300MB。平台侧先按导出体积挡一道，服务端 413 只是兜底。 */
const UPLOAD_MAX_BYTES = 300 * 1024 * 1024;

/** 安装进度：让界面重进页面也能看到「安装中 42%」，而不是回到「安装」。 */
interface Installing {
  received: number;
  total: number;
}

/**
 * 撞名时的处置。`merge` = 更新：新版本资产盖上来，本机的会话与记忆原地保留。
 *
 * 它以前只在服务端「自己装过这个 slug」时内部使用，用户点不到——而记录一旦丢了（写失败被吞、
 * 同名 Agent 被删过再恢复、换了市场基址），就只剩「改名（多一份）」和「替换（会话记忆一起消失）」
 * 两个选项，正好是 `transfer.ts` 的 merge 注释点名要避免的（2026-11-07 review P2）。
 */
const CONFLICTS = ["replace", "rename", "abort", "merge"] as const;
type Conflict = (typeof CONFLICTS)[number];

/**
 * 这些退出码不算「装失败」：撞名在等用户回答、句柄过期会自动重来、付费根本没开始装、
 * 市场关着/正忙则压根不是这次安装的结论。把它们记进失败率会把统计算错。
 */
const NOT_A_FAILURE = new Set(["market_conflict", "market_pending_gone", "market_busy", "market_disabled", "payment_required"]);

/** 一次安装在内存里的「装的是哪个」：上报体要 version/sha256，装挂了也要报得出来。 */
interface InstallAttempt {
  slug: string;
  version?: string;
  sha256?: string;
}

function marketError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  // `extra` 是上游 `error.fields`（如验证码还剩几次）：界面要拿它说人话，别丢在服务端日志里（01#9）。
  if (error instanceof MarketError) return new ApiError(error.status, error.message, error.code, error.extra ? { fields: error.extra } : undefined);
  return new ApiError(500, error instanceof Error ? error.message : String(error), "market_error");
}

/**
 * 详情的 `manifest` 不是 `.agent/manifest.yaml`，而是上游对**包**做的体检摘要：
 * `{entries, uncompressed, assetFiles, hasScripts, scriptFiles[], top[], flags[]}`。
 * 所以这里拿得到「带哪些脚本」，但**拿不到身份名**——同名冲突只能等包落地后由
 * `importAgentPack` 判定（见 `runInstall`）。
 *
 * 全字段都要透传：以前只捞 `scriptFiles`/`assetFiles`，其余全丢，于是界面上「会在你机器上跑
 * 哪些脚本」那条整行可以静默消失（02#8）。
 */
function packScan(detail: MarketDetail): {
  scriptFiles: string[];
  assetFiles: number | null;
  /** 上游体检的告警标记（`zipBomb`、`missingRepoBundle`…）：界面要原样展示，不要替人判断。 */
  flags: string[];
  /** 解压后字节数：装前自检要按它算磁盘，包体积会低估真实占用（03#5）。 */
  uncompressed: number | null;
  /** `null` = 上游判不了，界面必须说「无法判定」而不是显示「没有脚本」（02#8）。 */
  hasScripts: boolean | null;
  entries: number | null;
} {
  let parsed: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(detail.manifest);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch { /* manifest 坏：全部按未知处理，hasScripts 仍沿用上游的三态 */ }
  const scriptFiles = Array.isArray(parsed.scriptFiles)
    ? parsed.scriptFiles.filter((value): value is string => typeof value === "string").slice(0, 40)
    : [];
  const numberOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    scriptFiles,
    assetFiles: numberOf(parsed.assetFiles),
    flags: Array.isArray(parsed.flags) ? parsed.flags.filter((value): value is string => typeof value === "string") : [],
    uncompressed: numberOf(parsed.uncompressed),
    hasScripts: detail.hasScripts ?? null,
    entries: numberOf(parsed.entries),
  };
}

export function createMarketRoutes(deps: MarketRouteDeps): Route[] {
  const { market, marketStore, agents } = deps;
  /**
   * 进行中的安装（按 slug）。同 slug 同处置的第二个请求**共享同一个 promise**
   * （双击两次不该装两逼），处置不同则 409（03#7）。
   */
  const inflight = new Map<string, { conflict: Conflict | "merge" | undefined; pendingId: string | undefined; promise: Promise<InstallResult> }>();
  const progress = new Map<string, Installing>();
  /** 同时只装这么多个：两个包一起解压就能把磁盘和 io 吃满，进度也会互相串。 */
  const MAX_CONCURRENT_INSTALLS = 2;
  /** 已预约的磁盘字节：并发安装各自按解压后体积累加，别让两个都以为「够」。 */
  let reservedBytes = 0;
  /**
   * 撞名时留下的包（句柄 → 已下载的文件）。
   *
   * 上游详情里没有身份名，冲突只能在包落地后才判得出来；若此时把包删了让用户重下，
   * 一个几百 MB 的包就要下两遍。所以冲突时把包留在 `<runtime>/market/tmp` 并回一个句柄，
   * 用户选「改名 / 替换」回来时直接复用。30 分钟没人用就清掉，目录另有 24h 的兜底清理。
   */
  const pending = new Map<string, PendingPack>();
  const PENDING_TTL_MS = 30 * 60 * 1000;

  function dropPending(id: string): void {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    void rm(entry.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** 惰性清过期：平台随时会停，进程内 Map 不值得为它挂定时器。 */
  function sweepPending(): void {
    const now = Date.now();
    for (const [id, entry] of pending) if (entry.expiresAt <= now) dropPending(id);
  }

  const enabled = (): boolean => marketEnabled(deps.globalSettings);

  /**
   * 设置页里的市场地址 → 客户端（07#1）：改完**下一个请求**就生效。
   * 实现与支付层共用一份（`market-config.ts`），否则「关掉市场」两处会给出不同判据。
   */
  const syncBaseUrl = (): string => syncMarketBaseUrl(market, deps.globalSettings);

  async function readConfig() {
    syncBaseUrl();
    const cache = await marketStore.readCache();
    return {
      enabled: enabled(),
      baseUrl: market.baseUrl,
      /** 有值就是地址写错了（界面直接展示，不要报成「连不上市场」）。 */
      baseUrlError: market.baseUrlError ?? null,
      lastFetchedAt: cache && cache.baseUrl === market.baseUrl ? cache.fetchedAt : null,
    };
  }

  /** 把一个市场条目与「本机现在真的有什么」对齐：`installs.json` 只是记录，不是真相。 */
  async function decorate<T extends MarketListItem>(items: T[]) {
    const [installs, local] = await Promise.all([marketStore.readInstalls(), agents.list()]);
    const names = new Set(local.map((agent) => agent.name));
    const stale: string[] = [];
    const out = items.map((item) => {
      const key = installKey(market.baseUrl, item.slug);
      const install = installs[key];
      const entry = progress.get(item.slug) ?? null;
      if (!install) return { ...item, installed: null, updateAvailable: false, installing: entry };
      if (!names.has(install.installedName)) {
        stale.push(key);
        return { ...item, installed: null, updateAvailable: false, installing: entry };
      }
      return {
        ...item,
        installed: { version: install.version, installedName: install.installedName, installedAt: install.installedAt },
        updateAvailable: compareVersion(item.version, install.version) > 0,
        installing: entry,
      };
    });
    // 本机已经删掉/改名了的 Agent：顺手清掉记录，否则这张卡永远显示「已安装」。
    if (stale.length) {
      const next = await marketStore.readInstalls();
      for (const key of stale) delete next[key];
      await marketStore.writeInstalls(next).catch(() => undefined);
    }
    return out;
  }

  /**
   * 同一 slug 只留一张卡。
   *
   * 上游发一次新版本会让同一个 agent 在列表里出现两条（同 slug、不同 version），界面就是两张
   * 一模一样的卡，React 的 `key={slug}` 也重复（04#2）。保留第一条（上游顺序即相关性）。
   */
  function dedupeBySlug<T extends { slug: string }>(items: T[]): T[] {
    const seen = new Set<string>();
    return items.filter((item) => (seen.has(item.slug) ? false : (seen.add(item.slug), true)));
  }

  /** 仅看文件/目录在不在（`stat` 包一层，丢错）。 */
  async function exists(target: string): Promise<boolean> {
    return stat(target).then(() => true, () => false);
  }

  async function ensureSpace(size: number): Promise<void> {
    if (!deps.runtimeRoot || size <= 0) return;
    const info = await statfs(deps.runtimeRoot).catch(() => null);
    if (!info) return;
    const free = Number(info.bavail) * Number(info.bsize);
    // 传进来的是**解压后**估算（包是压缩的，占盘的是解开以后）+ 其他安装已预约的量。
    const need = size + reservedBytes;
    if (free > 0 && free < need * 1.2) {
      throw new ApiError(409, "本机磁盘空间不足，无法安装这个 Agent", "market_no_space");
    }
  }

  /**
   * 付费商品是否买过——**安装付费门的唯一入口**。
   *
   * 社区版不含支付层：一律按没买算，付费商品安装时由这里返回 402 `payment_required`，
   * 市场其余流程（浏览、免费安装、更新）不受影响。
   */
  async function ownsPaidAgent(_slug: string): Promise<boolean> {
    return false;
  }

  async function runInstall(
    slug: string,
    requested: Conflict | undefined,
    pendingId: string | undefined,
    attempt: InstallAttempt,
    confirmScripts: boolean,
  ): Promise<InstallResult> {
    sweepPending();
    syncBaseUrl();
    const cached = pendingId ? pending.get(pendingId) : undefined;
    // 句柄过期（或拿错了 slug）：让前端重来一次——它会重新下载，但只在「包已过期」时发生。
    if (pendingId && (!cached || cached.detail.slug !== slug)) {
      throw new ApiError(400, "这次安装留下的包已经过期，请重新点一次安装", "market_pending_gone");
    }

    const detail = cached?.detail ?? await market.detail(slug).catch((error) => { throw marketError(error); });
    // 上报要的 version/sha256：装挂了也得知道「挂的是哪个版本」，所以边拿到边记，别等收尾。
    attempt.version = detail.version;
    if (detail.priceCents > 0) {
      // 付费商品：**买过才放行**。以前这里是「一律 402」——市场页早就支持扫码购买了，
      // 界面上付完款按钮也变成「安装」，但服务端仍无条件拦，用户付了钱点安装得到
      // 「暂不支持购买」（2026-11-16 用户实测撞到）。
      // 判据只认上游的 entitlements（那是入账后落的授权），不认本地任何缓存标记。
      const owned = await ownsPaidAgent(slug);
      if (!owned) {
        if (pendingId) dropPending(pendingId);
        throw new ApiError(
          402,
          "这个 Agent 是付费的，请先在市场页购买（扫码付完款再点安装）",
          "payment_required",
        );
      }
    }

    // 「会在你机器上跑哪些脚本」必须用户点头才能装。上游判不了（`null`）也算没点头：
    // 以前这个结论被压成 `false`，于是带脚本的包静默装进了别人机器上（02#8）。
    const scan = packScan(detail);
    if (scan.hasScripts !== false && !confirmScripts) {
      if (pendingId) dropPending(pendingId);
      throw new ApiError(
        409,
        scan.hasScripts === null
          ? "这个包里有可执行脚本，但市场没能判定具体是哪些。确认要在你的机器上运行吗？"
          : `这个包会在你机器上运行 ${scan.scriptFiles.length} 个脚本：${scan.scriptFiles.slice(0, 5).join("、") || "清单见详情"}。确认要装吗？`,
        "market_scripts",
        { scripts: scan.scriptFiles, unknown: scan.hasScripts === null },
      );
    }

    // 记账必须与真相对齐：`installs.json` 说「装过」、本机却找不到那个 Agent（被删或改名），
    // 就当没装过——否则下次安装会去 merge 一个不存在的工作区，报「它不在这台机器上」（03#2）。
    const installs = await marketStore.readInstalls();
    let previousInstall: MarketInstall | undefined = installs[installKey(market.baseUrl, slug)];
    if (previousInstall) {
      const names = new Set((await agents.list()).map((agent) => agent.name));
      if (!names.has(previousInstall.installedName)) {
        await marketStore.forgetInstall(market.baseUrl, slug).catch(() => undefined);
        previousInstall = undefined;
      }
    }

    // 点名动作只是「撞了别人的名字」时的处置（`replace`/`rename`）。
    // 自己装过这个 slug 就是**更新**：走合并（新版本资产盖上来，本机的会话与记忆原地保留）。
    const updating = requested === undefined ? previousInstall?.installedName : undefined;
    const onConflict: Conflict | "merge" = requested ?? (updating ? "merge" : "abort");

    let dir: string | null = null;
    let reserved = 0;
    let file = "";
    let sha256 = "";
    try {
      if (cached) {
        // 复用上一轮已经下好、校验过的包：一次撞名不该让用户把同一个包下两遍。
        // 从句柄表里摘掉，目录所有权交给本次请求（再撞名会在 catch 里重新登记）。
        pending.delete(pendingId!);
        dir = cached.dir;
        file = cached.file;
        sha256 = cached.sha256;
        attempt.sha256 = sha256;
        progress.set(slug, { received: cached.size, total: cached.size });
      } else {
        // 没 git 就不必先下 300MB 再告诉他装不了（03#8）。
        if (!(await gitAvailable())) {
          throw new ApiError(409, "这台机器上没有 git，装不了市场里的 Agent：装好 git 再试（导入与合并都靠它）", "market_git_missing");
        }
        // 磁盘按解压后体积估（包是压缩的）；预约一会儿才释放，两个包并发不会都以为够。
        reserved = scan.uncompressed ?? Math.ceil(detail.size * 2.5);
        await ensureSpace(reserved);
        reservedBytes += reserved;
        await marketStore.sweepTmp().catch(() => 0);
        const tmpRoot = await marketStore.ensureTmp();
        dir = await mkdtemp(path.join(tmpRoot, `install-${Date.now().toString(36)}-`));
        progress.set(slug, { received: 0, total: detail.size });
        // 付费商品的令牌只发给买过的人：把登录态带上，否则付费包在这步必然 402。
        // 没登录也要传（匿名能下免费包），所以是「有会话就带头」而不是「强制登录」。
        const authHeaders = typeof deps.marketAccount?.authHeaders === "function"
          ? await deps.marketAccount.authHeaders().catch(() => ({}))
          : {};
        const pack = await market.download(slug, dir, {
          maxBytes: MARKET_PACK_MAX_BYTES,
          headers: authHeaders,
          onProgress: (received, total) => progress.set(slug, { received, total: total || detail.size }),
        }).catch((error) => { throw marketError(error); });
        // 先记下**实收字节**的 sha：校验不过时上报要能说清「收到的是哪个包」，
        // 否则失败记录里 sha 永远是空的，出问题只能靠用户口述。
        attempt.sha256 = pack.sha256;

        // 校验基准 = 令牌响应（与 version_id 同一行）；同 slug 重装时再查一次「包是否被悄悄换了」。
        if (pack.grant.sha256 && pack.sha256 !== pack.grant.sha256) {
          throw new ApiError(
            500,
            `下载内容校验失败，已丢弃（期望 ${pack.grant.sha256.slice(0, 12)}…，实际 ${pack.sha256.slice(0, 12)}…）`,
            "market_checksum",
          );
        }
        if (previousInstall && previousInstall.version === detail.version && previousInstall.sha256 !== pack.sha256) {
          throw new ApiError(409, "同一个版本的内容和上次下载的不一致，已停止安装，请联系发布者", "market_tampered");
        }
        file = pack.file;
        sha256 = pack.sha256;
        attempt.sha256 = sha256;
      }

      const knownConnectionIds = new Set((await deps.modelConnections.list()).map((connection) => connection.id));
      let result: ImportResult;
      try {
        result = await importAgentPack(agents.agentsRoot, file, {
          onConflict,
          knownConnectionIds,
          restoreState: false,
          marketSafe: true,
          // 解包落到平台自己的盘（`runtime/market/tmp`），不交给系统临时目录。
          unpackRoot: await marketStore.ensureTmp(),
          ...(updating ? { name: updating } : {}),
          ...(previousInstall?.files?.length ? { previousFiles: previousInstall.files } : {}),
          backupDir: path.join(marketStore.dir, "backups"),
        });
      } catch (error) {
        // 同名冲突只能在包落地后才知道（上游详情里没有身份名）：转成「让用户选」而不是硬错。
        // **包留着**，用户选完直接用同一个句柄回来，不必重下。
        if (error instanceof ConflictError || (error as { name?: string } | null)?.name === "ConflictError") {
          const id = pendingId ?? randomUUID();
          pending.set(id, { dir: dir as string, file, sha256, size: detail.size, detail, expiresAt: Date.now() + PENDING_TTL_MS });
          dir = null; // 目录所有权交给 `pending`：finally 里不再删它。
          // `existing` 必须是**名字**而不是整句中文错误：界面要拿它填「要更新哪个」的对话框（08#1）。
          const existing = (error as { context?: { existing?: unknown } }).context?.existing;
          throw new ApiError(409, error instanceof Error ? error.message : String(error), "market_conflict", {
            conflict: { existing: typeof existing === "string" ? existing : "", title: detail.title },
            pending: id,
          });
        }
        throw new ApiError(409, error instanceof Error ? error.message : String(error), "market_import_failed");
      }

      // 走完了：句柄作废（目录由 finally 删）。
      if (pendingId) pending.delete(pendingId);
      const install: MarketInstall = {
        version: detail.version,
        sha256,
        installedName: result.name,
        installedAt: new Date().toISOString(),
        ...(result.files?.length ? { files: result.files } : {}),
      };
      // 记录决定下一次是「合并更新」还是「撞名让你选」：写失败不能静默，否则用户下次只能替换。
      await marketStore.recordInstall(market.baseUrl, slug, install).catch((error) => {
        console.warn(`[warn] 市场安装记录写不进去（下次升级会退化成撞名询问）：${error instanceof Error ? error.message : String(error)}`);
      });
      await pruneBackups().catch(() => undefined);
      return {
        slug,
        version: detail.version,
        sha256,
        name: result.name,
        displayName: result.displayName,
        revision: result.revision,
        renamed: result.renamed,
        ...(result.replaced ? { replaced: result.replaced } : {}),
        ...(result.removed?.length ? { removed: result.removed } : {}),
        ...(result.upgradeNote ? { upgradeNote: result.upgradeNote } : {}),
        warnings: result.warnings,
      };
    } finally {
      progress.delete(slug);
      if (reserved) reservedBytes -= reserved;
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** 覆盖前备份只留最近 5 份：它是「找回被覆盖的本地改动」的应急手段，不是归档。 */
  async function pruneBackups(keep = 5): Promise<void> {
    const dir = path.join(marketStore.dir, "backups");
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
    for (const name of dirs.slice(keep)) await rm(path.join(dir, name), { recursive: true, force: true }).catch(() => undefined);
  }

  // ── 账号（登录 / 退出） ──────────────────────────────────────────────────
  //
  // 这些路由**不看市场开关**：开关管的是「浏览与安装入口」，而作者要上架、要退出登录，
  // 不该因为自己关掉了市场页就做不了。token 只在服务端，界面永远看不到它。
  function requireAccount(): MarketAccount {
    if (!deps.marketAccount) throw new ApiError(503, "市场账号不可用", "market_unavailable");
    return deps.marketAccount;
  }

  async function requireSignedIn(): Promise<MarketAccount> {
    const account = requireAccount();
    if (!(await account.session())) throw new ApiError(401, "需要先登录市场", "unauthenticated");
    return account;
  }

  /**
   * 作者路由也要看开关。
   *
   * “关闭市场”对用户的承诺是平台不再访问它，而作者功能每一条都在访问上游；以前只有浏览/安装
   * 那几条看了开关，作者路由静默穿透（07#5）。登录/登出**不**受它限制：那是用户主动发起的
   * 账号操作，不是平台自己出去网。
   */
  function requireMarketOpen(): void {
    syncBaseUrl();
    if (!enabled()) throw new ApiError(403, "市场已在设置里关闭，打开后才能上架或查看销量", "market_disabled");
  }

  /**
   * 版本号必须能比大小：`compareVersion` 只认纯数字点分（`1`、`1.2`、`1.2.3`），任何别的写法
   * （`v1.1`、`1.0.0-beta`、`2026-11`）都会被判成「和谁比都相等」——于是所有老用户永远看不到
   * 「有新版本」。与其让人装完一次就再也没法升级，不如在发布时就说清楚（2026-11-07 review P2）。
   */
  function version(value: unknown): string {
    const raw = text(value, "版本号", 32);
    // 与 hub 同一口径（`^\d+\.\d+\.\d+$`）：以前本地只要求「数字与点」，两段的 `1.0` 能过
    // 本地校验，上传完才被服务端 400 拒（05#2）。宁可现在就说清楚。
    if (!/^\d+\.\d+\.\d+$/.test(raw)) {
      throw new ApiError(400, "版本号必须是三段式数字（如 1.0.0）：`v1.0`、`1.0.0-beta`、`1.0` 都会被市场拒收，也会让「有没有新版本」永远判成相等", "market_bad_request");
    }
    return raw;
  }

  function text(value: unknown, field: string, max: number): string {
    if (typeof value !== "string") throw new ApiError(400, `${field} 必填`, "market_bad_request");
    const trimmed = value.trim();
    if (!trimmed) throw new ApiError(400, `${field} 必填`, "market_bad_request");
    if (trimmed.length > max) throw new ApiError(400, `${field} 太长（上限 ${max} 字）`, "market_bad_request");
    return trimmed;
  }

  /**
   * 导出本机 Agent → 上传 → 拿到 `uploadId`。
   *
   * `includeState: false`：市场包只装资产，不带会话、附件与记忆——那些是本机隐私，不是商品。
   * 临时目录在 `runtime/market/tmp/` 下，`finally` 里删干净（与下载残留共用同一个清扫策略）。
   */
  /**
   * 上架前把刚打好的包**真装一遍**（设计 29 §3.2 R5）：能上架 == 装得上。
   *
   * 临时数据根里必须先备一份最小共享池：市场包只带领域资产，`self-improve` 这类平台能力只能由池提供，
   * 而池按「工作区上两级 + shared-pool」推导（`sharedPoolRoot`）。临时根里没有池，导入门禁会把每个
   * 正常的包都判成「装不上」——这个自检就变成了「谁都上不了架」。
   */
  async function verifyInstallable(file: string): Promise<void> {
    const root = await mkdtemp(path.join(marketStore.tmpDir, "selfcheck-"));
    try {
      const agentsRoot = path.join(root, "agents");
      const pool = path.join(root, "shared-pool");
      const source = sharedPoolRoot(path.join(agents.agentsRoot, "selfcheck"));
      await mkdir(path.join(pool, "skills", "self-improve"), { recursive: true });
      await writeFile(path.join(pool, "shared-pool.yaml"), "name: shared-pool\nversion: 0\n", "utf8");
      // 本机有池就用真池（自检才有意义）；没有就放一份最小占位，别让「这机器没装池」变成「谁都不能上架」。
      const realPool = path.join(source, "skills", "self-improve");
      if (await exists(path.join(realPool, "SKILL.md"))) {
        await cp(realPool, path.join(pool, "skills", "self-improve"), { recursive: true, force: true });
      } else {
        await writeFile(path.join(pool, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");
      }
      const knownConnectionIds = new Set((await deps.modelConnections.list()).map((connection) => connection.id));
      const result = await importAgentPack(agentsRoot, file, { restoreState: false, marketSafe: true, knownConnectionIds });
      // 装完还得确认「跑得起来」：自进化来自池、包里没留下平台资源的副本。
      const installed = path.join(agentsRoot, result.name);
      if (await exists(path.join(installed, "skills", "self-improve", "SKILL.md"))) {
        throw new Error("包里的 skills/self-improve 没有被剥掉：它应该由买家的共享池提供，而不是随包走");
      }
      if (!(await exists(path.join(installed, "agent.md")))) throw new Error("装完后工作区里没有 agent.md");
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * 安装上报（`POST /api/v1/market/installs`，匿名可）。**fire-and-forget**：
   *
   * - 只写日志、绝不 throw：上报是统计，失败不许把一个装好的 Agent 变成一次失败的安装，
   *   也不许让界面看到任何差别；
   * - 撞名（等用户回答）、句柄过期（会重来一次）、付费（根本没开始装）不算「装失败」：
   *   把它们记成 failed 会把成功率算错；
   * - 没配 `marketAccount` 就不报（拿不到本机标识，报了也归不到一台机器上）。
   */
  function reportInstall(attempt: InstallAttempt, result: "ok" | "failed", error?: unknown): void {
    const account = deps.marketAccount;
    if (!account) return;
    const code = error instanceof ApiError
      ? error.code
      : error instanceof MarketError
        ? error.code
        : undefined;
    if (result === "failed" && code && NOT_A_FAILURE.has(code)) return;
    void account.reportInstall({
      slug: attempt.slug,
      version: attempt.version ?? "",
      sha256: attempt.sha256 ?? "",
      result,
      ...(result === "failed" && code ? { errorCode: code } : {}),
    }).catch((failure: unknown) => {
      // 只写日志：这条路径不能影响安装结果，也不该弹在界面上。
      console.warn(`[warn] 安装上报失败（不影响安装结果）：${failure instanceof Error ? failure.message : String(failure)}`);
    });
  }

  async function exportAndUpload(agentName: string): Promise<{ upload: MarketUpload; warnings: string[] }> {
    const account = await requireSignedIn();
    const target = (await agents.list()).find((agent) => agent.name === agentName || agent.displayName === agentName);
    if (!target) throw new ApiError(404, `本机没有叫「${agentName}」的智能体`, "agent_not_found");
    await mkdir(marketStore.tmpDir, { recursive: true });
    const dir = await mkdtemp(path.join(marketStore.tmpDir, "export-"));
    const file = path.join(dir, "pack.zip");
    try {
      const exported = await exportAgent(path.join(agents.agentsRoot, target.name), file, { includeState: false, marketSafe: true });
      if (exported.bytes > UPLOAD_MAX_BYTES) {
        throw new ApiError(413, `包有 ${(exported.bytes / 1024 / 1024).toFixed(0)}MB，超过市场 300MB 上限`, "market_pack_too_large");
      }
      try {
        await verifyInstallable(exported.file);
      } catch (error) {
        throw new ApiError(409, `这个包装不上，已拦下上架：${error instanceof Error ? error.message : String(error)}`, "market_pack_not_installable");
      }
      const upload = await account.upload(exported.file).catch((error) => { throw marketError(error); });
      return { upload, warnings: exported.warnings };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** 作者填的元数据（`uploadId` 由上传步骤补）。全免费期间价格固定 0。 */
  function metadata(body: Record<string, unknown>): Record<string, unknown> {
    if (body.rightsConfirmed !== true) {
      throw new ApiError(400, "需要先确认「作品权利与内容合规」才能提交", "rights_not_confirmed");
    }
    // 许可别再「认不得就当成 personal-use」：那是静默改写用户的授权意图（05#3）。
    // 不传 = 默认「个人使用」（与上架页默认项一致）；传了不认识的值才拒——那是静默改写意图（05#3）。
    const license = body.license ?? "personal-use";
    if (license !== "personal-use" && license !== "commercial-use" && license !== "custom") {
      throw new ApiError(400, "许可只能是 personal-use / commercial-use / custom", "license_invalid");
    }
    const licenseText = typeof body.licenseText === "string" ? body.licenseText.trim() : "";
    // 自定义许可没有正文 = 买家不知道买了什么；而 hub 会 400。先在本地拦，不要先上传 300MB 再被拒（05#2）。
    if (license === "custom" && !licenseText) {
      throw new ApiError(400, "选了「自定义许可」就要把许可正文填上（买家要能看到）", "license_text_required");
    }
    return {
      ...(typeof body.slug === "string" && body.slug.trim() ? { slug: body.slug.trim() } : {}),
      title: text(body.title, "标题", 80),
      summary: text(body.summary, "一句话简介", 200),
      descriptionMd: text(body.descriptionMd, "详情", 20000),
      tags: Array.isArray(body.tags)
        ? body.tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0).slice(0, 8).map((tag) => tag.trim())
        : [],
      priceCents: 0,
      license,
      ...(licenseText ? { licenseText } : {}),
      version: version(body.version),
      changelog: typeof body.changelog === "string" ? body.changelog.trim().slice(0, 4000) : "",
    };
  }

  return [
    {
      method: "GET", path: "/api/market/account",
      handler: async () => {
        const account = deps.marketAccount;
        if (!account) return { available: false, signedIn: false };
        const session = await account.session();
        if (!session) return { available: true, signedIn: false };
        // 本地那个文件说「还登录着」不算数：token 可能已被上游吐销（换密码、别处退出），
        // 以前一直拿内存缓存当真相，界面永远显示已登录（01#2）。这里顺路问一次上游。
        // 市场关着时不问（关闭＝不再访问它），只说本地状态，并标 `unverified`。
        if (!enabled()) {
          return { available: true, signedIn: true, user: session.user, expiresAt: session.expiresAt, unverified: true };
        }
        try {
          const me = await account.me();
          return { available: true, signedIn: true, user: me.user ?? session.user, expiresAt: me.session?.expiresAt ?? session.expiresAt };
        } catch (error) {
          // 401 = 上游说这个 token 已无效：本地已清掉，界面回到未登录。
          if (error instanceof MarketError && error.status === 401) return { available: true, signedIn: false, expired: true };
          // 断网/上游挂了不是「登出」：保留本地登录态，但告诉界面「没能核对」。
          return { available: true, signedIn: true, user: session.user, expiresAt: session.expiresAt, unverified: true };
        }
      },
    },
    {
      method: "POST", path: "/api/market/account/request-code",
      handler: async ({ request }) => {
        const account = requireAccount();
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const email = text(body.email, "邮箱", 254);
        // 只做形状判断：真正的合法性由上游判定（这里拒掉明显不是邮箱的串，省一次往返）。
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, "邮箱格式不对", "market_bad_request");
        return account.requestCode(email).catch((error) => { throw marketError(error); });
      },
    },
    {
      method: "POST", path: "/api/market/account/verify-code",
      handler: async ({ request }) => {
        const account = requireAccount();
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const email = text(body.email, "邮箱", 254);
        const code = text(body.code, "验证码", 12);
        const session = await account.verifyCode(email, code).catch((error) => { throw marketError(error); });
        return { signedIn: true, user: session.user, expiresAt: session.expiresAt };
      },
    },
    {
      method: "POST", path: "/api/market/account/logout",
      handler: async () => {
        await requireAccount().logout();
        return { signedIn: false };
      },
    },

    // ── 作者：上架与我的商品 ────────────────────────────────────────────────
    {
      method: "GET", path: "/api/market/author/agents",
      handler: async () => {
        requireMarketOpen();
        const account = await requireSignedIn();
        return account.myAgents().catch((error) => { throw marketError(error); });
      },
    },
    {
      method: "GET", path: "/api/market/author/agents/:slug",
      handler: async ({ params }) => {
        requireMarketOpen();
        const account = await requireSignedIn();
        return account.myAgent(params.slug!).catch((error) => { throw marketError(error); });
      },
    },
    {
      method: "POST", path: "/api/market/author/agents",
      // 一站式：选一个本机 Agent + 填元数据 → 平台导出、上传、建档都做完，界面只等一个结果。
      handler: async ({ request }) => {
        requireMarketOpen();
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const info = metadata(body);
        const { upload, warnings } = await exportAndUpload(text(body.agent, "智能体", 120));
        const created = await requireAccount().createAgent({ ...info, uploadId: upload.uploadId, submit: body.submit !== false } as never)
          .catch((error) => { throw marketError(error); });
        return {
          agent: created.agent as MarketAuthorAgent,
          upload: { sha256: upload.sha256, size: upload.size, hasScripts: upload.hasScripts },
          warnings,
        };
      },
    },
    {
      method: "POST", path: "/api/market/author/agents/:slug/versions",
      handler: async ({ params, request }) => {
        requireMarketOpen();
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const nextVersion = version(body.version);
        const { upload, warnings } = await exportAndUpload(text(body.agent, "智能体", 120));
        const result = await requireAccount().newVersion(params.slug!, {
          uploadId: upload.uploadId,
          version: nextVersion,
          changelog: typeof body.changelog === "string" ? body.changelog.trim().slice(0, 4000) : "",
          submit: body.submit !== false,
        }).catch((error) => { throw marketError(error); });
        return { ...result, upload: { sha256: upload.sha256, size: upload.size }, warnings };
      },
    },
    {
      method: "POST", path: "/api/market/author/agents/:slug/submit",
      handler: async ({ params }) => {
        requireMarketOpen();
        const account = await requireSignedIn();
        return account.submitDraft(params.slug!).catch((error) => { throw marketError(error); });
      },
    },
    {
      method: "POST", path: "/api/market/author/agents/:slug/unpublish",
      handler: async ({ params }) => {
        requireMarketOpen();
        const account = await requireSignedIn();
        return account.unpublish(params.slug!).catch((error) => { throw marketError(error); });
      },
    },
    {
      method: "GET", path: "/api/market/config",
      // disabled 时**仍然可读**：否则设置页再也读不到状态，开关就成了单向门。
      handler: () => readConfig(),
    },
    {
      method: "PUT", path: "/api/market/config",
      handler: async ({ request }) => {
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        if (typeof body.enabled !== "boolean" && typeof body.baseUrl !== "string") {
          throw new ApiError(400, "只接受 `enabled`（true/false）与 `baseUrl`（市场地址）");
        }
        if (!deps.globalSettings) throw new ApiError(503, "settings store is not configured");
        const current = deps.globalSettings.read();
        let nextMarket = { ...(current.market ?? {}) };
        if (typeof body.enabled === "boolean") nextMarket = { ...nextMarket, enabled: body.enabled };
        if (typeof body.baseUrl === "string") {
          const normalized = market.setBaseUrl(body.baseUrl);
          // 地址写错就当场报错，不要先存下来变成「连不上市场」（07#2）。
          if (normalized.error) throw new ApiError(400, normalized.error, "market_bad_base_url");
          nextMarket = { ...nextMarket, baseUrl: normalized.baseUrl };
          // 换了市场就把别的市场的安装记账清掉：它们对应的 slug 在新市场里是别的东西（07#6）。
          await marketStore.purgeForeignInstalls(normalized.baseUrl).catch(() => 0);
        }
        await deps.globalSettings.save({ ...current, market: nextMarket });
        return readConfig();
      },
    },
    {
      method: "GET", path: "/api/market/agents",
      handler: async ({ url }) => {
        if (!enabled()) throw new ApiError(403, "市场已在设置里关闭", "market_disabled");
        syncBaseUrl();
        const q = url.searchParams.get("q")?.trim() || undefined;
        // 上限在服务端也校一次：界面 `maxLength` 只是防手滑，直接打 API 的人也得有明确回复（02#11）。
        if (q && q.length > 80) throw new ApiError(400, "搜索词最多 80 字", "market_bad_request");
        const sortParam = url.searchParams.get("sort");
        // 非法排序当场报错：静默改成 `new` 会让「点了最热却没变」变成查不出来的 bug（02#3）。
        if (sortParam && sortParam !== "new" && sortParam !== "hot") {
          throw new ApiError(400, "排序只能是 new（最新）或 hot（最热）", "market_bad_request");
        }
        const sort: "new" | "hot" = sortParam === "hot" ? "hot" : "new";
        const cursor = url.searchParams.get("cursor") ?? undefined;
        // 分类与标签是**筛选条件**，和搜索、排序、翻页可叠加（上游各自 AND 在一起）：原样透传。
        const category = url.searchParams.get("category")?.trim() || undefined;
        const tag = url.searchParams.get("tag")?.trim() || undefined;
        // 只把「无搜索、无翻页、无筛选」的第一页当离线快照：拿缓存冒充搜索结果或分类，
        // 会给出「没有你要的」的假结论。
        const isSnapshotQuery = !q && !cursor && !category && !tag;
        /** 快照只在**同一个排序**下才可用：拿「最新」冒充「最热」等于编数据（02#3）。 */
        const usableSnapshot = async () => {
          if (!isSnapshotQuery) return null;
          const snapshot = await marketStore.readCache().catch(() => null);
          if (!snapshot || snapshot.baseUrl !== market.baseUrl || (snapshot.sort ?? "new") !== sort || !snapshot.items.length) return null;
          return snapshot;
        };
        let page: Awaited<ReturnType<typeof market.list>>;
        try {
          page = await market.list({ q, sort, cursor, ...(category ? { category } : {}), ...(tag ? { tag } : {}) });
        } catch (error) {
          // 断网/上游 5xx 时回落上次的快照，并把它标成 `stale`（界面据此说明「可能不是最新」）。
          const snapshot = await usableSnapshot();
          if (!snapshot) throw marketError(error);
          return { items: await decorate(dedupeBySlug(snapshot.items)), nextCursor: undefined, stale: true, fetchedAt: snapshot.fetchedAt };
        }
        if (isSnapshotQuery) {
          await marketStore.writeCache(market.baseUrl, page.items, sort).catch(() => undefined);
        }
        return { items: await decorate(dedupeBySlug(page.items)), nextCursor: page.nextCursor, stale: false };
      },
    },
    {
      method: "GET", path: "/api/market/categories",
      handler: async () => {
        if (!enabled()) throw new ApiError(403, "市场已在设置里关闭", "market_disabled");
        return market.categories().catch((error) => { throw marketError(error); });
      },
    },
    {
      method: "GET", path: "/api/market/agents/:slug",
      handler: async ({ params }) => {
        if (!enabled()) throw new ApiError(403, "市场已在设置里关闭", "market_disabled");
        const detail = await market.detail(params.slug!).catch((error) => { throw marketError(error); });
        const [item] = await decorate([detail]);
        // 把包体检摘要里的脚本清单单独拎出来：界面上「这个包会在你机器上跑哪些脚本」应当具体到文件名。
        return { ...item, ...packScan(detail) };
      },
    },
    {
      method: "GET", path: "/api/market/installed",
      // 「已装 / 可更新」的入口：以前只能一页页翻列表、自己记住哪些装了（04#1）。
      handler: async () => {
        if (!enabled()) throw new ApiError(403, "市场已在设置里关闭", "market_disabled");
        syncBaseUrl();
        const prefix = `${market.baseUrl}|`;
        const installs = await marketStore.readInstalls();
        const names = new Set((await agents.list()).map((agent) => agent.name));
        const rows: Array<{ key: string; slug: string; install: MarketInstall }> = [];
        const stale: string[] = [];
        for (const [key, install] of Object.entries(installs)) {
          if (!key.startsWith(prefix)) continue;
          if (!names.has(install.installedName)) { stale.push(key); continue; }
          rows.push({ key, slug: key.slice(prefix.length), install });
        }
        // 本机已删掉的 Agent：顺手清掉记账，否则它会永远挂在这里。
        for (const key of stale) {
          const [base, slug] = [key.slice(0, key.lastIndexOf("|")), key.slice(key.lastIndexOf("|") + 1)];
          await marketStore.forgetInstall(base, slug).catch(() => undefined);
        }
        // 问详情：**并行**。上游没有批量详情接口（`POST /api/v1/market/agents` 回 405），
        // 只能一个 slug 一条；串行时耗时按已装数量线性叠加（3 个 ≈ 3×RTT），并行就只剩一个 RTT。
        //
        // 先看列表快照：上游列表的每一项本来就带 `version`（`_row_to_item`，`hub/hub/app.py:215`），
        // 第一页（20 条）里的已装商品因此不用再问一次详情。剩下的才真的去问；两边都拿不到才标 `unreachable`。
        const snapshot = await marketStore.readCache().catch(() => null);
        const cachedVersions = new Map<string, string>();
        if (snapshot && snapshot.baseUrl === market.baseUrl) {
          for (const entry of snapshot.items) if (entry.version) cachedVersions.set(entry.slug, entry.version);
        }
        const latest = await Promise.all(rows.map(async (row) => {
          const version = cachedVersions.get(row.slug);
          if (version) return { title: null as string | null, version };
          try {
            const detail = await market.detail(row.slug);
            return { title: detail.title, version: detail.version };
          } catch { return null; }
        }));
        const items = rows.map((row, index) => {
          const detail = latest[index];
          return {
            slug: row.slug,
            title: detail?.title ?? row.install.installedName,
            installedName: row.install.installedName,
            installedVersion: row.install.version,
            installedAt: row.install.installedAt,
            latestVersion: detail?.version ?? null,
            updateAvailable: detail ? compareVersion(detail.version, row.install.version) > 0 : false,
            unreachable: detail === null,
          };
        });
        return { items, total: items.length, updatable: items.filter((item) => item.updateAvailable).length };
      },
    },
    {
      method: "DELETE", path: "/api/market/pending/:id",
      // 用户不再继续那次安装（关掉撞名对话框）：包和目录一起删，不要养到 24h 后才被扫（03#1）。
      handler: ({ params }) => {
        dropPending(params.id!);
        return { cancelled: true };
      },
    },
    {
      method: "POST", path: "/api/market/agents/:slug/install",
      handler: async ({ request, params }) => {
        if (!enabled()) throw new ApiError(403, "市场已在设置里关闭", "market_disabled");
        const slug = params.slug!;
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const requested = body.onConflict;
        if (requested !== undefined && !CONFLICTS.includes(requested as Conflict)) {
          throw new ApiError(400, "onConflict 只能是 replace / rename / abort / merge");
        }
        // 用户对「会在你机器上跑哪些脚本」点过确认才继续（上游判不了也要求点一下）。
        const confirmScripts = body.confirmScripts === true;
        // 撞名后带上服务端给的句柄重放，就能省掉第二次下载；格式不对当作没给（重新下载也正确）。
        const pendingId = typeof body.pending === "string" && /^[0-9a-fA-F-]{16,64}$/.test(body.pending) ? body.pending : undefined;
        const running = inflight.get(slug);
        // 同一个请求重复到达（双击 / 前端重试）：直接共享结果，不要报「正在安装」也不要装两遍。
        if (running && running.conflict === (requested as Conflict | undefined) && running.pendingId === pendingId) {
          return await running.promise;
        }
        if (running) throw new ApiError(409, "这个 Agent 正在安装，请稍候", "market_busy");
        if (inflight.size >= MAX_CONCURRENT_INSTALLS) {
          throw new ApiError(409, `同时最多安装 ${MAX_CONCURRENT_INSTALLS} 个 Agent，等其中一个装完再试`, "market_busy");
        }
        // `attempt` 是给安装上报用的「这次装了哪个版本、哪个 sha」：装挂了也要报得出来。
        const attempt: InstallAttempt = { slug };
        const job = runInstall(slug, requested as Conflict | undefined, pendingId, attempt, confirmScripts);
        inflight.set(slug, { conflict: requested as Conflict | undefined, pendingId, promise: job });
        try {
          const result = await job;
          reportInstall(attempt, "ok");
          return result;
        } catch (error) {
          reportInstall(attempt, "failed", error);
          throw error;
        } finally {
          inflight.delete(slug);
        }
      },
    },
  ];
}

/** 撞名时留在临时目录里的包；`id` 一次性交给界面，选完动作就带回来。 */
interface PendingPack {
  dir: string;
  file: string;
  sha256: string;
  size: number;
  detail: MarketDetail;
  expiresAt: number;
}

export interface InstallResult {
  slug: string;
  version: string;
  sha256: string;
  name: string;
  displayName: string;
  revision: string;
  renamed: boolean;
  replaced?: string;
  /** 新版本不再提供、本次被删掉的旧文件。 */
  removed?: string[];
  /** 作者写的升级须知（包里的 `upgrade.md`）。 */
  upgradeNote?: string;
  warnings: string[];
}

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, constants, createReadStream, createWriteStream, existsSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parse as parseYaml } from "yaml";
import { platform } from "../../platforms/index.js";

/**
 * 安装态桌面版（Windows 精简版 = NSIS + 系统 Edge；macOS 精简版 = Swift 壳 + WKWebView）的在线升级。
 *
 * 为什么这段逻辑在后端而不是启动器/壳里：升级状态要**给用户看**，而界面是后端端口上的一个普通网页
 * （走系统 Edge 的 app 模式）。放在后端，界面与后端同源，不需要第二个端口、不需要 CORS、也不需要
 * 在页面里塞一个壳的地址；启动器只需要做它天生会做的那件事——**换文件、再把自己拉起来**。
 *
 * 语义沿用已退役的 Electron 壳那份（原 `common/desktop/updater.ts`，那份依赖 electron-updater 与
 * Electron 的 app 对象，精简包里两者都不存在——这正是它小 300MB 的原因）。**状态字段仍与它保持一致**：
 * 界面只写一次，换壳不该让前端跟着改。
 * - **不强制**：机器上常有长跑的 Agent 与定时任务，什么时候重启由用户点。
 * - **自动检查失败不出声**，**手点的失败要报**——用户正等着结果时，沉默比报错更糟。
 * - **没有源就说没有源**：宁可直说"这个包没带更新源"，也不要假装在检查（见 16 §二十）。
 * - **装自己不装**：换文件、退出、再把自己拉起来，全部交给官方安装器。后端只做两件事——
 *   下载好、把安装向导打开；装完由新进程读安装目录里的版本号对账（见 `install` 与 `reconcile`）。
 *   macOS 上没有「官方安装器」这回事，换包由一个**应用之外**的 sh 脚本做（`installMac`，
 *   docs/详细设计/24 §3.1），但那也只是 `install` 里的一个平台分支：检查 / 下载 / sha512 /
 *   落盘 / 跳过版本 / 对账五件事三平台完全共用。
 * - **不替用户决定下载**：检查只报告（`available`），下不下载由用户在弹窗里点（`download`）。
 *   装在用户机器上的几十 MB 流量、以及"后台偷偷占带宽"，都不该由一次自动检查代劳。
 *
 * 更新链路有**两条**，接口优先：
 *   1. 接口（`apiUrl`）：`GET <api>?os=win&v=<当前版本>&id=<install_id>&ev=chk` 返回与 `latest.yml`
 *      同形的 JSON，并可给出完整下载地址。好处是服务端能看见「谁在查、查到哪一版」（统计），
 *      也能不改包就换地址（灰度 / 停用某个版本）。
 *   2. 清单（`feedUrl`）：`<feed>/latest.yml`，发布于对象存储。**接口不可用时静默退回它**——
 *      「官网挂了」只该丢统计，不该丢「能不能升级」（见 `fetchEntry`）。
 *   事件上报（`ev=dl_done|install_ok|fail`）只服务统计，**用户可关**（`setReporting`），失败静默。
 */

/** 界面要的那些字段。与 `common/desktop/updater.ts` 的 UpdaterState 同名同义。 */
export interface DesktopUpdateState {
  /** 这台机器上更新能不能用。false 时看 `reason`。 */
  supported: boolean;
  reason?: string;
  currentVersion: string;
  feedUrl: string | null;
  status: "idle" | "checking" | "latest" | "available" | "downloading" | "ready" | "installing" | "skipped" | "error" | "failed";
  availableVersion?: string;
  /** 这一版改了什么（源上 latest.yml 的 releaseNotes；没有就不显示，不编）。 */
  releaseNotes?: string;
  /** 0–100，仅 downloading。 */
  percent?: number;
  /** 上次**成功问到结果**的时间（ISO）。检查失败不算——那会把「上次检查」变成一句假话。 */
  lastCheckAt?: string;
  skippedVersion?: string | null;
  error?: string;
  /** 没装成的那个版本与原因。界面只在 `failed` 时读，且不自动询问（避免变相自动重试）。 */
  failedVersion?: string;
  failedReason?: string;
  /** 上一次装完的结果（成功才填 `ok: true`）——「上次升级了什么」靠它，不靠猜。 */
  lastResult?: { from: string; to: string; ok: boolean; at: string };
  /** 是否向更新接口上报事件（隐私承诺：用户可关，见 `setReporting`）。 */
  reporting: boolean;
  /** 这次检查问的是更新接口（`api`）还是退回对象存储清单（`feed`）——排障先看这一行。 */
  channel?: "api" | "feed";
  /**
   * 「安装」这一步在本机是什么形态：`wizard` = 弹系统安装向导（Windows）、
   * `restart` = 自己退出、换包、再拉起（macOS）、`manual` = 只能交给用户手动覆盖（安装位置不可写）。
   * 界面据此换文案——不把 mac 的「重启并安装」说成「安装向导已打开」。
   */
  installMode?: "wizard" | "restart" | "manual";
  /**
   * 「这一步要你做什么」——只在 `installMode === "manual"` 时有内容：目标路径、要拖到哪、
   * 为什么不能自动装（安装位置不可写 / 升级包不是 zip）。界面照实显示，不把降级说成失败。
   */
  installHint?: string;
  logPath: string;
}

/** 源上的 `latest.yml`（electron-builder 的格式，发布脚本 publish-win.mjs 逐项核对过）。 */
export interface FeedEntry {
  version: string;
  /** 完整下载地址：接口给的话就走它（官网 `/dl/` 记一笔再 302 到对象存储）；没给就按 `feedUrl + file` 拼。 */
  url?: string | null;
  /** 安装包文件名（`path`），要按 URL 编码后再取。 */
  file: string;
  /** base64 的 sha512。对不上就拒装——源上文件传坏了是升级失败最难查的一类原因。 */
  sha512: string | null;
  size: number | null;
  releaseNotes: string | null;
}

/** 落盘的持久部分：跨重启要记住的只有这几项。 */
interface Persisted {
  lastCheckAt?: string;
  /** 本机随机生成的安装标识：只用于把同一台机器的多条事件去重成一台设备，不含硬件 / 账号信息。 */
  installId?: string;
  /** 用户关掉了事件上报（隐私承诺，见 `setReporting`）。 */
  reportingDisabled?: boolean;
  skippedVersion?: string | null;
  /** 下载完但还没装的那一个（重启后仍应显示「已就绪」，而不是回到"没检查过"）。 */
  pending?: { version: string; installer: string; releaseNotes?: string; from?: string };
  /** 检查到、但用户还没决定下不下载的那一版（重启后仍应显示「有新版本」，而不是回到"没检查过"）。 */
  available?: FeedEntry;
  lastResult?: { from: string; to: string; ok: boolean; at: string };
}

export interface DesktopUpdaterOptions {
  currentVersion: string;
  /** 更新源目录（`<url>/latest.yml` + `<url>/<文件>`）。为空 = 这个包没带清单源。 */
  feedUrl: string | null;
  /** 更新接口（返回与 `latest.yml` 同形的 JSON）。为空 = 只走清单，不影响老链路。 */
  apiUrl?: string | null;
  /** 状态文件、日志与下载缓存的落点（桌面包的数据根）。 */
  dir: string;
  /** 安装目录（`$INSTDIR`）：用来读回"现在装的是哪一版"。不传就信 `currentVersion`。 */
  installRoot?: string;
  platform?: NodeJS.Platform;
  /**
   * macOS 上要替换的那个 `.app`（默认从 `process.execPath` 上溯自动找）。
   * 做成可注入只有一个理由：测试要能在 Linux 上验这条分支，而不去动真实的安装目录。
   */
  appBundle?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** 打开安装包（默认用系统方式起一个普通窗口）；测试注入它，免得 CI 上真弹一个安装向导。 */
  spawnInstaller?: (installer: string) => unknown;
  /**
   * 起一个外部进程（macOS 升级助手 / Finder）。默认 `detached` spawn；测试注入它，
   * 免得 CI 上真跑一个要等 60 秒的换包脚本。
   */
  spawnDetached?: (command: string, args: string[]) => unknown;
}

const FIRST_CHECK_MS = 30_000;
const RECHECK_MS = 6 * 60 * 60 * 1000;
/** 能当目录名用的版本号：字母开头的常规版本串（`1.2.3`、`1.2.3-rc.1`）。 */
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+\-]{0,63}$/;

export class DesktopUpdater {
  private state: DesktopUpdateState;
  private persisted: Persisted = {};
  readonly logPath: string;
  private readonly updatesDir: string;
  private readonly stateFile: string;
  private readonly platform: NodeJS.Platform;
  private readonly doFetch: typeof fetch;
  private readonly now: () => Date;
  private checking: Promise<DesktopUpdateState> | null = null;
  private downloading: Promise<DesktopUpdateState> | null = null;
  /** 这次检查走的是哪条路（见 `fetchEntry`）：状态里要如实说，排障靠它。 */
  private channel: "api" | "feed" | undefined;
  private available: FeedEntry | null = null;
  private downloaded: { version: string; installer: string; releaseNotes?: string; from?: string } | null = null;

  constructor(private readonly options: DesktopUpdaterOptions) {
    // 平台判断走 platforms/index.ts（core 里任何地方都不自己读平台 API，见 platform-boundary 测试）；
    // 测试要能注入（在 Linux 上验 Windows 分支），所以这里是一个可覆盖的选项。
    this.platform = options.platform ?? platform.id;
    this.doFetch = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.logPath = path.join(options.dir, "updater.log");
    this.updatesDir = path.join(options.dir, "updates");
    this.stateFile = path.join(options.dir, "updater-state.json");
    // 升级只对**安装态**有意义：源码检出时没有"安装目录"可换，也没有 update-feed.json，
    // 这时应当明确说"这台机器上不支持"，而不是去读一份不存在的清单然后报错。
    // 「有没有源」要看两处：接口和清单**任一**存在就能升级——接口是更好的那条路（能统计、能远程
    // 改地址），不是唯一的路（它挂了要能退回清单，见 `fetchEntry`）。
    // 平台白名单：这两个平台有「安装目录 + 可换的包 + 能把新版拉起来的壳」，别的平台先别出现按钮。
    const supportedPlatform = this.platform === "win32" || this.platform === "darwin";
    const unsupported = !supportedPlatform
      ? "自动更新目前只支持 Windows 版与 macOS 版"
      : !options.feedUrl && !(options.apiUrl ?? "").trim()
        ? "这个安装包没有带更新源，无法在线升级（请到官网下载新版本）"
        : undefined;
    this.state = {
      supported: !unsupported,
      ...(unsupported ? { reason: unsupported } : {}),
      currentVersion: options.currentVersion,
      feedUrl: options.feedUrl,
      status: "idle",
      reporting: true,
      installMode: this.platform === "darwin" ? "restart" : "wizard",
      logPath: this.logPath,
    };
  }

  /**
   * 读回落盘状态。**在构造之后、服务可用之前**调一次：装到一半重启的机器，回到"已就绪"比回到
   * "没检查过"诚实得多——文件就在硬盘上，用户点了就能装。
   */
  async load(): Promise<DesktopUpdateState> {
    this.persisted = await this.readPersisted();
    // 安装标识：第一次启动生成，之后只读。**不含任何设备信息**（随机 16 字节十六进制），
    // 用途只有一个——把同一台机器的多条事件去重成一台设备（版本分布与漏斗的分母）。
    if (!this.persisted.installId) await this.persist({ ...this.persisted, installId: randomInstallId() });
    // 安装目录里的版本号才是真相：`currentVersion` 来自进程启动时读的那份 package.json，
    // 正常一致；不一致就说明文件被换过（升级/手工替换），以磁盘为准（I1）。
    const installed = await this.readInstalledVersion();
    if (installed) this.state = { ...this.state, currentVersion: installed };
    await this.reconcile(installed ?? this.state.currentVersion);
    // 每次启动都清一遍不该再占地方的下载：只留待装的那一版。之前只在「升级成功」分支才清，
    // 于是装完后被占用删不掉的那一份（几十 MB）会一直躺在 updates 里再也没人管。
    await this.cleanupVersions(this.persisted.pending?.version ?? null);
    this.state = {
      ...this.state,
      lastCheckAt: this.persisted.lastCheckAt,
      skippedVersion: this.persisted.skippedVersion ?? null,
      reporting: !this.persisted.reportingDisabled,
      ...(this.persisted.lastResult ? { lastResult: this.persisted.lastResult } : {}),
    };
    await this.restoreAvailable();
    return this.state;
  }

  /**
   * 读回「发现过、还没下载」的那一版：不读回来的话，重启一次界面就变回"没检查过"，
   * 用户会以为没有更新。已经下载好的（`ready`）优先——同一版没必要再问一次下不下。
   */
  private async restoreAvailable(): Promise<void> {
    const entry = this.persisted.available;
    if (!entry || !this.state.supported) return;
    if (this.state.status === "ready" || compareVersions(entry.version, this.state.currentVersion) <= 0) {
      await this.persist({ ...this.persisted, available: undefined });
      return;
    }
    this.available = entry;
    this.state = { ...this.state, status: "available", availableVersion: entry.version, releaseNotes: entry.releaseNotes ?? undefined, percent: undefined };
  }

  /**
   * 启动时对账：**只认安装目录里的版本号**（它是唯一真相，不靠任何人写纸条）。
   *
   * - 装着的那一版已经追上待装版本（或更高）= 上次升级成功：清待装标记、删旧包、记一笔结果。
   * - 没追上 = 用户在安装向导里点了取消（或装到一半放弃）：包留着、状态回到「已就绪」，
   *   用户随时可以再点一次。**不当成失败**，也不自动重试——没发生的事不要编。
   */
  private async reconcile(installed: string): Promise<void> {
    const pending = this.persisted.pending;
    if (!pending) return;
    if (compareVersions(pending.version, installed) <= 0) {
      const from = pending.from ?? installed;
      this.log("info", `升级成功 ${from} → ${installed}`);
      this.report("install_ok");
      await rm(pending.installer, { force: true }).catch(() => {});
      await this.persist({ ...this.persisted, pending: undefined, lastResult: { from, to: installed, ok: true, at: this.now().toISOString() } });
      await this.cleanupVersions(null);
      this.state = { ...this.state, status: "idle", availableVersion: undefined, percent: undefined };
      return;
    }
    // 安装包还在才算"已就绪"：用户手工清了缓存，界面就不该再显示一个点不动的按钮。
    const exists = await readFile(pending.installer).then(() => true).catch(() => false);
    if (exists && this.state.supported) {
      this.downloaded = pending;
      this.set({ status: "ready", availableVersion: pending.version, releaseNotes: pending.releaseNotes, percent: 100 });
    } else {
      await this.persist({ ...this.persisted, pending: undefined });
    }
  }

  /** 读回安装目录里的版本号；读不到就返回 null（调用方回落 `currentVersion`）。 */
  private async readInstalledVersion(): Promise<string | null> {
    if (!this.options.installRoot) return null;
    try {
      const raw = JSON.parse(await readFile(path.join(this.options.installRoot, "package.json"), "utf8")) as { version?: unknown };
      return typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : null;
    } catch { return null; }
  }

  /** 读状态文件；**文件存在但解析不了 = 损坏**，要备份并从现场重建，而不是当成"从没检查过"。 */
  private async readPersisted(): Promise<Persisted> {
    let text: string;
    try { text = await readFile(this.stateFile, "utf8"); } catch { return {}; }
    try {
      const parsed = JSON.parse(text) as Persisted;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      await rename(this.stateFile, `${this.stateFile}.corrupt`).catch(() => {});
      this.log("warn", "状态文件损坏，已备份为 updater-state.json.corrupt，并按磁盘现场重建");
      return {};
    }
  }

  /** 清掉不需要的下载：只留 `keep` 那一版（`null` = 全清），连根目录下旧布局的散包一并收拾。 */
  private async cleanupVersions(keep: string | null): Promise<void> {
    try {
      for (const entry of await readdir(this.updatesDir, { withFileTypes: true })) {
        const full = path.join(this.updatesDir, entry.name);
        if (entry.isDirectory()) {
          if (keep && entry.name === keep) continue;
          await rm(full, { recursive: true, force: true }).catch((error: unknown) => {
            // 删不掉（安装器还占着文件 / 没权限）就说一句：静默吞掉会让「更新包占着几百 MB」永远查不出来。
            this.log("warn", `旧版本下载清不掉（不影响使用）：${full} ${error instanceof Error ? error.message : String(error)}`);
          });
        } else if (/\.(exe|part|requested|sh)$/i.test(entry.name)) {
          // 旧布局（`updates/*.exe`）与历史遗留的纸条：包不该再占着几十 MB，纸条早就没人读了。
          await rm(full, { force: true }).catch(() => {});
        }
      }
    } catch { /* 目录不存在 / 被占用：清不掉不影响升级 */ }
  }

  private async writeAtomic(file: string, text: string): Promise<void> {
    const tmp = `${file}.tmp-${process.pid}`;
    await writeFile(tmp, text, "utf8");
    await rename(tmp, file);
  }

  /** 界面轮询用：一次快照，随时可读。 */
  snapshot(): DesktopUpdateState {
    return this.state;
  }

  /** 手动（界面按钮）还是自动：只影响失败要不要浮到界面上。 */
  check(manual = false): Promise<DesktopUpdateState> {
    if (this.checking) return this.checking;
    // 手点撞上自动检查时不必排队：那一次的结果同样会推给界面
    // 支持与否已在构造时判过（接口 / 清单任一存在即支持）：这里不再二次看 feedUrl，
    // 否则「只配了接口」的包会永远不检查。
    if (!this.state.supported) return Promise.resolve(this.state);
    this.state = { ...this.state, status: "checking", error: undefined };
    this.checking = this.runCheck(manual).finally(() => { this.checking = null; });
    return this.checking;
  }

  private async runCheck(manual: boolean): Promise<DesktopUpdateState> {
    this.log("info", manual ? "手动检查更新" : "自动检查更新");
    try {
      const entry = await this.fetchEntry();
      if (compareVersions(entry.version, this.state.currentVersion) <= 0) {
        this.log("info", `已是最新版本（本地 ${this.state.currentVersion}，源上 ${entry.version}）`);
        await this.markChecked();
        return this.set({ status: "latest", availableVersion: undefined, percent: undefined, error: undefined });
      }
      this.log("info", `发现新版本 ${entry.version}`);
      await this.markChecked();
      if (this.persisted.skippedVersion && this.persisted.skippedVersion === entry.version) {
        this.log("info", `${entry.version} 已被用户跳过，不下载`);
        return this.set({ status: "skipped", availableVersion: entry.version, releaseNotes: entry.releaseNotes ?? undefined, percent: undefined, error: undefined });
      }
      // 同一个版本已经下好了（用户连点两次「检查更新」、或自动检查撞上手动检查）：
      // 复用硬盘上那个包，不再拖一遍几十 MB。
      if (this.downloaded && compareVersions(this.downloaded.version, entry.version) === 0) {
        const ready = await readFile(this.downloaded.installer).then(() => true).catch(() => false);
        if (ready) {
          this.log("info", `${entry.version} 已下载过，直接复用：${this.downloaded.installer}`);
          await this.persist({ ...this.persisted, available: entry });
          return this.set({ status: "ready", availableVersion: entry.version, releaseNotes: entry.releaseNotes ?? undefined, percent: 100, error: undefined });
        }
      }
      // **检查到就停在这里**：下不下载由用户在弹窗里决定（自动检查同样只报告，不偷偷占带宽）。
      this.available = entry;
      await this.persist({ ...this.persisted, available: entry });
      return this.set({ status: "available", availableVersion: entry.version, releaseNotes: entry.releaseNotes ?? undefined, percent: undefined, error: undefined });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log("error", message);
      // 自动检查失败只进日志：断网、源站抽风都很常见，弹一次框吓一次人。手点的失败必须报。
      return this.set({ status: "error", error: message });
    }
  }

  /**
   * 用户点了「下载」：把检查到的那一版拖下来（sha512 校验、落盘、变成「已就绪」）。
   *
   * 没有这一步就只能"检查即下载"——那样用户一点按钮就会莫名消耗几十 MB 流量，
   * 而且自动检查也会在后台自己开工。下载是**用户点出来的**动作。
   */
  async download(): Promise<DesktopUpdateState> {
    const entry = this.available ?? this.persisted.available ?? null;
    if (!entry) throw new Error("先检查更新，再决定下载");
    if (compareVersions(entry.version, this.state.currentVersion) <= 0) {
      this.available = null;
      await this.persist({ ...this.persisted, available: undefined });
      this.set({ status: "latest", availableVersion: undefined, percent: undefined });
      throw new Error(`本地已经是 ${this.state.currentVersion}，不需要下载 ${entry.version}`);
    }
    // 连点两次「下载」不要下两遍：同一个版本的下载只跑一份。
    if (this.downloading) return this.downloading;
    this.downloading = this.downloadEntry(entry)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.log("error", message);
        // 只覆盖**下载真的开了头**之后失败的那几种（HTTP / sha512 / 磁盘 / 网络）：上面两个
        // 前置检查的报错不算失败，不该进失败率。下载失败没有任何别的痕迹，不上报就等于没发生。
        this.report("fail", { reason: reasonCode(message) });
        this.set({ status: "error", error: message });
        throw new Error(message);
      })
      .finally(() => { this.downloading = null; });
    return this.downloading;
  }

  private async downloadEntry(entry: FeedEntry): Promise<DesktopUpdateState> {
    // 版本号会直接变成目录名，而它是更新源自报的（不是我们写的）：`..`、盘符、分隔符一律拒绝，
    // 否则一份被插手过的更新源能让下载/清理写穿 updates/（2026-11-10 路径审计 P1）。
    if (!SAFE_VERSION_RE.test(entry.version)) throw new Error(`更新源给的版本号不能当目录名（${entry.version}），已拒绝下载。`);
    // 每个版本独占一个目录：同版本重复下载天然幂等，跨版本互不覆盖，失败只删自己这一份。
    const versionDir = path.join(this.updatesDir, entry.version);
    await mkdir(versionDir, { recursive: true });
    const name = path.basename(entry.file);
    const target = path.join(versionDir, name);
    const part = `${target}.part`;
    this.set({ status: "downloading", availableVersion: entry.version, releaseNotes: entry.releaseNotes ?? undefined, percent: 0, error: undefined });
    this.log("info", `开始下载 ${name}（${entry.size ?? "?"} bytes）`);
    const response = await this.doFetch(this.assetUrl(entry), { signal: AbortSignal.timeout(30 * 60_000), redirect: "follow" });
    if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status}`);
    const total = Number(response.headers.get("content-length") ?? entry.size ?? 0);
    let received = 0;
    let lastPercent = 0;
    const counter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        received += chunk.length;
        // 一个百分之一才刷一次状态：下载回调可能每秒来好几次，界面轮询读的是这个值。
        if (total) {
          const percent = Math.min(99, Math.floor((received / total) * 100));
          if (percent > lastPercent) { lastPercent = percent; this.set({ percent }); }
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body as never), counter, createWriteStream(part));
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
    if (entry.sha512) {
      const digest = await sha512Base64(part);
      if (digest !== entry.sha512) {
        await rm(part, { force: true });
        // 源上文件不对（传坏了 / 传了一半）是最难查的一类升级失败：宁可在这里拒装，也不要在用户机器上留下半个包。
        throw new Error(`安装包校验失败（sha512 不一致），已丢弃：${name}`);
      }
      this.log("info", "sha512 校验通过");
    } else {
      this.log("warn", "源上没写 sha512，跳过校验（发布脚本应当拦住这种情况）");
    }
    await rm(target, { force: true });
    await rename(part, target);
    await this.writeAtomic(path.join(versionDir, "manifest.json"), `${JSON.stringify({
      version: entry.version,
      file: name,
      sha512: entry.sha512,
      size: entry.size ?? null,
      downloadedAt: this.now().toISOString(),
    }, null, 2)}\n`);
    await this.cleanupVersions(entry.version);
    this.downloaded = { version: entry.version, installer: target, from: this.state.currentVersion, ...(entry.releaseNotes ? { releaseNotes: entry.releaseNotes } : {}) };
    this.available = null;
    await this.persist({ ...this.persisted, pending: this.downloaded, available: undefined });
    this.log("info", `新版本 ${entry.version} 下载完成：${target}`);
    this.report("dl_done");
    return this.set({ status: "ready", availableVersion: entry.version, percent: 100, error: undefined });
  }

  /** 用户点过「跳过此版本」/「不再跳过」。 */
  async skip(version: string | null): Promise<DesktopUpdateState> {
    const skipped = version?.trim() || null;
    await this.persist({ ...this.persisted, skippedVersion: skipped });
    this.log("info", skipped ? `跳过版本 ${skipped}` : "取消跳过版本");
    // 取消跳过要能从"已跳进"回到可用状态，否则界面会一直挂着"已跳过 XX"。
    const status: DesktopUpdateState["status"] = skipped
      ? (this.state.availableVersion === skipped ? "skipped" : this.state.status)
      : (this.state.status === "skipped" ? "idle" : this.state.status);
    return this.set({ skippedVersion: skipped, status });
  }

  /**
   * 「安装新版本」：**把下载好的安装包用系统方式打开**，剩下的事交给官方安装器。
   *
   * 为什么这么简单：应用换不了正在运行的自己，而"在最合适的时候请旧版本退出 → 覆盖文件 →
   * 装完把新版拉起来"本来就是安装器的事（`installer.nsi` 的 `CloseRunningApp` + `ExecShell open`）。
   * 0.1.49~0.1.54 那套自己发明的升级协议（纸条 `install.requested` + `install.lock` + 隐藏 PowerShell
   * 安装脚本 + 计划任务 + `install.exit` 对账）每一步都要跟控制台、作业对象、引号规则、杀软搏斗，
   * 每一版都在某台机器上“点了没反应 / 装完起不来”。
   *
   * 现在的链路只有四条：
   *   1. 检查：源上的版本比本机高才算有更新；
   *   2. 下载：按版本目录 + sha512 校验（上一版已下过就复用）；
   *   3. 安装：打开安装包 → 用户点「安装」→ 安装器换文件 → 装完自己打开新版；
   *   4. 对账：新进程启动时读安装目录里的版本号，追上了就清待装标记与旧包（见 `reconcile`）。
   *
   * 用户取消向导就什么都没变，应用继续用旧版本。
   */
  async install(): Promise<DesktopUpdateState> {
    // 「已下载」不能只信内存：重启一次、或同一个状态文件被两个后端共读，内存里那份就会悬空
    // （指向已删的文件）或是 null——这正是「点了安装，什么都没发生」的第一号成因。以磁盘为准。
    const target = this.downloaded ?? (await this.recoverDownloaded());
    if (!target) {
      const message = "没有已下载好的更新包（先「检查更新」，再点「下载」）";
      this.fail(message);
      throw new Error(message);
    }
    this.downloaded = target;
    if (compareVersions(target.version, this.state.currentVersion) <= 0) {
      this.downloaded = null;
      await this.cleanupVersions(null);
      await this.persist({ ...this.persisted, pending: undefined });
      const message = `本地已是 ${this.state.currentVersion}，不需要安装 ${target.version}`;
      this.log("info", message);
      this.set({ status: "latest", availableVersion: undefined, percent: undefined, error: message });
      throw new Error(message);
    }
    if (!existsSync(target.installer)) {
      // 包被手工删了或被杀软清了：不要弹一个打不开的窗口。
      this.downloaded = null;
      await this.persist({ ...this.persisted, pending: undefined });
      this.set({ status: "idle", availableVersion: undefined, percent: undefined });
      const message = `安装包不见了（可能被杀软清理）：${target.installer}，请重新检查更新`;
      this.fail(message, target.version);
      throw new Error(message);
    }
    if (this.platform === "darwin") return await this.installMac(target);
    const launched = await this.launchInstaller(target.installer);
    if (!launched.ok) {
      const message = `打开安装向导失败：${launched.error}（也可以自己运行 ${target.installer}）`;
      this.fail(message, target.version);
      throw new Error(message);
    }
    // 交给向导之后到新版起来之前：界面据此禁用「安装」按钮，避免连点 spawn 出好几个安装器。
    return this.set({ status: "installing", error: undefined });
  }

  /**
   * macOS：「安装」= 换掉自己所在的 `.app`。
   *
   * 后端换不了正在运行的自己（I6）：这里只做三件事——把升级包解到待用的脚本里、把脚本以
   * **脱离本进程**的方式起起来、写一张 `update.requested` 纸条让壳退出。真正 `mv` / `ditto` /
   * 验签 / 重开由那个脚本在应用消失之后做（`helperScript`）。
   *
   * 只要有一环做不了（找不到 .app、包不是 zip、目标目录不可写），就**降级为手动**并说清原因——
   * 与 Windows 上「打不开向导就把路径给用户自己跑」同一口径，不假装在装。
   */
  private async installMac(target: { version: string; installer: string; releaseNotes?: string; from?: string }): Promise<DesktopUpdateState> {
    const app = this.options.appBundle ?? resolveAppBundle(process.execPath);
    if (!app) return await this.handOffMac(target, "找不到应用包位置（不是从 .app 里启动的），无法自动替换");
    if (!/\.zip$/i.test(target.installer)) {
      return await this.handOffMac(target, `升级包不是 zip（${path.basename(target.installer)}），只能手动安装：打开后把 ${path.basename(app)} 拖进「应用程序」覆盖`);
    }
    const parent = path.dirname(app);
    if (!(await canWriteDir(parent))) {
      return await this.handOffMac(target, `没有 ${parent} 的写权限，无法自动替换：请解压升级包后手动拖进「应用程序」`);
    }
    // 脚本放在升级包同一个版本目录里：装完 `reconcile` → `cleanupVersions` 会把整份一起清掉。
    const script = path.join(path.dirname(target.installer), "apply.sh");
    await writeFile(script, this.helperScript(app, target.installer), { mode: 0o755 });
    const started = await this.spawnDetached("/bin/sh", [script], "升级助手");
    if (!started.ok) {
      const message = `启动升级助手失败：${started.error}（也可以自己解压 ${target.installer} 覆盖 ${app}）`;
      this.fail(message, target.version);
      throw new Error(message);
    }
    // 纸条：壳读到就退出。helper 第一步就在等应用消失，所以「先起助手还是先退应用」不需要排序。
    await writeFile(path.join(this.options.dir, "update.requested"), `${JSON.stringify({ version: target.version, at: this.now().toISOString() })}\n`);
    this.log("info", `已启动升级助手并请求退出应用：${target.version} → ${app}（日志 ${path.join(this.options.dir, "helper.log")}）`);
    return this.set({ status: "installing", installMode: "restart", installHint: undefined, error: undefined });
  }

  /**
   * macOS 降级路径：在 Finder 里把升级包亮出来，把该做的事写在 `installHint` 里。
   * 不抛错——这不是失败，是「这一步需要你动手」；抛错只会把用户推到「重试」上。
   */
  private async handOffMac(
    target: { version: string; installer: string },
    reason: string,
  ): Promise<DesktopUpdateState> {
    const revealed = await this.spawnDetached("open", ["-R", target.installer], "Finder");
    const hint = `${reason}${revealed.ok ? `（升级包已显示在 Finder 中，可直接解压使用）` : `（升级包：${target.installer}）`}`;
    this.log("warn", `改为手动安装：${hint}`);
    return this.set({ status: "ready", installMode: "manual", installHint: hint, error: undefined });
  }

  /**
   * 升级助手脚本（纯 `sh`，现写现用，不依赖任何运行时）。
   *
   * 为什么必须活在应用之外：`ditto` / `mv` 一个正在运行的 `.app` 由本进程做，等于在自己脚下挖坑
   * （见 docs/详细设计/24 §3.1 的不变量 I6）。每一步失败都回滚 `.old` 并把原因写进 `helper.log`。
   */
  private helperScript(app: string, installer: string): string {
    const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
    // 等谁退出：本进程（后端）与父进程（壳）。壳退出前必然先停掉后端，两个都等最稳。
    const pids = [...new Set([process.ppid, process.pid])].filter((pid) => Number.isInteger(pid) && pid > 1);
    return `#!/bin/sh
# Proto Agent 升级助手 —— 由应用退出前现写现用（docs/详细设计/24 §3.1）。
# 顺序：等应用退出 → 解包 → 换包 → 验签 → 重开 → 清理。每一步失败都回滚，绝不留半个包。
set -u
APP=${quote(app)}
ZIP=${quote(installer)}
WORK="$ZIP.unpack"
LOG=${quote(path.join(this.options.dir, "helper.log"))}

say() { printf '[%s] %s\\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >>"$LOG"; }
say "helper 启动 pid=$$ app=$APP"

# 1. 等应用完全退出（最长 60 秒；不硬杀用户正在用的应用）
n=0
alive=0
while [ "$n" -lt 600 ]; do
  alive=0
  for pid in ${pids.join(" ")}; do
    if kill -0 "$pid" 2>/dev/null; then alive=1; fi
  done
  [ "$alive" -eq 0 ] && break
  sleep 0.1
  n=$((n + 1))
done
if [ "$alive" -ne 0 ]; then say "应用 60 秒内没退出，放弃本次安装（包保留，下次还能装）"; exit 1; fi

# 2. 解包
rm -rf "$WORK"
mkdir -p "$WORK"
if ! ditto -x -k "$ZIP" "$WORK" >>"$LOG" 2>&1; then say "解包失败，旧版未动"; rm -rf "$WORK"; exit 1; fi
NEW="$WORK/$(basename "$APP")"
if [ ! -d "$NEW" ]; then say "升级包里没有 $(basename "$APP")"; rm -rf "$WORK"; exit 1; fi

# 3. 换包：先 mv 旧包（走 inode，删得掉也已不占路径），再 ditto 新包
OLD="$APP.old"
rm -rf "$OLD"
if ! mv "$APP" "$OLD" 2>>"$LOG"; then say "旧包移不动（权限？）：$APP"; rm -rf "$WORK"; exit 1; fi
if ! ditto "$NEW" "$APP" >>"$LOG" 2>&1; then
  say "复制新包失败，回滚旧版"
  rm -rf "$APP"; mv "$OLD" "$APP" 2>>"$LOG"; open "$APP" 2>/dev/null
  rm -rf "$WORK"; exit 1
fi

# 4. 自检：ad-hoc 签名只验完整性（内容没被截断/改写），不验身份
if command -v codesign >/dev/null 2>&1 && ! codesign --verify --deep "$APP" >>"$LOG" 2>&1; then
  say "新包签名校验不过，回滚旧版"
  rm -rf "$APP"; mv "$OLD" "$APP" 2>>"$LOG"; open "$APP" 2>/dev/null
  rm -rf "$WORK"; exit 1
fi

# 5. 重开新版。open 可能被「上一个实例还没退干净」撞一下（单实例锁），所以隔 6 秒看一眼再补一次：
#    用户点了一次安装，不该得到一个「什么都没在跑」的桌面。
if ! open "$APP" >>"$LOG" 2>&1; then say "新版已就位，但自动打开失败，请手动打开 $APP"; fi
sleep 6
if ! pgrep -f "$APP/Contents/MacOS/" >/dev/null 2>&1; then
  say "第一次拉起没起来（上一个实例刚退？），再补一次"
  open "$APP" >>"$LOG" 2>&1 || say "仍拉不起来，请手动打开 $APP"
fi

# 6. 清理（旧包删不掉只 warn，不致命）
rm -rf "$WORK" 2>/dev/null
rm -rf "$OLD" 2>>"$LOG" || say "旧包删不掉（不影响使用）：$OLD"
rm -f "$ZIP" 2>/dev/null
say "升级完成 → $APP"
rm -f "$0" 2>/dev/null
`;
  }

  /** 起一个**脱离本进程**的普通命令，并等 spawn 真的成功（`error` = 被杀软拦 / 没权限）。 */
  private async spawnDetached(command: string, commandArgs: string[], label: string): Promise<{ ok: boolean; error?: string }> {
    const injected = this.options.spawnDetached;
    if (injected) {
      try { injected(command, commandArgs); this.log("info", `${label}已启动（注入实现）：${command}`); return { ok: true }; }
      catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    }
    let child: ReturnType<typeof spawn> | undefined;
    try {
      child = spawn(command, commandArgs, { detached: true, stdio: "ignore", windowsHide: false });
      child.unref();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    return await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      const done = (result: { ok: boolean; error?: string }): void => { if (!settled) { settled = true; resolve(result); } };
      child?.once?.("spawn", () => { this.log("info", `${label}（外部进程）已启动`); done({ ok: true }); });
      child?.once?.("error", ((error: Error) => { const m = error?.message ?? "未知错误"; this.log("error", `${label}起不来：${m}`); done({ ok: false, error: m }); }) as never);
      // 老 Node 或 shell 转交式启动可能不投 `spawn` 事件：两秒没消息就当作已交给系统。
      const timer = setTimeout(() => { if (!settled) done({ ok: true }); }, 2000);
      timer.unref?.();
    });
  }

  /** 失败要留痕：一行日志 + 一个能显示给用户的状态。缺了这句，用户看到的就是「点了没反应」。 */
  private fail(message: string, version?: string): void {
    this.log("error", message);
    this.report("fail", { reason: reasonCode(message) });
    this.set({ status: "failed", error: message, failedVersion: version ?? this.state.availableVersion, failedReason: message });
  }

  /**
   * 事件上报（只服务统计，不参与升级决策）：**不阻塞流程**，失败只进日志。
   *
   * 关掉的条件有两个：包没配接口（老链路没地方报）、或者用户关掉了上报。隐私承诺写在隐私政策里，
   * 所以这里是硬开关，不是「没配就报」那种靠约定的事。
   */
  private report(ev: "dl_done" | "install_ok" | "fail", extra: { reason?: string } = {}): void {
    const apiUrl = this.apiUrl;
    if (!apiUrl || this.persisted.reportingDisabled) return;
    const params = new URLSearchParams({ os: this.osTag, v: this.state.currentVersion, id: this.installId, ev });
    if (extra.reason) params.set("reason", extra.reason.slice(0, 60));
    void this.doFetch(`${apiUrl}?${params.toString()}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { "cache-control": "no-store" },
    }).catch(() => undefined);
  }

  /** 用户关掉 / 重新打开事件上报。只影响统计，不影响检查、下载与安装。 */
  async setReporting(enabled: boolean): Promise<DesktopUpdateState> {
    await this.persist({ ...this.persisted, reportingDisabled: !enabled });
    this.state = { ...this.state, reporting: enabled };
    this.log("info", enabled ? "已开启更新事件上报" : "已关闭更新事件上报");
    return this.state;
  }

  private get apiUrl(): string | null {
    return (this.options.apiUrl ?? "").trim().replace(/\/+$/, "") || null;
  }

  /**
   * 接口里的平台标记（`os=win` / `mac` / `linux`）：统计要分平台，源也可能按平台给不同产物。
   * mac 精简包的更新源先只走清单（`latest.yml`）——接口是否按 `os` 分线由产品侧定，
   * 在它支持之前给 mac 配接口会把 Windows 的安装包下发到 mac 上（见 docs/详细设计/24 §6.4）。
   */
  private get osTag(): string {
    return this.platform === "darwin" ? "mac" : this.platform === "linux" ? "linux" : "win";
  }

  private get installId(): string {
    // 正常路径上 `load()` 已经生成并写盘了；这里再兜一层，免得没走 `load()` 的路径报出一个空标识
    // （那样服务端就只能把每次上报当成一台新设备）。
    if (!this.persisted.installId) this.persisted.installId = randomInstallId();
    return this.persisted.installId;
  }

  /**
   * 取「源上最新一版」：**接口优先，清单兜底**。
   *
   * 兜底不是可选项：接口在我们自己的服务器上，它挂了、被墙了、被打都不该让「能不能升级」跟着挂。
   * 退回去的那条路是 OSS 上的 `latest.yml`，与从前完全一样（所以老包、老行为都还成立）。
   */
  private async fetchEntry(): Promise<FeedEntry> {
    const apiUrl = this.apiUrl;
    if (apiUrl) {
      try {
        const entry = await this.fetchFromApi(apiUrl);
        this.channel = "api";
        return entry;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 没配清单就只有接口这一条路：把接口的错误原样抛出去，由 `runCheck` 报成 error。
        if (!this.options.feedUrl) throw error;
        this.log("warn", `更新接口不可用，退回 OSS 清单：${message}`);
      }
    }
    this.channel = "feed";
    return await this.fetchFeed();
  }

  /** 问接口。字段与 `latest.yml` 同形（契约见 `更新API契约-v1.md`），`null` 当作没给。 */
  private async fetchFromApi(apiUrl: string): Promise<FeedEntry> {
    const query = new URLSearchParams({ os: this.osTag, v: this.state.currentVersion, ev: "chk" });
    // 关掉上报后**不带安装标识**：请求还得发（不然连“有没有新版”都无从判断），
    // 但不带 `id` 服务端就无从把它算进某个实例——「关掉」必须是真的关掉。
    if (!this.persisted.reportingDisabled) query.set("id", this.installId);
    const url = `${apiUrl}?${query.toString()}`;
    const response = await this.doFetch(url, {
      signal: AbortSignal.timeout(20_000),
      headers: { "cache-control": "no-store" },
      redirect: "follow",
    });
    if (!response.ok) throw new Error(`更新接口返回 HTTP ${response.status}（${url}）`);
    let doc: unknown;
    try { doc = await response.json(); } catch { throw new Error(`更新接口返回的不是 JSON：${url}`); }
    const row = (doc && typeof doc === "object" ? doc : {}) as Record<string, unknown>;
    const version = str(row.version) ?? "";
    // 没写文件名但给了下载地址时，用地址里的文件名——两条信息缺一不可，缺了就当这份响应不可用。
    const file = str(row.file) ?? fileFromUrl(str(row.url));
    if (!version || !file) throw new Error(`更新接口缺 version / file：${url}`);
    return {
      version,
      file,
      url: str(row.url),
      sha512: str(row.sha512),
      size: num(row.size),
      releaseNotes: str(row.notes) ?? str(row.releaseNotes),
    };
  }

  /**
   * 按磁盘现场找回「该装的那一版」：内存 → 状态文件的 `pending` → `updates/<版本>/` 里最新的包。
   * 三条都试过还找不到才算「没有已下载好的更新包」。
   */
  private async recoverDownloaded(): Promise<{ version: string; installer: string; releaseNotes?: string; from?: string } | null> {
    const candidates: Array<{ version: string; installer: string; releaseNotes?: string; from?: string }> = [];
    if (this.persisted.pending) candidates.push(this.persisted.pending);
    try {
      for (const entry of await readdir(this.updatesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(this.updatesDir, entry.name);
        const files = await readdir(dir).catch(() => [] as string[]);
        // 安装包后缀：Windows 是 `.exe`，macOS 是升级用的 `.zip`（首装才用 dmg）。
        const exe = files.find((name) => /\.(exe|zip|dmg)$/i.test(name));
        if (exe) candidates.push({ version: entry.name, installer: path.join(dir, exe) });
      }
    } catch { /* 还没有下载目录：只剩 pending 一条线索 */ }
    const usable = candidates
      .filter((item) => compareVersions(item.version, this.state.currentVersion) > 0 && existsSync(item.installer))
      .sort((a, b) => compareVersions(b.version, a.version));
    const best = usable[0];
    if (!best) {
      if (candidates.length) this.log("warn", `状态里记着要装 ${candidates[0]!.version}，但硬盘上没有可用的安装包：${candidates[0]!.installer}`);
      return null;
    }
    await this.persist({ ...this.persisted, pending: best });
    this.log("info", `按磁盘现场恢复待装版本 ${best.version}：${best.installer}`);
    return best;
  }

  /** 打开安装包，并且**等 spawn 真的成功**才算数（`error` 事件 = 被杀软拦 / 没权限）。 */
  private async launchInstaller(installer: string): Promise<{ ok: boolean; error?: string }> {
    const injected = this.options.spawnInstaller;
    if (injected) {
      try { injected(installer); this.log("info", `安装器已启动（注入实现）：${installer}`); return { ok: true }; }
      catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    }
    let child: { once?: (event: string, listener: (arg: never) => void) => void } | undefined;
    try { child = openInstaller(installer) as typeof child; }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    return await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      const done = (result: { ok: boolean; error?: string }): void => { if (!settled) { settled = true; resolve(result); } };
      child?.once?.("spawn", () => { this.log("info", `安装器已启动（已脱离本进程）：${installer}`); done({ ok: true }); });
      child?.once?.("error", ((error: Error) => { const m = error?.message ?? "未知错误"; this.log("error", `安装向导打不开：${m}`); done({ ok: false, error: m }); }) as never);
      // 老 Node 或 shell 转交式启动可能不投 `spawn` 事件：两秒没消息就当作已交给系统（日志里写清楚是推断）。
      const timer = setTimeout(() => { if (!settled) this.log("warn", "没有收到安装器的 spawn 事件，按已交给系统处理（两秒内没窗口就打开升级日志）"); done({ ok: true }); }, 2000);
      timer.unref?.();
    });
  }

  /**
   * 定时自动检查。头一次延迟约 30 秒、之后每 6 小时一次，各带抖动：
   * 几百台机器同时开机会一起撞上源站，而启动路径上也不该卡这一次网络请求。
   */
  startScheduler(): void {
    if (!this.state.supported) return;
    const jitter = (base: number, spread: number): number => base + Math.floor(Math.random() * spread);
    const again = (): void => {
      const timer = setTimeout(() => { void this.check(false); again(); }, jitter(RECHECK_MS, 60 * 60 * 1000));
      timer.unref?.();
    };
    const first = setTimeout(() => { void this.check(false); again(); }, jitter(FIRST_CHECK_MS, 15_000));
    first.unref?.();
  }

  private assetUrl(entry: FeedEntry): string {
    // 接口可以给出完整下载地址（官网 `/dl/` 记一笔再 302 到对象存储）——下载量就靠它统计。
    if (entry.url) return entry.url;
    const base = (this.options.feedUrl ?? "").replace(/\/+$/, "");
    // 整段编码：安装包名虽然已改成不带空格的 `ProtoAgentSetup-<版本>.exe`，但更新清单是对外文件，
    // 任何人（含历史版本）都能往里写带空格/中文的名字，逐字符编码才不会被 CDN 或代理改得对不上。
    return `${base}/${encodeURIComponent(path.basename(entry.file))}`;
  }

  private async fetchFeed(): Promise<FeedEntry> {
    const url = `${(this.options.feedUrl ?? "").replace(/\/+$/, "")}/latest.yml`;
    const response = await this.doFetch(url, { signal: AbortSignal.timeout(20_000), headers: { "cache-control": "no-cache" }, redirect: "follow" });
    if (!response.ok) throw new Error(`取更新清单失败：HTTP ${response.status}（${url}）`);
    const entry = parseLatestYml(await response.text());
    if (!entry) throw new Error(`更新清单格式不对（缺 version / path）：${url}`);
    return entry;
  }

  private async markChecked(): Promise<void> {
    await this.persist({ ...this.persisted, lastCheckAt: this.now().toISOString() });
  }

  private async persist(next: Persisted): Promise<void> {
    this.persisted = next;
    this.state = {
      ...this.state,
      lastCheckAt: next.lastCheckAt,
      skippedVersion: next.skippedVersion ?? null,
      ...(next.lastResult ? { lastResult: next.lastResult } : {}),
    };
    try {
      await this.writeAtomic(this.stateFile, `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      this.log("warn", `状态存不下来（只影响"上次检查时间"）：${error instanceof Error ? error.message : error}`);
    }
  }

  private set(patch: Partial<DesktopUpdateState>): DesktopUpdateState {
    // 走的哪条路（接口 / 清单）存在 `this.channel` 里而不是每处都传：它只由 `fetchEntry` 改一次，
    // 但每一份状态快照都要带上，界面与日志才对得上。
    this.state = { ...this.state, ...(this.channel ? { channel: this.channel } : {}), ...patch };
    return this.state;
  }

  private log(level: "info" | "warn" | "error", message: unknown): void {
    const line = `[${this.now().toISOString()}] ${level} ${typeof message === "string" ? message : JSON.stringify(message)}\n`;
    process.stdout.write(`[update] ${line}`);
    try { appendFileSync(this.logPath, line); } catch { /* 日志写不了不该影响升级 */ }
  }
}

/**
 * 解析 electron-builder 的 `latest.yml`。用手写的取字段而不是整棵 YAML：
 * 这份清单的形状是固定的（发布脚本 publish-win.mjs 会逐项核对），校验只关心
 * version / path / sha512 / size 这几个；`files[0].url` 是兜底（老版本 electron-builder 只写它）。
 */
export function parseLatestYml(text: string): FeedEntry | null {
  let doc: unknown;
  try { doc = parseYaml(text); } catch { return null; }
  if (!doc || typeof doc !== "object") return null;
  const root = doc as Record<string, unknown>;
  const version = typeof root.version === "string" ? root.version.trim() : "";
  const files = Array.isArray(root.files) ? root.files : [];
  const first = (files[0] ?? {}) as Record<string, unknown>;
  const file = str(root.path) ?? str(first.url);
  if (!version || !file) return null;
  const releaseNotes = typeof root.releaseNotes === "string" ? root.releaseNotes.trim() : null;
  return {
    version,
    file,
    sha512: str(root.sha512) ?? str(first.sha512),
    size: num(root.size ?? first.size),
    releaseNotes: releaseNotes || null,
  };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * 从可执行文件路径上溯找 `.app` 包：macOS 安装态下 `execPath` 是
 * `<…>/Proto Agent.app/Contents/Resources/app/node/node`，往上第一个以 `.app` 结尾的即是目标。
 * 不猜 `/Applications`（用户可以装在 `~/Applications`、外接卷、或改名）。
 */
export function resolveAppBundle(execPath: string): string | null {
  const parts = path.resolve(execPath).split(path.sep);
  for (let i = parts.length - 1; i > 0; i--) {
    if (parts[i]!.toLowerCase().endsWith(".app")) return parts.slice(0, i + 1).join(path.sep) || path.sep;
  }
  return null;
}

/** 目录可写吗（`/Applications` 对非 admin 用户就是不可写的；不可写就只能降级为手动替换）。 */
async function canWriteDir(dir: string): Promise<boolean> {
  try {
    await access(dir, constants.W_OK);
    return true;
  } catch { return false; }
}

/** 从下载地址里取文件名（接口只给了 `url`、没给 `file` 时的兜底）。 */
function fileFromUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const name = path.basename(decodeURIComponent(new URL(value).pathname));
    return name && name !== "/" ? name : null;
  } catch { return null; }
}

/**
 * 失败原因归一成**代码**（统计口径）：服务端只按桶分组，所以这里不写中文、不带路径、不带版本——
 * 中文消息进 URL 只会变成一堆互不相干的垃圾桶，而这几个桶正是「失败率分原因」的全部内容。
 */
function reasonCode(message: string): string {
  const text = message.toLowerCase();
  const status = /http (\d{3})/.exec(text);
  if (status) return `http_${status[1]}`;
  if (text.includes("sha512")) return "sha512";
  if (text.includes("enospc") || text.includes("no space left")) return "disk_full";
  // 「打不开安装向导 / 起不了升级助手」比它底下那句 EPERM 更能告诉人发生了什么，所以放在权限之前。
  if (text.includes("安装向导") || text.includes("升级助手")) return "install_open";
  if (/eacces|eperm|permission denied/.test(text)) return "no_permission";
  if (text.includes("timeout")) return "timeout";
  if (/fetch failed|enotfound|econnreset|econnrefused|eai_again|certificate/.test(text)) return "net";
  return "other";
}

/** 本机安装标识：随机 16 字节十六进制（32 位）。不含机器码、硬件 ID、账号信息。 */
function randomInstallId(): string {
  return randomBytes(16).toString("hex");
}
function num(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 只比数字段（`0.1.9 < 0.1.10`）。预发布后缀（`-beta.1`）按"同版本"处理：
 * 精简版的通道上不会出现预发布包，为它写一套 semver 规则是没人用的复杂度。
 */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string): number[] => value.trim().replace(/^v/i, "").split(/[-+]/)[0]!.split(".").map((piece) => Number.parseInt(piece, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function sha512Base64(file: string): Promise<string> {
  const hash = createHash("sha512");
  await pipeline(createReadStream(file), hash);
  return hash.digest("base64");
}

/**
 * 找安装包自带的更新源：打包时由 `build.mjs --update-url <url>` 写出的 `update-feed.json`
 * （与后端源码同目录的上一级，即安装根）。**没有就返回 null**，界面据此直说"这个包没带更新源"。
 * 与 Electron 壳同一份文件名与同一套语义，两种包共用一条发布链路。
 */
export async function readBuiltinFeed(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  // 运行期可覆盖打包内置的源：本地 / 私有源 / 内网灰度都靠它（VM 里验证也靠它）。
  const override = env.PROTO_AGENT_UPDATE_URL?.trim();
  if (override) return override;
  try {
    const parsed = JSON.parse(await readFile(path.join(root, "update-feed.json"), "utf8")) as { url?: string };
    return parsed.url?.trim() || null;
  } catch { return null; }
}

/**
 * 读安装包自带的更新接口地址（`update-feed.json` 的 `api`）。**没有就返回 null**：那时只走清单链路，
 * 与从前一模一样。运行期可用 `PROTO_AGENT_UPDATE_API` 覆盖（联调 / 内测指向另一套接口）。
 */
export async function readBuiltinApi(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const override = env.PROTO_AGENT_UPDATE_API?.trim();
  if (override) return override;
  try {
    const parsed = JSON.parse(await readFile(path.join(root, "update-feed.json"), "utf8")) as { api?: string };
    return parsed.api?.trim() || null;
  } catch { return null; }
}

/**
 * 用系统方式打开安装包：**普通窗口、不传任何参数**。
 *
 * - 不传 `/S`：静默安装没有向导页，用户没有任何"确认 / 取消"的机会，出问题时也看不到安装器说什么；
 * - 不传 `/D=`：装到哪里由安装器自己记着（默认就是上次那个目录），不去猜、也不去跟 NSIS 的
 *   "`/D=` 必须是最后一个参数且不能带引号"搏斗；
 * - `detached`：向导不挂在本进程的腿上（后端要退出时不能把它一起收走）；安装器是 GUI 程序，
 *   不新建控制台窗口，所以不会弹黑框。
 */
function openInstaller(installer: string): unknown {
  // 交给系统去「双击」它（Windows 上是 explorer.exe），而不是自己 spawn 安装包本身。
  // 两个理由：① 安装器不再是我们的子进程，后端被请退、或被 `taskkill /T` 连坐时不会把用户
  // 正在点的安装向导一起带走（「点安装 → 程序退出 → 没装成」就是这么来的）；
  // ② explorer 对 GUI 程序的语义与用户手工双击完全一致，SmartScreen/兼容性行为也一样。
  const opener = platform.id === "win32" ? "explorer.exe" : platform.id === "darwin" ? "open" : "xdg-open";
  const child = spawn(opener, [installer], { detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
  return child;
}

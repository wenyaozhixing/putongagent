/**
 * 桌面壳（Electron）暴露给网页的那点能力。
 *
 * 界面本身是后端端口上的**普通网页**：在浏览器 / Linux 上打开时根本没有这层桥，
 * 所以这里一律先问"有没有"，有才用（例如升级面板只在桌面版里出现）。
 * 桥由 `common/desktop/preload.cts` 注入，字段变化要两边一起改。
 */

/** 与 `common/desktop/updater.ts` 的 UpdaterState 同构（这里是渲染层那份）。 */
export interface UpdaterState {
  /** 更新能不能用。false 时看 `reason`——界面照实说，而不是假装在检查。 */
  supported: boolean;
  reason?: string;
  currentVersion: string;
  feedUrl: string | null;
  status: "idle" | "checking" | "latest" | "available" | "downloading" | "ready" | "installing" | "skipped" | "error" | "failed";
  availableVersion?: string;
  /** 这一版都改了什么（源上 latest.yml 的 releaseNotes，没有就不显示；由产品写）。 */
  releaseNotes?: string;
  percent?: number;
  lastCheckAt?: string;
  skippedVersion?: string | null;
  error?: string;
  /** 没装成的版本与原因（status === "failed" 时读：界面照实说，不自动重试）。 */
  failedVersion?: string;
  failedReason?: string;
  /** 上一次装完的结果；成功也记，用于「上次升级」那句。 */
  lastResult?: { from: string; to: string; ok: boolean; at: string };
  /** 是否上报更新事件（用户可关；老壳没有这道手续时为 undefined）。 */
  reporting?: boolean;
  /**
   * 「安装」在本机是什么形态：`wizard` = 弹系统安装向导（Windows）、`restart` = 自己退出换包再拉起（macOS）、
   * `manual` = 只能用户手动拖拽（安装位置不可写 / 包不是 zip）。界面据它换文案。
   */
  installMode?: "wizard" | "restart" | "manual";
  /** 「这一步要你做什么」——只在 `installMode === "manual"` 时有内容。 */
  installHint?: string;
  logPath: string;
}

export interface UpdaterBridge {
  get(): Promise<UpdaterState>;
  /** 检查有没有新版本。**只报告**（有新版时 status=available），不自己下载。 */
  check(): Promise<UpdaterState>;
  /** 把检查到的那一版下载下来。老壳（Electron 线）没有这道手续：它检查完自己下。 */
  download?(): Promise<UpdaterState>;
  install(): Promise<void>;
  skip(version: string | null): Promise<UpdaterState>;
  /** 关掉 / 重新打开更新事件上报（隐私开关）。老壳（Electron 线）没这道手续，所以是可选的。 */
  setReporting?(enabled: boolean): Promise<UpdaterState>;
  openLog(): Promise<void>;
  onState(handler: (state: UpdaterState) => void): () => void;
}

/**
 * 安装态桌面版（Windows 精简包）的升级桥：**不打 IPC**，直接读同源的 `/api/desktop/update`。
 *
 * 上面那层桥由 `preload.cts` 注入，只有 Electron 才有；精简版用的是系统 Edge + 一个普通后端
 * （省掉 300MB 内核），但升级逻辑在后端里（见 `common/server/desktop-update.ts`），界面与后端
 * 同源，所以同一组动作换成 HTTP 就成立了。
 *
 * 状态用轮询而不是 SSE：升级的变化是分钟级的，一条轮询请求几毫秒；面板关掉就停，不占长连接。
 */
export function createHttpUpdater(): UpdaterBridge {
  const call = async <T = UpdaterState>(path: string, body?: unknown): Promise<T> => {
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      // 错误体同样套在 `{ data: { error } }` 里（见 server/http.ts 的 send）。
      try {
        const body = JSON.parse(text) as { data?: { error?: string }; error?: string };
        message = body.data?.error ?? body.error ?? message;
      } catch { /* 非 JSON 错误体就用状态码 */ }
      throw new Error(message);
    }
    // **必须拆掉 `{ data }` 信封**（服务端所有 JSON 都这么包，见 server/http.ts 的 send）：
    // 不拆等于拿到一个 `{ data: {…} }`，`supported` / `currentVersion` 全成了 undefined——
    // 界面于是在**能升级的机器上**显示「这台机器上无法在线升级。」、当前版本空白、一个按钮都不给。
    // `?? parsed` 是对老形态的宽容（真收到裸状态时也认）。
    const parsed = JSON.parse(text) as UpdaterState & { data?: UpdaterState };
    return (parsed.data ?? parsed) as T;
  };
  return {
    get: () => call("/api/desktop/update"),
    check: () => call("/api/desktop/update/check", {}),
    download: () => call("/api/desktop/update/download", {}),
    install: async () => { await call("/api/desktop/update/install", {}); },
    skip: (version) => call("/api/desktop/update/skip", { version }),
    setReporting: (enabled) => call("/api/desktop/update/reporting", { enabled }),
    openLog: async () => { await call<{ path: string }>("/api/desktop/update/open-log", {}); },
    // 每 3 秒拉一次快照；卸载时停掉。失败不弹错——断网那几秒不该在界面上留一堆红字。
    onState: (handler) => {
      const timer = window.setInterval(() => { void call("/api/desktop/update").then(handler).catch(() => undefined); }, 3000);
      return () => window.clearInterval(timer);
    },
  };
}

interface DesktopBridge {
  openExternal(url: string): Promise<void>;
  quit(): Promise<void>;
  /** 开关开发者工具（只有壳里才有；浏览器里按 F12）。 */
  toggleDevTools?(): Promise<void>;
  updater?: UpdaterBridge;
}

/** 桌面壳的桥；浏览器里打开时是 null。 */
export function desktop(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { protoAgentDesktop?: DesktopBridge }).protoAgentDesktop ?? null;
}

/**
 * 精简版（系统 Edge + 后端，没有 preload 桥）里「退出本程序」那条路。
 *
 * 同一组能力有两种实现（与升级桥同一套思路）：Electron 里走 preload 的 `quit`，精简版里走
 * 同源 `POST /api/desktop/quit` —— 后端只是写一张 `<数据目录>/quit.requested` 纸条，关窗 / 停后端 /
 * 退托盘由启动器做（`common/desktop/lite/launcher.js`）。
 *
 * 接口只在精简版启动器在跑时存在（`/api/platform` 的 `launcher`）。没装/不该装就不该有一个
 * 按下去没反应的按钮，所以调用方要先看那个字段。
 */
export async function requestLauncherQuit(): Promise<void> {
  const response = await fetch("/api/desktop/quit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

import { platform } from "../../../platforms/index.js";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { applyOutboundNetwork } from "../../engine/runtime/network.js";
import { normalizeProxyUrl, type NetworkStore } from "../../engine/network/store.js";
import { applyPlatformDefaults } from "../../engine/defaults/store.js";
import { isSkin, SKINS } from "../../engine/appearance/store.js";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";

/**
 * 平台的只读信息，供「设置」页展示：版本、进程，以及用户资产落在哪几个目录。
 *
 * 只读是刻意的。这里几乎全部由**启动期**决定——数据根来自 `PROTO_AGENT_HOME` / 平台数据目录，
 * 启用哪些运行时来自 `RUNTIME_PROVIDERS` / `RUNTIME_*`——运行期都改不了。设置页据此如实展示，
 * 而不是摆一排点了没反应的开关；提示"改这些要重启"比给一个假的输入框有用。
 */
export function createPlatformRoutes(deps: ApiDependencies): Route[] {
  const routes: Route[] = [
    { method: "GET", path: "/api/platform", handler: async () => ({
      version: deps.platformInfo?.version ?? null,
      node: process.version,
      os: platform.id,
      pid: process.pid,
      port: typeof deps.port === "function" ? deps.port() : deps.port ?? null,
      repoRoot: deps.platformInfo?.repoRoot ?? null,
      // 主目录只用于**界面脱敏**（`/home/<用户名>/…` → `~/…`，见 `common/ui/src/path-display.ts`）。
      // 它本身不是机器标识，也不参与任何路径拼接：真正的路径仍由服务端给出。
      home: os.homedir(),
      dataRoot: deps.platformInfo?.dataRoot ?? null,
      agentsRoot: deps.platformInfo?.agentsRoot ?? null,
      runtimeRoot: deps.platformInfo?.runtimeRoot ?? null,
      uiDir: deps.uiDir ?? null,
      buildId: deps.platformInfo?.buildId ?? null,
      // 精简包：只有一个运行时。界面据此**彻底隐藏**「运行时」这一层（选择器、目录页、诊断行），
      // 因为对用户来说不存在第二个选项——摆一个只用来看的选择器只是噪声。
      lite: deps.runtimeProfile.lite ?? false,
      // 安装态桌面版：界面据此把「升级」段摆出来（页面上直接读同源的 `/api/desktop/update`）。
      // 浏览器 / 源码检出里没有这条接口，面板就不出现——而不是出现一个点了没反应的按钮。
      desktopUpdate: Boolean(deps.desktopUpdate),
      // 精简版启动器在跑：界面据此把「不同意，退出」做成**真按钮**（POST `/api/desktop/quit`）。
      // 没有启动器（源码检出 / 浏览器）时一律为 false，首启门就只能给一句说明。
      launcher: Boolean(deps.launcher),
      // 机器上没有 git（启动降级）：界面据此挂一条明确提示，而不是让"版本历史是空的、派生点了报错"
      // 变成用户面前无解的现象。null = 上层没提供（测试），界面当作"不提示"。
      gitAvailable: deps.platformInfo?.gitAvailable ?? null,
    }) },
  ];
  if (deps.defaults) routes.push(...createDefaultsRoutes(deps));
  if (deps.appearance) routes.push(...createAppearanceRoutes(deps));
  if (deps.runtimeCommands) routes.push(...createRuntimeCommandRoutes(deps));
  if (deps.network) routes.push(...createNetworkRoutes(deps.network));
  routes.push(...createLegalRoutes(deps));
  return routes;
}

/**
 * 「关于 / 开源许可」要用的两条本机接口。
 *
 * - `GET /api/legal/notice`：把**随包的** `NOTICE` 原样交给界面。清单由
 *   `common/scripts/compliance.mjs` 在打包时扫真正进包的 `node_modules` 现算，少扫一棵树就是漏报，
 *   所以这里绝不能给界面另写一份静态清单——读文件才与这一包实际装进去的东西一致。
 *   源码检出/开发环境里没有 NOTICE，就如实回 `available: false`（界面据此说明情况，而不是报错）。
 * - `GET /api/legal/acceptance` / `PUT /api/legal/acceptance`：用户「同意过哪一版条款」。
 *   **存在数据目录里**（`<dataRoot>/legal-acceptance.json`），不存在 `localStorage`：后者的 origin 带端口，
 *   换 `API_PORT`、清站点数据、换浏览器都会让记录凭空消失，而那在合规上不是体验问题。
 *   界面侧的 `localStorage` 只是缓存（读到服务端结果后覆盖）。
 * - `POST /api/platform/open-data-dir`：在文件管理器里打开数据目录。
 *   **只认固定目标**（请求里只能传 `target: "data"`，路径由服务端自己拼）：一个能打开任意路径的
 *   本机接口，等于给任意网页开了一个“在用户桌面上弹东西”的口子，没必要。
 * - `POST /api/desktop/quit`：**退出整个应用**（仅限精简版启动器在跑时）。
 *   精简包没有 preload 桥，界面是个普通网页，而「不同意条款」在法律上必须能真的退出去；
 *   启动器本来就有一个纸条通道（`<dataRoot>/quit.requested`，托盘菜单「退出」和安装器都走它），
 *   所以这里只负责写那张纸条，关窗/停后端/收托盘由启动器做（见 `common/desktop/lite/launcher.js`）。
 *   没有启动器时**不注册**：给源码检出 / 浏览器一个按钮，按下去只会转到一句 404。
 */
function createLegalRoutes(deps: ApiDependencies): Route[] {
  const routes: Route[] = [
    {
      method: "GET",
      path: "/api/legal/notice",
      handler: async () => {
        const root = deps.platformInfo?.repoRoot;
        if (!root) return { available: false, text: null, path: null };
        const file = path.join(root, "NOTICE");
        try {
          const text = await readFile(file, "utf8");
          return { available: true, text, path: file };
        } catch {
          // 没有这个文件不是错误：源码检出、精简构建都可能没带（界面会说明是哪个原因）。
          return { available: false, text: null, path: null };
        }
      },
    },
    {
      method: "POST",
      path: "/api/platform/open-data-dir",
      handler: async ({ request }) => {
        const body = await readJson(request);
        if (body.target !== undefined && body.target !== "data") throw new ApiError(400, "只支持打开数据目录（target: data）");
        const dir = deps.platformInfo?.dataRoot;
        if (!dir) throw new ApiError(400, "这个环境没有数据目录可打开（数据目录由启动时的 PROTO_AGENT_HOME 决定）");
        openInFileManager(dir);
        return { ok: true, path: dir };
      },
    },
  ];
  // 退出应用：只在启动器在跑时存在。写纸条而不是直接 `process.exit()`——后端退出不等于应用退出
  // （启动器会把后端起回来），纸条才是启动器认识的那个信号。
  if (deps.launcher) {
    routes.push({
      method: "POST",
      path: "/api/desktop/quit",
      handler: async () => {
        const dir = deps.platformInfo?.dataRoot;
        if (!dir) throw new ApiError(400, "这个环境没有数据目录（数据目录由启动时的 PROTO_AGENT_HOME 决定）");
        // 文件名与启动器的 `QUIT_FILE` 必须一致（`<数据目录>/quit.requested`）。
        await writeFile(path.join(dir, "quit.requested"), `api ${new Date().toISOString()}\n`, "utf8");
        return { ok: true };
      },
    });
  }
  // 记录接口只在装配了 store 时存在（工作流 CLI / 测试不必构造数据目录）。
  if (deps.legalAcceptance) {
    const store = deps.legalAcceptance;
    routes.push(
      {
        method: "GET",
        path: "/api/legal/acceptance",
        handler: async () => ({ acceptance: await store.get(), path: store.path }),
      },
      {
        method: "PUT",
        path: "/api/legal/acceptance",
        handler: async ({ request }) => {
          const body = await readJson(request);
          try {
            const record = await store.save({ ...body, platform: body.platform ?? platform.id });
            return { acceptance: record, path: store.path };
          } catch (error) {
            throw new ApiError(400, error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }
  return routes;
}

/** 交给系统的文件管理器。失败（无桌面环境、命令不存在）只进日志，不堵请求。 */
function openInFileManager(dir: string): void {
  const command = platform.id === "win32" ? "explorer.exe" : platform.id === "darwin" ? "open" : "xdg-open";
  try {
    const child = spawn(command, [dir], { detached: true, stdio: "ignore" });
    child.on("error", (error) => console.warn(`[warn] 打不开数据目录（${command}）：${error.message}`));
    child.unref();
  } catch (error) {
    console.warn(`[warn] 打不开数据目录（${command}）：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 运行时二进制的绝对路径：`GET` 报当前设置，`POST` 存下。
 *
 * `/api/platform` 一直说的是「这些由启动期决定，改了要重启」—— 这里把它变成一个真能改的口子：
 * 桌面图标 / 开机自启拉起的进程，PATH 往往不含用户自己装的 node、nvm、bun 目录，于是走该运行时的
 * 智能体整批起不来，界面只显示「agent 报错」。存下一个绝对路径就不必再去改启动脚本了。
 *
 * 生效时机是**下一次启动**（适配器只在构造时拿一次命令），所以响应里带 `restartRequired` 让
 * 前端能如实提示，而不是假装改完就生效。
 */
function createRuntimeCommandRoutes(deps: ApiDependencies): Route[] {
  const store = deps.runtimeCommands!;
  const payload = () => ({ commands: store.read(), known: deps.runtimes.names(), restartRequired: true });
  return [
    { method: "GET", path: "/api/runtime-commands", handler: payload },
    {
      method: "POST",
      path: "/api/runtime-commands",
      handler: async ({ request }) => {
        const body = await readJson(request);
        const value = body.commands;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "commands 必须是一个对象");
        const known = new Set(deps.runtimes.names());
        for (const [runtime, command] of Object.entries(value as Record<string, unknown>)) {
          if (!known.has(runtime)) throw new ApiError(400, `未知运行时：${runtime}`);
          if (command === undefined || command === null || command === "") continue;
          // 相对路径在桌面启动下的 cwd 里根本不可靠——这个口子存在的意义就是绝对路径，拒得早比错得晚好。
          if (typeof command !== "string" || !path.isAbsolute(command.trim())) throw new ApiError(400, `${runtime} 的路径必须是绝对路径`);
        }
        await store.save(value as Record<string, string>);
        return payload();
      },
    },
  ];
}

/**
 * 全平台皮肤：`GET` 报当前皮肤 + 可选列表（前端据它渲染选用器）；`POST` 存下。
 *
 * 皮肤只是前端的一层 CSS 变量，服务端不渲染任何东西，所以这里只做"是不是已知皮肤"这一条校验
 * —— 存一个谁也不认识的值，只会让页面默默回到默认，那不如直接 400 说清楚。
 */
function createAppearanceRoutes(deps: ApiDependencies): Route[] {
  const payload = () => ({ ...deps.appearance!.read(), skins: SKINS });
  return [
    { method: "GET", path: "/api/appearance", handler: payload },
    {
      method: "POST",
      path: "/api/appearance",
      handler: async ({ request }) => {
        const body = await readJson(request);
        if (!isSkin(body.skin)) throw new ApiError(400, `未知皮肤：${String(body.skin)}`);
        await deps.appearance!.save({ skin: body.skin });
        return payload();
      },
    },
  ];
}

/**
 * 全平台默认运行时与模型：`GET` 报当前生效值 + 启动期那组（用来区分"改过"与"没改过"）；
 * `POST` 存下并**立刻**写回共享的 profile——新建会话、新建智能体、定时任务、渠道、Workflow
 * 的兜底默认都读它，所以改完马上生效，不用重启。
 *
 * 校验只做必要的：运行时必须是本进程注册过的（否则新会话会绑到一个不存在的 runtime 上，
 * 第一次发送就报错）；模型不做白名单——运行时的模型清单要探活才有，且用了不存在的模型
 * 会由该运行时自己报错，比在这里拦更有用。
 */
function createDefaultsRoutes(deps: ApiDependencies): Route[] {
  const payload = () => ({
    runtime: deps.runtimeProfile.provider,
    model: deps.runtimeProfile.model ?? "",
    startup: deps.startupDefaults ?? null,
  });
  return [
    { method: "GET", path: "/api/defaults", handler: payload },
    {
      method: "POST",
      path: "/api/defaults",
      handler: async ({ request }) => {
        const body = await readJson(request);
        const runtime = typeof body.runtime === "string" ? body.runtime.trim() : "";
        if (!runtime) throw new ApiError(400, "runtime 必须是字符串");
        if (!deps.runtimes.has(runtime)) throw new ApiError(400, `运行时未注册：${runtime}`);
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (model.length > 200) throw new ApiError(400, "model 过长");
        const saved = await deps.defaults!.save({ runtime, model });
        console.log(`[defaults] platform default runtime: ${applyPlatformDefaults(deps.runtimeProfile, deps.runtimes, saved)}`);
        return payload();
      },
    },
  ];
}

/**
 * 出站网络（代理）配置。`GET` 报当前值，`POST` 保存后**立即重装 dispatcher**——代理是进程级设置，
 * 存完不重启也要马上生效（否则用户以为改了个假开关）。缺省（无 `network` store）时这两条路由不注册。
 */
function createNetworkRoutes(store: NetworkStore): Route[] {
  return [
    { method: "GET", path: "/api/network", handler: () => store.get() },
    {
      method: "POST",
      path: "/api/network",
      handler: async ({ request }) => {
        const body = await readJson(request);
        if (body.proxy !== undefined && typeof body.proxy !== "string") throw new ApiError(400, "proxy 必须是字符串");
        let proxy: string;
        try {
          proxy = normalizeProxyUrl(body.proxy);
        } catch (error) {
          throw new ApiError(400, error instanceof Error ? error.message : String(error));
        }
        const noProxy = typeof body.noProxy === "string" ? body.noProxy.trim() : "";
        const saved = await store.save({ proxy, noProxy });
        // 立即生效：重装全局 dispatcher（loopback 由网络层自动补进 no_proxy）。
        const effective = applyOutboundNetwork(saved);
        console.log(`[net] outbound: ${effective}`);
        return { ...saved, effective };
      },
    },
  ];
}

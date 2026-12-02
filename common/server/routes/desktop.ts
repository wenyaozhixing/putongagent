import { spawn } from "node:child_process";
import { platform } from "../../../platforms/index.js";
import type { DesktopUpdater } from "../desktop-update.js";
import { readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";

/**
 * 桌面安装版（Windows 精简包）的自升级接口。
 *
 * 只在**安装态桌面壳**里注册（启动器设了 `PROTO_AGENT_DESKTOP=1`）：源码检出 / Linux / 浏览器里
 * 根本不存在"安装目录"可换，摆一套点了没用的按钮只会让人以为功能坏了（见 `desktop-update.ts`）。
 *
 * 界面读的是 `GET`（轮询快照），四个动作各一条 POST（检查 / 下载 / 安装 / 跳过）。**没有 SSE**：升级状态变化慢（分钟级），
 * 而一条轮询请求是几毫秒——为它引一条长连接不值得。
 */
export function createDesktopRoutes(updater: DesktopUpdater): Route[] {
  return [
    { method: "GET", path: "/api/desktop/update", handler: () => updater.snapshot() },
    // 手点「检查更新」：只报结果（status=available），下不下载由用户在弹窗里点（见下一条）。
    { method: "POST", path: "/api/desktop/update/check", handler: () => updater.check(true) },
    {
      method: "POST",
      path: "/api/desktop/update/download",
      handler: () => updater.download(),
    },
    {
      method: "POST",
      path: "/api/desktop/update/install",
      handler: async () => {
        await updater.install();
        return updater.snapshot();
      },
    },
    {
      method: "POST",
      path: "/api/desktop/update/skip",
      handler: async ({ request }) => {
        const body = await readJson(request);
        const version = typeof body.version === "string" ? body.version : null;
        return updater.skip(version);
      },
    },
    {
      method: "POST",
      path: "/api/desktop/update/reporting",
      // 关掉 / 重新打开更新事件上报（隐私承诺：默认开、用户可关）。只影响统计，不影响检查与下载，
      // 也不影响“能不能升级”——关掉之后只是检查请求不再带安装标识。
      handler: async ({ request }) => {
        const body = await readJson(request);
        return updater.setReporting(body.enabled !== false);
      },
    },
    {
      method: "POST",
      path: "/api/desktop/update/open-log",
      // 「打开升级日志」：Windows 上用资源管理器选中那个文件；别的平台只把路径回给界面，
      // 不假装能打开一个我们打不开的东西。
      handler: () => {
        if (platform.id === "win32") {
          try {
            spawn("explorer.exe", [`/select,${updater.logPath}`], { detached: true, stdio: "ignore" }).unref();
          } catch { /* 打不开资源管理器不影响"日志在哪"这件事 */ }
        } else if (platform.id === "darwin") {
          // macOS 上在同一目录里还有一份 `helper.log`（换包助手写的）：在 Finder 里选中主日志，
          // 两份日志就看得到、也能直接拖出去反馈。
          try {
            spawn("open", ["-R", updater.logPath], { detached: true, stdio: "ignore" }).unref();
          } catch { /* 同上 */ }
        }
        return { path: updater.logPath };
      },
    },
  ];
}

export function desktopRoutesFor(deps: ApiDependencies): Route[] {
  return deps.desktopUpdate ? createDesktopRoutes(deps.desktopUpdate) : [];
}

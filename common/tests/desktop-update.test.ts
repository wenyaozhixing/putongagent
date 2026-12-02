import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareVersions, DesktopUpdater, parseLatestYml, resolveAppBundle } from "../server/desktop-update.js";

/**
 * 安装态桌面版的自升级（`common/server/desktop-update.ts`）。
 *
 * 这条链路以前在精简包里**根本不存在**（升级逻辑跟着 Electron 一起没了），所以这里把每一环都钉住：
 * 清单解析、版本比较、下载、sha512 校验、跳过、以及「安装」这一步只是把安装包用系统方式打开。
 * 真跑一遍 HTTP 源（本机起一个静态服务），不 mock fetch —— 下载 + 校验是最容易出错的一段。
 */
const dirs: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix = "desktop-update-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** 一个静态源：/latest.yml + /<安装包名>，跟 OSS 上的结构一样。 */
async function feed(options: { version?: string; installer?: Buffer; sha512?: string; filename?: string } = {}): Promise<{ url: string; installer: Buffer; filename: string }> {
  const installer = options.installer ?? Buffer.from("pretend this is a 24MB installer");
  const filename = options.filename ?? `Proto Agent Setup ${options.version ?? "0.1.30"}.exe`;
  const sha512 = options.sha512 ?? createHash("sha512").update(installer).digest("base64");
  const yml = [
    `version: ${options.version ?? "0.1.30"}`,
    "files:",
    `  - url: ${filename}`,
    `    sha512: ${sha512}`,
    `    size: ${installer.length}`,
    `path: ${filename}`,
    `sha512: ${sha512}`,
    "releaseDate: '2026-10-16T00:00:00.000Z'",
    "releaseNotes: |",
    "  修好了启动器把后端一起带走的问题。",
    "",
  ].join("\n");
  const server = createServer((request, response) => {
    if (request.url === "/latest.yml") {
      response.writeHead(200, { "content-type": "text/yaml" });
      response.end(yml);
      return;
    }
    if (decodeURIComponent(request.url ?? "") === `/${filename}`) {
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(installer.length) });
      response.end(installer);
      return;
    }
    response.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("no port");
  return { url: `http://127.0.0.1:${address.port}`, installer, filename };
}

function updater(
  url: string | null,
  currentVersion = "0.1.20",
  dir = tempDir(),
  installRoot?: string,
  hooks: { spawnInstaller?: (installer: string) => unknown; apiUrl?: string } = {},
): DesktopUpdater {
  // platform 注入 win32：这段逻辑只对 Windows 安装态生效，测试机是 Linux。
  return new DesktopUpdater({ currentVersion, feedUrl: url, dir, platform: "win32", ...(installRoot ? { installRoot } : {}), ...hooks });
}

/** 下载缓存的新布局：每个版本一个目录（`updates/<version>/<安装包>`）。 */
function staged(dir: string, version: string, filename: string): string {
  return path.join(dir, "updates", version, filename);
}

/**
 * 检查 + 下载。现在这两件事是分开的：检查只报结果（`available`），
 * 下不下载由用户在弹窗里点（`download`）。
 */
async function checkAndDownload(update: DesktopUpdater) {
  const checked = await update.check(true);
  expect(checked.status).toBe("available");
  return update.download();
}

describe("更新清单解析", () => {
  it("读出 version / path / sha512 / size / releaseNotes", () => {
    const entry = parseLatestYml("version: 0.1.30\nfiles:\n  - url: a.exe\n    sha512: AAA\n    size: 5\npath: a.exe\nsha512: AAA\nreleaseNotes: hello\n");
    expect(entry).toEqual({ version: "0.1.30", file: "a.exe", sha512: "AAA", size: 5, releaseNotes: "hello" });
  });

  // 老版本 electron-builder 只在 files[0].url 里写文件名，缺 path 不算"清单坏了"。
  it("缺 path 时回退到 files[0].url", () => {
    expect(parseLatestYml("version: 1.0.0\nfiles:\n  - url: b.exe\n")?.file).toBe("b.exe");
  });

  it("缺 version / 文件名的清单直接判坏（宁可报错，也不要拿一份读不懂的清单去比对版本）", () => {
    expect(parseLatestYml("files:\n  - url: a.exe\n")).toBeNull();
    expect(parseLatestYml("version: 1.0.0\n")).toBeNull();
    expect(parseLatestYml("不是 yaml: [")).toBeNull();
  });

  it("版本比较按数字段（0.1.9 < 0.1.10）", () => {
    expect(compareVersions("0.1.10", "0.1.9")).toBe(1);
    expect(compareVersions("v0.1.10", "0.1.10")).toBe(0);
    expect(compareVersions("0.2.0", "0.1.99")).toBe(1);
    expect(compareVersions("0.1.20", "0.1.20-beta.1")).toBe(0);
  });
});

describe("升级流程", () => {
  it("没带更新源：明确说不支持，而不是假装在检查", async () => {
    const state = updater(null).snapshot();
    expect(state.supported).toBe(false);
    expect(state.reason).toContain("没有带更新源");
  });

  it("非 Windows 也不是 macOS（如 Linux）：直说不支持（安装目录只对这两个平台的包存在）", () => {
    const state = new DesktopUpdater({ currentVersion: "0.1.20", feedUrl: "https://example.test/", dir: tempDir(), platform: "linux" }).snapshot();
    expect(state.supported).toBe(false);
    expect(state.reason).toContain("Windows");
    expect(state.reason).toContain("macOS");
  });

  it("源上没新版本 → latest，并记下上次检查时间", async () => {
    const source = await feed({ version: "0.1.20" });
    const update = updater(source.url);
    const state = await update.check(true);
    expect(state.status).toBe("latest");
    expect(state.lastCheckAt).toBeTruthy();
    expect(state.availableVersion).toBeUndefined();
  });

  it("检查到新版本 → 只报告（available），自己一个字节都不下", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const state = await updater(source.url, "0.1.20", dir).check(true);
    expect(state.status).toBe("available");
    expect(state.availableVersion).toBe("0.1.21");
    expect(state.releaseNotes).toContain("启动器");
    // 下不下载由用户在弹窗里点：检查阶段不能落任何包（自动检查同样只报告）。
    expect(existsSync(path.join(dir, "updates", "0.1.21"))).toBe(false);
  });

  it("用户点「下载」→ 下载、校验、落盘、状态 ready，并记住 pending（重启后仍是已就绪）", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const state = await checkAndDownload(updater(source.url, "0.1.20", dir));
    expect(state.status).toBe("ready");
    expect(state.availableVersion).toBe("0.1.21");
    expect(state.percent).toBe(100);
    expect(state.releaseNotes).toContain("启动器");
    const installer = staged(dir, "0.1.21", source.filename);
    expect(readFileSync(installer).equals(source.installer)).toBe(true);
    // 每个版本一个目录，并留一份清单：重启后能对账（谁下的、校验值、下载时间）。
    expect(existsSync(path.join(dir, "updates", "0.1.21", "manifest.json"))).toBe(true);

    // 换一个进程（模拟"装了新版前先重启了"）：load() 之后应回到"已就绪"，而不是"没检查过"。
    const restored = await updater(source.url, "0.1.20", dir).load();
    expect(restored.status).toBe("ready");
    expect(restored.availableVersion).toBe("0.1.21");
  });

  it("只检查、没下载就重启 → 重启后仍显示「有新版本」，而不是「没检查过」", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    await updater(source.url, "0.1.20", dir).check(true);
    // 状态文件里记下的是「源上有哪一版」，不是一张下载完成的凭证。
    const restored = await updater(source.url, "0.1.20", dir).load();
    expect(restored.status).toBe("available");
    expect(restored.availableVersion).toBe("0.1.21");
  });

  it("没检查过就点「下载」→ 说清楚要先检查", async () => {
    await expect(updater(null).download()).rejects.toThrow("先检查更新");
  });

  it("安装包与清单里的 sha512 对不上 → 报错并丢掉这个包（不在用户机器上留半个包）", async () => {
    const source = await feed({ version: "0.1.21", sha512: "AAAA" });
    const dir = tempDir();
    const update = updater(source.url, "0.1.20", dir);
    await update.check(true);
    await expect(update.download()).rejects.toThrow("sha512");
    const state = update.snapshot();
    expect(state.status).toBe("error");
    expect(state.error).toContain("sha512");
    expect(existsSync(`${staged(dir, "0.1.21", source.filename)}.part`)).toBe(false);
    expect(existsSync(staged(dir, "0.1.21", source.filename))).toBe(false);
  });

  it("取清单失败（404）→ error，且不留下任何下载文件", async () => {
    const source = await feed();
    const update = updater(`${source.url}/nope`);
    const state = await update.check(true);
    expect(state.status).toBe("error");
    expect(state.error).toContain("404");
  });

  it("装完没撕纸条（状态里还挂着这一版）→ load 时清掉，不再显示「已就绪」", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    await checkAndDownload(updater(source.url, "0.1.20", dir));
    const installer = staged(dir, "0.1.21", source.filename);
    expect(existsSync(installer)).toBe(true);

    // 升级成功、进程重启，本地已经是 0.1.21 了——但状态文件里 pending 还在。
    const next = await updater(source.url, "0.1.21", dir).load();
    expect(next.status).not.toBe("ready");
    expect(next.availableVersion).toBeUndefined();
    // 残留的安装包也要清掉：不然几十 MB 一直躺在用户硬盘上，且每次开机都会问一遍。
    expect(existsSync(installer)).toBe(false);
  });

  it("同一版本已经下好 → 再检查一次直接复用，不重新下载", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const update = updater(source.url, "0.1.20", dir);
    const first = await checkAndDownload(update);
    expect(first.status).toBe("ready");
    const downloadedAt = readFileSync(staged(dir, "0.1.21", source.filename)).length;

    // 用户又点了一次「检查更新」：包还在硬盘上，不该把 60MB 再拖一遍（0.1.49 实测拖了两遍）。
    const second = await update.check(true);
    expect(second.status).toBe("ready");
    expect(second.availableVersion).toBe("0.1.21");
    expect(readFileSync(staged(dir, "0.1.21", source.filename)).length).toBe(downloadedAt);
  });

  it("跳过的版本不再下载；取消跳过能回到可用状态", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const update = updater(source.url, "0.1.20", dir);
    await update.skip("0.1.21");
    const skipped = await update.check(true);
    expect(skipped.status).toBe("skipped");
    expect(existsSync(staged(dir, "0.1.21", source.filename))).toBe(false);

    await update.skip(null);
    const again = await checkAndDownload(update);
    expect(again.status).toBe("ready");
  });

  it("「安装」= 用系统方式打开下载好的安装包（不静默、不带参数），装不装由向导里的用户决定", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const opened: string[] = [];
    const update = updater(source.url, "0.1.20", dir, undefined, { spawnInstaller: (installer) => { opened.push(installer); } });
    await checkAndDownload(update);
    await update.install();
    expect(opened).toEqual([staged(dir, "0.1.21", source.filename)]);
    // 没有「待装纸条」：升级意图就是"这一版已经下好了"，不需要第二个文件来表达。
    expect(existsSync(path.join(dir, "updates", "install.requested"))).toBe(false);
    // 版本号还没变，但状态是「已交给安装向导」——不再回到 ready：界面据此禁用「安装」按钮，
    // 避免用户连点 spawn 出好几个安装器；同时它也是「向导真的起来了」这件事的唯一凭据。
    expect(update.snapshot().status).toBe("installing");
  });

  it("内存里没有下载记录（重启 / 多个后端共读状态文件）也照样能装：按磁盘现场找回待装包", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const first = updater(source.url, "0.1.20", dir);
    await checkAndDownload(first);
    // 新实例**不调 load()**：内存里的「已下载」是空的，硬盘上那个包是唯一线索。
    const opened: string[] = [];
    const second = updater(source.url, "0.1.20", dir, undefined, { spawnInstaller: (installer) => { opened.push(installer); } });
    await second.install();
    expect(opened).toEqual([staged(dir, "0.1.21", source.filename)]);
    expect(second.snapshot().status).toBe("installing");
  });

  it("没下载完就点安装 → 报错", async () => {
    await expect(updater(null).install()).rejects.toThrow("没有已下载好");
  });

  it("安装包被手工删了 → 点安装说清楚要重新下载，并把待装标记清掉", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const update = updater(source.url, "0.1.20", dir, undefined, { spawnInstaller: () => { throw new Error("不该被调用"); } });
    await checkAndDownload(update);
    rmSync(staged(dir, "0.1.21", source.filename), { force: true });
    await expect(update.install()).rejects.toThrow("安装包不见了");
    expect(update.snapshot().status).not.toBe("ready");
  });

  it("系统根本打不开这个安装包（spawn 抛错）→ 报错，待装包留着好让用户再试", async () => {
    const source = await feed({ version: "0.1.21" });
    const dir = tempDir();
    const update = updater(source.url, "0.1.20", dir, undefined, { spawnInstaller: () => { throw new Error("EPERM：被安全软件拦了"); } });
    await checkAndDownload(update);
    await expect(update.install()).rejects.toThrow("打开安装向导失败");
    expect(existsSync(staged(dir, "0.1.21", source.filename))).toBe(true);
    // 打不开就必须**说出来**：状态置 failed、界面把原因显示给用户，而不是像以前那样一声不响地
    // 停在「已就绪」上——那正是「点了安装，什么都没发生」的根源。
    expect(update.snapshot().status).toBe("failed");
    expect(update.snapshot().failedReason).toContain("打开安装向导失败");
  });

  it("安装包文件名里有空格也能取到（走 URL 编码）", async () => {
    const source = await feed({ version: "0.1.21", filename: "Proto Agent Setup 0.1.21.exe" });
    const state = await checkAndDownload(updater(source.url, "0.1.20"));
    expect(state.status).toBe("ready");
  });
});

describe("启动时对账（load）", () => {
  /** 造一个"下过一版、现在装着 installed"的现场：安装目录里有 package.json，状态文件里有 pending。 */
  function scene(installed: string, pendingVersion = "0.1.21"): { dir: string; installRoot: string; installer: string } {
    const dir = tempDir("desktop-reconcile-");
    const installRoot = path.join(dir, "install");
    mkdirSync(installRoot, { recursive: true });
    writeFileSync(path.join(installRoot, "package.json"), JSON.stringify({ version: installed }), "utf8");
    const installer = path.join(dir, "updates", pendingVersion, "setup.exe");
    mkdirSync(path.dirname(installer), { recursive: true });
    writeFileSync(installer, "x", "utf8");
    writeFileSync(path.join(dir, "updater-state.json"), JSON.stringify({ pending: { version: pendingVersion, installer } }), "utf8");
    return { dir, installRoot, installer };
  }

  it("装着的那一版已经追上了待装版本 → 升级成功：清待装、删旧包、记一笔结果", async () => {
    const { dir, installRoot } = scene("0.1.21");
    const state = await updater("https://example.test/", "0.1.21", dir, installRoot).load();
    expect(state.status).toBe("idle");
    expect(state.availableVersion).toBeUndefined();
    expect(state.lastResult).toMatchObject({ to: "0.1.21", ok: true });
    expect(existsSync(path.join(dir, "updates", "0.1.21"))).toBe(false);
  });

  it("用户在向导里点了取消（版本没变）→ 回到「已就绪」，包留着，不编出一个失败", async () => {
    const { dir, installRoot, installer } = scene("0.1.20");
    const state = await updater("https://example.test/", "0.1.20", dir, installRoot).load();
    expect(state.status).toBe("ready");
    expect(state.availableVersion).toBe("0.1.21");
    expect(existsSync(installer)).toBe(true);
  });

  it("状态文件损坏 → 备份成 .corrupt 并按磁盘现场重建，不当成「从没检查过」", async () => {
    const dir = tempDir("desktop-corrupt-");
    writeFileSync(path.join(dir, "updater-state.json"), "{ 这不是 json", "utf8");
    const state = await updater("https://example.test/", "0.1.20", dir).load();
    expect(state.status).toBe("idle");
    expect(existsSync(path.join(dir, "updater-state.json.corrupt"))).toBe(true);
  });
});

describe("打包内置的更新源", () => {
  it("环境变量优先于 update-feed.json（本地源 / 灰度都靠它）", async () => {
    const { readBuiltinFeed } = await import("../server/desktop-update.js");
    const dir = tempDir();
    writeFileSync(path.join(dir, "update-feed.json"), JSON.stringify({ url: "https://builtin.test/" }), "utf8");
    expect(await readBuiltinFeed(dir, {})).toBe("https://builtin.test/");
    expect(await readBuiltinFeed(dir, { PROTO_AGENT_UPDATE_URL: "http://127.0.0.1:1234/" })).toBe("http://127.0.0.1:1234/");
    // 没有文件、没有环境变量 = 没有源：界面据此直说"这个包没带更新源"。
    expect(await readBuiltinFeed(tempDir(), {})).toBeNull();
  });
});

// ---------------------------------------------------------------- 更新接口（契约见 更新API契约-v1.md）
/**
 * 接口优先、清单兜底的链路。与上面那条清单源一样**不 mock fetch**：本机起一个真 HTTP 服务，
 * 「302 到对象存储」「返回 500」「回 JSON 缺字段」都照真的一样走一遍。
 */
async function apiServer(options: { payload?: unknown; status?: number; installer?: Buffer } = {}) {
  const installer = options.installer ?? Buffer.from("pretend this is a 24MB installer");
  const sha512 = createHash("sha512").update(installer).digest("base64");
  const requests: string[] = [];
  let port = 0;
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    if (url.startsWith("/api/update")) {
      if (options.status && options.status !== 200) {
        response.writeHead(options.status, { "content-type": "text/plain" }).end("nope");
        return;
      }
      // `payload` 也可以是函数：要指到本机的另一个路径（比如故意 404 的下载地址）得先知道端口，
      // 而这里执行时服务已经 listen 完，端口已经是真的了。
      const body = typeof options.payload === "function"
        ? (options.payload as (port: number) => unknown)(port)
        : options.payload ?? {
        version: "0.1.30",
        file: "ProtoAgentSetup-0.1.30.exe",
        url: `http://127.0.0.1:${port}/dl/win?v=0.1.30`,
        sha512,
        size: installer.length,
        notes: "",
        minVersion: null,
        rollback: false,
      };
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
      return;
    }
    // 官网 `/dl/` 是 302 到对象存储：客户端必须跟过去，不能把 302 当失败。
    if (url.startsWith("/dl/win")) {
      response.writeHead(302, { location: `http://127.0.0.1:${port}/installer` }).end();
      return;
    }
    if (url === "/installer") {
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(installer.length) }).end(installer);
      return;
    }
    response.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}/api/update`, requests };
}

function apiUpdater(apiUrl: string, currentVersion = "0.1.20", feedUrl: string | null = null, dir = tempDir()): DesktopUpdater {
  return new DesktopUpdater({ currentVersion, feedUrl, apiUrl, dir, platform: "win32" });
}

/** 上报是「发完就不管」的（不阻塞升级流程），所以断言前得等它真的发出去。 */
async function waitFor(check: () => boolean, timeout = 2_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("更新接口（API 优先，清单兜底）", () => {
  it("接口给出新版本与下载地址：检查报 available，跟着 302 把安装包下下来", async () => {
    const api = await apiServer();
    const update = apiUpdater(api.url);
    expect(update.snapshot().supported).toBe(true);

    const checked = await update.check(true);
    expect(checked.status).toBe("available");
    expect(checked.channel).toBe("api");
    expect(checked.availableVersion).toBe("0.1.30");

    const ready = await update.download();
    expect(ready.status).toBe("ready");

    // 下载完成要记一条 dl_done（统计口径靠它），并带上当前版本与安装标识。
    await waitFor(() => api.requests.some((u) => u.includes("ev=dl_done")));
    const reported = api.requests.filter((u) => u.includes("ev=dl_done"));
    expect(reported.length).toBe(1);
    expect(reported[0]).toContain("v=0.1.20");
    expect(reported[0]).toMatch(/id=[0-9a-f]{32}/);
  });

  it("接口挂了（500）：静默退回 OSS 清单，照样能发现新版本", async () => {
    const feedServer = await feed({ version: "0.1.31" });
    const api = await apiServer({ status: 500 });
    const update = apiUpdater(api.url, "0.1.20", feedServer.url);
    const checked = await update.check(true);
    expect(checked.status).toBe("available");
    expect(checked.channel).toBe("feed");
    expect(checked.availableVersion).toBe("0.1.31");
  });

  it("接口回的 JSON 缺 version / file：当成不可用，同样退回清单", async () => {
    const feedServer = await feed({ version: "0.1.31" });
    const api = await apiServer({ payload: { notes: "只有说明" } });
    const update = apiUpdater(api.url, "0.1.20", feedServer.url);
    const checked = await update.check(true);
    expect(checked.channel).toBe("feed");
    expect(checked.availableVersion).toBe("0.1.31");
  });

  it("既没有清单也没有接口：明说「没有更新源」，而不是装作在检查", () => {
    const update = apiUpdater("", "0.1.20");
    expect(update.snapshot().supported).toBe(false);
  });

  it("关掉上报后：检查请求不带安装标识，事件一条都不发", async () => {
    const api = await apiServer();
    const update = apiUpdater(api.url);
    expect((await update.setReporting(false)).reporting).toBe(false);

    await update.check(true);
    await update.download();
    // 给它一点时间：若真发了，这个窗口里一定到。
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(api.requests.filter((u) => u.includes("ev=dl_done")).length).toBe(0);
    expect(api.requests.filter((u) => u.includes("ev=chk")).every((u) => !u.includes("id="))).toBe(true);
  });

  it("下载 404（源上包被删 / 传坏）→ 报一条 ev=fail，原因归一成 http_404", async () => {
    const sha512 = createHash("sha512").update("x").digest("base64");
    const api = await apiServer({
      // 接口给了一个指向本机不存在的文件：和「OSS 上包被删」在客户端看来是同一件事。
      payload: (port: number) => ({ version: "0.1.30", file: "ProtoAgentSetup-0.1.30.exe", url: `http://127.0.0.1:${port}/missing.exe`, sha512, size: 1 }),
    });
    const update = apiUpdater(api.url);
    await update.check(true);
    await expect(update.download()).rejects.toThrow("HTTP 404");

    // 失败原因不落库，「失败率（分原因）」就永远只有 unspecified——所以要真发出去、且是代码不是中文。
    await waitFor(() => api.requests.some((u) => u.includes("ev=fail")));
    const failed = api.requests.filter((u) => u.includes("ev=fail"));
    expect(failed.length).toBe(1);
    expect(failed[0]).toContain("reason=http_404");
  });

  it("打不开安装向导 → 报一条 ev=fail，原因归一成 install_open（不是把中文消息塞进 URL）", async () => {
    const api = await apiServer();
    const update = new DesktopUpdater({
      currentVersion: "0.1.20",
      feedUrl: null,
      apiUrl: api.url,
      dir: tempDir(),
      platform: "win32",
      spawnInstaller: () => { throw new Error("EPERM：被安全软件拦了"); },
    });
    await update.check(true);
    await update.download();
    await expect(update.install()).rejects.toThrow("打开安装向导失败");

    await waitFor(() => api.requests.some((u) => u.includes("ev=fail")));
    const failed = api.requests.filter((u) => u.includes("ev=fail"));
    expect(failed.length).toBe(1);
    expect(failed[0]).toContain("reason=install_open");
  });
});

describe("macOS 精简包：换包必须由应用之外的助手脚本做", () => {
  /** 一个「装在 Applications 里」的现场：.app 结构与真实包一致，只是里面是空目录。 */
  function macScene(): { stateDir: string; app: string } {
    const root = tempDir("desktop-mac-app-");
    const app = path.join(root, "Applications", "Proto Agent.app");
    mkdirSync(path.join(app, "Contents", "Resources", "app", "node"), { recursive: true });
    return { stateDir: tempDir("desktop-mac-state-"), app };
  }

  function macUpdater(source: { url: string } | null, stateDir: string, app: string, spawns: string[][], currentVersion = "0.1.20"): DesktopUpdater {
    return new DesktopUpdater({
      currentVersion,
      feedUrl: source?.url ?? null,
      dir: stateDir,
      platform: "darwin",
      appBundle: app,
      // 真跑这个脚本会等本进程退出（最长 60 秒）：CI 上只验「起了什么、写了什么」。
      spawnDetached: (command, args) => { spawns.push([command, ...args]); },
    });
  }

  it("从可执行文件路径上溯找 .app（不猜 /Applications，用户装哪都行）", () => {
    expect(resolveAppBundle("/Applications/Proto Agent.app/Contents/Resources/app/node/node")).toBe("/Applications/Proto Agent.app");
    expect(resolveAppBundle("/Users/x/Applications/Proto Agent 2.app/Contents/MacOS/ProtoAgent")).toBe("/Users/x/Applications/Proto Agent 2.app");
    // 不是从 .app 里跑的（源码检出 / 测试机）：找不到就说找不到，由调用方降级为手动。
    expect(resolveAppBundle("/home/x/repo/node_modules/.bin/node")).toBeNull();
  });

  it("macOS 走「重启并安装」：写 apply.sh + 起助手 + 写退出纸条", async () => {
    const source = await feed({ version: "0.1.21", filename: "ProtoAgent-0.1.21-arm64.zip" });
    const { stateDir, app } = macScene();
    const spawns: string[][] = [];
    const update = macUpdater(source, stateDir, app, spawns);
    expect(update.snapshot().installMode).toBe("restart");
    await checkAndDownload(update);
    const state = await update.install();

    expect(state.status).toBe("installing");
    expect(state.installMode).toBe("restart");
    const script = path.join(stateDir, "updates", "0.1.21", "apply.sh");
    expect(spawns).toEqual([["/bin/sh", script]]);
    const body = readFileSync(script, "utf8");
    // 目标 .app 是**绝对路径**且带引号：装出来就叫 `Proto Agent.app`，路径里有空格。
    expect(body).toContain(`APP='${app}'`);
    expect(body).toContain("ditto -x -k");
    expect(body).toContain(".old");
    expect(body).toContain("codesign --verify");
    // 顺序不变量：先等应用消失，再 mv/ditto（绝不 rm -rf 正在运行的自己）。
    expect(body.indexOf("kill -0")).toBeLessThan(body.indexOf("mv \"$APP\" \"$OLD\""));
    // 拉起失败要补一次：第一次 open 会撞上「上一个实例还没退干净」的单实例锁。
    expect(body).toContain("pgrep -f");
    // 退出纸条：壳读到就退出，助手在应用消失之后才动手。
    const note = JSON.parse(readFileSync(path.join(stateDir, "update.requested"), "utf8")) as { version?: string };
    expect(note.version).toBe("0.1.21");
  });

  it("安装位置不可写 → 不假装在装：降级为手动，并把目标路径说清楚", async () => {
    const source = await feed({ version: "0.1.21", filename: "ProtoAgent-0.1.21-arm64.zip" });
    const spawns: string[][] = [];
    const update = macUpdater(source, tempDir(), "/nonexistent/apps/Proto Agent.app", spawns);
    await checkAndDownload(update);
    const state = await update.install();
    expect(state.installMode).toBe("manual");
    expect(state.status).toBe("ready");
    expect(state.installHint).toContain("/nonexistent/apps");
    // 只在 Finder 里把包亮出来（open -R），不写退出纸条、不换任何文件。
    expect(spawns[0]?.[0]).toBe("open");
    expect(spawns[0]?.[1]).toBe("-R");
  });

  it("升级包不是 zip（老源下发 dmg）→ 手动安装，而不是挂一个装不了的 dmg", async () => {
    const source = await feed({ version: "0.1.21", filename: "ProtoAgent-0.1.21-arm64.dmg" });
    const { stateDir, app } = macScene();
    const update = macUpdater(source, stateDir, app, []);
    await checkAndDownload(update);
    const state = await update.install();
    expect(state.installMode).toBe("manual");
    expect(state.installHint).toContain("手动安装");
    expect(existsSync(path.join(stateDir, "update.requested"))).toBe(false);
  });
});

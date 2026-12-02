import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import { PREVIEW_COMMON_HEADERS, previewCsp } from "../preview.js";
import { injectedFileBody, shouldInjectPreviewLinks } from "../preview-link.js";
import { fileEtag, matchesEtag, parseRange } from "../file-stream.js";
import { isLocalRequest, openWithSystem } from "../open-external.js";
import { contentTypeFor, mimeForPath } from "../../engine/session/attachments.js";
import type { Route } from "../router.js";

/**
 * 「预览这台电脑上的任意一个文件」——抽屉的第三条通道（用户 2026-11-16 直接要求：
 * 「本机上随便一个文本文件，我要预览，agent 就可以把它显示到右侧抽屉」）。
 *
 * 为什么不能靠附件通道：附件只认 `sessions/attachments/<会话 id>/` 里的平铺文件，而用户说的文件在
 * 桌面上、下载目录里、`/tmp` 里。面板的 `asset` 通道又只认本 Agent 工作区内的相对路径。
 *
 * **边界只有一条，但很硬：只接受本机请求**（回环地址）。这条路由等于"读这台机器上的任意文件"，
 * 一旦能从局域网/Tailscale 访问，就是一个任意文件读接口。非本机 → 403，不降级、不留参数开关。
 *
 * 其余与世界模型无关的部分照抄附件预览：`ETag` + 单段 `Range`（视频拖进度条 / PDF 分段），
 * 文本类带 `charset`（少了它中文 Windows 按 GBK 解码，UTF-8 全篇乱码）。CSP 与附件那条一致：
 * 内嵌时摘掉全局 `x-frame-options: DENY`，HTML/SVG 走沙箱（可跑脚本但不出不透明源之外）。
 */

const SANDBOXED_MIME = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);

/** 单文件上限：与代码块预览寄存器同一量级，够看片、够看长文，挡住误点一个大镜像。 */
const MAX_LOCAL_FILE_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * `file:///C:/Users/x/a.md` 去掉协议后是 `/C:/Users/x/a.md`（浏览器给的形态），而 Windows 上
 * `path.normalize("/C:/…")` 会变成 `\C:\…`——盘符前那个斜杠必须剥掉，否则每个 Windows 链接都 404。
 */
function stripWindowsRoot(file: string): string {
  // 只在 Windows 上剥：Linux 的 `/c:/x` 是合法相对内容的绝对路径，剥了就变成非绝对路径。
  return path.sep === "\\" && /^\/[A-Za-z]:[\\/]/.test(file) ? file.slice(1) : file;
}

/** 外部给的一个路径 → 磁盘上的绝对路径（不是绝对路径就 400）。导出只为可测那两条分支。 */
export function normalizeLocalPath(input: string): string {
  const raw = stripWindowsRoot(input.trim());
  if (!raw) throw new ApiError(400, "path is required");
  if (!path.isAbsolute(raw) && !path.win32.isAbsolute(raw)) throw new ApiError(400, "path must be absolute");
  return path.normalize(raw);
}

const readPath = (url: URL): string => normalizeLocalPath(url.searchParams.get("path") ?? "");

/** 路径 → `stat` 结果（目录也算存在）。`stat` 而不是 `lstat`：桌面上的「快捷方式」就是符号链接，
 * 用户点的是一个链接，要的是它指向的东西。 */
async function statPath(url: URL): Promise<{ full: string; info: Stats }> {
  const full = readPath(url);
  const info = await stat(full).catch(() => null);
  if (!info) throw new ApiError(404, "file not found");
  return { full, info };
}

async function resolveFile(url: URL): Promise<{ full: string; size: number; mtimeMs: number }> {
  const { full, info } = await statPath(url);
  if (info.isDirectory()) throw new ApiError(400, "path is a directory");
  if (!info.isFile()) throw new ApiError(400, "path is not a regular file");
  if (info.size > MAX_LOCAL_FILE_BYTES) throw new ApiError(413, "file is too large to preview");
  return { full, size: info.size, mtimeMs: info.mtimeMs };
}

export function createLocalFileRoutes(deps: Pick<ApiDependencies, "openExternal"> = {}): Route[] {
  return [
    {
      /**
       * 元数据：抽屉先取一次拿 `mime`（界面**只**按服务端给的 MIME 决定怎么画，不自己再按扩展名判一次，
       * 见 `ui/src/preview.ts` 的顶部注释）。
       */
      method: "GET", path: "/api/local-file/meta",
      handler: async ({ request, url }, response) => {
        if (!isLocalRequest(request.socket.remoteAddress)) throw new ApiError(403, "local requests only");
        const { full, info } = await statPath(url);
        (response as ServerResponse | undefined)?.setHeader("cache-control", "no-store");
        /* 目录：字节流那条路由会 400（浏览器没法"预览一个目录"），但界面必须知道这是目录——
         * `file:///…/剪映音色克隆` 这种链接点了要直接进文件管理器（2026-11-21 用户要求），
         * 而不是先撞一个「预览失败」。 */
        if (info.isDirectory()) {
          return { path: full, name: path.basename(full), mime: "", size: 0, mtime: Math.round(info.mtimeMs), etag: "", isDirectory: true };
        }
        if (!info.isFile()) throw new ApiError(400, "path is not a regular file");
        if (info.size > MAX_LOCAL_FILE_BYTES) throw new ApiError(413, "file is too large to preview");
        return {
          path: full,
          name: path.basename(full),
          mime: await mimeForPath(full),
          size: info.size,
          mtime: Math.round(info.mtimeMs),
          etag: await fileEtag(full, info.size, info.mtimeMs),
          isDirectory: false,
        };
      },
    },
    {
      /**
       * 交给本机系统打开一个路径：**文件夹 → 文件管理器**，文件 → 默认程序。
       *
       * 用户 2026-11-21：「chat 里打不开文件夹，点击直接打开本地文件夹目录」。回答里的 `file:///…` 链接
       * 以前一律进抽屉预览，而目录在浏览器里没有"预览"这回事，撞出来的是「预览失败」。
       *
       * 边界与预览同一套：**只接受本机请求**。局域网 / Tailscale 打开时系统窗口会开在服务器那台机器上，
       * 用户面前什么都不会发生——返回 `opened: false`，界面如实说一句，不假装成功。
       */
      method: "POST", path: "/api/local-file/open",
      handler: async ({ request, url }) => {
        if (!isLocalRequest(request.socket.remoteAddress)) return { opened: false, reason: "remote" };
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const input = typeof body.path === "string" ? body.path : url.searchParams.get("path") ?? "";
        const full = normalizeLocalPath(input);
        // 先确认存在：`xdg-open` 对不存在的路径也会"成功"退出，界面就会以为打开了。
        if (!(await stat(full).catch(() => null))) throw new ApiError(404, "path not found");
        const open = deps.openExternal ?? openWithSystem;
        const result = await open(full);
        return result.opened ? { opened: true, path: full } : { opened: false, path: full, reason: result.reason };
      },
    },
    {
      method: "GET", path: "/api/local-file", raw: true,
      handler: async ({ request, url }, response) => {
        if (!isLocalRequest(request.socket.remoteAddress)) throw new ApiError(403, "local requests only");
        const { full, size, mtimeMs } = await resolveFile(url);
        const mime = await mimeForPath(full);
        const etag = await fileEtag(full, size, mtimeMs);
        const res = response as ServerResponse;
        // 预览要能嵌：全局 `x-frame-options: DENY`（app.ts）会把 iframe 整条拦掉，换成 CSP 自己收口。
        res.removeHeader("x-frame-options");
        const headers: Record<string, string> = {
          "content-type": contentTypeFor(mime),
          "cache-control": "private, no-cache",
          "accept-ranges": "bytes",
          etag,
          "content-security-policy": SANDBOXED_MIME.has(mime) ? previewCsp(true) : "frame-ancestors 'self'",
          ...PREVIEW_COMMON_HEADERS,
        };
        if (matchesEtag(request.headers["if-none-match"], etag)) {
          res.writeHead(304, { etag, "cache-control": headers["cache-control"]!, ...PREVIEW_COMMON_HEADERS });
          res.end();
          return;
        }
        const range = parseRange(request.headers.range, size);
        if (range === "invalid") {
          res.writeHead(416, { ...headers, "content-range": `bytes */${size}` });
          res.end();
          return;
        }
        /* 本机 HTML 同样是沙箱 iframe：注入外链桥接，让抽屉就地换页（见 `preview-link.ts`）。 */
        const bridge = !range && shouldInjectPreviewLinks(mime) ? await injectedFileBody(full, size) : null;
        if (bridge) {
          res.writeHead(200, { ...headers, "content-length": String(bridge.byteLength) });
          res.end(bridge);
          return;
        }
        const start = range ? range.start : 0;
        const end = range ? range.end : size - 1;
        const length = size === 0 ? 0 : end - start + 1;
        res.writeHead(range ? 206 : 200, {
          ...headers,
          "content-length": String(length),
          ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
        });
        // 先 stat 再 writeHead：文件被删时真的返回 404，而不是「200 + 空 body」（后者让抽屉以为加载成功）。
        createReadStream(full, length > 0 ? { start, end } : undefined).on("error", () => res.end()).pipe(res);
      },
    },
  ];
}

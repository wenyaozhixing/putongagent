import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function contentType(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/**
 * 单端口同源静态服务：命中并已响应 → `true`；未命中 → `false`，交回 router。
 * 只处理 `GET` / `HEAD`，且只处理非 `/api/` 的路径。
 */
export async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  options: { dir: string },
): Promise<boolean> {
  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") return false;
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname.startsWith("/api/")) return false;

  const root = await realpath(path.resolve(options.dir)).catch(() => undefined);
  if (!root) return false; // UI 未构建——当作没有静态层，交给 router 出 404。

  const decoded = safeDecode(url.pathname);
  const target = path.resolve(root, `.${decoded}`);
  const file = await resolveWithin(root, target);
  if (file) return respondFile(request, response, root, file.absolute, file.immutable);

  // SPA 回落：根路径一律给 index.html；其余只有导航（接受 HTML）请求才回落。
  const wantsHtml = (request.headers.accept ?? "").includes("text/html");
  if (wantsHtml || url.pathname === "/") {
    const index = await resolveWithin(root, path.join(root, "index.html"));
    if (index) return respondFile(request, response, root, index.absolute, false);
  }
  return false;
}

function safeDecode(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/** 解析到 root 内的一个真实文件；挡住 `..`、绝对路径与符号链接逃逸。 */
async function resolveWithin(root: string, target: string): Promise<{ absolute: string; immutable: boolean } | undefined> {
  if (target !== root && !target.startsWith(root + path.sep)) return undefined;
  const real = await realpath(target).catch(() => undefined);
  if (!real) return undefined;
  if (real !== root && !real.startsWith(root + path.sep)) return undefined; // 符号链接逃逸
  const info = await stat(real).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const relative = path.relative(root, real);
  // 构建产物在 assets/ 下带内容哈希 → 可长缓存；index.html 不缓存。
  const immutable = relative.startsWith(`assets${path.sep}`) || relative.startsWith("assets/");
  return { absolute: real, immutable };
}

/**
 * 给同源的 SPA 加 CSP。只允许同源资源，不许被内嵌（`frame-ancestors`），也不许用 base/form 跳出。
 *
 * **`connect-src` 是动态的**：它跟着「这一包界面真要访问的远程端点」走。界面构建时
 * （`common/ui/vite.config.ts`）会把解析好的对外链接写进 `product-meta.json`（源规则在
 * `common/ui/product-links.ts`，与服务端无关），这里读它、只放行那个 origin。
 *
 * 为什么不能写死 `'self'`：远程反馈接收端在产品方站点上（`POST https://<site>/api/feedback`），
 * 写死等于让浏览器**不发请求**——界面永远走本机兜底、回执永远说「暂时不可达」，而 curl 测不出来
 * （2026-10-29 的事故就是这么来的）。为什么也不能在这里抄一份域名：域名与 `VITE_FEEDBACK_URL`
 * 都是构建期的事，服务端抄一份就等于埋了「换域名那天漏改一处」的定时炸弹。
 * 读不到这个文件（旧构建/U 盘被清）时退回 `'self'`，行为跟以前一样，不会把服务弄挂。
 *
 * 唯一放开的一处是**现状所迫**：`style-src 'unsafe-inline'` —— React 用 style 属性做布局（如首页 topbar），
 * 而 style 属性归 style-src 管。脚本不需要 inline（Vite 产物是外链 module），所以 `script-src 'self'` 保持收紧。
 *
 * **风格资源也只许同源**（`style-src` / `font-src` 不再放行 Google Fonts）：本应用是本地桌面应用，
 * 任何跨域样式/字体都是一次外网请求，域名不通时它会**阻塞首屏**——2026-10-23 在 mac 上实测：
 * `styles.css` 顶部那条 `@import` 指向 fonts.googleapis.com，该域名在这台机器上不可达（10s 超时），
 * 结果是页面 25s 仍无首帧、一个接口都不发。字体已改为系统字体栈，这条 import 同时删除。
 * 要自定义排版就自托管 woff2 + `@font-face`，并把它放进 `assets/`（同源），不要再引外部域名。
 */
function contentSecurityPolicy(connectOrigins: string[]): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    ["connect-src 'self'", ...connectOrigins].join(" "),
    // 抽屉要能嵌**任意网址**（用户 2026-11-16：「抽屉就是一个预览框，我要预览这个电脑上，或其他网站上任意网页」）。
    // 不写这条时 `frame-src` 退回 `default-src 'self'`，任何外部网址都会被自己的 CSP 拦掉——而且拦得
    // 无声无息（iframe 一片空白，控制台一条 refusal）。能不能真显示仍由**对方**的 `X-Frame-Options` /
    // `frame-ancestors` 决定，我们这边只负责不自己挡自己。
    "frame-src https: http: data: blob:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * 界面产物里的对外链接（`<uiDir>/product-meta.json`，由 `common/ui/vite.config.ts` 的插件写出）。
 * 只用到其中的远程反馈端点；文件不存在 / JSON 坏了 / 不是字符串 → 当作没有远程端点。
 */
async function readProductLinks(manifest: string): Promise<Record<string, unknown> | undefined> {
  const raw = await readFile(manifest, "utf8").catch(() => undefined);
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function originOf(url: unknown): string | undefined {
  if (typeof url !== "string" || !url.trim()) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// 把算 CSP 的成本压在「换了一包界面」那一刻，而不是每个 HTML 请求都去读一遍文件。
const cspCache = new Map<string, { stamp: number; csp: string }>();

async function contentSecurityPolicyFor(uiRoot: string): Promise<string> {
  const manifest = path.join(uiRoot, "product-meta.json");
  const info = await stat(manifest).catch(() => undefined);
  const stamp = info?.isFile() ? info.mtimeMs : 0;
  const cached = cspCache.get(manifest);
  if (cached?.stamp === stamp) return cached.csp;
  const links = stamp ? await readProductLinks(manifest) : undefined;
  const origin = originOf(links?.feedbackRemoteUrl);
  const csp = contentSecurityPolicy(origin ? [origin] : []);
  cspCache.set(manifest, { stamp, csp });
  return csp;
}

async function respondFile(
  request: IncomingMessage,
  response: ServerResponse,
  root: string,
  file: string,
  immutable: boolean,
): Promise<boolean> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) return false;
  const type = contentType(file);
  response.statusCode = 200;
  response.setHeader("content-type", type);
  if (type.startsWith("text/html")) response.setHeader("content-security-policy", await contentSecurityPolicyFor(root));
  response.setHeader("content-length", String(info.size));
  response.setHeader("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
  if (request.method === "HEAD") {
    response.end();
    return true;
  }
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("close", resolve);
    stream.pipe(response);
  });
  return true;
}

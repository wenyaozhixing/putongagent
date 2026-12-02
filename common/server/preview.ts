import { randomUUID } from "node:crypto";

/**
 * 预览寄存器：把一段**文本形式的页面**（回答里的 ```html 代码块）变成一次真实响应，好让抽屉里的
 * `iframe` 拿到和附件预览**完全一致**的 CSP。
 *
 * 为什么不能直接用 `<iframe srcdoc>`：`srcdoc` 没有响应头，按规范继承**创建者文档**的策略。生产界面
 * 的 CSP 是 `script-src 'self'`（`static.ts`），而沙箱 iframe 是不透明源，`'self'` 永不匹配 —— 结果是
 * 代码块里的脚本、外链图片全被静默拦掉，而开发态（vite 不带那条 CSP）一切正常。这类"只有打包版才
 * 坏"的差异最难查，所以代码块预览也走服务端。
 *
 * 只在内存里：平台重启后旧链接 404，抽屉提示"重新生成"。上限与 TTL 都是为了让一次误点不会长期
 * 占内存 —— 这里存的是用户自己让 Agent 生成的内容，不落盘、不进日志。
 */
export interface PreviewEntry { id: string; html: string; name: string; createdAt: number }

const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 20;
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

const entries = new Map<string, PreviewEntry>();

export function previewUrl(id: string, version?: string): string {
  return `/api/previews/${id}${version ? `?v=${encodeURIComponent(version)}` : ""}`;
}

/** 存一份页面，返回它的临时地址。超限抛 `RangeError`，由路由翻成 413。 */
export function createPreview(html: string, name = "preview.html"): PreviewEntry {
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAX_PREVIEW_BYTES) throw new RangeError(`preview exceeds ${MAX_PREVIEW_BYTES} bytes`);
  evictExpired();
  while (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }
  const entry: PreviewEntry = { id: randomUUID(), html, name, createdAt: Date.now() };
  entries.set(entry.id, entry);
  return entry;
}

export function readPreview(id: string): PreviewEntry | null {
  const entry = entries.get(id);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > TTL_MS) { entries.delete(id); return null; }
  return entry;
}

function evictExpired(): void {
  const now = Date.now();
  for (const [id, entry] of entries) if (now - entry.createdAt > TTL_MS) entries.delete(id);
}

/**
 * 预览页面的 CSP。两条通道（附件 `?inline=1`、代码块寄存器）共用这一份，避免"两条入口沙箱强弱不同"。
 *
 * 关键三条：
 * - `sandbox` 同时出现在响应头和 `iframe` 属性上时按交集生效，两边给的 token 一致即不打架；
 * - 不给 `allow-same-origin` → 不透明源：读不到平台 `localStorage`/cookie/`parent`，`fetch('/api/…')`
 *   也带不上任何凭据；
 * - `connect-src 'none'` **不是**外泄边界（`<img>`、自导航、远程 `<script>` 都不受它管），真正的边界
 *   是不透明源；代价是页面可以把自己的内容发到任意域名，这是已知且接受的（见设计 §7）。
 *
 * `scripts: false` 给**上传来的**页面（`direction: "in"`）：只让排版可读，脚本一律不跑。
 */
export function previewCsp(scripts: boolean): string {
  return [
    scripts ? "sandbox allow-scripts allow-forms" : "sandbox",
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    scripts ? "script-src 'self' 'unsafe-inline'" : "script-src 'none'",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** 预览响应的公共头（附件与寄存器都用它）。XFO 由调用方在 `writeHead` 前删掉。 */
export const PREVIEW_COMMON_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

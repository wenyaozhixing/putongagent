import type { ServerResponse } from "node:http";
import { ApiError, readJson } from "../http.js";
import { checkEmbeddable } from "../embed.js";
import type { Route } from "../router.js";
import { createPreview, MAX_PREVIEW_BYTES, PREVIEW_COMMON_HEADERS, previewCsp, previewUrl, readPreview } from "../preview.js";
import { injectPreviewLinks } from "../preview-link.js";

/**
 * 「这个网址能不能进抽屉」的探测缓存：同一个链接在一段时间内只探一次。
 *
 * 判定随对方的响应头走，本身会变（站点上线 `X-Frame-Options` 之类），所以有 TTL；
 * 上限只是不让它无限长——这条缓存只存结论，不存页面内容。
 */
const EMBED_TTL_MS = 10 * 60 * 1000;
const EMBED_MAX = 200;
const embedCache = new Map<string, { embeddable: boolean; reason: string; at: number }>();

/**
 * 代码块预览：`POST` 存一份页面 → `GET` 取回真实响应。
 *
 * 走服务端而不是 `srcdoc`，唯一原因是要一条**带响应头**的通道：沙箱 iframe 要能跑脚本，就必须由
 * 服务端给出 `sandbox allow-scripts` + 预览 CSP，`srcdoc` 继承父页策略做不到（见 `../preview.ts`）。
 */
export function createPreviewRoutes(): Route[] {
  return [
    {
      method: "POST", path: "/api/previews", status: 201,
      handler: async ({ request }) => {
        const body = await readJson(request);
        const html = body.html;
        if (typeof html !== "string" || !html.trim()) throw new ApiError(400, "html must be a non-empty string");
        const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "preview.html";
        try {
          const entry = createPreview(html, name);
          return { id: entry.id, url: previewUrl(entry.id), expiresIn: 600 };
        } catch (error) {
          if (error instanceof RangeError) throw new ApiError(413, `preview exceeds ${MAX_PREVIEW_BYTES} bytes`);
          throw error;
        }
      },
    },
    {
      /**
       * 这个网址能不能放进抽屉的 iframe。
       *
       * 判定必须在服务端：被对方拒框时浏览器给不了任何信号（`onload` 照样触发，内容是跨源空白页），
       * 前端只能干等再猜（见 `../embed.ts` 文件头）。拿不准一律说"能"，误判成不能会把能看的页面推走。
       */
      method: "GET", path: "/api/previews/embed",
      handler: async ({ url }) => {
        const raw = url.searchParams.get("url");
        if (!raw) throw new ApiError(400, "url is required");
        const cached = embedCache.get(raw);
        if (cached && Date.now() - cached.at < EMBED_TTL_MS) {
          return { embeddable: cached.embeddable, reason: cached.reason, cached: true };
        }
        const verdict = await checkEmbeddable(raw);
        if (embedCache.size >= EMBED_MAX) embedCache.delete(embedCache.keys().next().value as string);
        embedCache.set(raw, { ...verdict, at: Date.now() });
        return { ...verdict, cached: false };
      },
    },
    {
      // 一次性内容的地址：`no-store`，不参与任何缓存层；平台重启后 404，界面提示重新生成。
      method: "GET", path: "/api/previews/:id", raw: true,
      handler: ({ params }, response) => {
        const entry = readPreview(params.id!);
        if (!entry) throw new ApiError(404, "preview expired");
        const res = response as ServerResponse;
        // 代码块里的 HTML 同样是沙箱 iframe：注入外链桥接，让抽屉就地换页（见 `preview-link.ts`）。
        const html = injectPreviewLinks(Buffer.from(entry.html, "utf8"));
        // app.ts 给所有响应加了 `x-frame-options: DENY`，抽屉里的 iframe 会被它整条拦掉。
        res.removeHeader("x-frame-options");
        res.writeHead(200, {
          ...PREVIEW_COMMON_HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-length": String(html.byteLength),
          "cache-control": "no-store",
          "content-security-policy": previewCsp(true),
        });
        res.end(html);
      },
    },
  ];
}

/**
 * 预览页里的「外链换个地方打开」桥接。
 *
 * 抽屉里的页面是沙箱 iframe：附件/代码块那条是不透明源且**没有** `allow-popups`（设计 31 §执行隔离），
 * 面板那条的 CSP 沙箱同样不给 `allow-popups`（设计 32 §面板沙箱）。所以页面里 `target="_blank"`
 * 的外链被浏览器静默拦掉——用户看到的是"点了没反应"。
 *
 * 这里不改沙箱（那是安全边界），只补一条通路：注入一段脚本，把页面内的外链点击回传给父页面，
 * 由抽屉**就地换页**——与 Markdown 里的链接行为一致（用户 2026-11-17 定：「可以都这样吗」）。
 *
 * 三条口径：
 * - 只接管 `http(s)://` / `file://` 的**绝对**链接；站内相对路径、锚点、`mailto:` 原样不动，
 *   它们要么本来就该在页面里导航，要么我们接不住；
 * - 上传来的页面（`direction: "in"`）不注入：那条通道 `script-src 'none'`，注入也不执行，
 *   而且它的定位就是"不跑任何脚本"；
 * - 走**字节层**插入，不做 `toString()`：页面可能是 GBK/带 BOM 的老文件，解码再编码会把它们改坏。
 */
import { readFile } from "node:fs/promises";

/** 超过这个体积就不注入：注入要整份进内存，而这么大的 HTML 本来也不是"一屏东西"。 */
export const PREVIEW_LINK_MAX_BYTES = 2 * 1024 * 1024;

/** 父页面（`PreviewDrawer`）认的消息类型，两边共用这一个字符串。 */
export const PREVIEW_LINK_MESSAGE = "proto-agent:preview-link";

/** 这一段是**页面内**执行的脚本，不是平台代码：写得像 ES5，别用可选链之类的东西。 */
const BRIDGE = `<script>(function(){var T=${JSON.stringify(PREVIEW_LINK_MESSAGE)};if(window.__protoAgentPreviewLink)return;window.__protoAgentPreviewLink=1;document.addEventListener("click",function(event){var node=event.target;var anchor=node&&node.closest?node.closest("a[href]"):null;if(!anchor)return;var href=anchor.getAttribute("href")||"";if(!/^(https?|file):/i.test(href))return;event.preventDefault();try{parent.postMessage({type:T,href:href},"*")}catch(error){}} ,true);})()</script>`;

/** 这个 MIME 是不是我们要注入的 HTML 文档（SVG 注入不进去，也不该动）。 */
export function shouldInjectPreviewLinks(mime: string): boolean {
  const base = (mime || "").toLowerCase().split(";")[0]!.trim();
  return base === "text/html" || base === "application/xhtml+xml";
}

/**
 * 在 `</body>` 前插入桥接脚本（没有 `</body>` 就追加到末尾）。
 *
 * `lastIndexOf` 在字节层按 ASCII 找：多字节 UTF-8 序列里不会出现 `</body>` 这几个 ASCII 字节，
 * 所以按字节搜是安全的，不需要先知道页面的字符编码。
 */
export function injectPreviewLinks(body: Buffer): Buffer {
  if (body.includes("__protoAgentPreviewLink")) return body;
  const bridge = Buffer.from(BRIDGE, "utf8");
  const lower = body.toString("latin1").toLowerCase();
  const at = lower.lastIndexOf("</body>");
  if (at < 0) return Buffer.concat([body, bridge]);
  return Buffer.concat([body.subarray(0, at), bridge, body.subarray(at)]);
}

/** 从磁盘读一份 HTML 并注入（读不动就当"不注入"，绝不因此让预览 500）。 */
export async function injectedFileBody(file: string, size: number): Promise<Buffer | null> {
  if (size > PREVIEW_LINK_MAX_BYTES) return null;
  const bytes = await readFile(file).catch(() => null);
  if (!bytes) return null;
  return injectPreviewLinks(bytes);
}

/**
 * 「这个文件能不能在抽屉里看、用哪种方式看」——纯函数，唯一判定点。
 *
 * **只吃 MIME，不吃文件名**：扩展名 → MIME 的规则只有服务端一张表
 * （`engine/session/attachments.ts` 的 `MIME_BY_EXTENSION`）。界面再按扩展名判一次，就是第二张表，
 * 早晚和第一张漂移（当初合并两套白名单就是为了这个）。服务端说 `text/html`，这里就当 HTML。
 *
 * 判定结果不承诺"好看"，只承诺"浏览器原生能做的那件事"：Office / 压缩包一律 `unsupported`，
 * 由抽屉给降级面板，不假装能渲染。
 */
export type PreviewKind = "html" | "markdown" | "text" | "image" | "pdf" | "audio" | "video" | "unsupported";

/** 文本类预览的上限：超过就只取前这么多个字节，先看再用下方按钮下载全文。 */
export const PREVIEW_TEXT_LIMIT = 512 * 1024;

const TEXTUAL_APPLICATION = new Set(["application/json", "application/xml", "application/yaml", "application/x-yaml", "application/javascript"]);

export function previewKind(mime: string): PreviewKind {
  const base = (mime || "").toLowerCase().split(";")[0]!.trim();
  if (base === "text/html" || base === "application/xhtml+xml") return "html";
  if (base === "text/markdown") return "markdown";
  if (base === "application/pdf") return "pdf";
  // SVG 走 <img>，绝不内联成 DOM：内联的 svg 能带脚本，等于把文件内容放进页面里执行。
  if (base.startsWith("image/")) return "image";
  if (base.startsWith("audio/")) return "audio";
  if (base.startsWith("video/")) return "video";
  if (base.startsWith("text/") || TEXTUAL_APPLICATION.has(base) || base.endsWith("+json") || base.endsWith("+xml")) return "text";
  return "unsupported";
}

export function isPreviewable(mime: string): boolean {
  return previewKind(mime) !== "unsupported";
}

/**
 * 上传来的页面（`direction: "in"`）在抽屉里**不给脚本**：它可能是从网上下载的任意文件，而预览是
 * 这个平台第一次让「别人写的 HTML」在自己的窗口里执行。服务端也会按同一个判据收紧 CSP，这里只用来
 * 决定要不要给用户一句说明。
 */
export function locksScripts(direction: "in" | "out" | undefined): boolean {
  return direction === "in";
}

/** `1234567` → `1.2 MB`。抽屉顶栏那一行用的，语言无关，不进制服字典。 */
export function readableSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

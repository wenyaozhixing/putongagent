import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

/**
 * 把本地文件按 HTTP 语义送出去的公共零件：`ETag`、单段 `Range`。
 *
 * 为什么抽出来（2026-11-16）：附件预览（`routes/sessions.ts`）与面板（`routes/agents.ts`）要的是
 * **同一套**新鲜度与分段语义——两处各写一份的话，只有一处修好的 bug 会在另一处复发（32KB 内容 hash
 * 就是为"原地改一行、长度不变、mtime 同秒"这种最常见的改写加上的，见设计 31 §6.1）。
 *
 * 只放纯计算，不碰响应对象：谁写头由调用方决定（两条通道的 CSP、缓存策略、XFO 处理各不相同）。
 */

/*
 * 32KB 以下的小文件用**内容 hash** 做 etag。只比 size + mtime 会漏判最常见的那类改写：Agent 原地
 * 改一行配色，长度一模一样，mtime 又是秒级精度——抽屉就一直显示旧版。小文件读一遍盘是微秒级，
 * 大文件（视频、安装包）退回便宜的比较。
 */
export const ETAG_HASH_LIMIT = 32 * 1024;

export async function fileEtag(file: string, size: number, mtimeMs: number): Promise<string> {
  if (size <= ETAG_HASH_LIMIT) {
    const bytes = await readFile(file).catch(() => null);
    if (bytes) return `"h${createHash("sha1").update(bytes).digest("base64url").slice(0, 20)}"`;
  }
  return `"s${size}-${Math.round(mtimeMs)}"`;
}

export interface ByteRange { start: number; end: number }

/** 单段 `Range`（浏览器给 video 与 PDF 查看器发的都是这种）；多段或语法不对一律当整包。 */
export function parseRange(header: string | undefined, size: number): ByteRange | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=([0-9]*)-([0-9]*)$/.exec(header.trim());
  if (!match) return "invalid";
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (!rawStart && !rawEnd) return "invalid";
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!suffix) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return "invalid";
  return { start, end };
}

/** `If-None-Match` 里是否点到这个 etag（逗号分隔、可能带 `W/` 前缀）。 */
export function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(",") : header ?? "";
  return raw.split(",").some((value) => value.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""));
}

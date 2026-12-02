import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { ImageLike } from "./tool-image-guard.js";

/**
 * 大图在**进上下文之前**缩一次：模型要的是「看图判断」，不是原始分辨率。
 *
 * 事故现场（2026-11-17）：一个母会话派了三个子代理评审 1920×1080 的渲染图。子代理用 `read` 读 3 张
 * 基线图 + 4 张复查图，每张 PNG 2.4–6MB，base64 之后单张 3.2–4.3MB。transcript 里的图**每一轮都要
 * 重发**，于是一步（一次模型往返）要 20 多秒；三个子代理各跑了 13/22/23 步就被 300 秒墙钟掐断，
 * 分析全丢。真正的时间不在模型，在每轮重复上传那 21MB。
 *
 * 缩到长边 {@link DEFAULT_MAX_EDGE} 之后同样一张图是 100–150KB（JPEG q85，实测 2.4MB PNG → 130KB，
 * 耗时 130–210ms），下降约 20 倍；而 1568 是主流视觉编码器实际吃下的上限，再大也是被内部缩掉——
 * 缩在本地，省的是**每一轮**的带宽和延迟。
 *
 * 三条纪律：
 * 1. **可疑就什么都不做**：解码失败、编码失败、格式不认识——原图原样交回，绝不因为「优化」把图弄丢。
 * 2. **有透明度就用 PNG**：JPEG 会把 alpha 抹成黑底，那等于改了图的意思。
 * 3. **告诉模型图被缩过、原图在哪**：静默缩图会让模型以为「我看的是细节」，按缩图去下像素级结论。
 */

/** 长边上限。1568 = Anthropic 视觉编码器推荐的输入上限，再大也会被它内部缩掉。 */
export const DEFAULT_MAX_EDGE = 1568;

/** 重新编码的 JPEG 质量：85 在截图/渲染图上看不出差别，体积是 PNG 的 1/20。 */
export const JPEG_QUALITY = 85;

/** 长边没超、但 base64 仍超过这个长度时也重编一次（噪声大的 PNG 常见：1080p 就 3MB）。 */
export const RECOMPRESS_ABOVE_BASE64 = 1_200_000;

/** 缩放开关：`0` = 关掉（排障用：想确认「是不是缩图导致的判断偏差」时）。 */
export const IMAGE_SHRINK_ENV = "PROTO_AGENT_IMAGE_MAX_EDGE";

export function resolveMaxEdge(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[IMAGE_SHRINK_ENV]?.trim();
  if (!raw) return DEFAULT_MAX_EDGE;
  if (!/^\d+$/.test(raw)) return DEFAULT_MAX_EDGE;
  return Number(raw);
}

export interface ShrunkImage {
  data: string;
  mimeType: string;
  /** 缩完的尺寸。 */
  width: number;
  height: number;
  /** 缩之前的尺寸，写进给模型的说明里。 */
  fromWidth: number;
  fromHeight: number;
}

/** 缩图器签名：给测试换实现用，默认走 photon（`null` = 这张不用动 / 动不了）。 */
export type ImageShrinker = (block: ImageLike) => Promise<ShrunkImage | null>;

/**
 * photon 是 CJS + WASM，懒加载：不用图的那个会话不该为它付启动成本。
 *
 * 不把它写进 `package.json` 的依赖：pi 自己硬依赖同一个包（`0.3.4`，发版时还把 wasm 拷进 dist），
 * 所以它一定在树里；多写一遍只会多出一个「平台与 pi 版本可能打架」的口子。装载找不到就当成「不能缩」
 * （见上面的第 1 条纪律），而不是让会话启动失败。
 */
let photon: typeof import("@silvia-odwyer/photon-node") | undefined;
function loadPhoton(): typeof import("@silvia-odwyer/photon-node") | null {
  if (photon) return photon;
  const from = [import.meta.url, "@earendil-works/pi-coding-agent/package.json"];
  for (const base of from) {
    try {
      // 编译目标是 ESM，而 photon 只发 CJS：用 createRequire 直接拿那份 CJS。
      // 先按自己的解析路径找（依赖被拍平的情形），再从 pi 的位置找（靠自己的依赖）——两条都够不到才算没有。
      const require = createRequire(base);
      photon = require("@silvia-odwyer/photon-node") as typeof import("@silvia-odwyer/photon-node");
      return photon;
    } catch {
      continue;
    }
  }
  return null;
}

/** 有没有透明像素：JPEG 存不下 alpha，抹平就是改图的意思。全量扫一遍约 14ms（8294400 字节）。 */
function hasTransparency(raw: Uint8Array): boolean {
  for (let index = 3; index < raw.length; index += 4) {
    if (raw[index] !== 255) return true;
  }
  return false;
}

const defaultShrinker: ImageShrinker = async (block) => {
  const api = loadPhoton();
  if (!api) return null;
  let source: InstanceType<typeof api.PhotonImage> | undefined;
  let resized: InstanceType<typeof api.PhotonImage> | undefined;
  try {
    source = api.PhotonImage.new_from_byteslice(new Uint8Array(Buffer.from(block.data, "base64")));
    const fromWidth = source.get_width();
    const fromHeight = source.get_height();
    const longEdge = Math.max(fromWidth, fromHeight);
    const needResize = longEdge > maxEdge;
    const needRecompress = block.data.length > RECOMPRESS_ABOVE_BASE64;
    if (!needResize && !needRecompress) return null;

    let width = fromWidth;
    let height = fromHeight;
    if (needResize) {
      const scale = maxEdge / longEdge;
      width = Math.max(1, Math.round(fromWidth * scale));
      height = Math.max(1, Math.round(fromHeight * scale));
      resized = api.resize(source, width, height, api.SamplingFilter.Lanczos3);
    }
    const target = resized ?? source;
    const transparent = hasTransparency(target.get_raw_pixels());
    if (!transparent) {
      const jpeg = target.get_bytes_jpeg(JPEG_QUALITY);
      return { data: Buffer.from(jpeg).toString("base64"), mimeType: "image/jpeg", width, height, fromWidth, fromHeight };
    }
    const png = target.get_bytes();
    return { data: Buffer.from(png).toString("base64"), mimeType: "image/png", width, height, fromWidth, fromHeight };
  } catch {
    return null;
  } finally {
    resized?.free?.();
    source?.free?.();
  }
};

/** 当前生效的长边上限（`0` = 关掉缩图）。 */
let maxEdge = DEFAULT_MAX_EDGE;

/**
 * 缩图缓存：key 是**内容**（mime + sha1）。
 *
 * `context` 那一半每轮都会看到同一张用户贴的图；没有缓存的话每轮都要重新解码 + 重编码一遍
 * （一张 1080p 约 150–210ms，一轮撞上几张就是秒级延迟）。
 */
const shrunk = new Map<string, ShrunkImage | null>();
const MAX_CACHED_IMAGES = 32;

function cacheKey(block: ImageLike): string {
  return `${block.mimeType}:${createHash("sha1").update(block.data).digest("hex")}`;
}

/**
 * 缩一张图。返回 `undefined` = 这张不动（本来就不大，或缩不了），调用方原样保留。
 *
 * 缩图失败绝不抛错：拿不到图比图小一点严重得多。
 */
export async function shrinkImageBlock(block: ImageLike, shrink: ImageShrinker = defaultShrinker): Promise<ShrunkImage | undefined> {
  if (maxEdge <= 0) return undefined;
  const key = cacheKey(block);
  const hit = shrunk.get(key);
  if (hit !== undefined) return hit ?? undefined;
  if (shrunk.size > MAX_CACHED_IMAGES) shrunk.clear();
  let result: ShrunkImage | null = null;
  try {
    result = await shrink(block);
  } catch {
    result = null;
  }
  shrunk.set(key, result);
  return result ?? undefined;
}

/** 给模型看的那句话：缩过、原图在哪、看不清就去裁。 */
export function shrunkImageNote(result: ShrunkImage, path?: string): string {
  const size = result.fromWidth && result.fromHeight ? `（原图 ${result.fromWidth}×${result.fromHeight}）` : "";
  const where = path ? `原图在 ${path}` : "原图还在磁盘上";
  return `[图已缩到 ${result.width || "?"}×${result.height || "?"} 送进模型${size}，${where}。要看像素级细节就自己裁一块再看，别拿这张缩图下细节结论。]`;
}

/** 开/关与世界重置（测试用）。 */
export function setMaxEdge(value: number): void {
  maxEdge = value;
}

export function resetMaxEdge(): void {
  maxEdge = resolveMaxEdge();
}

/** 缓存只对长会话有意义，测试之间要能清掉。 */
export function clearShrinkCache(): void {
  shrunk.clear();
}

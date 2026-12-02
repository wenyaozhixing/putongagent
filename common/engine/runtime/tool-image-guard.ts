import { createHash } from "node:crypto";
import { convertToPng } from "@earendil-works/pi-coding-agent";
import type { ContextEvent, ContextEventResult, ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { shrinkImageBlock, shrunkImageNote, resetMaxEdge, type ImageShrinker } from "./tool-image-shrink.js";

/**
 * 平台给「进模型的图片」加的闸门：**只让提供商真收得下的格式上路。**
 *
 * 事故现场（2026-11-12，会话 `4dfb369d`）：`read` 一张 GIF 后，pi 把图片原样以
 * `image/gif` 塞进 `image_url`，OpenAI 兼容端点回了 400
 * `Only https image URLs are fetched (…): … Send a public https image URL, or the image inline as a
 * base64 data URL: data:image/png;base64,… data:image/jpeg;base64,… or data:image/webp;base64,…`
 * ——**只认 png/jpeg/webp**，gif 与 bmp 被拒。更糟的是它成了一次**死锁**：那条坏 block 已经进了
 * transcript，此后每一次往返都跟着重发、每一次都被同一个 400 拒掉，48 轮里 37 轮失败、0 次工具调用，
 * 用户看到的是「操作没有完成，平台没能识别出具体原因」——重试、续跑、换措辞都不管用。
 *
 * 所以这道闸门要挡住的是「转发格式」，而不是「图片内容」：
 *
 * 1. `tool_result`（源头）：新读出来的图片块在**落进 transcript 之前**就规范成 png/jpeg/webp，
 *    于是坏格式不会再被存下来，也不会在后续每一轮被重发。
 * 2. `context`（兜底）：已经存在的老会话、以及非工具来源的图片（用户消息里直接带图），
 *    在**每次请求前**再规范一次——这不是重复劳动，而是「已经坏掉的会话还能被救回来」的唯一时机，
 *    用户的 `4dfb369d` 就是这种：不改它，那个会话永远打不开。
 *
 * 为什么不干脆把非白名单的图片丢掉：丢图等于让模型「瞎着」回答问题，它会把「没看到」当「图片里没有」。
 * 能转就转（gif/bmp → png，单帧），转不了（没有 WASM 转码器、或文件损坏）才降级成一句文字说明，
 * 并明确告诉模型「图片没进来」，把「猜」变成「知道」。
 */

/** 端点明确收得下的三种。CommandCode 的 400 原文逐个点名（见文件头）。 */
export const PROVIDER_SAFE_IMAGE_MIME: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

/** 关掉这道闸门的环境变量：`0` = 原样放行（排障用，收到 400 就是当初那个死锁）。 */
export const IMAGE_GUARD_ENV = "PROTO_AGENT_IMAGE_GUARD";

export function resolveImageGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[IMAGE_GUARD_ENV]?.trim() !== "0";
}

/** 一张图在内容里的最小形状——`ImageContent` 与 pi 的 `AgentMessage` 内容块都满足。 */
export interface ImageLike {
  type: "image";
  data: string;
  mimeType: string;
}

export function isImageBlock(value: unknown): value is ImageLike {
  if (!value || typeof value !== "object") return false;
  const block = value as { type?: unknown; data?: unknown; mimeType?: unknown };
  return block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
}

/** 小写并去掉 `;charset=…` 一类参数：`image/JPEG` 和 `image/jpeg;q=1` 都算 jpeg。 */
export function baseMimeType(mimeType: string): string {
  return (mimeType.split(";")[0] ?? mimeType).trim().toLowerCase();
}

export function isProviderSafeMime(mimeType: string): boolean {
  return PROVIDER_SAFE_IMAGE_MIME.includes(baseMimeType(mimeType));
}

/** 转码器签名：给测试换实现用，默认走 pi 的 photon（`null` = 转不了）。 */
export type ImageTranscoder = (base64Data: string, mimeType: string) => Promise<{ data: string; mimeType: string } | null>;

const defaultTranscoder: ImageTranscoder = async (base64Data, mimeType) => convertToPng(base64Data, mimeType);

/**
 * 换过的图片缓存：key 是**内容**（mime + sha1），不是文件路径。
 *
 * `context` 每次请求前都会跑，同一张图会被反复看到；没有缓存的话一张 300KB 的 GIF 每轮都要重新
 * 解码一次（实测 42ms，一轮能撞上好几次）。只存已转好的结果与「转不了」的结论，够用且不会无限长。
 */
const converted = new Map<string, ImageLike | null>();
const MAX_CACHED_IMAGES = 64;

function cacheKey(block: ImageLike): string {
  return `${baseMimeType(block.mimeType)}:${createHash("sha1").update(block.data).digest("hex")}`;
}

export interface NormalizeOutcome {
  /** 替换后的图片块；`null` = 这张图进不了请求，调用方应换成文字说明。 */
  image: ImageLike | null;
  /** 是否真的做了转换（原始格式就不在白名单里）。 */
  converted: boolean;
  /** 原始格式，写进给模型看的说明里。 */
  from: string;
}

/** 把一张图规范成端点收得下的格式。安全格式原样返回，不做任何解码。 */
export async function normalizeImageBlock(block: ImageLike, transcode: ImageTranscoder = defaultTranscoder): Promise<NormalizeOutcome> {
  const from = baseMimeType(block.mimeType);
  if (isProviderSafeMime(from)) return { image: { ...block, mimeType: from }, converted: false, from };

  const key = cacheKey(block);
  const hit = converted.get(key);
  if (hit !== undefined) return { image: hit, converted: true, from };
  if (converted.size > MAX_CACHED_IMAGES) converted.clear();

  let result: ImageLike | null = null;
  try {
    const png = await transcode(block.data, from);
    if (png?.data && isProviderSafeMime(png.mimeType)) {
      result = { type: "image", data: png.data, mimeType: baseMimeType(png.mimeType) };
    }
  } catch {
    // 转码器抛错（WASM 没加载、字节损坏）与返回 null 是同一件事：这张图进不了请求。不往上抛——
    // 一次转码失败不该让整轮对话挂掉，那是这道闸门要防的那类事故。
    result = null;
  }
  converted.set(key, result);
  return { image: result, converted: true, from };
}

/**
 * 一次请求里模型最多收几张「这轮新读出来的图」。
 *
 * 有的端点按这个硬数卡：一轮第 9 张图直接 400
 * `This turn adds 9 images (the images after the last assistant message); … takes at most 8 new
 * images per turn`。它和上面那条 400 一样会**锁死会话**——坏轮留在 transcript 里，之后每一轮重发、
 * 每一轮被拒。与其让端点拒掉整轮，平台自己把**最旧的**几张扔掉：模型手上永远是最近的那 N 张，
 * 需要早先那张就再 `read` 一次文件（文件还在，读一次比整轮失败便宜得多）。
 */
export const DEFAULT_MAX_NEW_IMAGES_PER_TURN = 8;

/** 上限的调节口子；`0` = 不限（关掉这道闸门）。 */
export const IMAGE_TURN_MAX_ENV = "PROTO_AGENT_IMAGE_TURN_MAX";

export function resolveImageTurnMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[IMAGE_TURN_MAX_ENV]?.trim();
  if (!raw) return DEFAULT_MAX_NEW_IMAGES_PER_TURN;
  // 只认十进制整数：`Number("1e1")` / `Number("0x10")` 会静默变成 10 / 16，改配置的人看不出写错了。
  if (!/^\d+$/.test(raw)) return DEFAULT_MAX_NEW_IMAGES_PER_TURN;
  return Number(raw);
}

/** 「要看那张」的下一步：有路径就让模型自己去读，没有路径就别给一条走不通的建议。 */
function reReadHint(path: string | undefined): string {
  return path ? `文件在 ${path}，要看就再 read 一次。` : "要看那张就按需再取一次（重新 read 文件，或让用户重发）。";
}

/** 扔图时留在原位的那句话：让模型知道「有几张没进来」，而不是以为自己看全了。 */
function droppedImagesNote(maxImages: number, dropped: number, path?: string): string {
  return `[较早的 ${dropped} 张图没有随请求发送：一次请求最多 ${maxImages} 张，只送最近的 ${maxImages} 张；${reReadHint(path)}]`;
}

/**
 * 历史图换成的那句话：**只留路径**。
 *
 * 以前每一轮都把所有历史图片（base64）重发一遍，会话越聊越贵、越聊越容易被端点按图片数拒掉；
 * 图本身还在 transcript 里，也在磁盘上，模型需要时再 `read` 一次就行。
 */
function historyImageNote(count: number, path?: string): string {
  return `[较早的 ${count} 张图已移出上下文，不再随每次请求重发；${reReadHint(path)}]`;
}

/** 转不了时给模型看的那句话：**明确说图没进来**，并给出可继续的路，而不是留空白。 */
export function unavailableImageNote(from: string): string {
  return `[图片没有随请求发送：模型提供商只接受 png/jpeg/webp，这张是 ${from}，平台也转不动它。要我看图就用 png 或 jpg 重新生成/另存一次；能靠文字判断的话直接问你手上的问题。]`;
}

/** 转码说明的开头：削图时靠它认出「这条说明属于刚被删掉的那张图」，一起清掉。 */
const CONVERTED_IMAGE_NOTE_PREFIX = "[图片已转成 PNG 提交";

/** 转换成功时的说明：动图只剩第一帧，这件事必须让模型知道，否则它会按「我看到的是一整段动画」推理。 */
export function convertedImageNote(from: string): string {
  return `${CONVERTED_IMAGE_NOTE_PREFIX}（原格式 ${from}）：要是动图，模型只看到第一帧。]`;
}

/** 缩图说明的开头：削图时靠它认出「这条说明属于刚被删掉的那张图」，一起清掉。 */
const SHRUNK_IMAGE_NOTE_PREFIX = "[图已缩到";

function isConvertedImageNote(block: unknown): boolean {
  const text = (block as { text?: unknown } | null | undefined)?.text;
  return typeof text === "string" && (text.startsWith(CONVERTED_IMAGE_NOTE_PREFIX) || text.startsWith(SHRUNK_IMAGE_NOTE_PREFIX));
}

/**
 * 处理一段内容块列表：图片规范化（格式 + 尺寸），转不了的换成文字说明；非图片块原样保留。
 *
 * 两步都发生在**落进 transcript 之前**：
 * 1. 格式——端点只收 png/jpeg/webp（见文件头）；
 * 2. 尺寸——超过长边上限就缩（见 `tool-image-shrink.ts`，依据是 2026-11-17 子代理被 21MB 图拖死后墙钟）。
 * 两步都可能把图片块换成「图片 + 一句说明」，说明**插在图片原位**（而不是追加到末尾）：多张图时顺序仍
 * 然对得上，模型不会把第 3 张的说明读成第 1 张的。
 */
export async function normalizeContentBlocks<T>(blocks: readonly T[], transcode: ImageTranscoder = defaultTranscoder, shrink?: ImageShrinker, path?: string): Promise<{ blocks: T[]; changed: boolean }> {
  const out: T[] = [];
  let changed = false;
  for (const block of blocks) {
    if (!isImageBlock(block)) {
      out.push(block);
      continue;
    }
    const outcome = await normalizeImageBlock(block, transcode);
    if (outcome.converted) {
      changed = true;
      if (outcome.image) {
        out.push({ ...(block as unknown as Record<string, unknown>), mimeType: outcome.image.mimeType, data: outcome.image.data } as unknown as T);
        out.push({ type: "text", text: convertedImageNote(outcome.from) } as unknown as T);
        continue;
      }
      out.push({ type: "text", text: unavailableImageNote(outcome.from) } as unknown as T);
      continue;
    }
    const size = await shrinkImageBlock(block, shrink);
    if (!size) {
      out.push(block);
      continue;
    }
    changed = true;
    out.push({ ...(block as unknown as Record<string, unknown>), mimeType: size.mimeType, data: size.data } as unknown as T);
    out.push({ type: "text", text: shrunkImageNote(size, path) } as unknown as T);
  }
  return { blocks: changed ? out : (blocks as T[]), changed };
}

function contentBlocksOf(message: unknown): readonly unknown[] | undefined {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : undefined;
}

function imageCountOf(message: unknown): number {
  return contentBlocksOf(message)?.filter(isImageBlock).length ?? 0;
}

/**
 * 一条助手消息**会不会真的进请求**。
 *
 * 端点的「最后一条助手消息之后」按它收到的消息算，而提供商会把「没文本、没 toolCall」的助手消息
 * 直接丢掉（`openai-completions.js` 的 `continue`、`anthropic-messages.js` 的 `blocks.length === 0`）。
 * 400 / abort 之后的失败轮恰好就是这种空消息——按 transcript 的位置当边界，会把这轮之前所有图都
 * 划到窗口外，一张都不削，**坏轮就永远重发了**（评审 2026-11-14 实测 `dropped = 0`）。
 */
function isDeliveredAssistant(message: unknown): boolean {
  if ((message as { role?: unknown } | null | undefined)?.role !== "assistant") return false;
  const content = contentBlocksOf(message);
  if (!content) return false;
  for (const block of content) {
    const type = (block as { type?: unknown } | null | undefined)?.type;
    if (type === "toolCall") return true;
    if (type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text.trim().length > 0) return true;
    }
  }
  return false;
}

/** 最后一条**真会进请求**的助手消息下标；没有则 -1（整段都算本轮）。 */
function lastDeliveredAssistantIndex(messages: readonly unknown[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isDeliveredAssistant(messages[index])) return index;
  }
  return -1;
}

/** `toolCallId → 文件路径`：只认 `read` 的调用，用来告诉模型「那张图在哪个文件」。 */
function readPathsOf(messages: readonly unknown[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const message of messages) {
    const content = contentBlocksOf(message);
    if (!content) continue;
    for (const block of content) {
      const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: { path?: unknown } } | null | undefined;
      if (call?.type !== "toolCall" || call.name !== "read") continue;
      if (typeof call.id !== "string") continue;
      const path = call.arguments?.path;
      if (typeof path === "string" && path) paths.set(call.id, path);
    }
  }
  return paths;
}

/** 删掉一条消息里最旧的 `dropCount` 张图，在**第一张被删的图原位**留一句说明。 */
function dropOldestImages<T>(message: T, dropCount: number, note: string): T {
  const content = contentBlocksOf(message) as readonly unknown[];
  const kept: unknown[] = [];
  let left = dropCount;
  let noted = false;
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (left > 0 && isImageBlock(block)) {
      if (!noted) {
        kept.push({ type: "text", text: note });
        noted = true;
      }
      left -= 1;
      // 图删了，紧跟着的「已转成 PNG 提交」就成了一句话在说一张不存在的图，一起清掉。
      if (index + 1 < content.length && isConvertedImageNote(content[index + 1])) index += 1;
      continue;
    }
    kept.push(block);
  }
  return { ...(message as Record<string, unknown>), content: kept } as unknown as T;
}

/**
 * 发送前的图片投影：**历史图只留路径，本轮超上限的图从最旧的开始扔。**
 *
 * 两个窗口，一句话说清：
 * - 最后一条**真会进请求**的助手消息之前 = 历史，图已经看过了、每轮重发纯属浪费，换成一行带路径的说明；
 * - 之后 = 本轮，图要真发，但不超过 `maxImages`，超了扔最旧的（端点按这个数卡 400）。
 *
 * 只改**要发出去的这份**，transcript 里的原图不动：需要时再 `read` 一次，会话也还能回退。
 * 返回 `undefined` 表示没有任何要改的（调用方别白复制一份上下文）。
 */
export function projectRequestImages<T>(messages: readonly T[], maxImages: number): { messages: T[]; elided: number; dropped: number } | undefined {
  const windowStart = lastDeliveredAssistantIndex(messages) + 1;

  // 一趟数完：历史段全部要换、本轮段判超额，用的是同一份计数。
  const counts = messages.map(imageCountOf);
  let elided = 0;
  let turnTotal = 0;
  for (let index = 0; index < counts.length; index += 1) {
    if (index < windowStart) elided += counts[index];
    else turnTotal += counts[index];
  }
  const dropped = maxImages > 0 ? Math.max(0, turnTotal - maxImages) : 0;
  if (elided === 0 && dropped === 0) return undefined;

  const dropPerMessage = new Map<number, number>();
  for (let index = 0; index < windowStart; index += 1) {
    if (counts[index]) dropPerMessage.set(index, counts[index]);
  }
  // 本轮超上限：从最旧的开始数，凑够 `dropped` 张为止。
  let left = dropped;
  for (let index = windowStart; index < counts.length && left > 0; index += 1) {
    const take = Math.min(counts[index], left);
    if (take <= 0) continue;
    dropPerMessage.set(index, take);
    left -= take;
  }

  const paths = readPathsOf(messages);
  const next = messages.map((message, index) => {
    const count = dropPerMessage.get(index);
    if (!count) return message;
    const path = paths.get((message as { toolCallId?: unknown } | null | undefined)?.toolCallId as string);
    const note = index < windowStart ? historyImageNote(count, path) : droppedImagesNote(maxImages, count, path);
    return dropOldestImages(message, count, note);
  });
  return { messages: next, elided, dropped };
}

/**
 * `tool_result` 那一半：把**这次**读出来的图片块换掉，让它进 transcript 时就是干净的。
 *
 * 只碰图片块，其余内容（含 `structuredContent`）原样带回——参照 `tool-output-budget.ts` 的同一约定：
 * 替换 `content` 而不带回 `structuredContent` 会把它丢掉。
 */
export async function applyImageGuardToToolResult(
  event: Pick<ToolResultEvent, "content" | "structuredContent" | "input"> | { content: unknown[]; structuredContent?: unknown; input?: Record<string, unknown> },
  transcode: ImageTranscoder = defaultTranscoder,
  shrink?: ImageShrinker,
): Promise<ToolResultEventResult | undefined> {
  if (!Array.isArray(event.content)) return undefined;
  const path = typeof (event.input as { path?: unknown } | undefined)?.path === "string" ? ((event.input as { path: string }).path) : undefined;
  const { blocks, changed } = await normalizeContentBlocks(event.content, transcode, shrink, path);
  if (!changed) return undefined;
  return {
    content: blocks as ToolResultEventResult["content"],
    ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent as ToolResultEventResult["structuredContent"] } : {}),
  };
}

/**
 * `context` 那一半：请求发出前再看一遍整段 transcript。
 *
 * 这里才是「已经坏掉的会话还能救」的地方——坏 block 是**过去**写进去的，`tool_result` 那半管不到它。
 * 返回 `undefined` 表示整段都没有需要改的（pi 只在返回值非空时替换消息列表，没必要时别复制一遍上下文）。
 */
export async function applyImageGuardToMessages(
  messages: readonly unknown[],
  transcode: ImageTranscoder = defaultTranscoder,
  options: { maxImages?: number; shrink?: ImageShrinker } = {},
): Promise<unknown[] | undefined> {
  const paths = readPathsOf(messages);
  let formatted: unknown[] | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const content = contentBlocksOf(message);
    if (!content || !content.some(isImageBlock)) continue;
    const path = paths.get((message as { toolCallId?: unknown } | null | undefined)?.toolCallId as string);
    const { blocks, changed } = await normalizeContentBlocks(content, transcode, options.shrink, path);
    if (!changed) continue;
    formatted ??= [...messages];
    formatted[index] = { ...(message as Record<string, unknown>), content: blocks };
  }
  // 格式修好了再投影：这一步只在**发送前**生效，transcript 里的原图不动，所以早先那张随时还能再读回来。
  const maxImages = options.maxImages ?? resolveImageTurnMax();
  const projected = projectRequestImages(formatted ?? messages, maxImages);
  if (!projected) return formatted;
  // 「图没发出去」必须留痕：事后排障时这是唯一能复盘的证据（界面与 transcript 都看不出差别）。
  console.log(`[image-guard] 请求前改图：历史 ${projected.elided} 张只留路径、本轮超上限删 ${projected.dropped} 张（上限 ${maxImages}）`);
  return projected.messages;
}

/** 缓存只对长会话有意义，测试之间要能清掉。 */
export function clearImageGuardCache(): void {
  converted.clear();
  resetMaxEdge();
}

/**
 * 挂到 pi 会话上的那个扩展（`pi-sdk.ts` 的 `extensionFactories` 里用）。
 *
 * 两半一起装：`tool_result` 挡住新产生的坏格式、把大图缩到长边上限，`context` 修好已经存在的
 * （老会话、用户直接带的图）。
 */
export function createToolImageGuardExtension(options: { transcode?: ImageTranscoder; shrink?: ImageShrinker; enabled?: boolean; maxImages?: number } = {}): (pi: ExtensionAPI) => void {
  const enabled = options.enabled ?? resolveImageGuardEnabled();
  const transcode = options.transcode ?? defaultTranscoder;
  return (pi: ExtensionAPI): void => {
    if (!enabled) return;
    pi.on("tool_result", (event) => applyImageGuardToToolResult(event, transcode, options.shrink));
    pi.on("context", async (event: ContextEvent): Promise<ContextEventResult | undefined> => {
      const messages = await applyImageGuardToMessages(event.messages, transcode, options);
      return messages ? { messages: messages as ContextEvent["messages"] } : undefined;
    });
  };
}

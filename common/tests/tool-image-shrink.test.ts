import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_EDGE,
  clearShrinkCache,
  resetMaxEdge,
  resolveMaxEdge,
  setMaxEdge,
  shrinkImageBlock,
  type ImageShrinker,
} from "../engine/runtime/tool-image-shrink.js";
import { applyImageGuardToMessages, applyImageGuardToToolResult, normalizeContentBlocks } from "../engine/runtime/tool-image-guard.js";

/**
 * 为什么要缩图：2026-11-17 三个评审子代理读 1920×1080 的渲染图，每张 2.4–6MB，base64 后 3.2–4.3MB，
 * 而 transcript 里的图**每一轮都重发**——一步 20 多秒，三个子代理都在 300s 墙钟被掐断，分析全丢。
 * 所以这里测的是三件事：该缩的缩、不该缩的不动、缩不动时原样交回（绝不把图弄丢）。
 */

const png = (marker: string) => ({ type: "image" as const, data: `data-${marker}`, mimeType: "image/png" });

/** 假缩图器：按 data 里带不带 `big` 决定缩不缩，`bang` 用来测异常路径。 */
const fakeShrink = vi.fn<ImageShrinker>(async (block) => {
  if (block.data.includes("bang")) throw new Error("photon 炸了");
  if (!block.data.includes("big")) return null;
  return { data: "small", mimeType: "image/jpeg", width: 1568, height: 882, fromWidth: 3840, fromHeight: 2160 };
});

beforeEach(() => {
  clearShrinkCache();
  setMaxEdge(DEFAULT_MAX_EDGE);
  fakeShrink.mockClear();
});

describe("开关", () => {
  it("长边默认 1568（视觉编码器实际吃下的上限，再大也被它缩掉）", () => {
    expect(DEFAULT_MAX_EDGE).toBe(1568);
    expect(resolveMaxEdge({})).toBe(1568);
  });

  it("环境变量只认十进制整数，别的值退回默认", () => {
    expect(resolveMaxEdge({ PROTO_AGENT_IMAGE_MAX_EDGE: "1024" })).toBe(1024);
    expect(resolveMaxEdge({ PROTO_AGENT_IMAGE_MAX_EDGE: "0" })).toBe(0);
    expect(resolveMaxEdge({ PROTO_AGENT_IMAGE_MAX_EDGE: "8k" })).toBe(1568);
    expect(resolveMaxEdge({ PROTO_AGENT_IMAGE_MAX_EDGE: "1e3" })).toBe(1568);
  });

  it("`0` = 关掉缩图：原图原样保留，连缩图器都不叫", async () => {
    setMaxEdge(0);
    expect(await shrinkImageBlock(png("big"), fakeShrink)).toBeUndefined();
    expect(fakeShrink).not.toHaveBeenCalled();
  });
});

describe("shrinkImageBlock", () => {
  it("小图不动（返回 undefined 让调用方原样保留）", async () => {
    expect(await shrinkImageBlock(png("small"), fakeShrink)).toBeUndefined();
  });

  it("大图缩到上限，并带回归一化后的尺寸用于写说明", async () => {
    const out = await shrinkImageBlock(png("big"), fakeShrink);
    expect(out).toMatchObject({ width: 1568, height: 882, fromWidth: 3840, fromHeight: 2160, mimeType: "image/jpeg" });
  });

  it("缩图器抛错时原样交回：拿不到图比图小一点严重得多", async () => {
    await expect(shrinkImageBlock(png("big-bang"), fakeShrink)).resolves.toBeUndefined();
  });

  it("同一张图第二次进来走缓存，不重复解码（一张 1080p 要 130–210ms）", async () => {
    await shrinkImageBlock(png("big"), fakeShrink);
    const again = await shrinkImageBlock(png("big"), fakeShrink);
    expect(fakeShrink).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ width: 1568, fromWidth: 3840 });
  });

  it("缓存键是内容不是引用：内容不同不串", async () => {
    await shrinkImageBlock(png("big-1"), fakeShrink);
    await shrinkImageBlock(png("big-2"), fakeShrink);
    expect(fakeShrink).toHaveBeenCalledTimes(2);
  });
});

describe("接进闸门", () => {
  it("content 块：缩完仍是图片块，紧跟一句说明（说明图被缩过、原图在哪）", async () => {
    const { blocks, changed } = await normalizeContentBlocks([png("big")], undefined, fakeShrink, "/tmp/shot.png");
    expect(changed).toBe(true);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: "image", data: "small", mimeType: "image/jpeg" });
    expect((blocks[1] as unknown as { text: string }).text).toContain("1568");
    expect((blocks[1] as unknown as { text: string }).text).toContain("/tmp/shot.png");
  });

  it("不需要缩时原样返回同一个数组（不改就不复制）", async () => {
    const input = [png("small")];
    const { blocks, changed } = await normalizeContentBlocks(input, undefined, fakeShrink);
    expect(changed).toBe(false);
    expect(blocks).toBe(input);
  });

  it("read 的路径带进说明：模型知道去哪裁细节", async () => {
    const result = await applyImageGuardToToolResult({ content: [png("big")], input: { path: "/a/b/t26.png" } }, undefined, fakeShrink);
    expect(JSON.stringify(result?.content)).toContain("/a/b/t26.png");
  });

  it("缩图说明会被「历史图只留路径」一起清掉：不留一句在说一张不存在的图", async () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/x.png" } }] },
      // transcript 里存的是「图 + 缩图说明」；再取一次时那句话必须跟着图一起消失。
      { role: "toolResult", toolCallId: "c1", content: [png("big")] },
      { role: "assistant", content: [{ type: "text", text: "看完了" }] },
    ];
    const out = await applyImageGuardToMessages(messages, undefined, { shrink: fakeShrink });
    const flat = JSON.stringify(out);
    expect(flat).not.toContain("[图已缩到");
    expect(flat).toContain("已移出上下文");
    expect(flat).toContain("/x.png");
  });
});

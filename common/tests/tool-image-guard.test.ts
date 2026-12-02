import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROVIDER_SAFE_IMAGE_MIME,
  applyImageGuardToMessages,
  applyImageGuardToToolResult,
  baseMimeType,
  clearImageGuardCache,
  convertedImageNote,
  createToolImageGuardExtension,
  isImageBlock,
  isProviderSafeMime,
  normalizeContentBlocks,
  normalizeImageBlock,
  resolveImageGuardEnabled,
  resolveImageTurnMax,
  projectRequestImages,
  unavailableImageNote,
} from "../engine/runtime/tool-image-guard.js";

/**
 * 这道闸门为什么存在：`read` 一张 GIF，pi 原样以 `image/gif` 塞进请求，端点回 400
 * `Only https image URLs are fetched …`；那条坏 block 留在 transcript 里，此后每一轮重发、
 * 每一轮 400，会话死锁（2026-11-12，37/48 轮失败）。所以这里测的不是「图片处理」，
 * 是**任何一张图都不允许以端点不收的格式出门**。
 */

const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AH1kAAAABJRU5ErkJggg==";

/** 假转码器：认得 gif/bmp，其它一律 null（和真实转换器一样会失败，用来测降级路径）。 */
const fakeTranscode = vi.fn(async (data: string, mimeType: string) => {
  if (mimeType === "image/gif" || mimeType === "image/bmp") return { data: `png(${data.length})`, mimeType: "image/png" };
  return null;
});

beforeEach(() => {
  clearImageGuardCache();
  fakeTranscode.mockClear();
});

describe("格式判定", () => {
  it("只把 png / jpeg / webp 放行", () => {
    expect(PROVIDER_SAFE_IMAGE_MIME).toEqual(["image/png", "image/jpeg", "image/webp"]);
    expect(isProviderSafeMime("image/png")).toBe(true);
    expect(isProviderSafeMime("image/jpeg")).toBe(true);
    expect(isProviderSafeMime("image/webp")).toBe(true);
    expect(isProviderSafeMime("image/gif")).toBe(false);
    expect(isProviderSafeMime("image/bmp")).toBe(false);
  });

  it("忽略大小写与参数，不让 `image/JPEG; q=1` 漏过去或误判", () => {
    expect(baseMimeType("image/JPEG")).toBe("image/jpeg");
    expect(baseMimeType(" image/png ; charset=binary")).toBe("image/png");
    expect(isProviderSafeMime("IMAGE/PNG")).toBe(true);
    expect(isProviderSafeMime("image/GIF")).toBe(false);
  });

  it("只认真的图片块", () => {
    expect(isImageBlock({ type: "image", data: GIF, mimeType: "image/gif" })).toBe(true);
    expect(isImageBlock({ type: "text", text: "x" })).toBe(false);
    expect(isImageBlock({ type: "image", data: GIF })).toBe(false);
    expect(isImageBlock(null)).toBe(false);
    expect(isImageBlock("image")).toBe(false);
  });

  it("环境变量 `0` 才关掉，别的值一律当作开着", () => {
    expect(resolveImageGuardEnabled({})).toBe(true);
    expect(resolveImageGuardEnabled({ PROTO_AGENT_IMAGE_GUARD: "1" })).toBe(true);
    expect(resolveImageGuardEnabled({ PROTO_AGENT_IMAGE_GUARD: "0" })).toBe(false);
    expect(resolveImageGuardEnabled({ PROTO_AGENT_IMAGE_GUARD: " 0 " })).toBe(false);
    expect(resolveImageGuardEnabled({ PROTO_AGENT_IMAGE_GUARD: "no" })).toBe(true);
  });
});

describe("normalizeImageBlock", () => {
  it("安全格式原样返回，连解码都不做", async () => {
    const out = await normalizeImageBlock({ type: "image", data: PNG, mimeType: "image/png" }, fakeTranscode);
    expect(out).toMatchObject({ image: { type: "image", data: PNG, mimeType: "image/png" }, converted: false });
    expect(fakeTranscode).not.toHaveBeenCalled();
  });

  it("gif 转成 png", async () => {
    const out = await normalizeImageBlock({ type: "image", data: GIF, mimeType: "image/gif" }, fakeTranscode);
    expect(out.converted).toBe(true);
    expect(out.from).toBe("image/gif");
    expect(out.image).toEqual({ type: "image", data: `png(${GIF.length})`, mimeType: "image/png" });
  });

  it("转不动时返回 null，而不是把原图放出去", async () => {
    const out = await normalizeImageBlock({ type: "image", data: GIF, mimeType: "image/gif" }, async () => null);
    expect(out.converted).toBe(true);
    expect(out.image).toBeNull();
  });

  it("转码器抛错也不往上抛：一次转码失败不该让整轮对话挂掉", async () => {
    const out = await normalizeImageBlock({ type: "image", data: GIF, mimeType: "image/gif" }, async () => {
      throw new Error("wasm 没加载");
    });
    expect(out.image).toBeNull();
  });

  it("转码器返回了个同样不收的格式，等于没转", async () => {
    const out = await normalizeImageBlock({ type: "image", data: GIF, mimeType: "image/gif" }, async () => ({ data: "x", mimeType: "image/gif" }));
    expect(out.image).toBeNull();
  });

  it("同一张图第二次进来走缓存，不重复解码（一张 300KB 的 GIF 要 40ms+）", async () => {
    const block = { type: "image" as const, data: GIF, mimeType: "image/gif" };
    await normalizeImageBlock(block, fakeTranscode);
    await normalizeImageBlock(block, fakeTranscode);
    expect(fakeTranscode).toHaveBeenCalledTimes(1);
  });

  it("缓存键是内容不是路径：同格式不同内容不串", async () => {
    await normalizeImageBlock({ type: "image", data: GIF, mimeType: "image/gif" }, fakeTranscode);
    const second = await normalizeImageBlock({ type: "image", data: "AAAA", mimeType: "image/gif" }, fakeTranscode);
    expect(fakeTranscode).toHaveBeenCalledTimes(2);
    expect(second.image?.data).toBe("png(4)");
  });
});

describe("normalizeContentBlocks", () => {
  it("文字块原样保留，图片块换成 png 并在原位补一句说明", async () => {
    const { blocks, changed } = await normalizeContentBlocks(
      [
        { type: "text", text: "这是截图" },
        { type: "image", data: GIF, mimeType: "image/gif" },
        { type: "text", text: "看完告诉我" },
      ],
      fakeTranscode,
    );
    expect(changed).toBe(true);
    expect(blocks[0]).toEqual({ type: "text", text: "这是截图" });
    expect(blocks[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(blocks[2]).toEqual({ type: "text", text: convertedImageNote("image/gif") });
    expect(blocks[3]).toEqual({ type: "text", text: "看完告诉我" });
  });

  it("说明插在图片原位：多张图时顺序不会错位", async () => {
    const { blocks } = await normalizeContentBlocks(
      [
        { type: "image", data: GIF, mimeType: "image/gif" },
        { type: "image", data: PNG, mimeType: "image/png" },
      ],
      fakeTranscode,
    );
    expect(blocks[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(blocks[1]).toMatchObject({ type: "text" });
    expect(blocks[2]).toMatchObject({ type: "image", data: PNG });
  });

  it("全是安全格式时原样返回同一个数组（不改就不复制）", async () => {
    const input = [{ type: "image", data: PNG, mimeType: "image/png" }];
    const { blocks, changed } = await normalizeContentBlocks(input, fakeTranscode);
    expect(changed).toBe(false);
    expect(blocks).toBe(input);
  });

  it("转不了就换成文字，并**明确说图没进来**（不能让模型以为图里没内容）", async () => {
    const { blocks } = await normalizeContentBlocks([{ type: "image", data: "x", mimeType: "image/gif" }], async () => null);
    expect(blocks).toEqual([{ type: "text", text: unavailableImageNote("image/gif") }]);
    expect(unavailableImageNote("image/gif")).toContain("image/gif");
    expect(unavailableImageNote("image/gif")).toMatch(/没有随请求发送/);
  });

  it("动图只剩第一帧这件事要说出来", () => {
    expect(convertedImageNote("image/gif")).toMatch(/第一帧/);
  });
});

describe("applyImageGuardToToolResult", () => {
  it("read 出来的 gif 在落进 transcript 前就被换掉", async () => {
    const result = await applyImageGuardToToolResult(
      { content: [{ type: "text", text: "Read image file" }, { type: "image", data: GIF, mimeType: "image/gif" }] },
      fakeTranscode,
    );
    expect(result?.content?.[1]).toMatchObject({ type: "image", mimeType: "image/png" });
  });

  it("structuredContent 要跟着带回：只换 content 会把它丢掉", async () => {
    const structured = { files: ["a.gif"] };
    const result = await applyImageGuardToToolResult(
      { content: [{ type: "image", data: GIF, mimeType: "image/gif" }], structuredContent: structured },
      fakeTranscode,
    );
    expect(result?.structuredContent).toEqual(structured);
  });

  it("没有需要改的就不返回结果（让 pi 保持原样）", async () => {
    expect(await applyImageGuardToToolResult({ content: [{ type: "text", text: "ok" }] }, fakeTranscode)).toBeUndefined();
    expect(await applyImageGuardToToolResult({ content: [{ type: "image", data: PNG, mimeType: "image/png" }] }, fakeTranscode)).toBeUndefined();
    expect(await applyImageGuardToToolResult({ content: "不是数组" as never }, fakeTranscode)).toBeUndefined();
  });
});

describe("applyImageGuardToMessages", () => {
  it("修好已经写进 transcript 的坏 block——老会话还能救回来", async () => {
    const messages = [
      { role: "user", content: "看看这张图" },
      { role: "tool", content: [{ type: "image", data: GIF, mimeType: "image/gif" }] },
    ];
    const next = await applyImageGuardToMessages(messages, fakeTranscode);
    expect(next?.[1]).toMatchObject({ content: [{ type: "image", mimeType: "image/png" }, { type: "text" }] });
    // 文字消息不该被无谓地复制成新对象
    expect(next?.[0]).toBe(messages[0]);
  });

  it("用户直接贴的图也管（不只是工具读出来的）", async () => {
    const next = await applyImageGuardToMessages([{ role: "user", content: [{ type: "image", data: GIF, mimeType: "image/gif" }] }], fakeTranscode);
    expect(next?.[0]).toMatchObject({ role: "user", content: [{ type: "image", mimeType: "image/png" }, { type: "text" }] });
  });

  it("整段都干净时返回 undefined（没必要时不复制整个上下文）", async () => {
    const messages = [{ role: "user", content: "hi" }, { role: "user", content: [{ type: "image", data: PNG, mimeType: "image/png" }] }];
    expect(await applyImageGuardToMessages(messages, fakeTranscode)).toBeUndefined();
  });

  it("畸形消息不炸", async () => {
    const messages = [null, "x", { role: "user" }, { role: "user", content: {} }, { role: "user", content: [{ type: "image", data: GIF, mimeType: "image/gif" }] }];
    const next = await applyImageGuardToMessages(messages, fakeTranscode);
    expect(next).toHaveLength(5);
  });
});

/** 一组只有图片的用户消息：`count` 张，不触发格式转码（已是 png）。 */
function pngMessages(count: number, role = "user"): Array<{ role: string; content: unknown[] }> {
  return Array.from({ length: count }, () => ({ role, content: [{ type: "image", data: PNG, mimeType: "image/png" }] }));
}

function countImages(messages: readonly unknown[]): number {
  let total = 0;
  for (const message of messages) {
    const content = (message as { content?: unknown })?.content;
    if (Array.isArray(content)) total += content.filter(isImageBlock).length;
  }
  return total;
}

function noteTexts(messages: readonly unknown[], needle = "没有随请求发送"): string[] {
  const out: string[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text.includes(needle)) out.push(text);
    }
  }
  return out;
}

/** 最小的假 pi：只收集注册了哪些 handler，够验证「钩子挂上了」与「钩子怎么回的」。 */
function fakePi() {
  const handlers = new Map<string, (event: never) => unknown>();
  return { handlers, on: (name: string, handler: (event: never) => unknown) => handlers.set(name, handler) } as never;
}

/** 一条 `read` 了图片的完整回合：toolCall 带路径，toolResult 带图片。 */
function readImageTurn(path: string, image = PNG, mimeType = "image/png") {
  return [
    { role: "assistant", content: [{ type: "toolCall", id: `call-${path}`, name: "read", arguments: { path } }] },
    { role: "toolResult", toolCallId: `call-${path}`, toolName: "read", content: [{ type: "text", text: `Read image file [${mimeType}]` }, { type: "image", data: image, mimeType }] },
  ];
}

/**
 * 发送前的图片投影：为什么存在——
 * ① 2026-11-14 一个会话发了 9 张图，端点回 400 `takes at most 8 new images per turn`，整轮死掉；
 * ② 历史图片以前每轮全量重发（base64），越聊越贵、也更容易碰到 ① 的那条边界。
 * 所以这里测的是：**发出去的这份里，历史图只剩路径，本轮图不超过上限，且说清楚了哪几张没发**。
 */
describe("projectRequestImages", () => {
  it("本轮超过上限时扔最旧的，只留最近 N 张", () => {
    const out = projectRequestImages(pngMessages(9), 8)!;
    expect(out.dropped).toBe(1);
    expect(countImages(out.messages)).toBe(8);
    // 留下的必须是最后 8 条：第 1 条被换成了说明
    expect((out.messages[0] as { content: unknown[] }).content.some(isImageBlock)).toBe(false);
    expect((out.messages[8] as { content: unknown[] }).content.some(isImageBlock)).toBe(true);
  });

  it("扔掉的图在原位留一句话，并说清上限与张数", () => {
    const out = projectRequestImages(pngMessages(9), 8)!;
    const notes = noteTexts(out.messages);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("8");
    expect(notes[0]).toContain("1");
  });

  it("历史图只留路径：助手消息之前的图不再重发", () => {
    const history = [...readImageTurn("/tmp/a.png"), { role: "assistant", content: [{ type: "text", text: "看到了" }] }];
    const turn = readImageTurn("/tmp/b.png");
    const out = projectRequestImages([...history, ...turn], 8)!;
    expect(out.elided).toBe(1);
    expect(out.dropped).toBe(0);
    expect(countImages(out.messages)).toBe(1);
    // 历史那张的说明里带得上文件路径，模型知道去哪儿再读
    const notes = noteTexts(out.messages, "已移出上下文");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("/tmp/a.png");
  });

  it("失败轮（空内容的 assistant）不算窗口边界——这是 400 之后死锁的根因", () => {
    // pi 在 400 之后会落一条空 assistant（`stopReason: "error"`），提供商会把它丢掉不发；
    // 若按 transcript 位置当边界，它之前的 9 张图就全成了「历史」，一张都不削，下一次请求照旧 400。
    const failed = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error" };
    const out = projectRequestImages([...pngMessages(9), failed, { role: "user", content: "再试一次" }], 8)!;
    expect(countImages(out.messages)).toBe(8);
    expect(out.dropped).toBe(1);
  });

  it("有正文的 assistant 仍是边界：失败轮修好了也不能把正常轮次算成历史", () => {
    const input = [...pngMessages(6, "user"), { role: "assistant", content: [{ type: "text", text: "看到了" }] }, ...pngMessages(3, "user")];
    // 前面 6 张是历史 → 只留路径；后面 3 张在本轮，没超上限
    const out = projectRequestImages(input, 8)!;
    expect(out.elided).toBe(6);
    expect(out.dropped).toBe(0);
    expect(countImages(out.messages)).toBe(3);
  });

  it("等于上限且无历史时原样返回 undefined（不改就不复制）", () => {
    expect(projectRequestImages(pngMessages(8), 8)).toBeUndefined();
  });

  it("同一条消息里多张图也按出现顺序扔最旧的，说明插在第一张被删的位置", () => {
    const input = [{ role: "toolResult", content: Array.from({ length: 10 }, () => ({ type: "image", data: PNG, mimeType: "image/png" })) }];
    const content = (projectRequestImages(input, 8)!.messages[0] as { content: unknown[] }).content;
    expect(content.filter(isImageBlock)).toHaveLength(8);
    // 说明在最前面：被删的是最旧那两张
    expect(content[0]).toMatchObject({ type: "text" });
  });

  it("删掉转码过的那张图时，连带清掉它的「已转成 PNG」说明", () => {
    // 9 张 gif 转码后每条都是「图片 + 已转成 PNG 提交」两段；削 1 张后说明不能多于图片。
    const input = [
      {
        role: "toolResult",
        content: Array.from({ length: 9 }, () => [
          { type: "image", data: PNG, mimeType: "image/png" },
          { type: "text", text: "[图片已转成 PNG 提交（原格式 image/gif）：要是动图，模型只看到第一帧。]" },
        ]).flat(),
      },
    ];
    const content = (projectRequestImages(input, 8)!.messages[0] as { content: unknown[] }).content;
    expect(content.filter(isImageBlock)).toHaveLength(8);
    expect(content.filter((block) => String((block as { text?: unknown }).text ?? "").includes("已转成 PNG"))).toHaveLength(8);
  });

  it("上游给的路径优先于从 toolCall 里认出来的", () => {
    const turn = readImageTurn("/tmp/c.png");
    const out = projectRequestImages([...turn, { role: "assistant", content: [{ type: "text", text: "好" }] }], 8)!;
    expect(noteTexts(out.messages, "已移出上下文")[0]).toContain("/tmp/c.png");
  });

  it("上限 0 = 本轮不限，但历史图仍然只留路径", () => {
    const input = [...readImageTurn("/tmp/a.png"), { role: "assistant", content: [{ type: "text", text: "好" }] }, ...pngMessages(20)];
    const out = projectRequestImages(input, 0)!;
    expect(out.dropped).toBe(0);
    expect(countImages(out.messages)).toBe(20);
  });

  it("不改 transcript：入参数组与消息对象都不被就地改写", () => {
    // 这道门只改「要发出去的那份」；要真能回退，原图必须还在。以前改成原地改写测试也是全绿的，没有东西守着它。
    const input = pngMessages(9);
    const snapshot = JSON.stringify(input);
    const firstMessage = input[0];
    const firstContent = firstMessage.content;
    const out = projectRequestImages(input, 8)!;
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(input[0]).toBe(firstMessage);
    expect(firstMessage.content).toBe(firstContent);
    expect(out.messages[0]).not.toBe(firstMessage);
  });
});

describe("图片数量上限的环境变量", () => {
  it("缺省 8，合法整数覆盖，非法值不静默生效", () => {
    expect(resolveImageTurnMax({})).toBe(8);
    expect(resolveImageTurnMax({ PROTO_AGENT_IMAGE_TURN_MAX: "4" })).toBe(4);
    expect(resolveImageTurnMax({ PROTO_AGENT_IMAGE_TURN_MAX: "0" })).toBe(0);
    expect(resolveImageTurnMax({ PROTO_AGENT_IMAGE_TURN_MAX: "abc" })).toBe(8);
    expect(resolveImageTurnMax({ PROTO_AGENT_IMAGE_TURN_MAX: "-3" })).toBe(8);
    // `Number()` 会把这两个读成 10 与 16，写错配置的人却看不出问题
    expect(resolveImageTurnMax({ PROTO_AGENT_IMAGE_TURN_MAX: "1e1" })).toBe(8);
    expect(resolveImageTurnMax({ PROTO_AGENT_IMAGE_TURN_MAX: "0x10" })).toBe(8);
  });

  it("context 钩子里就生效：9 张进去 8 张出来", async () => {
    const pi = fakePi() as unknown as { handlers: Map<string, (event: never) => Promise<{ messages: unknown[] } | undefined>> };
    createToolImageGuardExtension({ transcode: fakeTranscode, maxImages: 8 })(pi as never);
    const out = await pi.handlers.get("context")!({ messages: pngMessages(9) } as never);
    expect(countImages(out!.messages)).toBe(8);
    expect(noteTexts(out!.messages)).toHaveLength(1);
  });

  it("削图在日志里留一行（界面和 transcript 都看不出图没发出去）", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const pi = fakePi() as unknown as { handlers: Map<string, (event: never) => Promise<{ messages: unknown[] } | undefined>> };
      createToolImageGuardExtension({ transcode: fakeTranscode, maxImages: 8 })(pi as never);
      await pi.handlers.get("context")!({ messages: pngMessages(9) } as never);
      const lines = logged.mock.calls.map((args) => String(args[0]));
      expect(lines.some((line) => line.startsWith("[image-guard]") && line.includes("删 1 张"))).toBe(true);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("createToolImageGuardExtension", () => {
  it("tool_result 与 context 两个钩子都挂上", () => {
    const pi = fakePi() as unknown as { handlers: Map<string, unknown>; on: () => void };
    createToolImageGuardExtension({ transcode: fakeTranscode })(pi as never);
    expect([...pi.handlers.keys()].sort()).toEqual(["context", "tool_result"]);
  });

  it("关掉时不挂任何钩子", () => {
    const pi = fakePi() as unknown as { handlers: Map<string, unknown>; on: () => void };
    createToolImageGuardExtension({ enabled: false, transcode: fakeTranscode })(pi as never);
    expect(pi.handlers.size).toBe(0);
  });

  it("context 钩子读 event.messages、返回改好的 messages", async () => {
    const pi = fakePi() as unknown as { handlers: Map<string, (event: never) => Promise<{ messages: unknown[] } | undefined>> };
    createToolImageGuardExtension({ transcode: fakeTranscode })(pi as never);
    const handler = pi.handlers.get("context")!;
    const out = await handler({ messages: [{ role: "user", content: [{ type: "image", data: GIF, mimeType: "image/gif" }] }], systemPrompt: "s" } as never);
    expect((out?.messages[0] as { content: unknown[] }).content[0]).toMatchObject({ mimeType: "image/png" });
  });
});

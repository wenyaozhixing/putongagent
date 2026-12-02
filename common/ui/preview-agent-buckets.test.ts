import { afterEach, describe, expect, it, vi } from "vitest";
import { openLocalFile, openPreviewUrl, previewStore, type PreviewTarget } from "./src/preview-store";

/**
 * 抽屉按 Agent 分桶：每个 Agent 各记自己那份，切回来原样还原。
 *
 * 用例之间共用同一个模块级 store，所以每个用例用**互不相同的 Agent 名**隔离，
 * 不靠「先清空」这种隐含顺序（vitest 同一文件里用例是串行跑的，但换文件就可能撞）。
 */
const target = (over: Partial<PreviewTarget> = {}): PreviewTarget => ({  source: "attachment",
  sessionId: "s-b1",
  agent: "b1",
  id: "snake.html",
  name: "snake.html",
  mime: "text/html",
  direction: "out",
  ...over,
});

/**
 * 把 `/api/previews/embed` 探测钉成固定结论。
 *
 * `openPreviewUrl` 会先问服务端「这个网址能不能嵌」（见 `preview-store.ts`），用例里不能真去连外网，
 * 所以按调用序号给结论；不传就一律「能嵌」（即旧行为）。
 */
function stubEmbed(answers: Array<{ embeddable?: boolean; reason?: string; status?: number; body?: unknown }> = []): void {
  let index = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    if (!String(input).includes("/api/previews/embed")) throw new Error(`unexpected fetch: ${input}`);
    const answer = answers[index++] ?? { embeddable: true, reason: "headers allow framing" };
    if (answer.status && answer.status >= 400) {
      return new Response(JSON.stringify(answer.body ?? { error: "failed" }), { status: answer.status, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { embeddable: answer.embeddable ?? true, reason: answer.reason ?? "", cached: false } }), { status: 200, headers: { "content-type": "application/json" } });
  });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("抽屉按 Agent 分桶", () => {  it("A 开着的东西不出现在 B 的桶里；切回 A 还是原来那份", () => {
    const opened = target({ agent: "b1", id: "a.html" });
    previewStore.open(opened);
    expect(previewStore.get("b1")).toBe(opened);
    expect(previewStore.get("b2")).toBe(null);
    expect(previewStore.get("b1")).toBe(opened);
  });

  it("关掉 A 的抽屉不动 B 的", () => {
    previewStore.open(target({ agent: "b3", id: "a.html" }));
    previewStore.open(target({ agent: "b4", id: "b.html" }));
    previewStore.close("b3");
    expect(previewStore.get("b3")).toBe(null);
    expect(previewStore.get("b4")?.id).toBe("b.html");
  });

  it("同一个 Agent 再开一次是往前走一步，不是覆盖；关掉不抹历史", () => {
    const first = target({ agent: "b5", id: "one.html" });
    const second = target({ agent: "b5", id: "two.html" });
    previewStore.open(first);
    previewStore.open(second);
    expect(previewStore.get("b5")?.id).toBe("two.html");
    // 关掉抽屉：再开还是原来那一串（历史不丢）。
    previewStore.close("b5");
    expect(previewStore.get("b5")).toBe(null);
    previewStore.open(second);
    previewStore.back("b5");
    expect(previewStore.get("b5")?.id).toBe("one.html");
  });

  it("同一个 Agent 再开一次是往前走一步，不是覆盖（后退能回到上一份）", () => {
    const first = target({ agent: "b14", id: "one.html" });
    const second = target({ agent: "b14", id: "two.html" });
    previewStore.open(first);
    previewStore.open(second);
    expect(previewStore.get("b14")?.id).toBe("two.html");
    previewStore.back("b14");
    expect(previewStore.get("b14")?.id).toBe("one.html");
    previewStore.forward("b14");
    expect(previewStore.get("b14")?.id).toBe("two.html");
  });

  it("在历史里往回翻之后又开新东西：前边那段被新分支取代（与浏览器一致）", () => {
    previewStore.open(target({ agent: "b15", id: "a.html" }));
    previewStore.open(target({ agent: "b15", id: "b.html" }));
    previewStore.open(target({ agent: "b15", id: "c.html" }));
    previewStore.back("b15");
    previewStore.back("b15");
    expect(previewStore.get("b15")?.id).toBe("a.html");
    previewStore.open(target({ agent: "b15", id: "d.html" }));
    expect(previewStore.get("b15")?.id).toBe("d.html");
    // 已经没有「前进」了：b/c 被丢掉。
    previewStore.forward("b15");
    expect(previewStore.get("b15")?.id).toBe("d.html");
    previewStore.back("b15");
    expect(previewStore.get("b15")?.id).toBe("a.html");
  });

  it("同一份连开两次不留两格；关掉不抹历史，再开还是原来那一串", () => {
    const one = target({ agent: "b16", id: "a.html" });
    previewStore.open(one);
    previewStore.open(target({ agent: "b16", id: "b.html" }));
    previewStore.open(target({ agent: "b16", id: "b.html" }));
    previewStore.back("b16");
    expect(previewStore.get("b16")?.id).toBe("a.html");
    previewStore.open(one); // 与当前那份一样：不压栈
    expect(previewStore.get("b16")?.id).toBe("a.html");
    previewStore.forward("b16");
    expect(previewStore.get("b16")?.id).toBe("b.html");
  });

  it("快照引用稳定：同一个 key 连取两次是同一个对象（否则 useSyncExternalStore 会无限重渲）", () => {
    previewStore.open(target({ agent: "b6", id: "a.html" }));
    expect(previewStore.get("b6")).toBe(previewStore.get("b6"));
    expect(previewStore.get("b6")).not.toBeNull();
  });

  it("没有变更时不发通知；换了内容才发", () => {
    let hits = 0;
    const off = previewStore.subscribe(() => { hits += 1; });
    previewStore.open(target({ agent: "b7", id: "a.html" }));
    expect(hits).toBe(1);
    previewStore.open(target({ agent: "b7", id: "a.html" })); // 同一份：不压栈、不通知
    expect(hits).toBe(1);
    previewStore.close("b7");
    expect(hits).toBe(2);
    previewStore.close("b7"); // 已经关着：不重复通知
    expect(hits).toBe(2);
    off();
  });

  it("后退/前进到头了不动，也不发通知", () => {
    previewStore.open(target({ agent: "b17", id: "only.html" }));
    let hits = 0;
    const off = previewStore.subscribe(() => { hits += 1; });
    previewStore.back("b17");
    previewStore.forward("b17");
    expect(hits).toBe(0);
    expect(previewStore.get("b17")?.id).toBe("only.html");
    off();
  });

  it("代码块预览（没有 Agent 归属）落到当前页那一桶，不会漏给别的 Agent", () => {
    previewStore.setActiveAgent("b8");
    const snippet = target({ source: "snippet", sessionId: "", agent: undefined, url: "https://x/snippet.html" });
    previewStore.open(snippet);
    expect(previewStore.get("b8")).toBe(snippet);
    expect(previewStore.get("b9")).toBe(null);
  });

  it("不传 Agent 关抽屉时，关的是当前页那一桶", () => {
    previewStore.setActiveAgent("b10");
    previewStore.open(target({ source: "snippet", sessionId: "", agent: undefined, url: "https://x/s.html" }));
    previewStore.open(target({ agent: "b11", id: "keep.html" }));
    previewStore.close();
    expect(previewStore.get("b10")).toBe(null);
    expect(previewStore.get("b11")?.id).toBe("keep.html");
  });

  it("网址进抽屉：标题取 host+pathname，非 http(s) 一律不开（这条路会把内容塞进 iframe）", async () => {
    previewStore.setActiveAgent("b12");
    await openPreviewUrl("https://example.com/a/b?x=1#frag");
    expect(previewStore.get("b12")).toMatchObject({ source: "url", name: "example.com/a/b", href: "https://example.com/a/b?x=1#frag" });
    await openPreviewUrl("javascript:alert(1)");
    expect(previewStore.get("b12")?.href).toBe("https://example.com/a/b?x=1#frag");
  });

  it("服务端说这个网址拒绝被嵌 → 不进抽屉，直接开新标签（用户 2026-11-29）", async () => {
    // 被对方 `X-Frame-Options` / CSP `frame-ancestors` 拒框时，iframe 里只会是一张跨源空白页，
    // 浏览器连 `onload` 都照常给——用户看到的是「点了没反应」。判定只能由服务端看响应头。
    const opened: string[] = [];
    stubEmbed([{ embeddable: false, reason: "x-frame-options: DENY" }]);
    vi.stubGlobal("window", { open: (url: string) => { opened.push(url); return null; } });
    previewStore.setActiveAgent("b18");
    await openPreviewUrl("https://refuse.example/a");
    expect(opened).toEqual(["https://refuse.example/a"]);
    expect(previewStore.get("b18")).toBe(null);
  });

  it("探测拿不到结论（接口报错）时照旧进抽屉：那条路至少有“在新标签打开”的按钮", async () => {
    stubEmbed([{ status: 500, body: { error: "probe exploded" } }]);
    vi.stubGlobal("window", { open: () => { throw new Error("不该开新标签"); } });
    previewStore.setActiveAgent("b19");
    await openPreviewUrl("https://maybe.example/b");
    expect(previewStore.get("b19")).toMatchObject({ source: "url", href: "https://maybe.example/b" });
  });

  it("本机文件进抽屉：mime 留空交给服务端，标题用文件名", () => {
    previewStore.setActiveAgent("b13");
    openLocalFile("/home/someone/Desktop/报告.md");
    expect(previewStore.get("b13")).toMatchObject({ source: "file", name: "报告.md", mime: "", filePath: "/home/someone/Desktop/报告.md" });
    openLocalFile("   ");
    expect(previewStore.get("b13")?.filePath).toBe("/home/someone/Desktop/报告.md");
  });
});

import { describe, expect, it } from "vitest";
import { shouldClosePreviewForSession, urlTarget, type PreviewTarget } from "./src/preview-store";

const open = (over: Partial<PreviewTarget> = {}): PreviewTarget => ({
  source: "attachment",
  sessionId: "s-a1",
  agent: "agent-a",
  id: "snake.html",
  name: "snake.html",
  mime: "text/html",
  direction: "out",
  ...over,
});

describe("切会话时抽屉里的附件该不该关", () => {
  it("切到别的 Agent：不关（附件仍按旧会话 id 读得到，切回来还想看）", () => {
    expect(shouldClosePreviewForSession(open(), { id: "s-b1", agent: "agent-b" })).toBe(false);
  });

  it("切换途中 session 为空：不关（openTab 会把 tab.session 置空等加载）", () => {
    expect(shouldClosePreviewForSession(open(), null)).toBe(false);
  });

  it("同一个 Agent 内换了会话：关（否则就是看串了）", () => {
    expect(shouldClosePreviewForSession(open(), { id: "s-a2", agent: "agent-a" })).toBe(true);
  });

  it("同一个会话：不动", () => {
    expect(shouldClosePreviewForSession(open(), { id: "s-a1", agent: "agent-a" })).toBe(false);
  });

  it("代码块预览（不落盘、无会话归属）：永远不关", () => {
    expect(shouldClosePreviewForSession(open({ source: "snippet", sessionId: "", agent: undefined }), { id: "s-a2", agent: "agent-a" })).toBe(false);
  });

  it("面板跟 Agent 走、不属于任何会话：换会话也不关", () => {
    expect(shouldClosePreviewForSession(open({ source: "panel", sessionId: "", id: "stock" }), { id: "s-a2", agent: "agent-a" })).toBe(false);
  });

  it("没开抽屉：不动", () => {
    expect(shouldClosePreviewForSession(null, { id: "s-a2", agent: "agent-a" })).toBe(false);
  });
});

/**
 * 预览页里的链接要能在抽屉里就地换页（用户 2026-11-17：「Markdown 里的链接是把抽屉换成那个页面——可以都这样吗」）。
 * 沙箱 iframe 不给 `allow-popups`，所以 `target="_blank"` 被拦；换页靠这条映射把 href 变成抽屉目标。
 */
describe("preview link targets", () => {
  it("http(s) 链接变成网址预览，标题取 host + path", () => {
    expect(urlTarget("https://www.baidu.com/")).toMatchObject({ source: "url", href: "https://www.baidu.com/", name: "www.baidu.com", mime: "text/html" });
    expect(urlTarget("https://example.com/a/b")?.name).toBe("example.com/a/b");
  });

  it("file:/// 链接走本机文件那条路（能预览这台电脑上的页面）", () => {
    const target = urlTarget("file:///tmp/%E9%A1%B5%E9%9D%A2.html");
    expect(target).toMatchObject({ source: "file", filePath: "/tmp/页面.html", name: "页面.html" });
    expect(target?.sessionId).toBe("");
  });

  it("站内相对路径、锚点、mailto 不接：它们不归抽屉管", () => {
    for (const href of ["/index.html", "../a.html", "#top", "mailto:a@b.c", "javascript:void(0)", ""]) {
      expect(urlTarget(href)).toBeNull();
    }
  });
});

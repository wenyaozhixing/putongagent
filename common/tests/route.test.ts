import { describe, expect, it } from "vitest";
import { formatRoute, isView, parseRoute, sameRoute, type Route } from "../ui/src/route.js";

/**
 * 位置解析是「刷新/后退/深链都回到原处」的地基：它一旦算错，用户就会莫名其妙落到别的会话上，
 * 或者干脆白屏。所以这里只测纯逻辑，且重点测**坏输入不许抛异常**这条。
 */
describe("parseRoute", () => {
  it("空 hash / 根 / 认不出来的东西都当首页（智能体目录）", () => {
    expect(parseRoute("")).toEqual({ kind: "home", view: "agents" });
    expect(parseRoute("#")).toEqual({ kind: "home", view: "agents" });
    expect(parseRoute("#/")).toEqual({ kind: "home", view: "agents" });
    expect(parseRoute("#/nonsense/x/y")).toEqual({ kind: "home", view: "agents" });
    expect(parseRoute("#/a/")).toEqual({ kind: "home", view: "agents" });
  });

  it("「全部 → 设置」是平台级子页，往返无损", () => {
    expect(parseRoute("#/settings")).toEqual({ kind: "home", view: "settings" });
    expect(parseRoute(formatRoute({ kind: "home", view: "settings" }))).toEqual({ kind: "home", view: "settings" });
  });

  it("解析 agent / view / session", () => {
    expect(parseRoute("#/a/demo/chat")).toEqual({ kind: "agent", agent: "demo", view: "chat", sessionId: null });
    expect(parseRoute("#/a/demo/overview/s/s-1")).toEqual({ kind: "agent", agent: "demo", view: "overview", sessionId: "s-1" });
  });

  it("未知 view 退回 overview，而不是丢掉这个位置", () => {
    expect(parseRoute("#/a/demo/bogus")).toEqual({ kind: "agent", agent: "demo", view: "overview", sessionId: null });
  });

  it("允许省略 view 直接给会话", () => {
    expect(parseRoute("#/a/demo/s/s-1")).toEqual({ kind: "agent", agent: "demo", view: "chat", sessionId: "s-1" });
  });

  it("中文 agent 名（本机工作区就是中文名）往返无损", () => {
    const route: Route = { kind: "agent", agent: "自开发agent", view: "chat", sessionId: "a-b_c" };
    expect(parseRoute(formatRoute(route))).toEqual(route);
  });

  it("坏的百分号转义不许抛，也不许把位置算错", () => {
    expect(() => parseRoute("#/a/%E4%BD%A0%ZZ/chat")).not.toThrow();
    expect(parseRoute("#/a/demo/chat/s/%")).toEqual({ kind: "agent", agent: "demo", view: "chat", sessionId: "%" });
  });
});

describe("formatRoute / sameRoute", () => {
  it("home 与 agent 的形状稳定", () => {
    expect(formatRoute({ kind: "home", view: "agents" })).toBe("#/");
    expect(formatRoute({ kind: "home", view: "settings" })).toBe("#/settings");
    expect(formatRoute({ kind: "agent", agent: "demo", view: "chat", sessionId: null })).toBe("#/a/demo/chat");
    expect(formatRoute({ kind: "agent", agent: "demo", view: "chat", sessionId: "s 1" })).toBe("#/a/demo/chat/s/s%201");
  });

  it("sameRoute 只看位置，不看对象身份", () => {
    expect(sameRoute({ kind: "home", view: "agents" }, parseRoute("#/"))).toBe(true);
    expect(sameRoute({ kind: "home", view: "agents" }, { kind: "home", view: "settings" })).toBe(false);
    expect(sameRoute(parseRoute("#/a/demo/chat/s/1"), parseRoute("#/a/demo/chat/s/2"))).toBe(false);
  });

  it("isView 只认四个子页", () => {
    expect(isView("chat")).toBe(true);
    expect(isView("Chat")).toBe(false);
    expect(isView(undefined)).toBe(false);
  });
});

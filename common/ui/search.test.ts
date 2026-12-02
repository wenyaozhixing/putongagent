import { describe, expect, it } from "vitest";
import { sessionMatchesQuery } from "./src/components/shared";

/**
 * The sidebar search box filters the already-loaded session summaries on the client, so its
 * matching rules are a pure function with no store or DOM behind them — assert them directly.
 */
describe("sessionMatchesQuery", () => {
  const item = { title: "修复登录超时", preview: "帮我看下 auth/ 里的 token 过期逻辑" };

  it("matches everything when the query is empty or blank", () => {
    expect(sessionMatchesQuery(item, "")).toBe(true);
    expect(sessionMatchesQuery(item, "   ")).toBe(true);
  });

  it("matches the custom title and is case-insensitive on the preview", () => {
    expect(sessionMatchesQuery(item, "登录")).toBe(true);
    expect(sessionMatchesQuery(item, "AUTH/")).toBe(true);
  });

  it("still matches an unrenamed conversation by its opening message", () => {
    const untitled = { preview: "部署脚本在 Windows 上挂了" };
    expect(sessionMatchesQuery(untitled, "windows")).toBe(true);
    expect(sessionMatchesQuery(untitled, "登录")).toBe(false);
  });

  it("returns false for a miss and tolerates missing fields", () => {
    expect(sessionMatchesQuery(item, "不存在的词")).toBe(false);
    expect(sessionMatchesQuery({}, "任意")).toBe(false);
  });
});

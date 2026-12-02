import { describe, expect, it } from "vitest";
import { authorStatusKey, nextVersion, parseTags, versionProblem } from "./src/views/market-author";

/**
 * 作者页的三个纯函数：它们决定「什么能提交」「下一版是多少」「标签怎么切」。
 * 都是提交前的最后一道本地闸门，所以单独测——不需要 DOM，也不需要真的连市场。
 */
describe("上架表单的版本号", () => {
  it("纯数字点分才算合法：带 v 前缀或 -beta 会被上游判成「和谁比都相等」", () => {
    expect(versionProblem("1.0.0")).toBeNull();
    expect(versionProblem("2")).toBeNull();
    expect(versionProblem(" 1.2.3 ")).toBeNull();
    expect(versionProblem("v1.1")).toBe("format");
    expect(versionProblem("1.0.0-beta")).toBe("format");
    expect(versionProblem("2026-11")).toBe("format");
  });

  it("空版本单独归一类，界面才能说「必填」而不是「格式不对」", () => {
    expect(versionProblem("")).toBe("empty");
    expect(versionProblem("   ")).toBe("empty");
  });

  it("给了当前版本就要求严格大于：相等也算不及格（上游会 422 version_not_greater）", () => {
    expect(versionProblem("1.0.1", "1.0.0")).toBeNull();
    expect(versionProblem("1.0.0", "1.0.0")).toBe("notGreater");
    expect(versionProblem("0.9.9", "1.0.0")).toBe("notGreater");
  });

  it("按数字比而不是按字符串比：1.10 > 1.9，1.0 与 1.0.0 同值", () => {
    expect(versionProblem("1.10", "1.9")).toBeNull();
    expect(versionProblem("1.0", "1.0.0")).toBe("notGreater");
    expect(versionProblem("1.0.1", "1.0")).toBeNull();
  });

  it("没有当前版本（首次上架）时只校验格式", () => {
    expect(versionProblem("1.0.0", null)).toBeNull();
    expect(versionProblem("1.0.0", "")).toBeNull();
    expect(versionProblem("1.0.0", "latest")).toBeNull();
  });
});

describe("下一版", () => {
  it("只加最后一位：1.2.9 → 1.2.10（不是字符串拼接）", () => {
    expect(nextVersion("1.2.9")).toBe("1.2.10");
    expect(nextVersion("1.0.0")).toBe("1.0.1");
  });

  it("没有版本或格式不认识时从 1.0.0 起", () => {
    expect(nextVersion(null)).toBe("1.0.0");
    expect(nextVersion("")).toBe("1.0.0");
    expect(nextVersion("latest")).toBe("1.0.0");
  });
});

describe("标签切分", () => {
  it("中英文逗号、顿号、空白都当分隔符，并去重", () => {
    expect(parseTags("办公, 表格，自动化、办公 报告")).toEqual(["办公", "表格", "自动化", "报告"]);
  });

  it("最多 8 个（上游上限），空串不算一个标签", () => {
    const many = Array.from({ length: 12 }, (_, index) => `t${index}`).join(",");
    expect(parseTags(many)).toHaveLength(8);
    expect(parseTags(" , , ")).toEqual([]);
  });
});

describe("商品状态文案", () => {
  it("四个已知状态各有自己的 key", () => {
    expect(authorStatusKey("draft")).toBe("market.author.status.draft");
    expect(authorStatusKey("review")).toBe("market.author.status.review");
    expect(authorStatusKey("live")).toBe("market.author.status.live");
    expect(authorStatusKey("delisted")).toBe("market.author.status.delisted");
  });

  it("没见过的状态按草稿显示，不把英文枚举甩给用户", () => {
    expect(authorStatusKey("banned")).toBe("market.author.status.draft");
    expect(authorStatusKey("")).toBe("market.author.status.draft");
  });
});

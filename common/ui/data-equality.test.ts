import { describe, expect, it } from "vitest";
import { sameJson } from "./src/data-equality";

describe("sameJson", () => {
  it("内容相同就相等（即使不是同一个对象）", () => {
    const a = [{ runtime: "claude", models: [{ id: "x", contextWindow: 1000 }] }];
    const b = JSON.parse(JSON.stringify(a)) as typeof a;
    expect(sameJson(a, b)).toBe(true);
    expect(a === b).toBe(false);
  });

  it("任何字段变化都算不同（不能漏字段，否则界面不更新）", () => {
    expect(sameJson([{ id: "a", available: true }], [{ id: "a", available: false }])).toBe(false);
    expect(sameJson([{ id: "a" }], [{ id: "a" }, { id: "b" }])).toBe(false);
  });

  it("同一引用直接相等（省掉一次 stringify）", () => {
    const a = [{ id: "a" }];
    expect(sameJson(a, a)).toBe(true);
  });

  it("空值与 null 各自稳定", () => {
    expect(sameJson(null, null)).toBe(true);
    expect(sameJson([], [])).toBe(true);
    expect(sameJson(null, [])).toBe(false);
  });
});

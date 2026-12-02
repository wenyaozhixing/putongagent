import { describe, expect, it } from "vitest";
import { reorder } from "./src/ui-state";

/**
 * tab 栏拖动排序的纯逻辑（`reorder`）——拖放本身要浏览器，这里锁住"插到前/后"这个最容易差一位的地方。
 * 顺序落在 `tabs` 的键序上，所以它既是渲染顺序也是写进 sessionStorage 的记忆顺序。
 */
describe("reorder", () => {
  const keys = ["a", "b", "c", "d"];
  it("把后面的拖到前面", () => {
    expect(reorder(keys, "d", "b", false)).toEqual(["a", "d", "b", "c"]);
    expect(reorder(keys, "d", "b", true)).toEqual(["a", "b", "d", "c"]);
  });
  it("把前面的拖到后面", () => {
    expect(reorder(keys, "a", "c", false)).toEqual(["b", "a", "c", "d"]);
    expect(reorder(keys, "a", "c", true)).toEqual(["b", "c", "a", "d"]);
  });
  it("相邻互换", () => {
    expect(reorder(keys, "b", "a", false)).toEqual(["b", "a", "c", "d"]);
    expect(reorder(keys, "a", "b", true)).toEqual(["b", "a", "c", "d"]);
  });
  it("拖到自己身上 / 名字不认识：原样返回", () => {
    expect(reorder(keys, "b", "b", true)).toEqual(keys);
    expect(reorder(keys, "zz", "b", true)).toEqual(keys);
    expect(reorder(keys, "b", "zz", true)).toEqual(keys);
  });
});

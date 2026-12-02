import { describe, expect, it } from "vitest";
import { pinnedFirst } from "./src/ui-state";

/**
 * 会话置顶的排序纯逻辑（`pinnedFirst`）。置顶是**渲染层**的排序：服务端与 CLI 仍按
 * `updatedAt`，所以这里锁住的是「置顶组在前、组内不许重排」这件最容易做错的事。
 */
describe("pinnedFirst", () => {
  const rows = [{ id: "a" }, { id: "b", pinned: true }, { id: "c" }, { id: "d", pinned: true }];

  it("把置顶项排到最前，未置顶项保持原顺序", () => {
    expect(pinnedFirst(rows).map((row) => row.id)).toEqual(["b", "d", "a", "c"]);
  });

  it("置顶组内保持原序，不按别的时间重排", () => {
    const two = [{ id: "older", pinned: true }, { id: "newer", pinned: true }];
    expect(pinnedFirst(two).map((row) => row.id)).toEqual(["older", "newer"]);
  });

  it("归档或删掉置顶会话后不留残留，剩下的顺序照旧", () => {
    const remaining = pinnedFirst(rows).filter((row) => row.id !== "b" && row.id !== "d");
    expect(remaining.map((row) => row.id)).toEqual(["a", "c"]);
  });

  it("不改动传入的数组", () => {
    const input = [...rows];
    pinnedFirst(input);
    expect(input.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  });
});

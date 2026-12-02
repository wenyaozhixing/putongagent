import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppearanceStore, DEFAULT_SKIN, isSkin, SKINS } from "./store.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const tmp = async (): Promise<string> => { const root = await mkdtemp(path.join(os.tmpdir(), "proto-appearance-")); roots.push(root); return root; };

describe("AppearanceStore", () => {
  it("没存过时回默认皮肤", async () => {
    expect(new AppearanceStore(await tmp()).read()).toEqual({ skin: DEFAULT_SKIN });
  });

  it("存过的皮肤能读回来", async () => {
    const store = new AppearanceStore(await tmp());
    await store.save({ skin: "dark" });
    expect(store.read()).toEqual({ skin: "dark" });
  });

  // 坏文件 / 认不出的值都不该让平台起不来，也不该抛给调用方 —— 一律回默认。
  it("文件坏了或皮肤认不出时回默认", async () => {
    const root = await tmp();
    const file = path.join(root, "appearance.json");
    await writeFile(file, "{ 不是 json", "utf8");
    expect(new AppearanceStore(root).read()).toEqual({ skin: DEFAULT_SKIN });
    await writeFile(file, JSON.stringify({ skin: "neon" }), "utf8");
    expect(new AppearanceStore(root).read()).toEqual({ skin: DEFAULT_SKIN });
  });

  it("认皮肤（且只认清单里的）", () => {
    expect(SKINS).toEqual(["warm", "dark", "indigo", "coral", "violet", "teal", "magenta", "midnight"]);
    for (const skin of SKINS) expect(isSkin(skin)).toBe(true);
    expect(isSkin("neon")).toBe(false);
    expect(isSkin(null)).toBe(false);
    expect(isSkin(undefined)).toBe(false);
  });
});

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { SKINS as ENGINE_SKINS } from "../engine/appearance/store";
import { applySkin, cacheSkin, cachedSkin, isSkin, SKINS } from "./src/skin";

/**
 * 皮肤机制的客户端一半：把皮肤落到 `<html data-skin>`。
 * 这份代码跑在浏览器里（用 `document` / `localStorage`），Node 测试环境里补两个最小替身。
 */
function stubDom(): { dataset: Record<string, string> } {
  const dataset: Record<string, string> = {};
  (globalThis as unknown as { document: unknown }).document = {
    documentElement: { dataset },
    querySelector: () => null,
  };
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  return { dataset };
}

describe("皮肤机制", () => {
  it("预设八套皮肤", () => {
    expect(SKINS.map((skin) => skin.id)).toEqual(["warm", "dark", "indigo", "coral", "violet", "teal", "magenta", "midnight"]);
  });

  // 前后端各有一份清单（服务端决定能存什么，前端决定能显示什么），必须一模一样，
  // 否则会出现「服务端认、设置页没这张卡」或反过来。
  it("与服务端的皮肤清单一致", () => {
    expect(SKINS.map((skin) => skin.id)).toEqual([...ENGINE_SKINS]);
  });

  it("默认皮肤不写属性，其余写成 data-skin；认不出的值一律回默认", () => {
    const { dataset } = stubDom();
    applySkin("warm");
    expect(dataset.skin).toBeUndefined();
    applySkin("dark");
    expect(dataset.skin).toBe("dark");
    applySkin("indigo");
    expect(dataset.skin).toBe("indigo");
    applySkin("midnight");
    expect(dataset.skin).toBe("midnight");
    applySkin("neon");
    expect(dataset.skin).toBeUndefined();
    applySkin(null);
    expect(dataset.skin).toBeUndefined();
    expect(isSkin("neon")).toBe(false);
  });

  it("缓存能存能读，只为首帧不闪", () => {
    stubDom();
    expect(cachedSkin()).toBeNull();
    cacheSkin("dark");
    expect(cachedSkin()).toBe("dark");
    cacheSkin("warm");
    expect(cachedSkin()).toBe("warm");
  });

  // index.html 里有一段内联脚本（首帧不闪）重写了一遍键名和取值。加皮肤时
  // 忘了同步那一段，只会表现为“暗色下闪一下”—— 这里把它变成测试失败。
  it("index.html 的首帧脚本覆盖了所有非默认皮肤", async () => {
    const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
    expect(html).toContain("proto-agent-skin");
    for (const skin of SKINS.filter((item) => item.id !== "warm")) expect(html).toContain(`"${skin.id}"`);
  });
});

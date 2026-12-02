import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MarketStore, installKey } from "../engine/market/store.js";
import type { MarketListItem } from "../engine/market/client.js";

/**
 * 派生数据的全部纪律：**坏了就当没有**（不能让一份写坏的 json 把市场页钉死在报错上），
 * 以及键必须带基址（换了自建 hub 之后，另一个市场的同名 slug 不能被标成「已安装」）。
 */

let runtimeRoot: string;
let store: MarketStore;

beforeEach(async () => {
  runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "market-store-"));
  store = new MarketStore(runtimeRoot);
});
afterEach(async () => { await rm(runtimeRoot, { recursive: true, force: true }); });

const item = (slug: string) => ({ slug, title: slug, summary: "", tags: [], priceCents: 0, currency: "CNY", free: true, version: "1.0.0", size: 1, sha256: "a".repeat(64), downloads: 0, hotScore: 0, createdAt: "", updatedAt: "", url: "" }) as MarketListItem;

describe("市场本地存储", () => {
  it("缓存原样读回；写坏 / 结构不对都当没有（不抛）", async () => {
    await store.writeCache("https://a.test", [item("x")]);
    expect(await store.readCache()).toMatchObject({ baseUrl: "https://a.test", items: [{ slug: "x" }] });

    await writeFile(path.join(store.dir, "cache.json"), "{ not json", "utf8");
    expect(await store.readCache()).toBeNull();

    await writeFile(path.join(store.dir, "cache.json"), JSON.stringify({ baseUrl: "https://a.test" }), "utf8");
    expect(await store.readCache()).toBeNull();
  });

  it("安装记录带基址：换了市场，同名 slug 仍是两回事", async () => {
    const entry = { version: "1.0.0", sha256: "b".repeat(64), installedName: "demo", installedAt: new Date().toISOString() };
    await store.recordInstall("https://a.test/", "demo", entry);
    await store.recordInstall("https://b.test", "demo", { ...entry, installedName: "demo-2" });
    const all = await store.readInstalls();
    expect(Object.keys(all).sort()).toEqual([installKey("https://a.test", "demo"), installKey("https://b.test", "demo")].sort());
    expect(all[installKey("https://a.test", "demo")]?.installedName).toBe("demo");

    await store.forgetInstall("https://a.test", "demo");
    expect(Object.keys(await store.readInstalls())).toEqual([installKey("https://b.test", "demo")]);
  });

  it("清理下载残留只看年龄：24 小时内的一律留着（另一个请求可能正在用它）", async () => {
    const tmp = await store.ensureTmp();
    const fresh = path.join(tmp, "fresh.zip");
    const stale = path.join(tmp, "stale.zip");
    await writeFile(fresh, "x");
    await writeFile(stale, "y");
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(stale, old, old);

    expect(await store.sweepTmp()).toBe(1);
    expect(await readFile(fresh, "utf8")).toBe("x");
    await expect(readFile(stale, "utf8")).rejects.toThrow();
    // 目录不存在时也不抛（第一次安装前就会调它）。
    await rm(path.join(runtimeRoot, "market"), { recursive: true, force: true });
    expect(await store.sweepTmp()).toBe(0);
  });

  it("清掉别的市场的安装记录，只留当前市场的（07#6）", async () => {
    const entry = { version: "1.0.0", sha256: "c".repeat(64), installedName: "demo", installedAt: new Date().toISOString() };
    await store.recordInstall("https://a.test/", "demo", entry);
    await store.recordInstall("https://b.test", "demo", { ...entry, installedName: "demo-b" });

    expect(await store.purgeForeignInstalls("https://a.test")).toBe(1);
    const left = await store.readInstalls();
    expect(Object.keys(left)).toEqual([installKey("https://a.test", "demo")]);
  });
});

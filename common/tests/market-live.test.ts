import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { importAgentPack } from "../engine/agent/transfer.js";
import { MarketClient } from "../engine/market/client.js";
import { MarketStore } from "../engine/market/store.js";

/**
 * 真链路的验收靶子：**打真市场**（`hub`），不用桩。
 *
 * 默认跳过——它依赖外网、依赖市场里有货，进 CI 就是把绿色交给别人的可用性。
 * 手动跑一次（发布前 / 改了客户端契约之后）：
 *
 *   MARKET_LIVE=1 npx vitest run common/tests/market-live.test.ts
 *
 * 它只往临时目录里装，不碰真实 `agents/`；装完就删。
 */
const LIVE = process.env.MARKET_LIVE === "1";
const BASE = process.env.MARKET_BASE_URL ?? "https://putongagent.com";
/** 市场里已知的免费商品；没有就退化成「列表里第一个免费项」。 */
const FREE_SLUG = process.env.MARKET_LIVE_SLUG ?? "wechat-ops";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe.skipIf(!LIVE)("市场真链路", () => {
  it("列表/详情字段自洽，免费商品能下下来、校验通过、真的装成", async () => {
    const client = new MarketClient({ baseUrl: BASE, version: "test" });
    const page = await client.list({ sort: "new" });
    expect(page.items.length).toBeGreaterThan(0);
    for (const item of page.items) {
      expect(item.slug).toBeTruthy();
      expect(item.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
      // 上游的 `free` 与 `priceCents` 必须一致，否则界面上会出现「免费」但 402。
      expect(item.free).toBe(item.priceCents === 0);
    }

    const target = page.items.find((item) => item.slug === FREE_SLUG) ?? page.items.find((item) => item.free);
    expect(target, `市场里没有免费商品（看了 ${page.items.length} 条）`).toBeTruthy();
    const detail = await client.detail(target!.slug);
    // 上游详情的 `manifest` 是**包体体检摘要**（entries / assetFiles / hasScripts / scriptFiles），
    // 不是 `.agent/manifest.yaml`——身份名只有解包后才有。
    const scan = JSON.parse(detail.manifest) as Record<string, unknown>;
    expect(scan).toHaveProperty("entries");
    expect(typeof detail.hasScripts).toBe("boolean");

    const root = await mkdtemp(path.join(os.tmpdir(), "market-live-"));
    dirs.push(root);
    const downloadDir = path.join(root, "download");
    const agentsRoot = path.join(root, "agents");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(downloadDir, { recursive: true }));

    const pack = await client.download(target!.slug, downloadDir, { onProgress: () => undefined });
    // 校验基准是令牌响应，不是详情：两者隔一次发版就可能不一致。
    expect(pack.sha256).toBe(pack.grant.sha256);
    expect(pack.size).toBe(pack.grant.size);
    const bytes = await readFile(pack.file);
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from("PK"));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(pack.sha256);

    const result = await importAgentPack(agentsRoot, pack.file, { onConflict: "rename", restoreState: false });
    expect(result.name).toBeTruthy();
    expect(result.displayName).toBeTruthy();
    // 包准入：没有 self-improve 的包本来就会被拒；能装成说明资产完整。
    expect(await stat(path.join(agentsRoot, result.name, "skills", "self-improve", "SKILL.md")).then((info) => info.isFile())).toBe(true);

    // 装完的记录也要能落（`installs.json`）——这条链路是装完才写的。
    const runtimeRoot = path.join(root, "runtime");
    const store = new MarketStore(runtimeRoot);
    await store.recordInstall(BASE, target!.slug, { version: detail.version, sha256: pack.sha256, installedName: result.name, installedAt: new Date().toISOString() });
    expect(await store.readInstalls()).toMatchObject({ [`${BASE.replace(/\/+$/, "")}|${target!.slug}`]: { installedName: result.name } });
  }, 180_000);
});

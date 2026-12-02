import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRepository } from "../engine/agent/repository.js";
import { AgentWorkspace } from "../engine/agent/workspace.js";
import { exportAgent } from "../engine/agent/transfer.js";
import { GitRepository } from "../engine/storage/git.js";
import type { MarketClient, MarketDetail } from "../engine/market/client.js";
import type { MarketAccount } from "../engine/market/auth.js";
import { MarketStore } from "../engine/market/store.js";
import { GlobalSettingsStore } from "../engine/settings/global.js";
import { createMarketRoutes, type MarketRouteDeps } from "../server/routes/market.js";
import { ApiError } from "../server/http.js";

/**
 * 市场路由：只测编排本身（代理、对账、冲突预检、安装串起来）。
 * 上游行为在 `market-client.test.ts` 里用一个真 server 测，这里换成可控的假客户端，
 * 但**包是真的**（`exportAgent` 造一个真 Agent 包），这样 `importAgentPack` 那一跳也是真跑的。
 */

let tmp: string;
let agentsRoot: string;
let runtimeRoot: string;
let zip: string;
let sha: string;
let size: number;
let downloads: number;

const BASE = "https://market.test";

async function makeAgent(root: string, name: string): Promise<void> {
  const workspace = new AgentWorkspace(root);
  await workspace.ensure();
  await workspace.writeManifest({ name, description: `${name} 的说明` });
  await writeFile(path.join(root, "agent.md"), `# ${name}\n\n## Identity\n\n我是 ${name}。\n`, "utf8");
  await mkdir(path.join(root, "skills", "self-improve"), { recursive: true });
  await writeFile(path.join(root, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");
  const git = new GitRepository(root);
  await git.init();
  await git.addAll();
  await git.commit("initial");
}

function detailOf(overrides: Partial<MarketDetail> = {}): MarketDetail {
  return {
    slug: "demo", title: "演示智能体", summary: "一个演示用智能体", tags: ["演示"],
    priceCents: 0, currency: "cny", free: true, version: "1.0.0", size, sha256: sha,
    downloads: 3, hotScore: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
    url: `${BASE}/agents/demo`,
    descriptionMd: "# 演示\n\n说明文字", manifest: JSON.stringify({ name: "demo", description: "演示" }),
    changelog: "", versions: [{ version: "1.0.0", size, sha256: sha, changelog: "", created_at: "2026-01-02T00:00:00Z" }],
    agentId: 1, hasScripts: false,
    ...overrides,
  };
}

function fakeMarket(detail: (slug: string) => MarketDetail): MarketClient {
  return {
    baseUrl: BASE,
    list: async () => ({ items: [detailOf()], nextCursor: null }),
    detail: async (slug: string) => detail(slug),
    grant: async () => ({ url: "/pkg/tok", expiresAt: "", sha256: sha, size, filename: "demo.zip" }),
    download: async (_slug: string, dir: string) => {
      downloads += 1;
      const file = path.join(dir, "demo.zip");
      await copyFile(zip, file);
      return { file, sha256: sha, size, grant: { url: "/pkg/tok", expiresAt: "", sha256: sha, size, filename: "demo.zip" } };
    },
  } as unknown as MarketClient;
}

/**
 * 假账号：安装链路会用到的那几个方法（登录态头 + 安装上报）。
 * 用真 `MarketAccount` 会把测试拖进网络与 token 存储。
 */
function fakeAccount(owned: Set<string>): MarketAccount {
  return {
    session: async () => ({ email: "buyer@test.local" }),
    token: async () => "test-token",
    authHeaders: async () => ({ authorization: "Bearer test-token" }),
    // 安装收尾会上报统计；它必须不影响安装结果（这里是假的空实现）。
    reportInstall: async () => undefined,
  } as unknown as MarketAccount;
}

function requestOf(body: unknown): IncomingMessage {
  const stream = Object.assign(Readable.from([Buffer.from(JSON.stringify(body ?? {}))]), {
    headers: { "content-type": "application/json" } as Record<string, string>,
  });
  return stream as unknown as IncomingMessage;
}

async function harness(detail: (slug: string) => MarketDetail, extra: Partial<MarketRouteDeps> = {}) {
  const agents = new AgentRepository(agentsRoot);
  const marketStore = new MarketStore(runtimeRoot);
  const globalSettings = new GlobalSettingsStore(runtimeRoot);
  const routes = createMarketRoutes({
    market: fakeMarket(detail),
    marketStore,
    agents,
    modelConnections: { list: async () => [] } as never,
    globalSettings,
    runtimeRoot,
    // 后展开：测试要换掉市场客户端 / 塞一个假账号时不用再写一份 harness。
    ...extra,
  });
  const call = async (method: string, target: string, body?: unknown) => {
    // `target` 可以带查询串（`/api/market/agents?category=office`）：路由只看路径，参数从 URL 读。
    const pathname = target.split("?")[0]!;
    const route = routes.find((candidate) => candidate.method === method && new RegExp(`^${candidate.path.replace(/:[^/]+/g, "[^/]+")}$`).test(pathname));
    if (!route) throw new Error(`no route ${method} ${target}`);
    const params: Record<string, string> = {};
    const match = /^\/api\/market\/agents\/([^/]+)\/install$/.exec(pathname);
    if (match) params.slug = match[1]!;
    const order = /^\/api\/market\/orders\/([^/]+)/.exec(pathname);
    if (order) params.id = order[1]!;
    return await route.handler({ request: requestOf(body), url: new URL(`http://localhost${target}`), params } as never, undefined as never);
  };
  return { call, agents, marketStore, globalSettings };
}

const install = (call: Awaited<ReturnType<typeof harness>>["call"], slug: string, body?: unknown) =>
  call("POST", `/api/market/agents/${slug}/install`, body ?? {});

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "market-routes-"));
  agentsRoot = path.join(tmp, "agents");
  runtimeRoot = path.join(tmp, "runtime");
  await mkdir(agentsRoot, { recursive: true });
  const source = path.join(tmp, "source", "demo");
  await makeAgent(source, "demo");
  zip = path.join(tmp, "demo.zip");
  await exportAgent(source, zip, {});
  const bytes = await readFile(zip);
  sha = createHash("sha256").update(bytes).digest("hex");
  size = bytes.length;
  downloads = 0;
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

describe("市场路由", () => {
  it("默认开启；关掉后 config 仍可读（开关不是单向门），列表 403 market_disabled", async () => {
    const { call } = await harness(() => detailOf());
    expect(await call("GET", "/api/market/config")).toMatchObject({ enabled: true, baseUrl: BASE });
    expect(await call("PUT", "/api/market/config", { enabled: false })).toMatchObject({ enabled: false });
    expect(await call("GET", "/api/market/config")).toMatchObject({ enabled: false });
    await expect(call("GET", "/api/market/agents")).rejects.toMatchObject({ code: "market_disabled" });
  });

  it("装好后记进 installs.json 并在列表标上已安装；本机删掉那个 Agent 后自动对账成未安装", async () => {
    const { call, marketStore } = await harness(() => detailOf());
    const result = (await install(call, "demo")) as { name: string; version: string };
    expect(result).toMatchObject({ name: "demo", version: "1.0.0" });

    const installs = await marketStore.readInstalls();
    expect(installs[`${BASE}|demo`]).toMatchObject({ installedName: "demo", version: "1.0.0", sha256: sha });

    const listed = (await call("GET", "/api/market/agents")) as { items: Array<{ installed: unknown; updateAvailable: boolean }> };
    expect(listed.items[0]?.installed).toMatchObject({ installedName: "demo", version: "1.0.0" });
    expect(listed.items[0]?.updateAvailable).toBe(false);

    // 记录还在、Agent 不在了（用户在目录页删掉）→ 卡片必须显示「未安装」，记录顺手清掉。
    await rm(path.join(agentsRoot, "demo"), { recursive: true, force: true });
    const after = (await call("GET", "/api/market/agents")) as { items: Array<{ installed: unknown }> };
    expect(after.items[0]?.installed).toBeNull();
    expect(await marketStore.readInstalls()).toEqual({});
  });

  it("撞名：先下包再问人，用户选完**复用同一个包**（不第二次下载）", async () => {
    await makeAgent(path.join(agentsRoot, "demo"), "demo");
    const { call } = await harness(() => detailOf());
    const error = await install(call, "demo").catch((value) => value);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: "market_conflict" });
    // 上游详情里没有身份名，所以只能先下包再由 `importAgentPack` 判定。
    expect(downloads).toBe(1);
    expect((error as ApiError).extra?.conflict).toMatchObject({ title: "演示智能体" });

    const pendingId = (error as ApiError).extra?.pending;
    expect(typeof pendingId).toBe("string");
    const result = (await install(call, "demo", { onConflict: "rename", pending: pendingId })) as { name: string; renamed: boolean };
    expect(result.renamed).toBe(true);
    // 关键的一条：句柄重放没有触发第二次下载。
    expect(downloads).toBe(1);
    // 包用完就该删掉，别在 `market/tmp` 里攒着。
    expect(await readdir(path.join(runtimeRoot, "market", "tmp")).catch(() => [])).toEqual([]);
  });

  it("句柄不认识（重启过 / 超时）→ 400 market_pending_gone，界面会自动重下一次", async () => {
    const { call } = await harness(() => detailOf());
    await expect(install(call, "demo", { onConflict: "rename", pending: "0".repeat(32) })).rejects.toMatchObject({ status: 400, code: "market_pending_gone" });
    expect(downloads).toBe(0);
  });

  it("显式 replace：旧目录被挪走（`replaced` 指出来），新的一份就位", async () => {
    const target = path.join(agentsRoot, "demo");
    await makeAgent(target, "demo");
    const { call, marketStore } = await harness(() => detailOf());
    const result = (await install(call, "demo", { onConflict: "replace" })) as { name: string; replaced?: string };
    expect(result.name).toBe("demo");
    expect(result.replaced).toBeTruthy();
    expect(await stat(result.replaced!).then((info) => info.isDirectory())).toBe(true);
    expect((await marketStore.readInstalls())[`${BASE}|demo`]).toMatchObject({ installedName: "demo" });
  });

  it("显式 rename：新的一份用新名字，本机原有的那份不动", async () => {
    await makeAgent(path.join(agentsRoot, "demo"), "demo");
    const { call } = await harness(() => detailOf());
    const result = (await install(call, "demo", { onConflict: "rename" })) as { name: string; renamed: boolean };
    expect(result.renamed).toBe(true);
    expect(result.name).not.toBe("demo");
    expect((await readdir(agentsRoot)).filter((entry) => entry.startsWith("demo"))).toHaveLength(2);
    expect(await stat(path.join(agentsRoot, "demo", "agent.md")).then((info) => info.isFile())).toBe(true);
  });

  it("付费商品没买过 → 402，且不下载", async () => {
    const { call } = await harness(() => detailOf({ priceCents: 990, free: false }));
    await expect(install(call, "demo")).rejects.toMatchObject({ status: 402, code: "payment_required" });
    expect(downloads).toBe(0);
  });

  it("没冲突时默认动作不会多造一个名字（abort 与 rename 等价）", async () => {
    const { call } = await harness(() => detailOf());
    const result = (await install(call, "demo")) as { name: string; renamed: boolean };
    expect(result.name).toBe("demo");
    expect(result.renamed).toBe(false);
    expect(downloads).toBe(1);
  });

  it("同一版本内容变了（sha 与上次不同）就拒装", async () => {
    const { call, marketStore } = await harness(() => detailOf());
    // 真的装一次：记账里的「装过」必须对得上本机工作区，才会进入「更新」路径（03#2）。
    await install(call, "demo");
    await marketStore.recordInstall(BASE, "demo", {
      version: "1.0.0", sha256: "0".repeat(64), installedName: "demo", installedAt: new Date().toISOString(),
    });
    await expect(install(call, "demo")).rejects.toMatchObject({ status: 409, code: "market_tampered" });
  });

  it("详情带上包体检摘要里的脚本清单（供界面说清楚会跑什么）", async () => {
    const { call } = await harness(() => detailOf({ manifest: JSON.stringify({ entries: 1, assetFiles: 12, hasScripts: true, scriptFiles: ["scripts/a.py", "scripts/b.sh"] }) }));
    const detail = (await call("GET", "/api/market/agents/demo")) as { scriptFiles: string[]; assetFiles: number | null };
    expect(detail.scriptFiles).toEqual(["scripts/a.py", "scripts/b.sh"]);
    expect(detail.assetFiles).toBe(12);
  });
});

describe("市场路由：分类筛选透传", () => {
  it("`category` / `tag` 原样交给上游，且能与 q/sort/cursor 叠加", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const market = {
      baseUrl: BASE,
      list: async (params: Record<string, unknown>) => {
        seen.push(params);
        return { items: [], nextCursor: null };
      },
      detail: async () => detailOf(),
      grant: async () => ({ url: "/pkg/tok", expiresAt: "", sha256: sha, size, filename: "demo.zip" }),
    } as unknown as MarketClient;
    const { call } = await harness(() => detailOf(), { market });
    await call("GET", "/api/market/agents?category=office&tag=%E5%8A%9E%E5%85%AC&q=x&sort=hot&cursor=1.5%7C3");
    expect(seen.at(-1)).toMatchObject({ category: "office", tag: "办公", q: "x", sort: "hot", cursor: "1.5|3" });
    // 不带筛选时不要凭空塞空串给上游（上游对 `category=` 会当成一个空 key 去查，命中 0 条）。
    await call("GET", "/api/market/agents");
    expect(seen.at(-1)).not.toHaveProperty("category");
    expect(seen.at(-1)).not.toHaveProperty("tag");
  });

  it("分类导航走 `/api/market/categories` 代理；市场关着时 403", async () => {
    const market = {
      baseUrl: BASE,
      categories: async () => ({ items: [{ key: "office", name: "办公效率", count: 7 }], uncategorized: 0 }),
    } as unknown as MarketClient;
    const { call, globalSettings } = await harness(() => detailOf(), { market });
    expect(await call("GET", "/api/market/categories")).toEqual({ items: [{ key: "office", name: "办公效率", count: 7 }], uncategorized: 0 });
    await globalSettings.save({ ...globalSettings.read(), market: { enabled: false } });
    await expect(call("GET", "/api/market/categories")).rejects.toMatchObject({ status: 403, code: "market_disabled" });
  });

});

describe("市场路由：安装上报", () => {
  interface Report { slug: string; version: string; sha256: string; result: string; errorCode?: string }

  function fakeAccount(reports: Report[], impl?: () => Promise<void>) {
    return {
      reportInstall: async (input: Report) => { reports.push(input); if (impl) await impl(); },
    } as unknown as MarketAccount;
  }

  it("装成功报 ok（带 version/sha256），且**不 await**（上报卡住也不能拖住安装）", async () => {
    const reports: Report[] = [];
    // 永不 resolve：如果安装流程 await 了它，这个用例就会超时。
    const account = fakeAccount(reports, () => new Promise<void>(() => undefined));
    const { call } = await harness(() => detailOf(), { marketAccount: account });
    const result = (await install(call, "demo")) as { name: string };
    expect(result.name).toBe("demo");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ slug: "demo", version: "1.0.0", sha256: sha, result: "ok" });
    expect(reports[0]).not.toHaveProperty("errorCode");
  });

  it("sha 不符（下载中断/被换包）报 failed + errorCode，且安装仍然失败得明明白白", async () => {
    const reports: Report[] = [];
    // 令牌说 sha 是 A，落盘的字节算出来是 B（下载被中断/被换包就是这种形状）。
    const broken = {
      ...fakeMarket(() => detailOf()),
      download: async (_slug: string, dir: string) => {
        const file = path.join(dir, "demo.zip");
        await copyFile(zip, file);
        return { file, sha256: "c".repeat(64), size, grant: { url: "/pkg/tok", expiresAt: "", sha256: sha, size, filename: "demo.zip" } };
      },
    } as unknown as MarketClient;
    const { call } = await harness(() => detailOf(), { market: broken, marketAccount: fakeAccount(reports) });
    await expect(install(call, "demo")).rejects.toMatchObject({ code: "market_checksum" });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ slug: "demo", version: "1.0.0", result: "failed", errorCode: "market_checksum" });
  });

  it("撞名（等用户回答）不算装失败：不报", async () => {
    await makeAgent(path.join(agentsRoot, "demo"), "demo");
    const reports: Report[] = [];
    const { call } = await harness(() => detailOf(), { marketAccount: fakeAccount(reports) });
    await expect(install(call, "demo")).rejects.toMatchObject({ code: "market_conflict" });
    expect(reports).toEqual([]);
  });

  it("上报告挂了不影响安装结果（只写日志）", async () => {
    const reports: Report[] = [];
    const account = fakeAccount(reports, async () => { throw new Error("上游 500"); });
    const { call } = await harness(() => detailOf(), { marketAccount: account });
    const result = (await install(call, "demo")) as { name: string };
    expect(result.name).toBe("demo");
    expect(reports).toHaveLength(1);
  });
});

describe("已装/可更新：先看列表快照", () => {
  it("列表快照里有的 slug 不再问详情（省一个上游请求）；快照没有的照旧问详情", async () => {
    const asked: string[] = [];
    const detail = async (slug: string) => { asked.push(slug); return detailOf({ slug, title: slug, version: "2.0.0" }); };
    const { call, marketStore } = await harness((slug) => detail(slug) as never);
    for (const slug of ["cached", "fresh"]) await makeAgent(path.join(agentsRoot, slug), slug);
    await marketStore.writeInstalls({
      [`${BASE}|cached`]: { version: "1.0.0", sha256: sha, installedName: "cached", installedAt: new Date().toISOString() },
      [`${BASE}|fresh`]: { version: "1.0.0", sha256: sha, installedName: "fresh", installedAt: new Date().toISOString() },
    } as never);
    // 快照条目要过 `isListItem` 那道形状检查（真实快照就是列表接口原样落盘的）。
    await marketStore.writeCache(BASE, [{ slug: "cached", title: "cached", version: "2.0.0", priceCents: 0, free: true, tags: [] } as never], "new");

    const page = (await call("GET", "/api/market/installed")) as { items: Array<{ slug: string; latestVersion: string | null; updateAvailable: boolean; unreachable: boolean; title: string }> };
    // 只有快照里没有的那个真的去问了详情。
    expect(asked).toEqual(["fresh"]);
    expect(page.items.find((item) => item.slug === "cached")).toMatchObject({ latestVersion: "2.0.0", updateAvailable: true, unreachable: false, title: "cached" });
    expect(page.items.find((item) => item.slug === "fresh")).toMatchObject({ latestVersion: "2.0.0", updateAvailable: true, unreachable: false });
  });

  it("快照是别的市场基址的：不能拿来用（否则会按旧市场的版本号提示升级）", async () => {
    const asked: string[] = [];
    const { call, marketStore } = await harness(((slug: string) => { asked.push(slug); return detailOf({ slug, title: slug, version: "3.0.0" }); }) as never);
    await makeAgent(path.join(agentsRoot, "cached"), "cached");
    await marketStore.writeInstalls({ [`${BASE}|cached`]: { version: "1.0.0", sha256: sha, installedName: "cached", installedAt: new Date().toISOString() } } as never);
    await marketStore.writeCache("https://other.market", [{ slug: "cached", title: "cached", version: "9.9.9", priceCents: 0, free: true, tags: [] } as never], "new");
    const page = (await call("GET", "/api/market/installed")) as { items: Array<{ latestVersion: string | null }> };
    expect(asked).toEqual(["cached"]);
    expect(page.items[0]?.latestVersion).toBe("3.0.0");
  });
});

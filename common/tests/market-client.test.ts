import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MarketClient, MarketError, normalizeBaseUrl } from "../engine/market/client.js";

/**
 * 上游契约的边界（`hub/hub/app.py`）。这里用一个真 HTTP server 冒充市场：
 * 客户端的价值全在「上游怎么回」与「我们怎么映射」之间，桩掉 fetch 就测不到这部分。
 */

const PACK = Buffer.from("PK\x03\x04 fake agent pack bytes", "binary");
const PACK_SHA = createHash("sha256").update(PACK).digest("hex");

interface Behavior {
  listStatus?: number;
  listBody?: unknown;
  detailStatus?: number;
  detailBody?: unknown;
  grantStatus?: number;
  grantBody?: unknown;
  /** 第 n 次取包（从 0 数）返回什么状态。 */
  packStatuses?: number[];
  packBody?: Buffer;
}

const servers: Array<{ close: () => Promise<void> }> = [];
const dirs: string[] = [];

async function upstream(behavior: Behavior) {
  let packHits = 0;
  let grants = 0;
  const server = createServer((request, response) => {
    const url = request.url ?? "/";
    const json = (status: number, body: unknown) => {
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    };
    if (url.startsWith("/api/v1/market/agents/")) {
      if (url.endsWith("/download") && request.method === "POST") {
        grants += 1;
        return json(behavior.grantStatus ?? 200, behavior.grantBody ?? {
          url: "/pkg/tok", expiresAt: new Date(Date.now() + 300_000).toISOString(),
          sha256: PACK_SHA, size: PACK.length, filename: "demo.zip",
        });
      }
      return json(behavior.detailStatus ?? 200, behavior.detailBody ?? {});
    }
    if (url.startsWith("/api/v1/market/agents")) return json(behavior.listStatus ?? 200, behavior.listBody ?? { items: [], nextCursor: null });
    if (url.startsWith("/pkg/")) {
      const status = behavior.packStatuses?.[packHits] ?? 200;
      packHits += 1;
      if (status !== 200) return json(status, { error: { code: "token_invalid", message: "token expired" } });
      response.statusCode = 200;
      response.end(behavior.packBody ?? PACK);
      return;
    }
    json(404, { error: { code: "not_found", message: "no route" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
  return { client: new MarketClient({ baseUrl: `http://127.0.0.1:${port}`, version: "test", platform: "linux" }), hits: () => ({ packHits, grants }) };
}

async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "market-client-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("市场客户端", () => {
  it("把上游错误码映射成本地码（402 / 404 / 410 / 5xx / 422）", async () => {
    const { client } = await upstream({ grantStatus: 402, grantBody: { error: { code: "payment_required", message: "paid" } } });
    await expect(client.grant("demo")).rejects.toMatchObject({ status: 402, code: "payment_required" });

    const notFound = await upstream({ detailStatus: 404, detailBody: { error: { code: "not_found", message: "gone" } } });
    await expect(notFound.client.detail("nope")).rejects.toMatchObject({ status: 404, code: "market_not_found" });

    const broken = await upstream({ listStatus: 500, listBody: {} });
    await expect(broken.client.list()).rejects.toMatchObject({ status: 502, code: "market_unavailable" });

    // 参数越界走 FastAPI 422，只有 `detail`、没有 code：映射成 `invalid_params`，
    // 界面才能说「这组筛选条件不合法」而不是「市场暂不可用」（02#3）。
    const invalid = await upstream({ listStatus: 422, listBody: { detail: [{ loc: ["query", "limit"] }] } });
    await expect(invalid.client.list()).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("令牌用过一次就 410：重新换一次令牌再下，最终成功且 sha256 与 bytes 一致", async () => {
    const { client, hits } = await upstream({ packStatuses: [410, 200] });
    const dir = await tmp();
    const pack = await client.download("demo", dir);
    expect(pack.sha256).toBe(PACK_SHA);
    expect(pack.size).toBe(PACK.length);
    expect(await readFile(pack.file)).toEqual(PACK);
    // 第一次 410 后必须重新 grant（不能重放同一个 token），且只重试一次。
    expect(hits()).toEqual({ packHits: 2, grants: 2 });
  });

  it("连第二次也 410 就放弃（不无限换令牌）", async () => {
    const { client } = await upstream({ packStatuses: [410, 410] });
    const dir = await tmp();
    await expect(client.download("demo", dir)).rejects.toMatchObject({ code: "token_invalid" });
  });

  it("实收字节数超过上限立刻中止（不信任 content-length）", async () => {
    const { client } = await upstream({ packBody: Buffer.alloc(64 * 1024, 1) });
    const dir = await tmp();
    await expect(client.download("demo", dir, { maxBytes: 1024 })).rejects.toMatchObject({ status: 413, code: "market_pack_too_large" });
  });

  it("实收字节数与令牌声明的 size 不符时丢掉文件并报错", async () => {
    const { client } = await upstream({ packBody: Buffer.from("short") });
    const dir = await tmp();
    await expect(client.download("demo", dir)).rejects.toBeInstanceOf(MarketError);
    await expect(client.download("demo", dir)).rejects.toMatchObject({ code: "market_incomplete" });
  });

  it("连不上市场时报 504 market_offline，而不是抛出裸 fetch 错误", async () => {
    const client = new MarketClient({ baseUrl: "http://127.0.0.1:1", version: "test" });
    await expect(client.list()).rejects.toMatchObject({ status: 504, code: "market_offline" });
  });
});

/**
 * 分类筛选与安装上报：这两个都不修「值不值得发」的判断，只修「发出去的东西对不对」，
 * 所以用一台**记账的**上游（记下 URL 与头），而不是桩 fetch——查询串编码与请求头只有真发一次才看得见。
 */
async function recordingUpstream(replyBody: unknown = { items: [], nextCursor: null }) {
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ url: request.url ?? "/", method: request.method ?? "GET", headers: request.headers as Record<string, string>, body: Buffer.concat(chunks).toString("utf8") });
      response.statusCode = 204;
      if ((replyBody as { status?: number }).status === 400) {
        response.statusCode = 400;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ error: { code: "bad_cursor", message: "cursor 已失效，请从头翻" } }));
        return;
      }
      if (replyBody !== undefined) {
        response.statusCode = 200;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(replyBody));
        return;
      }
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
  return {
    client: new MarketClient({ baseUrl: `http://127.0.0.1:${port}`, version: "1.2.3", platform: "linux" }),
    seen,
  };
}

describe("市场客户端：分类筛选与安装上报", () => {
  it("list() 把 category/tag 拼成查询串，并可与 q/sort/cursor/limit 叠加", async () => {
    const { client, seen } = await recordingUpstream();
    await client.list({ q: "办公", sort: "hot", cursor: "1.5|3", category: "office", tag: "短视频" });
    const url = new URL(seen[0]!.url, "http://x");
    expect(url.pathname).toBe("/api/v1/market/agents");
    expect(url.searchParams.get("q")).toBe("办公");
    expect(url.searchParams.get("sort")).toBe("hot");
    expect(url.searchParams.get("cursor")).toBe("1.5|3");
    expect(url.searchParams.get("category")).toBe("office");
    expect(url.searchParams.get("tag")).toBe("短视频");
    expect(url.searchParams.get("limit")).toBe("20");
  });

  it("不传筛选时不要凭空带上空参数（上游会把 `category=` 当成空 key 去查）", async () => {
    const { client, seen } = await recordingUpstream();
    await client.list({ sort: "new" });
    const url = new URL(seen[0]!.url, "http://x");
    expect(url.searchParams.has("category")).toBe(false);
    expect(url.searchParams.has("tag")).toBe(false);
  });

  it("categories() 读 `/api/v1/market/categories`，原样交出 key/name/count", async () => {
    const { client, seen } = await recordingUpstream({ items: [{ key: "office", name: "办公效率", count: 7 }], uncategorized: 1 });
    await expect(client.categories()).resolves.toEqual({ items: [{ key: "office", name: "办公效率", count: 7 }], uncategorized: 1 });
    expect(seen[0]!.url).toBe("/api/v1/market/categories");
  });

  it("reportInstall() 打 POST /api/v1/market/installs，体是 {slug,version,sha256,result}", async () => {
    const { client, seen } = await recordingUpstream();
    await client.reportInstall(
      { slug: "demo", version: "1.0.0", sha256: "a".repeat(64), result: "ok" },
      { "x-client": "proto-agent/1.2.3", "x-install-id": "uuid-1" },
    );
    expect(seen[0]).toMatchObject({ url: "/api/v1/market/installs", method: "POST" });
    expect(seen[0]!.headers["x-client"]).toBe("proto-agent/1.2.3");
    expect(seen[0]!.headers["x-install-id"]).toBe("uuid-1");
    expect(JSON.parse(seen[0]!.body)).toEqual({ slug: "demo", version: "1.0.0", sha256: "a".repeat(64), result: "ok" });
  });

  it("坏游标映射成 400 bad_cursor 并保留上游话术（不压成笼统的 market_bad_request）", async () => {
    const { client } = await recordingUpstream({ status: 400 });
    await expect(client.list({ cursor: "bad" })).rejects.toMatchObject({ status: 400, code: "bad_cursor", message: "cursor 已失效，请从头翻" });
  });

  it("市场地址必须是可解析的 http(s)：坏地址直接报错，不发请求（07#2）", async () => {
    expect(normalizeBaseUrl("https://hub.example.com/").baseUrl).toBe("https://hub.example.com");
    expect(normalizeBaseUrl("").error).toBeTruthy();
    expect(normalizeBaseUrl("ftp://hub.example.com").error).toBeTruthy();
    expect(normalizeBaseUrl("不是地址").error).toBeTruthy();

    const client = new MarketClient({ baseUrl: "不是地址" });
    await expect(client.list()).rejects.toMatchObject({ code: "market_bad_base_url" });
  });
});

describe("市场客户端：ETag 复用（304 零字节）", () => {
  it("第一次拿 ETag 与正文；第二次带 If-None-Match，304 时交出上次那份（不再接收 body）", async () => {
    const bodies = [{ items: [{ slug: "a" }], nextCursor: null }];
    let calls = 0;
    let revalidated = 0;
    const server = createServer((request, response) => {
      calls += 1;
      const body = JSON.stringify(bodies[0]);
      const etag = '"v1"';
      if (request.headers["if-none-match"] === etag) {
        revalidated += 1;
        response.statusCode = 304;
        response.setHeader("etag", etag);
        return response.end();
      }
      response.setHeader("etag", etag);
      response.setHeader("content-type", "application/json");
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
    const port = (server.address() as AddressInfo).port;
    const client = new MarketClient({ baseUrl: `http://127.0.0.1:${port}`, version: "test" });

    const first = await client.list();
    expect(first.items).toEqual([{ slug: "a" }]);
    const second = await client.list();
    // 304 没有 body：能拿到同样的值只可能是用了上次的原文。
    expect(second).toEqual(first);
    expect(calls).toBe(2);
    expect(revalidated).toBe(1);
  });

  it("上游发弱 ETag（nginx 压缩时加 W/）也能命中 304：回传强值", async () => {
    // 生产就是这种形状（`W/"3353d7c1cba70fb49073"`）；原样回传永远打不中上游的字符串比对。
    const sent: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      sent.push(request.headers["if-none-match"]);
      if (request.headers["if-none-match"] === '"v1"') {
        response.statusCode = 304;
        response.setHeader("etag", 'W/"v1"');
        return response.end();
      }
      response.setHeader("etag", 'W/"v1"');
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ items: [{ slug: "a" }], nextCursor: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
    const port = (server.address() as AddressInfo).port;
    const client = new MarketClient({ baseUrl: `http://127.0.0.1:${port}`, version: "test" });
    const first = await client.list();
    const second = await client.list();
    expect(second).toEqual(first);
    expect(sent).toEqual([undefined, '"v1"']);
  });

  it("上游不发 ETag 时不记账，也不会把 304 当成空结果", async () => {
    let calls = 0;
    const server = createServer((request, response) => {
      calls += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ items: [{ slug: `run-${calls}` }], nextCursor: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
    const port = (server.address() as AddressInfo).port;
    const client = new MarketClient({ baseUrl: `http://127.0.0.1:${port}`, version: "test" });
    expect((await client.list()).items).toEqual([{ slug: "run-1" }]);
    expect((await client.list()).items).toEqual([{ slug: "run-2" }]);
  });
});

import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { checkEmbeddable, embedVerdict, frameAncestorsRefuses, xfoRefuses } from "../server/embed.js";
import { createApiServer } from "../server/app.js";

/**
 * 「这个网址能不能进抽屉」的判定（设计 31：抽屉要能预览任意网页）。
 *
 * 为什么这层逻辑值得单独钉：被对方拒框时**浏览器不给任何信号**——`iframe.onload` 照常立刻触发，
 * 内容是跨源空白页，前端读不到 `contentDocument`。2026-11-29 实测嵌本平台自己（`frame-ancestors 'none'`）
 * 时 `load` 36ms 就来了。界面原来靠"6 秒还没加载完就猜被拒了"，对真实拒框**永远不触发**，用户看到的是
 * 「点了没反应」。所以判定必须在发请求这一侧看响应头，这里把那条规则钉死。
 *
 * 反向的误判同样是 bug：把能嵌的页面判成"不能嵌"会把它推到新标签，抽屉白拿了一堆出口按钮。
 * 所以「拿不准 → 判能嵌」也是被测试约束的行为，不是随手写的兜底。
 */

const servers: Server[] = [];
const apis: ReturnType<typeof createApiServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(apis.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** 起一个只回固定响应头的小站，用来验证"真的连一次"这条路径。 */
async function serve(headers: Record<string, string>, status = 200): Promise<string> {
  const server = createServer((request, response) => {
    // 正文故意给一段大的：判定只看头，正文必须被取消掉，不能让探测把整页拖下来。
    response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
    response.end("<html><body>" + "x".repeat(4096) + "</body></html>");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
}

describe("X-Frame-Options 判定", () => {
  it("DENY / SAMEORIGIN 拒框；ALLOW-FROM 与空值当「没说」（主流浏览器已废弃 ALLOW-FROM）", () => {
    expect(xfoRefuses("DENY")).toBe(true);
    expect(xfoRefuses("deny")).toBe(true);
    expect(xfoRefuses(" SAMEORIGIN ")).toBe(true);
    expect(xfoRefuses("ALLOW-FROM https://a.com")).toBe(false);
    expect(xfoRefuses("")).toBe(false);
    expect(xfoRefuses(null)).toBe(false);
  });
});

describe("CSP frame-ancestors 判定", () => {
  it("'none' / 'self' / 具体来源都拒；`*` 与 `https:` 不拒", () => {
    expect(frameAncestorsRefuses("frame-ancestors 'none'")).toBe(true);
    expect(frameAncestorsRefuses("default-src 'self'; frame-ancestors 'self'")).toBe(true);
    expect(frameAncestorsRefuses("frame-ancestors https://a.com")).toBe(true);
    expect(frameAncestorsRefuses("frame-ancestors *")).toBe(false);
    expect(frameAncestorsRefuses("frame-ancestors https:")).toBe(false);
    // 没有这条指令 = 不限制被谁嵌（与"写了 'none'"相反，别把两者搞混）。
    expect(frameAncestorsRefuses("default-src 'self'")).toBe(false);
    // `frame-src` 管的是"这个页面能嵌谁"，与本页面"能被谁嵌"无关。
    expect(frameAncestorsRefuses("frame-src 'none'")).toBe(false);
  });
});

describe("embedVerdict：只看响应头", () => {
  const headers = (map: Record<string, string>) => ({ get: (name: string) => map[name.toLowerCase()] ?? null });

  it("有明确拒框证据 → 不可嵌，并给出依据", () => {
    expect(embedVerdict(headers({ "x-frame-options": "DENY" }))).toMatchObject({ embeddable: false });
    expect(embedVerdict(headers({ "content-security-policy": "frame-ancestors 'none'" }))).toMatchObject({ embeddable: false, reason: "csp frame-ancestors" });
  });

  it("一个相关头都没有 → null（拿不准，交给调用方按可嵌处理）", () => {
    expect(embedVerdict(headers({}))).toBeNull();
  });

  it("有相关头但不拒 → 可嵌", () => {
    expect(embedVerdict(headers({ "x-frame-options": "ALLOW-FROM https://a.com" }))).toMatchObject({ embeddable: true });
    expect(embedVerdict(headers({ "content-security-policy": "frame-ancestors *" }))).toMatchObject({ embeddable: true });
  });
});

describe("checkEmbeddable：真连一次", () => {
  it("对方发 DENY → 判不可嵌", async () => {
    const url = await serve({ "x-frame-options": "DENY" });
    expect(await checkEmbeddable(url)).toMatchObject({ embeddable: false, reason: "x-frame-options: DENY" });
  });

  it("对方发 frame-ancestors 'none' → 判不可嵌", async () => {
    const url = await serve({ "content-security-policy": "default-src 'self'; frame-ancestors 'none'" });
    expect(await checkEmbeddable(url)).toMatchObject({ embeddable: false });
  });

  it("普通页面（不设这些头）→ 判可嵌：误判成不可嵌会把能看的页面推走", async () => {
    const url = await serve({});
    expect(await checkEmbeddable(url)).toMatchObject({ embeddable: true });
  });

  it("连不上 / 超时 → 判可嵌（探测失败不该变成「打不开」的结论）", async () => {
    // 端口 1 上没人听：连接立刻失败（错误类型随运行时不同，只看「判可嵌」这个结论）。
    expect(await checkEmbeddable("http://127.0.0.1:1/")).toMatchObject({ embeddable: true });
    // 非 http(s) 与非法地址同样不动手连线。
    expect(await checkEmbeddable("ftp://a.com/x")).toMatchObject({ embeddable: true, reason: "not http(s)" });
    expect(await checkEmbeddable("not a url")).toMatchObject({ embeddable: true, reason: "not a url" });
  });
});

describe("/api/previews/embed", () => {
  async function startApi(): Promise<string> {
    const api = createApiServer({} as unknown as Parameters<typeof createApiServer>[0]);
    apis.push(api);
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", () => resolve()));
    return `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  }

  it("缺 url → 400；给了就回 { embeddable, reason }", async () => {
    const base = await startApi();
    expect((await fetch(`${base}/api/previews/embed`)).status).toBe(400);
    const target = await serve({ "x-frame-options": "SAMEORIGIN" });
    const response = await fetch(`${base}/api/previews/embed?url=${encodeURIComponent(target)}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { embeddable: false } });
  });

  it("同一个网址第二次走缓存（同一链接连点不重复打对方站点）", async () => {
    const base = await startApi();
    const target = await serve({});
    const first = await (await fetch(`${base}/api/previews/embed?url=${encodeURIComponent(target)}`)).json() as { data: { cached: boolean } };
    const second = await (await fetch(`${base}/api/previews/embed?url=${encodeURIComponent(target)}`)).json() as { data: { cached: boolean } };
    expect(first.data.cached).toBe(false);
    expect(second.data.cached).toBe(true);
  });
});

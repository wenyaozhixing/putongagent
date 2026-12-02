import { createServer, type RequestListener } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logApiRequests } from "../server/log.js";

/**
 * 请求级访问日志：方法、路径、状态码、耗时。
 *
 * 存在理由是一次真实排查——要验证「这个接口返回 400 还是 500」，日志里却**一行状态码都没有**，
 * 只能靠调用方复述。这条测试钉住三件事：记状态码、只记 `/api/`（静态资源会把有用的一行冲掉）、
 * 一次请求只记一行（`finish` 与 `close` 都会来，不能重复）。
 */

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function start(handler: RequestListener) {
  const server = createServer(handler);
  logApiRequests(server);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

function lines(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map((call) => String(call[0]));
}

describe("访问日志", () => {
  it("记下方法、路径、状态码与耗时", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const base = await start((_request, response) => {
      response.statusCode = 400;
      response.end("{}");
    });

    await fetch(`${base}/api/agents/%20`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const written = lines(spy);

    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^\[http\] GET \/api\/agents\/%20 400 \d+ms$/);
  });

  it("查询串不进日志（可能带用户输入），静态资源不记", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const base = await start((_request, response) => { response.end("ok"); });

    await fetch(`${base}/api/agents?q=${encodeURIComponent("我的名字")}`);
    await fetch(`${base}/assets/index-abc.js`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const written = lines(spy);

    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^\[http\] GET \/api\/agents 200 /);
    expect(written[0]).not.toContain("我的名字");
  });
});

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRepository } from "../engine/agent/repository.js";
import { GitRepository } from "../engine/storage/git.js";
import { AgentWorkspace } from "../engine/agent/workspace.js";
import { MarketAccount } from "../engine/market/auth.js";
import { MarketClient, MarketError } from "../engine/market/client.js";
import { MarketStore } from "../engine/market/store.js";
import { createMarketRoutes } from "../server/routes/market.js";
import { importAgentPack } from "../engine/agent/transfer.js";
import { resolveSkillDir } from "../engine/agent/reference.js";

/**
 * 市场账号：登录态、token 存放、作者上传。
 *
 * 上游是**真 HTTP server**（不是 stub 函数）：`fetch` + 头 + multipart 边界这些只有真发一次请求
 * 才测得出来；而 stub 只能证明「我调了自己想调的方法」。
 */

let tmp: string;
let runtimeRoot: string;
let agentsRoot: string;
let server: Server;
let base: string;
const calls: { method: string; url: string; auth: string; client: string; install: string; body: string }[] = [];
let packBytes = 0;
/** 上传体原文：用来把真正传上去的那个 zip 抠出来，装一遍（「能上架」必须等于「装得上」）。 */
let uploadBody: Buffer | null = null;

const USER = { id: 1, email: "author@example.com", displayName: "作者", createdAt: "2026-11-01T00:00:00Z" };

function reply(response: import("node:http").ServerResponse, status: number, payload?: unknown): void {
  if (payload === undefined) {
    response.writeHead(status).end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function handler(request: IncomingMessage, response: import("node:http").ServerResponse): void {
  const url = request.url ?? "/";
  void (async () => {
    const raw = await readBody(request);
    calls.push({
      method: request.method ?? "GET",
      url,
      auth: String(request.headers.authorization ?? ""),
      client: String(request.headers["x-client"] ?? ""),
      install: String(request.headers["x-install-id"] ?? ""),
      body: raw.toString("binary"),
    });
    // 上传是 multipart（二进制），只有 JSON 请求才解析体。
    const isJson = !String(request.headers["content-type"] ?? "").includes("multipart/form-data");
    const json = isJson && raw.length ? JSON.parse(raw.toString("utf8")) as Record<string, unknown> : {};

    if (url === "/api/v1/auth/request-code") {
      if (json.email !== USER.email) return reply(response, 200, { sent: true, expiresInSeconds: 600, resendAfterSeconds: 60 });
      return reply(response, 200, { sent: true, expiresInSeconds: 600, resendAfterSeconds: 60 });
    }
    if (url === "/api/v1/auth/verify-code") {
      if (json.code !== "123456") return reply(response, 400, { error: { code: "email_code_invalid", message: "验证码不对" } });
      return reply(response, 200, { token: "good-token", expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(), user: USER });
    }
    if (url === "/api/v1/auth/me") {
      if (request.headers.authorization !== "Bearer good-token") return reply(response, 401, { error: { code: "unauthenticated", message: "未登录" } });
      return reply(response, 200, { user: USER, session: { expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() } });
    }
    if (url === "/api/v1/auth/logout") {
      return reply(response, 204);
    }
    if (url === "/api/v1/author/uploads") {
      if (request.headers.authorization !== "Bearer good-token") return reply(response, 401, { error: { code: "unauthenticated", message: "未登录" } });
      packBytes = raw.length;
      uploadBody = raw;
      return reply(response, 200, { uploadId: 7, sha256: "a".repeat(64), size: raw.length, entries: 3, hasScripts: false, reviewStatus: "pending" });
    }
    if (url === "/api/v1/author/agents" && request.method === "POST") {
      if (request.headers.authorization !== "Bearer good-token") return reply(response, 401, { error: { code: "unauthenticated", message: "未登录" } });
      return reply(response, 201, {
        agent: {
          slug: "demo", title: String(json.title), status: json.submit === false ? "draft" : "review", priceCents: 0,
          latestVersion: String(json.version), downloads: 0, grossCents: 0, netCents: 0, reviewNote: "",
          createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z",
        },
      });
    }
    if (url === "/api/v1/author/agents" && request.method === "GET") {
      return reply(response, 200, {
        items: [{
          slug: "demo", title: "演示", status: "draft", priceCents: 0, latestVersion: "1.0.0", downloads: 3,
          grossCents: 0, netCents: 0, reviewNote: "详情里没写清楚能干什么",
          createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z",
        }],
        nextCursor: null,
      });
    }
    // 别人的商品：上游按 404 回（不泄露存在性），平台要把这个语义原样传下去。
    if (url.startsWith("/api/v1/author/agents/") && request.method === "GET") {
      if (url.includes("someone-else")) return reply(response, 404, { error: { code: "not_found", message: "商品不存在或不属于你" } });
      return reply(response, 200, {
        slug: "demo", title: "演示", status: "review", priceCents: 0, latestVersion: "1.0.0", downloads: 0,
        grossCents: 0, netCents: 0, reviewNote: "",
        createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z",
      });
    }
    if (url === "/api/v1/author/orders") {
      return reply(response, 200, {
        items: [{ orderNo: "PA0000000042", paidAt: "2026-11-05T00:00:00Z", slug: "demo", priceCents: 990, revenueShareBp: 7000, netCents: 693 }],
        nextCursor: null,
      });
    }
    if (url === "/api/v1/author/summary") {
      return reply(response, 200, {
        grossCents: 990, platformFeeCents: 297, netCents: 693, payableCents: 693, paidOutCents: 0,
        shareBp: 7000, payoutMinCents: 10000, nextPayoutDate: "2026-12-10", payoutEnabled: false,
        note: "市场当前全免费，暂无应付；开通付费前不会产生提款。",
      });
    }
    return reply(response, 404, { error: { code: "not_found", message: "没有这个接口" } });
  })();
}

function client(): MarketClient {
  return new MarketClient({ baseUrl: base, version: "9.9.9", platform: "linux" });
}

function account(): MarketAccount {
  return new MarketAccount(client(), runtimeRoot, { clientName: "9.9.9" });
}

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

/**
 * 从 multipart 体里抠出那个 zip：本地头 `PK\x03\x04` 是起点，中央目录尾（EOCD）算出终点。
 * 边界串不属于 zip，留着会让包尾多出几十字节垃圾。
 */
function zipFromMultipart(raw: Buffer): Buffer {
  const start = raw.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const eocd = raw.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (start < 0 || eocd < start) throw new Error("上传体里找不到 zip");
  return raw.subarray(start, eocd + 22 + raw.readUInt16LE(eocd + 20));
}

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "market-auth-"));
  runtimeRoot = path.join(tmp, "runtime");
  agentsRoot = path.join(tmp, "agents");
  await mkdir(agentsRoot, { recursive: true });
  calls.length = 0;
  packBytes = 0;
  uploadBody = null;
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterEach(async () => {
  // fetch 走 keep-alive，不主动断开会把 close 挂住（测试超时的常见来源）。
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(tmp, { recursive: true, force: true });
});

describe("市场账号：登录态", () => {
  it("验证码登录 → token 存 0600 文件 → /me 带上 Bearer → 登出清干净", async () => {
    const auth = account();
    expect(await auth.session()).toBeNull();

    expect(await auth.requestCode(USER.email)).toMatchObject({ sent: true, resendAfterSeconds: 60 });
    const session = await auth.verifyCode(USER.email, "123456");
    expect(session.user.email).toBe(USER.email);

    const file = path.join(runtimeRoot, "market", "session.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as { token: string };
    expect(saved.token).toBe("good-token");
    // POSIX 上必须是 0600：同机别的用户不该能读走 token。Windows 没有这个语义。
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    // 每次请求都带客户端标识与本机 install-id（契约 A.0 / G-5）。
    const me = await auth.me();
    expect(me.user.email).toBe(USER.email);
    const last = calls.at(-1)!;
    expect(last.auth).toBe("Bearer good-token");
    expect(last.client).toBe("proto-agent/9.9.9");
    expect(last.install).toMatch(/^[0-9a-f-]{36}$/);

    await auth.logout();
    expect(await auth.session()).toBeNull();
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    // 退出后同一进程再读也不会拿到旧缓存。
    expect(await auth.token()).toBeNull();
  });

  it("验证码错 → 上游 code 原样透传，且本地不写任何 token", async () => {
    const auth = account();
    await expect(auth.verifyCode(USER.email, "000000")).rejects.toMatchObject({ code: "email_code_invalid" });
    expect(await auth.session()).toBeNull();
  });

  it("上游 401 → 清掉本地登录态（token 被吊销时界面要回到未登录）", async () => {
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    // 模拟服务端吊销：换成它不认的 token。
    const file = path.join(runtimeRoot, "market", "session.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...saved, token: "revoked" }), "utf8");
    const fresh = account(); // 新实例 = 重新读文件，不吃内存缓存
    await expect(fresh.me()).rejects.toMatchObject({ code: "unauthenticated" });
    expect(await fresh.session()).toBeNull();
  });

  it("过期的 session 文件当没登录，并且不留垃圾文件", async () => {
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    const file = path.join(runtimeRoot, "market", "session.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...saved, expiresAt: "2020-01-01T00:00:00Z" }), "utf8");
    expect(await account().session()).toBeNull();
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("没登录就调作者接口 → unauthenticated，且不发跨网请求", async () => {
    const auth = account();
    await expect(auth.myAgents()).rejects.toMatchObject({ code: "unauthenticated" });
    expect(calls).toHaveLength(0);
  });
});

describe("市场账号：token 不会随 Agent 包外流", () => {
  it("session 与 install-id 只落在 runtime/market，且 market 目录不在任何 Agent 工作区下", async () => {
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    expect(auth.dir).toBe(path.join(runtimeRoot, "market"));
    // 平台数据根与 agents 根是两个兄弟目录；这里把它写成断言，防止将来有人把 token 写进工作区。
    expect(auth.dir.startsWith(`${path.join(agentsRoot, path.sep)}`)).toBe(false);
    expect(path.relative(agentsRoot, auth.dir)).toMatch(/^\.\./);
    const files = (await readFile(path.join(auth.dir, "session.json"), "utf8")).length;
    expect(files).toBeGreaterThan(0);
  });
});

describe("市场作者：导出 → 上传 → 建档", () => {
  it("选本机 Agent 一站式提交：真的导出包、真的 multipart 上传、最后建成 review 状态", async () => {
    await makeAgent(path.join(agentsRoot, "demo"), "demo");
    const agents = new AgentRepository(agentsRoot);
    const marketStore = new MarketStore(runtimeRoot);
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    const routes = createMarketRoutes({
      market: client(),
      marketStore,
      marketAccount: auth,
      agents,
      modelConnections: { list: async () => [] } as never,
    });
    const route = routes.find((candidate) => candidate.method === "POST" && candidate.path === "/api/market/author/agents")!;
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      agent: "demo", title: "演示智能体", summary: "一句话", descriptionMd: "# 详情",
      tags: ["演示"], version: "1.0.0", changelog: "首个版本", license: "personal-use", rightsConfirmed: true,
    }))]), { headers: { "content-type": "application/json" } as Record<string, string> });

    const result = await route.handler({ request: request as unknown as IncomingMessage, url: new URL("http://localhost/api/market/author/agents"), params: {} } as never, undefined as never) as {
      agent: { status: string; slug: string }; upload: { hasScripts: boolean | null; size: number }; warnings: string[];
    };

    expect(result.agent).toMatchObject({ slug: "demo", status: "review" });
    expect(result.upload.size).toBeGreaterThan(0);
    // 上传是真的 multipart：边界 + filename 都在体里，不是被当成 JSON 发出去。
    const upload = calls.find((call) => call.url === "/api/v1/author/uploads")!;
    expect(upload.body).toContain('name="file"');
    expect(upload.body).toContain("filename=\"pack.zip\"");
    expect(upload.auth).toBe("Bearer good-token");
    expect(packBytes).toBeGreaterThan(0);
    // 用完即清：market/tmp 下不能留下别人的包。
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(marketStore.tmpDir).catch(() => [])).toEqual([]);
  });

  it("上架的包只带自己的领域资产：装到有共享池的机器上照样能自进化", async () => {
    // adopt 之后的形态（池上线后的主流形态）：本地没有 `skills/`，能力全靠隐式引用，`self-improve` 只在池里。
    // 市场包的语义是「只装这个 Agent 自己的领域资源」——平台能力（自进化等）到装载机由池补上。
    const poolRoot = path.join(tmp, "shared-pool");
    await mkdir(path.join(poolRoot, "skills", "self-improve"), { recursive: true });
    await writeFile(path.join(poolRoot, "shared-pool.yaml"), "version: 1\n", "utf8");
    await writeFile(path.join(poolRoot, "skills", "self-improve", "SKILL.md"), "# 池里的自进化\n", "utf8");
    const root = path.join(agentsRoot, "demo");
    const workspace = new AgentWorkspace(root);
    await workspace.ensure();
    await workspace.writeManifest({ name: "demo", description: "demo 的说明", asset_ref: { pool: "shared-pool", groups: ["skills", "knowledge", "workflows", "scripts"], revision: "abc1234" } });
    await writeFile(path.join(root, "agent.md"), "# demo\n\n## Identity\n\n我是 demo。\n", "utf8");
    const git = new GitRepository(root);
    await git.init();
    await git.addAll();
    await git.commit("initial");

    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    const routes = createMarketRoutes({
      market: client(), marketStore: new MarketStore(runtimeRoot), marketAccount: auth,
      agents: new AgentRepository(agentsRoot), modelConnections: { list: async () => [] } as never,
    });
    const route = routes.find((candidate) => candidate.method === "POST" && candidate.path === "/api/market/author/agents")!;
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      agent: "demo", title: "演示智能体", summary: "一句话", descriptionMd: "# 详情",
      tags: ["演示"], version: "1.0.0", changelog: "首个版本", license: "personal-use", rightsConfirmed: true,
    }))]), { headers: { "content-type": "application/json" } as Record<string, string> });
    const result = await route.handler({ request: request as unknown as IncomingMessage, url: new URL("http://localhost/api/market/author/agents"), params: {} } as never, undefined as never) as { warnings: string[] };
    // 上架包**不带**池资产：那是平台能力，不是这个 Agent 的商品内容。
    expect(result.warnings.join("")).toMatch(/没有带上共享池/);

    // 把真正上传上去的那份包装一遍：能装上，且自进化从本机池里解析出来（不是包里的副本）。
    const pack = path.join(tmp, "published.zip");
    await writeFile(pack, zipFromMultipart(uploadBody!));
    const importedRoot = path.join(tmp, "imported");
    await mkdir(importedRoot, { recursive: true });
    const imported = await importAgentPack(importedRoot, pack, { knownConnectionIds: [] });
    expect(imported.name).toBe("demo");
    await expect(readFile(path.join(importedRoot, "demo", "skills", "self-improve", "SKILL.md"), "utf8")).rejects.toThrow();
    const landed = await new AgentWorkspace(path.join(importedRoot, "demo")).readManifest();
    expect(await resolveSkillDir(path.join(importedRoot, "demo"), landed, "self-improve")).toBe(path.join(poolRoot, "skills", "self-improve"));
    // 引用跟着包走，看得出这层关系从哪来。
    expect(landed.asset_ref?.pool).toBe("shared-pool");
  });

  it("没勾「权利确认」→ 直接 400，不导出也不上传", async () => {
    await makeAgent(path.join(agentsRoot, "demo"), "demo");
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    const routes = createMarketRoutes({
      market: client(), marketStore: new MarketStore(runtimeRoot), marketAccount: auth,
      agents: new AgentRepository(agentsRoot), modelConnections: { list: async () => [] } as never,
    });
    const route = routes.find((candidate) => candidate.method === "POST" && candidate.path === "/api/market/author/agents")!;
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      agent: "demo", title: "t", summary: "s", descriptionMd: "d", version: "1.0.0",
    }))]), { headers: { "content-type": "application/json" } as Record<string, string> });
    await expect(route.handler({ request: request as unknown as IncomingMessage, url: new URL("http://localhost/x"), params: {} } as never, undefined as never))
      .rejects.toMatchObject({ code: "rights_not_confirmed" });
    expect(calls.some((call) => call.url === "/api/v1/author/uploads")).toBe(false);
  });

  it("选了一个本机没有的 Agent → 404，不联网", async () => {
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    const routes = createMarketRoutes({
      market: client(), marketStore: new MarketStore(runtimeRoot), marketAccount: auth,
      agents: new AgentRepository(agentsRoot), modelConnections: { list: async () => [] } as never,
    });
    const route = routes.find((candidate) => candidate.method === "POST" && candidate.path === "/api/market/author/agents")!;
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      agent: "不存在", title: "t", summary: "s", descriptionMd: "d", version: "1.0.0", rightsConfirmed: true,
    }))]), { headers: { "content-type": "application/json" } as Record<string, string> });
    await expect(route.handler({ request: request as unknown as IncomingMessage, url: new URL("http://localhost/x"), params: {} } as never, undefined as never))
      .rejects.toMatchObject({ code: "agent_not_found" });
    expect(calls).toHaveLength(1); // 只有 verify-code
  });
});

describe("市场作者：审核与分成口径", () => {
  async function routesWith(auth: MarketAccount) {
    return createMarketRoutes({
      market: client(), marketStore: new MarketStore(runtimeRoot), marketAccount: auth,
      agents: new AgentRepository(agentsRoot), modelConnections: { list: async () => [] } as never,
    });
  }

  it("我的商品把审核意见带出来（拒稿后作者要知道改什么）", async () => {
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    const routes = await routesWith(auth);
    const route = routes.find((candidate) => candidate.method === "GET" && candidate.path === "/api/market/author/agents")!;
    const result = await route.handler({ url: new URL("http://localhost/api/market/author/agents"), params: {} } as never, undefined as never) as {
      items: { status: string; reviewNote: string }[];
    };
    expect(result.items[0]).toMatchObject({ status: "draft", reviewNote: "详情里没写清楚能干什么" });
  });

  it("别人的商品 → 平台也回 404，不区分「不存在」和「不是你的」", async () => {
    const auth = account();
    await auth.verifyCode(USER.email, "123456");
    const routes = await routesWith(auth);
    const route = routes.find((candidate) => candidate.method === "GET" && candidate.path === "/api/market/author/agents/:slug")!;
    await expect(route.handler({ url: new URL("http://localhost/x"), params: { slug: "someone-else" } } as never, undefined as never))
      .rejects.toMatchObject({ status: 404, code: "market_not_found" });
  });

});

describe("错误映射", () => {
  it("账号接口的上游错误码原样透传，未被压成 market_error", async () => {
    const error = await client().request("/api/v1/auth/me").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MarketError);
    expect((error as MarketError).code).toBe("unauthenticated");
  });
});

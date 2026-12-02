import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApiServer } from "../server/app.js";
import { AgentRepository } from "../engine/agent/repository.js";
import { InvalidInputError } from "../engine/errors.js";
import type { ApiDependencies } from "../server/http.js";

/**
 * 「名字不合法」是**调用方传错了**，不是平台坏了。
 *
 * 缺陷现场（已复现）：`GET /api/agents/%20` 连续返回 500，而同类输入 `GET /api/agents/__no_such_agent_zzz__`
 * 返回 404。前者让前端/测试以为服务故障，日志里也看不出是请求错误；后者正确。区别只在一个字：
 * 领域层当时抛的是普通 `Error`（一律映射 500），没有表达「这是输入问题」。
 *
 * 所以这里钉两条**行为**而不是实现：
 *   1. 非法名字（空格、NUL、路径穿越）→ 400，且错误体是结构化的、不带内部路径；
 *   2. 合法但不存在的名字 → 仍是 404（不许为了修 400 把 404 一起吞掉）。
 */

const servers: ReturnType<typeof createServer>[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** 只关心 Agent 相关路由：其它依赖给最小桩，缺省的可选依赖不注册即可。 */
function deps(agents: AgentRepository): ApiDependencies {
  return {
    agents,
    runtimes: { names: () => [], has: () => false, get: () => undefined },
    runtimeProfile: { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 60 },
    sessions: {},
    modelConnections: {},
    scheduler: {},
    scheduleStore: {},
    scheduleState: {},
  } as unknown as ApiDependencies;
}

async function startApi() {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-name-status-"));
  roots.push(root);
  const server = createApiServer(deps(new AgentRepository(root)));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return { root, base: `http://127.0.0.1:${address.port}` };
}

async function get(base: string, rawPath: string) {
  const response = await fetch(`${base}${rawPath}`);
  const body = (await response.json().catch(() => ({}))) as { data?: { error?: string } };
  // 错误体统一包在 `data` 里（`server/http.ts` 的 `send`）。
  return { status: response.status, error: body.data?.error };
}

describe("GET /api/agents/:name 的状态码语义", () => {
  it("非法名字返回 400，而不是 500", async () => {
    const { base, root } = await startApi();

    for (const rawPath of ["/api/agents/%20", "/api/agents/%20%20", "/api/agents/%00", "/api/agents/..%2Fescape"]) {
      const { status, error } = await get(base, rawPath);
      expect({ rawPath, status }).toEqual({ rawPath, status: 400 });
      // 结构化错误体：有 error 字段，且不泄露工作区绝对路径这类内部细节。
      expect(typeof error).toBe("string");
      expect(error).toMatch(/名称不合法/);
      expect(error).not.toContain(root);
    }
  });

  it("合法但不存在的名字保持 404", async () => {
    const { base } = await startApi();

    for (const rawPath of ["/api/agents/__no_such_agent_zzz__", "/api/agents/%E4%B8%8D%E5%AD%98%E5%9C%A8%E7%9A%84"]) {
      const { status, error } = await get(base, rawPath);
      expect({ rawPath, status }).toEqual({ rawPath, status: 404 });
      expect(error).toMatch(/not found/i);
    }
  });

  it("URL 编码畸形也不冒成 5xx", async () => {
    const { base } = await startApi();
    // `%E0%A4%A` 无法解码：router 退回原始片段，它在 POSIX 上是合法文件名 -> 正常走到 404。
    // `/api/agents/%2e%2e` 也在这一步就被 WHATWG URL 自己归一成 `/api/`（剥掉上一段），根本到不了名字校验。
    // 这里只钉住「不许 5xx」——具体是 400 还是 404 取决于文件名口径与 URL 规范，不是这条缺陷的争议点。
    for (const rawPath of ["/api/agents/%E0%A4%A", "/api/agents/%2e%2e"]) {
      const { status } = await get(base, rawPath);
      expect({ rawPath, status: status < 500 }).toEqual({ rawPath, status: true });
    }
  });
});

describe("AgentRepository 的非法名字是输入错误", () => {
  it("抛 InvalidInputError（供 server 层映射 400），不再是裸 Error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-name-status-"));
    roots.push(root);
    const repo = new AgentRepository(root);

    for (const name of [" ", "", "..", "../escape", "a/b", "a\\b", "a\0b"]) {
      await expect(repo.load(name)).rejects.toBeInstanceOf(InvalidInputError);
    }
  });
});

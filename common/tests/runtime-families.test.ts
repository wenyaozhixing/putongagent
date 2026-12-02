import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import type { Route } from "../server/router.js";
import type { ApiDependencies } from "../server/http.js";
import type { RuntimeAdapter, RuntimeModel } from "../engine/runtime/types.js";
import { RuntimeRegistry } from "../engine/runtime/registry.js";
import { createRuntimeRoutes, type RuntimeSummary } from "../server/routes/runtime.js";
import { familyOf, familyIdOf, familyMembers } from "../engine/runtime/families.js";
import { TimedCache } from "../server/runtime-cache.js";

import { RuntimeInstaller } from "../server/runtime-install.js";

interface FakeRuntime { healthy?: boolean; models?: RuntimeModel[]; }

/**
 * 按需安装的前置条件怎么解。测试**必须**注入：缺省会去看这台机器 PATH 上有没有 `claude` / `npm`，
 * 那样同一个断言在开发机和 CI 上结果不同（列不列这一行全看碰巧装了什么）。
 */
const installerWith = (prereqs: { claude?: string; npm?: string }): RuntimeInstaller =>
  new RuntimeInstaller({
    runtimeRoot: "/tmp/does-not-matter",
    resolveCommand: () => prereqs.claude,
    resolveNpm: () => prereqs.npm,
  });

/**
 * 目录接口（`GET /api/runtime/runtimes`）把「同一家人」合成一条：
 * `claude` / `claude-acp` 是同一个 CLI 的两条通道，目录里只该有一行「Claude」，代表的是 ACP 通道；
 * `dsh` / `dsh-acp` 同理（默认 ACP，模型可指定）。老会话绑在非默认通道上时，界面靠 `channels` 认回来。
 */
function fakeAdapter(name: string, options: FakeRuntime = {}): RuntimeAdapter {
  return {
    name,
    capabilities: () => ({ sessionResume: false, cancel: false, connectionModels: false }),
    healthCheck: async () => options.healthy ?? true,
    contractStatus: async () => undefined,
    listModels: async () => options.models ?? [],
    createSession: (() => { throw new Error("目录接口不该开会话"); }) as never,
    resumeSession: (() => { throw new Error("目录接口不该开会话"); }) as never,
    send: (() => { throw new Error("目录接口不该发消息"); }) as never,
    subscribe: (() => { throw new Error("目录接口不该订阅"); }) as never,
    abort: (() => { throw new Error("目录接口不该取消"); }) as never,
    disposeSession: (() => { throw new Error("目录接口不该关会话"); }) as never,
  };
}

async function summary(specs: Record<string, FakeRuntime>, providers: string[], installer: RuntimeInstaller = installerWith({ claude: "/usr/bin/claude", npm: "/usr/bin/npm" })) {
  const runtimes = new RuntimeRegistry();
  for (const [name, options] of Object.entries(specs)) runtimes.register(fakeAdapter(name, options));
  const deps = {
    runtimes,
    runtimeProfile: { provider: "pi-sdk", providers },
    platformInfo: { runtimeRoot: "/tmp/does-not-matter" },
    modelConnections: { listForRuntime: async () => [] },
  } as unknown as ApiDependencies;
  const routes = createRuntimeRoutes(deps, undefined, installer);
  const route = routes.find((item: Route) => item.method === "GET" && item.path === "/api/runtime/runtimes")!;
  return (await route.handler({ request: undefined as unknown as IncomingMessage, url: new URL("http://local/api/runtime/runtimes"), params: {} })) as Array<{ runtime: string; healthy: boolean; models: RuntimeModel[]; install?: unknown; channels?: Array<{ runtime: string; healthy: boolean; preferred: boolean; install?: unknown }> }>;
}

describe("运行时目录按 family 合并", () => {
  it("claude 与 claude-acp 合成一条，默认通道是 ACP", async () => {
    expect(familyOf("claude-acp")?.preferred).toBe("claude-acp");
    expect(familyOf("claude")?.id).toBe("claude");
    expect(familyMembers("claude")).toEqual(["claude-acp", "claude"]);
    expect(familyIdOf("pi-sdk")).toBe("pi-sdk");

    const entries = await summary(
      { "claude-acp": { healthy: true }, claude: { healthy: true }, "pi-sdk": { healthy: true } },
      ["claude-acp", "claude", "pi-sdk"],
    );
    expect(entries.map((entry) => entry.runtime)).toEqual(["claude-acp", "pi-sdk"]);
    // 顺序 = family 的成员顺序（默认通道在前），`preferred` 标出目录里的那一行代表谁。
    expect(entries[0].channels?.map(({ runtime, healthy, preferred }) => ({ runtime, healthy, preferred }))).toEqual([
      { runtime: "claude-acp", healthy: true, preferred: true },
      { runtime: "claude", healthy: true, preferred: false },
    ]);
  });

  it("默认通道还没装时，这一行仍然列出（可安装），并且模型来自兄弟通道", async () => {
    const entries = await summary(
      {
        // claude-acp 没装（可安装），claude CLI 装好了：一行「Claude」不能因为默认通道缺失就消失。
        "claude-acp": { healthy: false, models: [] },
        claude: { healthy: true, models: [{ id: "default", name: "运行时默认模型" }] },
        "pi-sdk": { healthy: true },
      },
      ["claude-acp", "claude", "pi-sdk"],
    );
    expect(entries.map((entry) => entry.runtime)).toEqual(["claude-acp", "pi-sdk"]);
    expect(entries[0].healthy).toBe(false);
    expect(entries[0].install).toMatchObject({ package: "@agentclientprotocol/claude-agent-acp", state: "available" });
    expect(entries[0].models).toEqual([{ id: "default", name: "运行时默认模型" }]);
  });

  it("前置条件不齐（扫不到它驱动的 claude）时**仍然列出**，并写清“没扫到”", async () => {
    // 0.1.42 的做法是把这行整条删掉，结果「用户没装」「装了但平台没找到」在界面上长得一模一样——
    // 那正是最难解释的一种沉默。现在这行留着：`prerequisite.path` 缺省 = 没扫到，旁边还有「诊断修复」。
    const blocked = await summary(
      { "claude-acp": { healthy: false }, claude: { healthy: false }, "pi-sdk": { healthy: true } },
      ["claude-acp", "claude", "pi-sdk"],
      installerWith({ npm: "/usr/bin/npm" }),
    );
    expect(blocked.map((entry) => entry.runtime)).toEqual(["claude-acp", "pi-sdk"]);
    expect(blocked[0].install).toMatchObject({ state: "blocked", blockedBy: { missing: "claude" }, prerequisite: { command: "claude", path: undefined } });
  });

  it("扫到 claude 时把它的路径一起给出（设置页要能显示“平台认到了哪个文件”）", async () => {
    const available = await summary(
      { "claude-acp": { healthy: false }, claude: { healthy: true }, "pi-sdk": { healthy: true } },
      ["claude-acp", "claude", "pi-sdk"],
    );
    expect(available[0].install).toMatchObject({ state: "available", prerequisite: { command: "claude", path: "/usr/bin/claude" } });
  });

  it("前置条件齐、只是还没装（能点接入）时照旧列出，与 blocked 是两个结果", async () => {
    const available = await summary(
      { "claude-acp": { healthy: false }, claude: { healthy: true }, "pi-sdk": { healthy: true } },
      ["claude-acp", "claude", "pi-sdk"],
    );
    expect(available.map((entry) => entry.runtime)).toEqual(["claude-acp", "pi-sdk"]);
  });

  it("dsh 与 dsh-acp 合成一条 DSH，模型跟着能跑的通道走", async () => {
    const models: RuntimeModel[] = [{ id: "default", name: "运行时默认模型" }, { id: "deepseek-official/deepseek-v4-pro" }];
    const entries = await summary(
      { "dsh-acp": { healthy: true, models }, dsh: { healthy: true, models: [] }, "pi-sdk": { healthy: true } },
      ["dsh-acp", "dsh", "pi-sdk"],
    );
    const dsh = entries.find((entry) => entry.runtime === "dsh-acp")!;
    expect(dsh.models).toEqual(models);
    // 一家人只出现一次：不会再有一条 runtime === "dsh" 的独立条目。
    expect(entries.map((entry) => entry.runtime)).toEqual(["dsh-acp", "pi-sdk"]);
  });

  it("一家人全都不可用时，整条不进目录", async () => {
    const entries = await summary(
      { "dsh-acp": { healthy: false }, dsh: { healthy: false }, "pi-sdk": { healthy: true } },
      ["dsh-acp", "dsh", "pi-sdk"],
    );
    expect(entries.map((entry) => entry.runtime)).toEqual(["pi-sdk"]);
  });

  // 0.1.45 在 Windows 上的实际表现：设置里已经接入 Claude，聊天头部的下拉还是旧列表。
  // 原因是目录走了 SWR 缓存，而选择器打开时只拿缓存。`?fresh=1` 必须**当场重建**，不是先给旧值。
  it("?fresh=1 丢弃目录缓存并同步重建（打开选择器时看到当前事实）", async () => {
    const spec: FakeRuntime = { healthy: false };
    const runtimes = new RuntimeRegistry();
    runtimes.register(fakeAdapter("pi-sdk", spec));
    const deps = {
      runtimes,
      runtimeProfile: { provider: "pi-sdk", providers: ["pi-sdk"] },
      platformInfo: { runtimeRoot: "/tmp/does-not-matter" },
      modelConnections: { listForRuntime: async () => [] },
    } as unknown as ApiDependencies;
    const cache = new TimedCache<RuntimeSummary>(60_000);
    const route = createRuntimeRoutes(deps, cache).find((item) => item.method === "GET" && item.path === "/api/runtime/runtimes")!;
    const call = async (fresh: boolean) => (await route.handler({
      request: undefined as unknown as IncomingMessage,
      url: new URL(`http://local/api/runtime/runtimes${fresh ? "?fresh=1" : ""}`),
      params: {},
    })) as Array<{ runtime: string; healthy: boolean }>;

    expect((await call(false))[0]).toMatchObject({ runtime: "pi-sdk", healthy: false });
    spec.healthy = true;
    expect((await call(false))[0].healthy).toBe(false); // TTL 内仍然给缓存
    expect((await call(true))[0].healthy).toBe(true); // fresh=1：等重建，不拿旧值
  });
});

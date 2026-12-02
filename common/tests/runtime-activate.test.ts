import path from "node:path";
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createRuntimeRoutes } from "../server/routes/runtime.js";
import { RuntimeRegistry } from "../engine/runtime/registry.js";
import { contractPath, type RuntimeContractStatus } from "../engine/runtime/contract.js";
import type { ApiDependencies } from "../server/http.js";
import type { RuntimeAdapter } from "../engine/runtime/types.js";
import type { Route } from "../server/router.js";

const RUNTIME_ROOT = "/data/runtime";
const META_ROOT = "/workspace/agents/meta-agent";

/**
 * 只够这个路由用的假适配器：接入要问两件事——`healthCheck`（二进制在不在）与 `contractStatus`
 * （平台知不知道怎么调用它），其余方法在接入路径上不该被碰到，碰了就抛。
 */
function fakeAdapter(options: { name: string; healthy: boolean; contract?: RuntimeContractStatus }): RuntimeAdapter {
  const notUsed = (what: string) => (): never => { throw new Error(`activate should not call ${what}`); };
  return {
    name: options.name,
    capabilities: () => ({ sessionResume: false, cancel: false }),
    healthCheck: async () => options.healthy,
    contractStatus: async () => options.contract,
    createSession: notUsed("createSession") as never,
    resumeSession: notUsed("resumeSession") as never,
    send: notUsed("send") as never,
    subscribe: notUsed("subscribe") as never,
    abort: notUsed("abort") as never,
    disposeSession: notUsed("disposeSession") as never,
  };
}

interface HarnessOptions {
  /** 要接入的那个运行时（默认 claude；dsh 用来验"输出解读已经在适配器里"的那条分支）。 */
  runtime?: string;
  healthy?: boolean;
  contract?: RuntimeContractStatus;
  defaultProvider?: string;
  model?: string;
  command?: string;
}

/** 记录被开出来的会话与发给它的第一条指令——接入的全部可观察副作用都在这两处。 */
function harness(options: HarnessOptions = {}) {
  const name = options.runtime ?? "claude";
  const runtimes = new RuntimeRegistry();
  runtimes.register(fakeAdapter({ name, healthy: options.healthy ?? true, ...(options.contract ? { contract: options.contract } : {}) }));
  runtimes.register(fakeAdapter({ name: "pi-sdk", healthy: true }));
  const created: Array<Record<string, unknown>> = [];
  const sent: Array<{ id: string; prompt: string }> = [];
  const deps = {
    runtimes,
    runtimeProfile: { provider: options.defaultProvider ?? "pi-sdk", model: options.model ?? "some-model", providers: [name, "pi-sdk"] },
    platformInfo: { runtimeRoot: RUNTIME_ROOT },
    runtimeCommands: { read: () => (options.command ? { [name]: options.command } : {}) },
    agents: { load: async (name: string) => ({ name, root: META_ROOT, revision: "rev-1" }) },
    sessions: {
      create: async (opts: Record<string, unknown>) => { created.push(opts); return { id: `s${created.length}` }; },
      startSend: async (id: string, prompt: string) => { sent.push({ id, prompt }); return { id }; },
    },
  } as unknown as ApiDependencies;
  const route = createRuntimeRoutes(deps).find((r) => r.method === "POST" && r.path === "/api/runtime/:name/activate")!;
  return { created, sent, route, runtimes };
}

const call = (route: Route, name: string) => route.handler({ request: undefined as unknown as IncomingMessage, url: new URL(`http://local/api/runtime/${name}/activate`), params: { name } });

describe("POST /api/runtime/:name/activate", () => {
  it("refuses a runtime this process does not have, instead of opening a session that cannot probe it", async () => {
    const { route, created } = harness();
    await expect(call(route, "nope")).rejects.toThrow(/未知的运行时/);
    expect(created).toEqual([]);
  });

  it("refuses to activate what is not installed, because a probe that cannot run would only produce a guessed contract", async () => {
    const { route, created } = harness({ healthy: false });
    await expect(call(route, "claude")).rejects.toThrow(/先把它装好/);
    expect(created).toEqual([]);
  });

  it("opens a meta-agent session carrying the probe instruction and the contract file path", async () => {
    const { route, created, sent } = harness({ command: "/opt/bin/claude" });
    const result = await call(route, "claude") as { runtime: string; agent: string; sessionId: string; previous: string };

    expect(result).toMatchObject({ runtime: "claude", agent: "meta-agent", sessionId: "s1", previous: "missing" });
    // 会话必须跑在**别的**运行时上：被接入的那个此刻要么不可用、要么正是"还不知道怎么调"的那个。
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ agent: "meta-agent", agentRoot: META_ROOT, runtime: "pi-sdk", permissions: { preset: "danger-full-access" } });
    expect(created[0]!.title).toBe("接入运行时 claude");

    // 指令里必须有落盘位置与要探的那条命令——元智能体据此写契约，平台此后只读它。
    expect(sent).toHaveLength(1);
    expect(sent[0]!.id).toBe("s1");
    expect(sent[0]!.prompt).toContain(contractPath(RUNTIME_ROOT, "claude"));
    expect(sent[0]!.prompt).toContain("/opt/bin/claude");
  });

  it("tells the assembler to skip the output mapping when the adapter already reads the stream (dsh)", async () => {
    // dsh 的 `--json` 事件流解读写在平台的专用适配器里（随平台版本走、有测试守着）：让元智能体再写
    // 一份 `stream` 只会多一个会写错的地方，而写错的映射比没有映射更糟。
    const { route, sent } = harness({ runtime: "dsh", command: "dsh" });
    const result = await call(route, "dsh") as { runtime: string; previous: string };
    expect(result).toMatchObject({ runtime: "dsh", previous: "missing" });
    expect(sent[0]!.prompt).toContain("不要写 `stream`");
    expect(sent[0]!.prompt).not.toContain("stream.framing");
    // 参数该走哪条通道照样要探：dsh 的模型 / 权限在它自己的插件配置层。
    expect(sent[0]!.prompt).toContain("config");
    expect(sent[0]!.prompt).toContain("dsh");

    // 对照：claude 的适配器不解析输出，所以指令里必须有 `stream` 那段。
    const claude = harness({ command: "claude" });
    await call(claude.route, "claude");
    expect(claude.sent[0]!.prompt).toContain("stream.framing");
  });

  it("falls back to the built-in runtime when the default one is the runtime being activated, instead of deadlocking", async () => {
    const { route, created } = harness({ defaultProvider: "claude" });
    await call(route, "claude");
    expect(created[0]).toMatchObject({ runtime: "pi-sdk" });
    // 退到内置运行时时不再带默认模型：那个模型属于 claude 那条连接，pi-sdk 未必认得。
    expect(created[0]).not.toHaveProperty("model");
  });

  it("keeps the platform default model when the activation session runs on the default runtime", async () => {
    const { route, created } = harness({ defaultProvider: "pi-sdk", model: "deepseek-chat" });
    await call(route, "claude");
    expect(created[0]).toMatchObject({ runtime: "pi-sdk", model: "deepseek-chat" });
  });

  it("reports the state a re-activation is replacing, so the UI can say what it already had", async () => {
    const { route } = harness({ contract: { state: "stale", cliVersion: "2.1.0", liveVersion: "2.2.0" } });
    await expect(call(route, "claude")).resolves.toMatchObject({ previous: "stale" });
  });

  it("refuses when nothing else can host the session rather than opening one on the runtime it cannot yet call", async () => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(fakeAdapter({ name: "claude", healthy: true }));
    const deps = {
      runtimes,
      runtimeProfile: { provider: "claude", providers: ["claude"] },
      platformInfo: { runtimeRoot: RUNTIME_ROOT },
      agents: { load: async (name: string) => ({ name, root: META_ROOT, revision: "rev-1" }) },
      sessions: { create: async () => ({ id: "s" }), startSend: async () => ({ id: "s" }) },
    } as unknown as ApiDependencies;
    const route = createRuntimeRoutes(deps).find((r) => r.method === "POST" && r.path === "/api/runtime/:name/activate")!;
    await expect(call(route, "claude")).rejects.toThrow(/默认运行配置/);
  });

  it("says so when the instance has no data root, instead of writing a contract to a path it would have to invent", async () => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(fakeAdapter({ name: "claude", healthy: true }));
    const deps = {
      runtimes,
      runtimeProfile: { provider: "pi-sdk", providers: ["claude", "pi-sdk"] },
      agents: { load: async (name: string) => ({ name, root: META_ROOT, revision: "rev-1" }) },
      sessions: { create: async () => ({ id: "s" }), startSend: async () => ({ id: "s" }) },
    } as unknown as ApiDependencies;
    const route = createRuntimeRoutes(deps).find((r) => r.method === "POST" && r.path === "/api/runtime/:name/activate")!;
    await expect(call(route, "claude")).rejects.toThrow(/数据根/);
  });
});

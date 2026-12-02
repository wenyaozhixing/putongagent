import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import { AgentWorkspace } from "../engine/agent/workspace.js";
import { GlobalSettingsStore } from "../engine/settings/global.js";
import { AGENT_LOCAL_FILE, patchAgentLocal, readAgentLocal } from "../engine/settings/agent-local.js";
import { resolveSettings } from "../engine/settings/resolve.js";
import { AgentSettingsService } from "../engine/settings/service.js";
import { DEFAULT_MEMORY_BUDGETS, MEMORY_LIMIT_MAX, MEMORY_LIMIT_MIN, normalizeMemoryLimit } from "../engine/settings/spec.js";
import type { AgentRepository } from "../engine/agent/repository.js";

const roots: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix = "settings-"): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe("设置解析（三层：智能体 > 全平台 > 内置）", () => {
  it("智能体层压过全平台层，全平台层压过内置默认，且说清值来自哪一层", () => {
    const view = resolveSettings({
      agentRuntime: { provider: "dsh", model: "a" },
      globalRuntime: { provider: "pi-sdk", model: "b" },
      agentLocal: { memory: { hot: 2400 } },
      globalMemory: { hot: 1200, index: 1500 },
    });

    expect(view.runtime).toMatchObject({ value: { provider: "dsh", model: "a" }, source: "agent" });
    expect(view["memory.hot"]).toMatchObject({ value: 2400, source: "agent" });
    // 智能体没覆盖 index → 落全平台，而不是内置 2000。
    expect(view["memory.index"]).toMatchObject({ value: 1500, source: "global" });
  });

  it("一层都没设时回到内置默认（与历史行为逐字节一致）", () => {
    const view = resolveSettings({ globalRuntime: { provider: "pi-sdk" } });
    expect(view.runtime.source).toBe("global");
    expect(view["memory.hot"]).toMatchObject({ value: DEFAULT_MEMORY_BUDGETS.hot, source: "builtin" });
    expect(view["memory.index"]).toMatchObject({ value: DEFAULT_MEMORY_BUDGETS.index, source: "builtin" });
  });

  it("连全平台默认都没有时 runtime 是 null（界面据此说「还没配」而不是编一个）", () => {
    expect(resolveSettings({}).runtime).toMatchObject({ value: null, source: "builtin" });
  });
});

describe(".agent/local.json（机器本地设置）", () => {
  it("写进去能读回来，`null` 是删键 = 回到继承，全删空则连文件一起删掉", async () => {
    const root = await tempRoot();

    await patchAgentLocal(root, { memory: { hot: 2400 } });
    expect(JSON.parse(await readFile(path.join(root, AGENT_LOCAL_FILE), "utf8"))).toEqual({ memory: { hot: 2400 } });
    expect(await readAgentLocal(root)).toEqual({ memory: { hot: 2400 } });

    await patchAgentLocal(root, { memory: { hot: null } });
    // 不是写成空值/0 —— 键消失才是「回去跟随」。留着文件里的 {} 也只会让人看不懂。
    await expect(readFile(path.join(root, AGENT_LOCAL_FILE), "utf8")).rejects.toThrow();
    expect(await readAgentLocal(root)).toEqual({});
  });

  it("坏文件按「没配过」处理，不抛也不清空", async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, ".agent"), { recursive: true });
    await writeFile(path.join(root, AGENT_LOCAL_FILE), "{ 半截");
    expect(await readAgentLocal(root)).toEqual({});
  });

  it("不认识的键原样保留：一次旧版本读写不能把新版本写的设置抹掉", async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, ".agent"), { recursive: true });
    await writeFile(path.join(root, AGENT_LOCAL_FILE), JSON.stringify({ future: { x: 1 }, memory: { hot: 900 } }));

    await patchAgentLocal(root, { memory: { index: 1000 } });

    const raw = JSON.parse(await readFile(path.join(root, AGENT_LOCAL_FILE), "utf8"));
    expect(raw.future).toEqual({ x: 1 });
    expect(raw.memory).toEqual({ hot: 900, index: 1000 });
  });

  it("上限的取值边界是显式校验（打错不能静默回落到默认）", () => {
    expect(normalizeMemoryLimit("L1", "2400")).toBe(2400);
    expect(() => normalizeMemoryLimit("L1", "abc")).toThrow(/必须是数字/);
    expect(() => normalizeMemoryLimit("L1", MEMORY_LIMIT_MAX + 1)).toThrow(/之间/);
    expect(() => normalizeMemoryLimit("L1", 1)).toThrow(/之间/);
  });
});

describe("全平台设置（runtime/settings.json）", () => {
  it("存取往返；删空时留 {} 而不是半截结构", async () => {
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);

    expect(store.read()).toEqual({});
    await store.save({ memory: { hot: 1200, index: 1800 } });
    expect(store.read()).toEqual({ memory: { hot: 1200, index: 1800 } });

    // 写入是按域合并的（见下面「只写 memory 不会抹掉别的域」）：清空要逐域传 undefined/空对象，
    // `save({})` 现在是一次 no-op——空补丁不该销毁别人的设置。
    await store.save({});
    expect(store.read()).toEqual({ memory: { hot: 1200, index: 1800 } });
    await store.save({ memory: {} });
    expect(store.read()).toEqual({});
    expect(JSON.parse(await readFile(path.join(root, "settings.json"), "utf8"))).toEqual({});
  });

  it("坏文件不抛（读不动的设置文件不该让平台起不来）", async () => {
    const root = await tempRoot();
    await writeFile(path.join(root, "settings.json"), "not json");
    expect(new GlobalSettingsStore(root).read()).toEqual({});
  });

  it("trace.reasoning：认得的写法生效，认不得的忽略；两个域互不覆盖", async () => {
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);
    await writeFile(path.join(root, "settings.json"), JSON.stringify({ trace: { reasoning: "all" } }));
    expect(store.read()).toEqual({ trace: { reasoning: "all" } });

    await writeFile(path.join(root, "settings.json"), JSON.stringify({ trace: { reasoning: "随便写" } }));
    expect(store.read()).toEqual({});

    await store.save({ memory: { hot: 1200 }, trace: { reasoning: "off" } });
    expect(store.read()).toEqual({ memory: { hot: 1200 }, trace: { reasoning: "off" } });
    expect(JSON.parse(await readFile(path.join(root, "settings.json"), "utf8"))).toEqual({ memory: { hot: 1200 }, trace: { reasoning: "off" } });
  });

  it("injection.genePlacement：只认 task/head，且不挤掉 trace 与 memory", async () => {
    // 为什么是文件而不是环境变量：这条是拿来跑 A/B 的旋钮，每次对照都要重启就没人会去测。
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);
    await writeFile(path.join(root, "settings.json"), JSON.stringify({ injection: { genePlacement: "head" } }));
    expect(store.read()).toEqual({ injection: { genePlacement: "head" } });

    await writeFile(path.join(root, "settings.json"), JSON.stringify({ injection: { genePlacement: "中间" } }));
    expect(store.read()).toEqual({});

    await store.save({ memory: { hot: 1200 }, trace: { reasoning: "all" }, injection: { genePlacement: "task" } });
    expect(store.read()).toEqual({ memory: { hot: 1200 }, trace: { reasoning: "all" }, injection: { genePlacement: "task" } });
  });

  it("tools.backgroundSeconds：认数字，读得回来；也和别的域互不覆盖", async () => {
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);
    await store.save({ tools: { backgroundSeconds: 120 } });
    expect(store.read()).toEqual({ tools: { backgroundSeconds: 120 } });

    // 非数字（文件被人手写成 "2m"）：读侧忽略这一项，而不是给个错的秒数。
    await writeFile(path.join(root, "settings.json"), JSON.stringify({ tools: { backgroundSeconds: "2m" } }));
    expect(store.read()).toEqual({});
  });

  it("tools.subagents：读写往返，且不抹掉 tools.backgroundSeconds", async () => {
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);
    await store.save({ tools: { backgroundSeconds: 120, subagents: { enabled: true, maxConcurrent: 3, maxPerTurn: 2 } } });
    expect(store.read()).toEqual({ tools: { backgroundSeconds: 120, subagents: { enabled: true, maxConcurrent: 3, maxPerTurn: 2 } } });
    // 只写子代理那一档：转后台的秒数与已存的子代理子键都不能被抹掉（合并按子键算）。
    await store.save({ tools: { subagents: { maxSteps: 12 } } });
    expect(store.read().tools).toEqual({ backgroundSeconds: 120, subagents: { enabled: true, maxConcurrent: 3, maxPerTurn: 2, maxSteps: 12 } });
    // 显式传 undefined 才算删（不然合并变成了「永远删不掉」）。
    await store.save({ tools: { subagents: undefined } });
    expect(store.read().tools).toEqual({ backgroundSeconds: 120 });
    // 非布尔的 enabled、非数字的配额：读侧忽略这一项，不静默当真。
    await writeFile(path.join(root, "settings.json"), JSON.stringify({ tools: { subagents: { enabled: "yes", maxConcurrent: "3" } } }));
    expect(store.read()).toEqual({});
  });

  it("tools.readPattern：布尔读写往返，且不抹掉同域其它旋钮", async () => {
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);
    await store.save({ tools: { backgroundSeconds: 120, readPattern: false } });
    expect(store.read()).toEqual({ tools: { backgroundSeconds: 120, readPattern: false } });
    // 只写 readPattern：转后台的秒数不能被抹掉（A/B 切臂就是这种调用形状）。
    await store.save({ tools: { readPattern: true } });
    expect(store.read().tools).toEqual({ backgroundSeconds: 120, readPattern: true });
    await store.save({ tools: { readPattern: undefined } });
    expect(store.read().tools).toEqual({ backgroundSeconds: 120 });
    // 非布尔：读侧忽略，不静默当真（否则 A/B 会带着一个「看起来切了」的臂跑）。
    await writeFile(path.join(root, "settings.json"), JSON.stringify({ tools: { readPattern: "off" } }));
    expect(store.read()).toEqual({});
  });

  it("只写 memory 不会抹掉别的域（14-settings 评审 P1：记忆上限保存会清空市场开关/trace/基因位置）", async () => {
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);
    await writeFile(
      path.join(root, "settings.json"),
      JSON.stringify({ trace: { reasoning: "all" }, injection: { genePlacement: "head" }, market: { enabled: false }, tools: { backgroundSeconds: 60 } }),
    );
    // POST /api/settings 只带自己那一域——这正是线上那条 P1 的调用形状。
    await store.save({ memory: { hot: 1200 } });
    expect(store.read()).toEqual({
      memory: { hot: 1200 },
      trace: { reasoning: "all" },
      injection: { genePlacement: "head" },
      market: { enabled: false },
      tools: { backgroundSeconds: 60 },
    });
    // 显式传 undefined = 删掉这一域（合并语义不能变成「永远删不掉」）。
    await store.save({ trace: undefined });
    expect(store.read().trace).toBeUndefined();
    expect(store.read().memory).toEqual({ hot: 1200 });
  });

  it("injection 只认 genePlacement（minRequests 已随基因第 1 条移除，2026-11-05）", async () => {
    const root = await tempRoot();
    const store = new GlobalSettingsStore(root);
    // 旧机器上残留的 minRequests 键：读的时候被忽略，不会当成未知设置报错。
    await writeFile(path.join(root, "settings.json"), JSON.stringify({ injection: { genePlacement: "head", minRequests: "off" } }));
    expect(store.read()).toEqual({ injection: { genePlacement: "head" } });
  });
});

describe("AgentSettingsService", () => {
  it("把磁盘上的三层拼成一份视图，并给出记忆用量", async () => {
    const agentRoot = await tempRoot("settings-agent-");
    const runtimeRoot = await tempRoot("settings-runtime-");
    await new AgentWorkspace(agentRoot).writeRuntimeConfig({ provider: "dsh", model: "x" });
    await mkdir(path.join(agentRoot, "memory"), { recursive: true });
    await writeFile(path.join(agentRoot, "memory", "MEMORY.md"), "- 一行记忆\n");
    await writeFile(path.join(agentRoot, "memory", "INDEX.md"), "- 索引 — entries/a.md\n");
    const global = new GlobalSettingsStore(runtimeRoot);
    await global.save({ memory: { hot: 1200 } });

    const service = new AgentSettingsService({ global, globalRuntime: () => ({ provider: "pi-sdk", model: "g" }) });
    const view = await service.read(agentRoot);

    expect(view.runtime).toMatchObject({ value: { provider: "dsh", model: "x" }, source: "agent" });
    expect(view["memory.hot"]).toMatchObject({ value: 1200, source: "global" });
    expect(await service.memoryUsage(agentRoot)).toEqual({ hot: 6, index: 19 });
    expect(await service.memoryBudgets(agentRoot)).toEqual({ hot: 1200, index: DEFAULT_MEMORY_BUDGETS.index });
  });

  it("traceReasoning：改文件下一轮就生效（不重启），没写就是 undefined", async () => {
    const runtimeRoot = await tempRoot("settings-runtime-");
    const global = new GlobalSettingsStore(runtimeRoot);
    const service = new AgentSettingsService({ global, globalRuntime: () => ({ provider: "pi-sdk" }) });
    expect(service.traceReasoning()).toBeUndefined();

    await writeFile(path.join(runtimeRoot, "settings.json"), JSON.stringify({ trace: { reasoning: "all" } }));
    expect(service.traceReasoning()).toBe("all");

    await writeFile(path.join(runtimeRoot, "settings.json"), JSON.stringify({}));
    expect(service.traceReasoning()).toBeUndefined();
  });
});

describe("设置接口", () => {
  const makeDeps = async (agentRoot: string, runtimeRoot: string) => {
    const agent = { name: "demo", description: "Demo", root: agentRoot, revision: "rev-1", manifest: { name: "demo", description: "Demo" } };
    const setRuntime = vi.fn(async (_name: string, config?: { provider: string; model?: string }) => {
      await new AgentWorkspace(agentRoot).writeRuntimeConfig(config ?? { provider: "" }).catch(() => undefined);
      return agent;
    });
    const agents = { list: vi.fn().mockResolvedValue([agent]), load: vi.fn().mockResolvedValue(agent), currentRevision: vi.fn().mockResolvedValue("rev-1"), create: vi.fn(), fork: vi.fn(), remove: vi.fn(), setRuntime } as unknown as AgentRepository;
    const globalSettings = new GlobalSettingsStore(runtimeRoot);
    const settings = new AgentSettingsService({ global: globalSettings, globalRuntime: () => ({ provider: "pi-sdk", model: "g" }) });
    const server = createApiServer({
      agents, globalSettings, settings,
      runtimes: { names: () => ["pi-sdk"], has: () => true, get: () => ({ name: "pi-sdk", capabilities: () => ({}), healthCheck: async () => true }) },
      runtimeProfile: { provider: "pi-sdk", providers: ["pi-sdk"], capabilities: {}, timeout_seconds: 60 },
      sessions: {}, modelConnections: {}, scheduler: {}, scheduleStore: {}, scheduleState: {},
    } as unknown as Parameters<typeof createApiServer>[0]);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    return { base: `http://127.0.0.1:${address.port}`, setRuntime };
  };
  const call = async (url: string, init?: RequestInit) => {
    const response = await fetch(url, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });
    return { status: response.status, body: (await response.json()).data };
  };

  it("读：来源与用量都在一个响应里；写：记忆上限落 .agent/local.json", async () => {
    const agentRoot = await tempRoot("settings-api-agent-");
    const runtimeRoot = await tempRoot("settings-api-runtime-");
    const { base } = await makeDeps(agentRoot, runtimeRoot);

    const read = await call(`${base}/api/agents/demo/settings`);
    expect(read.status).toBe(200);
    expect(read.body.settings.runtime).toMatchObject({ value: { provider: "pi-sdk", model: "g" }, source: "global" });
    expect(read.body.usage).toEqual({ hot: 0, index: 0 });

    const wrote = await call(`${base}/api/agents/demo/settings`, { method: "PATCH", body: JSON.stringify({ "memory.hot": 2400 }) });
    expect(wrote.status).toBe(200);
    expect(wrote.body.settings["memory.hot"]).toMatchObject({ value: 2400, source: "agent" });

    // `null` = 回到全平台/内置，而不是写 0。
    const cleared = await call(`${base}/api/agents/demo/settings`, { method: "PATCH", body: JSON.stringify({ "memory.hot": null }) });
    expect(cleared.body.settings["memory.hot"].source).toBe("builtin");
  });

  it("写：非法值 400 且带人话；不认识的键也 400（不静默忽略）", async () => {
    const { base } = await makeDeps(await tempRoot("settings-api2-agent-"), await tempRoot("settings-api2-runtime-"));

    const bad = await call(`${base}/api/agents/demo/settings`, { method: "PATCH", body: JSON.stringify({ "memory.hot": "abc" }) });
    expect(bad.status).toBe(400);

    const unknown = await call(`${base}/api/agents/demo/settings`, { method: "PATCH", body: JSON.stringify({ nope: 1 }) });
    expect(unknown.status).toBe(400);
  });

  it("运行时走智能体自己的 runtime.yaml；`runtime: null` 就是回到跟随全平台", async () => {
    const agentRoot = await tempRoot("settings-api3-agent-");
    const { base, setRuntime } = await makeDeps(agentRoot, await tempRoot("settings-api3-runtime-"));

    const wrote = await call(`${base}/api/agents/demo/settings`, { method: "PATCH", body: JSON.stringify({ runtime: { provider: "dsh", model: "m" } }) });
    expect(wrote.status).toBe(200);
    expect(setRuntime).toHaveBeenCalledWith("demo", { provider: "dsh", model: "m" });

    await call(`${base}/api/agents/demo/settings`, { method: "PATCH", body: JSON.stringify({ runtime: null }) });
    expect(setRuntime).toHaveBeenLastCalledWith("demo", undefined);
  });

  it("一次提交里运行时合法、记忆越界 → 整条 400，运行时不得写进 runtime.yaml", async () => {
    // 智能体设置页把运行时与记忆上限合并成**一个**保存按钮（`views/agent-settings.tsx`），所以
    // “半套生效”是真路径：若服务端先写 runtime.yaml 再校验记忆，这一次 400 就会静默改掉运行时。
    // `parseMemory` 在写运行时之前就把越界值拒了，这条用例锁住那个顺序。
    const { base, setRuntime } = await makeDeps(await tempRoot("settings-api-order-agent-"), await tempRoot("settings-api-order-runtime-"));

    const rejected = await call(`${base}/api/agents/demo/settings`, {
      method: "PATCH",
      body: JSON.stringify({ runtime: { provider: "dsh", model: "m" }, "memory.hot": MEMORY_LIMIT_MIN - 1 }),
    });
    expect(rejected.status).toBe(400);
    expect(setRuntime).not.toHaveBeenCalled();
  });

  it("全平台层也拒绝不认识的键：静默忽略等于「改完什么都没发生」", async () => {
    const { base } = await makeDeps(await tempRoot("settings-api5-agent-"), await tempRoot("settings-api5-runtime-"));
    const unknown = await call(`${base}/api/settings`, { method: "POST", body: JSON.stringify({ proxy: "http://127.0.0.1:7890" }) });
    expect(unknown.status).toBe(400);
    // 代理不在这个接口里（它是进程级 dispatcher，见设计 §5.3）——所以这里报错而不是装作收下了。
    expect(String(unknown.body)).toBeTruthy();
  });

  it("全平台层：POST 之后智能体页看到的来源跟着从 builtin 变 global", async () => {
    const { base } = await makeDeps(await tempRoot("settings-api4-agent-"), await tempRoot("settings-api4-runtime-"));

    expect((await call(`${base}/api/settings`)).body.global["memory.hot"]).toMatchObject({ source: "builtin" });

    const saved = await call(`${base}/api/settings`, { method: "POST", body: JSON.stringify({ "memory.hot": 1200 }) });
    expect(saved.body.global["memory.hot"]).toMatchObject({ value: 1200, source: "global" });

    const agentView = await call(`${base}/api/agents/demo/settings`);
    expect(agentView.body.settings["memory.hot"]).toMatchObject({ value: 1200, source: "global" });
  });
});

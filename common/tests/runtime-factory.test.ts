import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRuntimeRegistry, phaseBudgetsFromProfile } from "../engine/runtime/factory.js";
import { createProvider, getInstallSpec, listProviders } from "../engine/runtime/provider-factory.js";
import type { RuntimeProfile } from "../engine/runtime/profile.js";

/** 只会 ACP 握手的假 dsh：`initialize` + `session/new`（带出 dsh 真实的三个模型），别的什么都不干。 */
const DSH_ACP_STUB = `#!/usr/bin/env node
// 「--dump-config」 是平台在挂连接路由前问「用户自己声明过 provider 吗」用的：
// 这里当一个「干净 profile」回空（读到了、没有 llm-pi-ai providers）。
if (process.argv.includes("--dump-config")) { process.stdout.write(""); process.exit(0); }
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const flash = JSON.stringify(["deepseek-official", "deepseek-v4-flash"]);
const pro = JSON.stringify(["deepseek-official", "deepseek-v4-pro"]);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (message.method === "session/new") return send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s1", configOptions: [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: flash, options: [
      { group: "deepseek-official", name: "DeepSeek", options: [ { value: flash, name: "deepseek-v4-flash" }, { value: pro, name: "DeepSeek-V4-Pro" } ] },
    ] },
  ] } });
});
`;

/** 只会 ACP 握手的假 claude-agent-acp：`initialize` + `session/new`（带出 claude 真实的模型选项）。 */
const CLAUDE_ACP_STUB = `#!/usr/bin/env node
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (message.method === "session/new") return send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s1", configOptions: [
    // claude-agent-acp 0.93.0 实测报的就是这一组：别名 5 个，default 是它自己的“推荐”。
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "sonnet", options: [
      { value: "default", name: "Default (recommended)" }, { value: "opus", name: "Opus" },
      { value: "fable", name: "Fable" }, { value: "sonnet", name: "Sonnet" }, { value: "haiku", name: "Haiku" },
    ] },
  ] } });
});
`;

const original = process.env;
afterEach(() => {
  process.env = { ...original };
});

const profile = (provider: string): RuntimeProfile => ({ provider, providers: [provider], capabilities: {}, timeout_seconds: 60 });

describe("createRuntimeRegistry", () => {
  it("creates a Pi registry from the profile", () => {
    process.env.RUNTIME_PI_COMMAND = "pi-test";
    const registry = createRuntimeRegistry(profile("pi"), "/tmp/runtime-tests");
    expect(registry.names()).toEqual(["pi"]);
    expect(registry.get("pi").capabilities()).toMatchObject({ sessionResume: true, streaming: true });
  });

  it("creates an in-process Pi SDK registry", () => {
    const registry = createRuntimeRegistry(profile("pi-sdk"), "/tmp/runtime-tests");
    expect(registry.names()).toEqual(["pi-sdk"]);
    expect(registry.get("pi-sdk").name).toBe("pi-sdk");
  });

  it("creates an OpenCode registry from the profile", () => {
    process.env.RUNTIME_OPENCODE_COMMAND = "opencode-test";
    const registry = createRuntimeRegistry(profile("opencode"), "/tmp/runtime-tests");
    expect(registry.names()).toEqual(["opencode"]);
    expect(registry.get("opencode").name).toBe("opencode");
  });

  it("creates a Codex registry from the profile", () => {
    const registry = createRuntimeRegistry(profile("codex"), "/tmp/runtime-tests");
    expect(registry.names()).toEqual(["codex"]);
    // The full Codex adapter, not the old generic process fallback.
    expect(registry.get("codex").capabilities()).toMatchObject({ streaming: true, sessionResume: true, pathSandbox: true, connectionProtocols: ["openai"] });
  });

  it("hosts every provider listed in the profile", () => {
    const registry = createRuntimeRegistry({ provider: "pi", providers: ["pi", "opencode", "dsh"], capabilities: {}, timeout_seconds: 60 }, "/tmp/runtime-tests");
    expect(registry.names()).toEqual(["dsh", "opencode", "pi"]);
  });

  it("skips a provider that is not in the runtime table instead of taking the whole boot down", () => {
    // 名字可能来自三处，都不可控：手写的 RUNTIME_PROVIDERS、旧版本存下的档案、自定义 provider 注册表。
    // 一份“多写了一个词”的配置不该让整个平台起不来。
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const registry = createRuntimeRegistry({ provider: "pi", providers: ["unknown", "pi"], capabilities: {}, timeout_seconds: 60 }, "/tmp/runtime-tests");
      expect(registry.names()).toEqual(["pi"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("unknown"));
    } finally { warn.mockRestore(); }
  });

  it("can be built entirely out of unknown names — an empty registry, not a crash", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try { expect(createRuntimeRegistry(profile("unknown"), "/tmp/runtime-tests").names()).toEqual([]); }
    finally { warn.mockRestore(); }
  });

  it("declares claude-acp as installable and sees its on-demand install without a restart", async () => {
    // 这是"点了接入才安装"的关键：适配器构造时包还不存在，装到 deps 之后同一条实例必须立刻变健康，
    // 否则用户装完还得重启平台——那就不叫"点了就用"了。
    expect(getInstallSpec("claude-acp")).toMatchObject({ package: "@agentclientprotocol/claude-agent-acp", bin: "claude-agent-acp" });
    expect(getInstallSpec("claude")).toBeUndefined();

    const sessionsRoot = mkdtempSync(path.join(tmpdir(), "claude-acp-"));
    try {
      process.env.PATH = ""; // 排除"这台机器恰好全局装过"的干扰
      delete process.env.RUNTIME_CLAUDE_ACP_COMMAND;
      // claude-acp 只是驱动层：背后必须有用户装的 claude。健康判定现在把这条前置也算进去
      // （见 acp.ts 的 prerequisite），所以这里给一个存在的假 CLI，只验证"驱动装没装"。
      const claude = path.join(sessionsRoot, "claude");
      writeFileSync(claude, "#!/bin/sh\n", { mode: 0o755 });
      process.env.RUNTIME_CLAUDE_COMMAND = claude;
      const adapter = await createProvider("claude-acp", { sessionsRoot });
      expect(await adapter.healthCheck?.()).toBe(false);

      const binary = path.join(sessionsRoot, "deps", "claude-agent-acp", "node_modules", ".bin", "claude-agent-acp");
      mkdirSync(path.dirname(binary), { recursive: true });
      writeFileSync(binary, "#!/bin/sh\n");
      expect(await adapter.healthCheck?.()).toBe(true);
    } finally {
      rmSync(sessionsRoot, { recursive: true, force: true });
    }
  });

  it("claude 在适配器创建之后才装好：下一次健康检查立刻跟上，不需要重启平台", async () => {
    // 0.1.45 在 Windows 上的实际场景：窗口 19:42 打开（适配器此时构造），Claude Code 19:57 才装好。
    // 前置条件与 CLAUDE_CODE_EXECUTABLE 都必须现查，不能冻在构造那一刻。
    const sessionsRoot = mkdtempSync(path.join(tmpdir(), "claude-acp-late-"));
    try {
      process.env.PATH = "";
      delete process.env.RUNTIME_CLAUDE_ACP_COMMAND;
      delete process.env.RUNTIME_CLAUDE_COMMAND;
      // 驱动先就位（相当于用户点过「接入」），但背后的 claude 还没装。
      const bin = path.join(sessionsRoot, "deps", "claude-agent-acp", "node_modules", ".bin", process.platform === "win32" ? "claude-agent-acp.cmd" : "claude-agent-acp");
      mkdirSync(path.dirname(bin), { recursive: true });
      writeFileSync(bin, "#!/bin/sh\n");
      const adapter = await createProvider("claude-acp", { sessionsRoot });
      expect(await adapter.healthCheck?.()).toBe(false);

      // 用户在这之后才装好 Claude Code。
      const claude = path.join(sessionsRoot, "claude");
      writeFileSync(claude, "#!/bin/sh\n", { mode: 0o755 });
      process.env.RUNTIME_CLAUDE_COMMAND = claude;
      expect(await adapter.healthCheck?.()).toBe(true);
    } finally {
      rmSync(sessionsRoot, { recursive: true, force: true });
    }
  });

  it("drives DSH's own ACP entry (`dsh --profile acp`) without any install or contract", async () => {
    // `dsh-acp` 与 `dsh` 是两条独立的通道：后者需要接入（契约决定参数），前者只需要本机有个 dsh。
    // 这里钉住两件事：(1) 平台不替它装任何东西；(2) 扫到 dsh 就是可用，扫不到就报不可用（不抛错）。
    expect(getInstallSpec("dsh-acp")).toBeUndefined();

    const sessionsRoot = mkdtempSync(path.join(tmpdir(), "dsh-acp-"));
    try {
      delete process.env.RUNTIME_DSH_COMMAND;
      // 用绝对路径钉住两种事实（不依赖这台机器是否恰好装了 dsh）：给一个存在的文件就是可用，
      // 给一个不存在的路径就是不可用。
      process.env.RUNTIME_DSH_ACP_COMMAND = path.join(sessionsRoot, "nope", "dsh");
      const missing = await createProvider("dsh-acp", { sessionsRoot });
      expect(await missing.healthCheck?.()).toBe(false);

      const binary = path.join(sessionsRoot, "dsh");
      writeFileSync(binary, DSH_ACP_STUB, { mode: 0o755 });
      process.env.RUNTIME_DSH_ACP_COMMAND = binary;
      const found = await createProvider("dsh-acp", { sessionsRoot });
      expect(await found.healthCheck?.()).toBe(true);
      // 模型是**问 agent 要的**：dsh 的 ACP 会在 `session/new` 里报出 model 选项，平台把那些值（
      // `["deepseek-official","deepseek-v4-flash"]` 这种结构化 id）读成 `provider/model` 列进下拉框。
      // 「运行时默认模型」永远排第一：选它 = 平台不指定，交给 dsh 自己的配置。
      expect(await found.listModels?.([])).toEqual([
        { id: "default", name: "运行时默认模型", detail: "dsh-acp" },
        { id: "deepseek-official/deepseek-v4-flash", detail: "dsh-acp" },
        { id: "deepseek-official/deepseek-v4-pro", detail: "dsh-acp" },
      ]);

      // agent 是个哑巴（/bin/sh 那种一问就退）：列表退回只有「运行时默认模型」，不抛错。
      // 另起一个 sessionsRoot：上一个的探测结果已经落盘（`<root>/dsh-acp/models.json`），
      // 这里要验的是「真的探不到」这条路径。
      const muteRoot = mkdtempSync(path.join(tmpdir(), "dsh-acp-mute-"));
      try {
        const mute = path.join(muteRoot, "dsh");
        writeFileSync(mute, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
        process.env.RUNTIME_DSH_ACP_COMMAND = mute;
        const silent = await createProvider("dsh-acp", { sessionsRoot: muteRoot });
        expect(await silent.listModels?.([])).toEqual([{ id: "default", name: "运行时默认模型", detail: "dsh-acp" }]);
      } finally {
        rmSync(muteRoot, { recursive: true, force: true });
      }
    } finally {
      delete process.env.RUNTIME_DSH_ACP_COMMAND;
      rmSync(sessionsRoot, { recursive: true, force: true });
    }
  });

  it("claude-acp 的模型是问 agent 要的：opus/fable/sonnet/haiku 都列进下拉框", async () => {
    // `claude-agent-acp` 0.93 在 `session/new` 的 configOptions 里报 model 这一项，并接受
    // `session/set_config_option` 现场改。不打开探测，用户在平台上只能看到「运行时默认模型」
    // ——明明能选模型，却只能去改 `~/.claude/settings.json`。
    const sessionsRoot = mkdtempSync(path.join(tmpdir(), "claude-acp-models-"));
    try {
      // 留 node 自己那层 PATH：探测走的是一个 #!/usr/bin/env node 的脚本，PATH 全空连解释器都找不到。
      process.env.PATH = path.dirname(process.execPath);
      const claude = path.join(sessionsRoot, "claude");
      writeFileSync(claude, "#!/bin/sh\n", { mode: 0o755 });
      process.env.RUNTIME_CLAUDE_COMMAND = claude;
      const stub = path.join(sessionsRoot, "claude-agent-acp");
      writeFileSync(stub, CLAUDE_ACP_STUB, { mode: 0o755 });
      process.env.RUNTIME_CLAUDE_ACP_COMMAND = stub;

      const adapter = await createProvider("claude-acp", { sessionsRoot });
      expect(await adapter.listModels?.([])).toEqual([
        { id: "default", name: "运行时默认模型", detail: "claude-acp" },
        { id: "opus", detail: "claude-acp" },
        { id: "fable", detail: "claude-acp" },
        { id: "sonnet", detail: "claude-acp" },
        { id: "haiku", detail: "claude-acp" },
      ]);
    } finally {
      delete process.env.RUNTIME_CLAUDE_ACP_COMMAND;
      rmSync(sessionsRoot, { recursive: true, force: true });
    }
  });

  it("只在档案里真配了分档预算时才把 phaseBudgets 交给适配器", () => {
    // 没配 → 完全不传，让适配器用自己的默认（首字 300s / 出字后 60s）；配了一档 → 只传那一档，
    // 另一档也必须是 undefined 而不是被填成同一个值。填错了就等于把 300s 悄悄改回 60s。
    expect(phaseBudgetsFromProfile(profile("pi-sdk"))).toBeUndefined();
    expect(phaseBudgetsFromProfile({ ...profile("pi-sdk"), first_output_seconds: 600 })).toEqual({ firstOutputSeconds: 600 });
    expect(phaseBudgetsFromProfile({ ...profile("pi-sdk"), stream_silence_seconds: 45 })).toEqual({ streamSilenceSeconds: 45 });
    expect(phaseBudgetsFromProfile({ ...profile("pi-sdk"), first_output_seconds: 600, stream_silence_seconds: 45 })).toEqual({ firstOutputSeconds: 600, streamSilenceSeconds: 45 });
  });

  it("promises each Runtime's capabilities before it is constructed, and keeps that promise", async () => {
    // `LazyRuntimeAdapter` 在构造之前用工厂声明的 defaultCapabilities 回答；两者不一致，界面就会
    // “先看到一套能力、点了之后变成另一套”。这里把所有内置工厂真的构造一遍来对表。
    for (const name of listProviders()) {
      const factory = (await import("../engine/runtime/provider-factory.js")).getFactory(name)!;
      const adapter = await createProvider(name, { sessionsRoot: "/tmp/runtime-tests" });
      expect(factory.defaultCapabilities, `${name} 没有声明 defaultCapabilities`).toBeDefined();
      expect(adapter.capabilities(), `${name} 的 capabilities() 与表里声明的不一致`).toEqual(factory.defaultCapabilities);
    }
  });
});

describe("LazyRuntimeAdapter 的能力转发", () => {
  // 回归：外壳漏转发一个可选能力 = 生产上静默失效，而单测里的假适配器自带该能力，永远绿。
  // 现场是 `steer`：日志里 0 次成功，全是「这一轮没有可插话的运行时句柄」（2026-11-07）。
  const session = () => ({ id: "s1" }) as never;
  const silentAdapter = () => ({
    name: "fake" as never,
    capabilities: () => ({}),
    createSession: async () => session(),
    resumeSession: async () => session(),
    send: async () => undefined,
    subscribe: () => () => undefined,
    abort: async () => undefined,
  });

  it("把 steer 转给真正的适配器，而不是当成「没有这个能力」", async () => {
    const calls: string[] = [];
    const inner = { ...silentAdapter(), steer: async (_session: unknown, text: string) => { calls.push(text); return true; } } as never;
    const { LazyRuntimeAdapter } = await import("../engine/runtime/lazy-adapter.js");
    const lazy = new LazyRuntimeAdapter({ name: "fake", create: () => inner }, { sessionsRoot: "/tmp/runtime-tests" });
    expect(typeof lazy.steer).toBe("function");
    expect(await lazy.steer(session(), "后台任务结果")).toBe(true);
    expect(calls).toEqual(["后台任务结果"]);
  });

  it("内层适配器没有 steer 时回答 false（不是抛错）", async () => {
    const { LazyRuntimeAdapter } = await import("../engine/runtime/lazy-adapter.js");
    const lazy = new LazyRuntimeAdapter({ name: "fake", create: () => silentAdapter() }, { sessionsRoot: "/tmp/runtime-tests" });
    expect(await lazy.steer(session(), "x")).toBe(false);
  });

  it("每一个真实运行时外壳都挂上了 steer（否则生产静默退化）", () => {
    for (const name of listProviders()) {
      expect(typeof createRuntimeRegistry({ provider: name, providers: [name], capabilities: {}, timeout_seconds: 60 }, "/tmp/runtime-tests").get(name).steer, `${name} 的外壳没有 steer`).toBe("function");
    }
  });
});

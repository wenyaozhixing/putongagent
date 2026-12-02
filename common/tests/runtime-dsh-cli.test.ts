import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DshCliRuntimeAdapter, bundledDshBin, dshBinFromWindowsShim, resolveDshBin, runToResult } from "../engine/runtime/index.js";
import { contractPath } from "../engine/runtime/contract.js";
import { DSH_CONTRACT } from "./dsh-contract-fixture.js";
import type { AgentEvent, RuntimeSession } from "../engine/runtime/types.js";
import type { ModelConnection } from "../engine/model-connections/types.js";

const envRoots: string[] = [];
afterAll(async () => {
  await Promise.all(envRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface FakeEnv { script: string; agentPath: string; sessionsRoot: string; argvFile: string; stdinFile: string; envFile: string; }

async function fakeDshEnv(): Promise<FakeEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), "fake-dsh-cli-"));
  envRoots.push(root);
  const script = path.join(root, "fake-dsh");
  await writeFile(script, FAKE_DSH_SOURCE, "utf8");
  await chmod(script, 0o755);
  const agentPath = path.join(root, "agent");
  await mkdir(agentPath, { recursive: true });
  await writeFile(path.join(agentPath, "agent.md"), "# fake agent\n", "utf8");
  return { script, agentPath, sessionsRoot: path.join(root, "runtime"), argvFile: path.join(root, "argv.jsonl"), stdinFile: path.join(root, "stdin.txt"), envFile: path.join(root, "env.json") };
}

/**
 * 把契约写到平台会在的地方（`runtime/dsh/contract.json`）。
 *
 * `version` 是**契约里记的那个版本**（冻结时探到的），与下面 `makeAdapter` 的 `version`（这台机器上
 * 现装的）是两件事：两者不同 = 用户后来升过级/降过级，契约该重做。
 */
async function writeContract(env: FakeEnv, version = DSH_CONTRACT.cliVersion): Promise<void> {
  const file = contractPath(env.sessionsRoot, "dsh");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ ...DSH_CONTRACT, cliVersion: version })}\n`, "utf8");
}

async function makeAdapter(env: FakeEnv, mode: string, options: { version?: string; timeoutSeconds?: number } = {}): Promise<DshCliRuntimeAdapter> {
  return new DshCliRuntimeAdapter({
    command: env.script,
    sessionsRoot: env.sessionsRoot,
    environment: { FAKE_DSH_MODE: mode, FAKE_DSH_ARGV_FILE: env.argvFile, FAKE_DSH_STDIN_FILE: env.stdinFile, FAKE_DSH_ENV_FILE: env.envFile, ...(options.version ? { FAKE_DSH_VERSION: options.version } : {}) },
    model: "deepseek-official/deepseek-v4-flash",
    timeoutSeconds: options.timeoutSeconds ?? 10,
  });
}

async function adapterSession(env: FakeEnv, mode: string, options: { model?: string; connections?: ModelConnection[]; effort?: "low" | "medium" | "high" | "max"; preset?: "read-only" | "workspace-write" | "danger-full-access"; timeoutSeconds?: number; /** 契约里记的版本；`false` = 干脆不写契约（模拟"还没接入"）。 */ contract?: false | string; /** 这台机器上现装的版本。 */ liveVersion?: string } = {}) {
  if (options.contract !== false) await writeContract(env, typeof options.contract === "string" ? options.contract : DSH_CONTRACT.cliVersion);
  const adapter = await makeAdapter(env, mode, { ...(options.liveVersion ? { version: options.liveVersion } : {}), ...(options.timeoutSeconds ? { timeoutSeconds: options.timeoutSeconds } : {}) });
  const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", model: options.model, connections: options.connections ?? [], thinkingEffort: options.effort, permissions: options.preset ? { preset: options.preset } : undefined });
  return { adapter, session };
}

const launches = async (env: FakeEnv): Promise<string[][]> =>
  (await readFile(env.argvFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
/** 这一轮的配置文档：路径与名字都来自契约（`config.file` + `config.format`），不是适配器定的。 */
const configOf = (env: FakeEnv, session: RuntimeSession): Promise<string> => readFile(path.join(env.sessionsRoot, "dsh", "sessions", session.id, "session.patch.yml"), "utf8");

describe("DshCliRuntimeAdapter（spawn 用户自己装的 dsh，参数按契约拼）", () => {
  it("把 --json 事件流映射成统一事件，答案取 final（不取过程文本）", async () => {
    const env = await fakeDshEnv();
    const { adapter, session } = await adapterSession(env, "success");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("success");
    expect(result.content).toBe("HELLO-42");
    expect(events[0]).toEqual({ type: "agent_started" });
    expect(events.filter((event) => event.type === "message_delta").map((event) => event.text)).toEqual(["I'll run the command.", "HELLO-42"]);
    expect(events.filter((event) => event.type === "reasoning").map((event) => event.text)).toEqual(["let me think"]);
    expect(events.find((event) => event.type === "tool_started")).toMatchObject({ tool: "bash", callId: "c1", input: { command: "echo HELLO-42" } });
    expect(events.find((event) => event.type === "tool_completed")).toMatchObject({ tool: "bash", callId: "c1", output: "HELLO-42\n", isError: false });
    expect(events.at(-1)).toEqual({ type: "agent_completed", content: "HELLO-42" });
  });

  it("调用形状与参数顺序全部来自契约：--patch <配置文档> 在 --json 之前，任务走 stdin 不进 argv", async () => {
    const env = await fakeDshEnv();
    const { adapter, session } = await adapterSession(env, "success");
    await runToResult(adapter, session, { prompt: "把这句话发出去", cwd: env.agentPath, timeoutSeconds: 10 });

    const calls = await launches(env);
    expect(calls).toEqual([["--profile", "headless", "--patch", path.join(env.sessionsRoot, "dsh", "sessions", session.id, "session.patch.yml"), "--json", "-"]]);
    expect(await readFile(env.stdinFile, "utf8")).toBe("把这句话发出去");
  });

  it("跨轮续同一段 dsh Session：首轮拿到的 id 用 --session-id 续上，配置文档每轮一致", async () => {
    const env = await fakeDshEnv();
    const { adapter, session } = await adapterSession(env, "success");
    await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    const first = await configOf(env, session);
    await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });

    const calls = await launches(env);
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain("--session-id");
    expect(calls[1]).toContain("--session-id");
    expect(calls[1][calls[1].indexOf("--session-id") + 1]).toBe("session-fake-1");
    // 每轮重渲染（几十字节），同样的会话取值必须渲染出**同样**的文档。
    expect(await configOf(env, session)).toBe(first);
  });

  it("配置文档由契约的片段渲染：sandbox 档、agent.md 候选、模型路由与思考档位都在里面", async () => {
    const env = await fakeDshEnv();
    const connection: ModelConnection = { id: "cmd", name: "CommandCode", baseUrl: "https://api.commandcode.ai/provider/v1", apiKey: "sk-test", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const { adapter, session } = await adapterSession(env, "success", { model: "connection:cmd:deepseek/deepseek-v4-flash", connections: [connection], effort: "max", preset: "read-only" });
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    const document = await configOf(env, session);
    expect(document).toContain("defaultPreset: read-only");
    expect(document).toContain("agent.md");
    expect(document).toContain("dsh-connection-cmd");
    // 手工声明的模型不带元数据，思考档位必须显式声明，否则 dsh 直接拒绝请求。
    expect(document).toContain("reasoningEfforts");
    expect(document).toContain("reasoningEffort: max");
    // key 只在子进程环境里：文档里只有环境变量名。
    expect(document).toContain("apiKeyEnv: OPENAI_API_KEY");
    expect(document).not.toContain("sk-test");
  });

  it("密钥只进子进程环境：文档里没有明文，子进程环境里有", async () => {
    const env = await fakeDshEnv();
    const connection: ModelConnection = { id: "cmd", name: "CommandCode", baseUrl: "https://api.commandcode.ai/provider/v1", apiKey: "sk-test", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const { adapter, session } = await adapterSession(env, "success", { model: "connection:cmd:deepseek-v4-flash", connections: [connection] });
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    const document = await configOf(env, session);
    expect(document).toContain("baseURL: https://api.commandcode.ai/provider/v1");
    expect(document).not.toContain("sk-test");
    // 假 dsh 把它看到的密钥环境变量原样写出来：证明密钥真的进了**子进程环境**（且只在那里）。
    const seen = JSON.parse(await readFile(env.envFile, "utf8")) as Record<string, string | undefined>;
    expect(seen.OPENAI_API_KEY).toBe("sk-test");
  });

  it("选「运行时默认模型」时什么都不写：契约里那两组片段本来就不该命中", async () => {
    const env = await fakeDshEnv();
    const connection: ModelConnection = { id: "cmd", name: "CommandCode", baseUrl: "https://api.commandcode.ai/provider/v1", apiKey: "sk-test", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const { adapter, session } = await adapterSession(env, "success", { model: "default", connections: [connection], effort: "max" });
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    const document = await configOf(env, session);
    expect(document).not.toContain("agent-default-model");
    expect(document).not.toContain("dsh-connection");
    // 身份与权限还在：那是平台自己的诉求，跟模型无关。
    expect(document).toContain("agent.md");
    expect(document).toContain("defaultPreset: workspace-write");
  });

  it("没接入就说清「去点接入」，并且指向平台要找的那份契约文件", async () => {
    const env = await fakeDshEnv();
    const { adapter, session } = await adapterSession(env, "success", { contract: false });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("failed");
    expect(result.content).toContain("还没有接入");
    expect(result.content).toContain(contractPath(env.sessionsRoot, "dsh"));
  });

  it("turn_end 的 reason 是失败信号：有 final 也算失败，且退出码 / stderr 尾巴带进错误里", async () => {
    const env = await fakeDshEnv();
    const { adapter, session } = await adapterSession(env, "failed-turn");
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("error: upstream boom");

    const crashed = await adapterSession(env, "crash");
    const crashedResult = await runToResult(crashed.adapter, crashed.session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(crashedResult.status).toBe("failed");
    expect(crashedResult.content).toContain("dsh 退出（code 1）");
    expect(crashedResult.content).toContain("dsh: llm-deepseek: MISSING_CREDENTIAL");
  });

  it("失败时附一句「契约是按哪一版冻的」——平台不猜报错文案，但说得出什么时候该重新接入", async () => {
    const env = await fakeDshEnv();
    // 契约按 0.2.0-rc.2 冻的，这台机器上现在装的是 0.3.0。
    const { adapter, session } = await adapterSession(env, "crash", { contract: "0.2.0-rc.2", liveVersion: "0.3.0" });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("failed");
    expect(result.content).toContain("0.2.0-rc.2");
    expect(result.content).toContain("重新接入");
  });

  it("每轮一个进程：abort 杀掉进程树并按取消结算", async () => {
    const env = await fakeDshEnv();
    const { adapter, session } = await adapterSession(env, "hang");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));
    const done = runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    await waitFor(() => events.some((event) => event.type === "agent_started"));
    await adapter.abort(session);
    const result = await done;
    expect(result.status).toBe("cancelled");
    expect(events.at(-1)).toEqual({ type: "run_cancelled" });
  });

  it("一轮超时按失败结算并说清超时（取消走 run_cancelled，两者不能混）", async () => {
    const env = await fakeDshEnv();
    const { adapter, session } = await adapterSession(env, "hang", { timeoutSeconds: 1 });
    // 外层给的时间更长：这里要测的是**适配器自己的看门狗**（agent 那条路上真正起作用的那道）。
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 30 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("timed out");
  });

  it("能力如实：sandbox/取消/续轮声明为真，模型列表只有「运行时默认模型」", async () => {
    const env = await fakeDshEnv();
    const { adapter } = await adapterSession(env, "success");
    expect(adapter.capabilities()).toMatchObject({ sessionResume: true, cancel: true, permissions: true, pathSandbox: true });
    // 没有平台连接、也没有 dsh 自带的 modelList 时，列表里仍有且仅有「运行时默认模型」：选它 = 两组
    // 模型片段都不写进配置文档，让 dsh 用它自己配置里的路由。
    expect(await adapter.listModels([])).toEqual([{ id: "default", name: "运行时默认模型", detail: "DSH" }]);
  });
});

/**
 * 「用户那边装了什么」这件事的四种样子——扫描（`healthCheck`）与接入状态（`contractStatus`）分开回答：
 *
 * - 没安装：`healthCheck` false，目录里连这个运行时都不列（只能靠"默认运行时"那条例外看见）；
 * - 装了没接入：可用但平台还不知道怎么调它 → 界面摆「接入」；
 * - 装了，契约对着**别的**版本：`stale`，不因此拒绝运行，只是提示该重新接入；
 * - 装了又卸了：`healthCheck` 立刻变 false（不许缓存），契约那侧照旧说"契约本身是好的"。
 */
describe("DshCliRuntimeAdapter 的安装与版本状态", () => {
  it("跑得了 --version 才算装好；版本换了、或按别的版本冻的契约，立即反映在状态里", async () => {
    const env = await fakeDshEnv();
    await writeContract(env, "0.2.0-rc.2");

    const same = await makeAdapter(env, "success", { version: "0.2.0-rc.2" });
    expect(await same.healthCheck()).toBe(true);
    expect(await same.contractStatus()).toMatchObject({ state: "ready", cliVersion: "0.2.0-rc.2", liveVersion: "0.2.0-rc.2" });

    // 用户升级到更高的一版：契约可能已经过时（`--json` 的字段换过这种事，平台看不出来）。
    const higher = await makeAdapter(env, "success", { version: "0.3.0" });
    expect(await higher.contractStatus()).toMatchObject({ state: "stale", cliVersion: "0.2.0-rc.2", liveVersion: "0.3.0" });

    // 换回更低的一版（0.1.x 连 `--json` 都没有）同样是"参数可能变了"。
    const lower = await makeAdapter(env, "success", { version: "0.1.5-rc.1" });
    expect(await lower.contractStatus()).toMatchObject({ state: "stale", liveVersion: "0.1.5-rc.1" });
  });

  it("没装：不可用，且没有契约时状态是 `missing`（不是「坏了」）", async () => {
    const env = await fakeDshEnv();
    const absent = new DshCliRuntimeAdapter({ command: path.join(env.agentPath, "no-such-dsh"), sessionsRoot: env.sessionsRoot });
    expect(await absent.healthCheck()).toBe(false);
    // 连版本都探不到时，契约状态照实回答：没接入就是 missing，接入过就是 ready（二进制在不在是另一个问题）。
    expect(await absent.contractStatus()).toMatchObject({ state: "missing" });
    expect((await absent.contractStatus()).liveVersion).toBeUndefined();
  });

  it("外接那份跑不起来时，改用随包那份（不许整条通道陪葬）", async () => {
    // 真机形状：PATH 上还留着 `dsh.cmd`，但它指向的包已经被卸了；或用户那份装坏了。
    // 这时平台其实还有随包的一份（vendor/dsh），healthCheck 必须换过去再用一次。
    const env = await fakeDshEnv();
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-fallback-"));
    envRoots.push(root);
    const external = path.join(root, "bin", "dsh");
    await mkdir(path.dirname(external), { recursive: true });
    await writeFile(external, "process.exit(1);\n", "utf8");
    await chmod(external, 0o755);
    const bundled = path.join(root, "vendor", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    await mkdir(path.dirname(bundled), { recursive: true });
    await writeFile(bundled, "process.exit(0);\n", "utf8");

    // 自动扫到的那份（PATH）坏了 → 换随包那份
    const adapter = new DshCliRuntimeAdapter({ sessionsRoot: env.sessionsRoot, bundledFrom: root, env: { LOCALAPPDATA: root, PATH: path.dirname(external) } });
    expect(await adapter.healthCheck()).toBe(true);

    // 两边都跑不起来时才如实报不可用。
    await writeFile(bundled, "process.exit(2);\n", "utf8");
    const bothBroken = new DshCliRuntimeAdapter({ sessionsRoot: env.sessionsRoot, bundledFrom: root, env: { LOCALAPPDATA: root, PATH: path.dirname(external) } });
    expect(await bothBroken.healthCheck()).toBe(false);

    // 显式填的路径不享这个兜底：那是用户指定的，跑不起来就要让他看到（否则永远不知道自己填错了）。
    await writeFile(bundled, "process.exit(0);\n", "utf8");
    const explicit = new DshCliRuntimeAdapter({ command: external, sessionsRoot: env.sessionsRoot, bundledFrom: root, env: { LOCALAPPDATA: root, PATH: path.dirname(external) } });
    expect(await explicit.healthCheck()).toBe(false);
  });

  it("装了但没接入：可用、状态是 `missing`，会话发出去会说「去点接入」而不是报一堆参数错", async () => {
    const env = await fakeDshEnv();
    const adapter = await makeAdapter(env, "success");
    expect(await adapter.healthCheck()).toBe(true);
    expect(await adapter.contractStatus()).toEqual({ state: "missing", liveVersion: "0.2.0-rc.2" });
  });

  it("装了又卸了：同一个适配器实例上健康状态立刻变 false（不缓存可用性）", async () => {
    const env = await fakeDshEnv();
    await writeContract(env);
    const adapter = await makeAdapter(env, "success");
    expect(await adapter.healthCheck()).toBe(true);

    await rm(env.script, { force: true });

    // 卸载后必须马上如实不可用：缓存一次 `--version` 就会让用户一直看到"可用"，而这正是他刚改掉的事。
    expect(await adapter.healthCheck()).toBe(false);
    expect(await adapter.contractStatus()).toMatchObject({ state: "ready", cliVersion: "0.2.0-rc.2" });
    expect((await adapter.contractStatus()).liveVersion).toBeUndefined();
  });

  it("契约是按旧版本冻的、CLI 也没变过别的：只是标记该重新接入，会话照旧能跑", async () => {
    const env = await fakeDshEnv();
    // 契约记的是 0.2.0-rc.1，机器上装的是 0.2.0-rc.2：`stale` 是一次提示，不是拒绝运行。
    const { adapter, session } = await adapterSession(env, "success", { contract: "0.2.0-rc.1", liveVersion: "0.2.0-rc.2" });
    expect(await adapter.contractStatus()).toMatchObject({ state: "stale", cliVersion: "0.2.0-rc.1", liveVersion: "0.2.0-rc.2" });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("success");
    expect(result.content).toBe("HELLO-42");
  });
});

describe("dshBinFromWindowsShim（Windows 的 dsh.cmd → lib/bin.js）", () => {
  it("从 npm 垫片里读出它真正执行的 JS 入口", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-shim-"));
    envRoots.push(root);
    const bin = path.join(root, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(bin, "#!/usr/bin/env node\n", "utf8");
    const shim = path.join(root, "dsh.cmd");
    await writeFile(shim, `@echo off\r\nnode "%~dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n`, "utf8");
    expect(dshBinFromWindowsShim(shim)).toBe(bin);
  });

  it("垫片内容读不出来时退回约定落点，两者都没有就是 undefined", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-shim-"));
    envRoots.push(root);
    const shim = path.join(root, "dsh.cmd");
    await writeFile(shim, "@echo off\r\n", "utf8");
    expect(dshBinFromWindowsShim(shim)).toBeUndefined();
  });
});

describe("resolveDshBin（扫到 dsh：PATH → 桌面版落点 → 随包 dsh → 本仓依赖）", () => {
  it("PATH 上没有、但装了 DSH 桌面版时，用它自带的资源目录里的 dsh.cmd", async () => {
    // 真机实测：那个安装器只装 Electron 壳，CLI 藏在 resources\\runtime\\cli\\bin\\dsh.cmd，
    // 不进 PATH。以前只扫 PATH，用户“明明装了 DSH、平台一行都没有”就是这么来的。
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-desktop-"));
    envRoots.push(root);
    const shim = path.join(root, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd");
    await mkdir(path.dirname(shim), { recursive: true });
    await writeFile(shim, "@echo off\r\n", "utf8");
    expect(resolveDshBin(undefined, { LOCALAPPDATA: root, PATH: path.join(root, "empty") }, { bundledFrom: root })).toBe(shim);
  });

  it("全都找不到时是 undefined（不猜第二个名字）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-desktop-"));
    envRoots.push(root);
    expect(resolveDshBin(undefined, { LOCALAPPDATA: root, PATH: path.join(root, "empty") }, { bundledFrom: root })).toBeUndefined();
  });

  it("没有用户自己的 dsh 时，落到随包那份（vendor/dsh）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-bundled-"));
    envRoots.push(root);
    const bin = path.join(root, "vendor", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(bin, "", "utf8");
    // 从嵌套目录往上找（发行包的 dist 比源码多一层，所以不能写死相对路径）。
    const nested = path.join(root, "dist", "common", "engine", "runtime", "adapters");
    await mkdir(nested, { recursive: true });
    expect(bundledDshBin(nested)).toBe(bin);
    expect(resolveDshBin(undefined, { LOCALAPPDATA: root, PATH: path.join(root, "empty") }, { bundledFrom: nested })).toBe(bin);
  });

  it("用户 PATH 上有 dsh 时，随包那份不抢（用户的选择优先）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-bundled-"));
    envRoots.push(root);
    const bin = path.join(root, "vendor", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(bin, "", "utf8");
    const userBin = path.join(root, "bin", "dsh");
    await mkdir(path.dirname(userBin), { recursive: true });
    await writeFile(userBin, "#!/usr/bin/env node\n", "utf8");
    await chmod(userBin, 0o755);
    expect(resolveDshBin(undefined, { LOCALAPPDATA: root, PATH: path.dirname(userBin) }, { bundledFrom: root })).toBe(userBin);
  });

  it("设置里填的是 `.cmd` 垫片时，解成它真正执行的 JS 入口，而不是原样交出去", async () => {
    // 用户从 npm 全局目录里拄的就是这个垫片。原样返回也“能跑”（`cliInvocation` 会经 cmd /c 起它），
    // 但 argv 要多过一遍 cmd 的引号规则；能解出 JS 入口就用它，与 PATH 命中那条同一个解码器。
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-configured-"));
    envRoots.push(root);
    const shim = path.join(root, "npm", "dsh.cmd");
    await mkdir(path.dirname(shim), { recursive: true });
    await writeFile(shim, '@ECHO off\r\n"%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n', "utf8");
    const entry = path.join(root, "npm", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, "", "utf8");
    expect(resolveDshBin(shim, { LOCALAPPDATA: root }, { bundledFrom: root })).toBe(entry);
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met in time");
}

/** 一个假 dsh：只实现 `--profile headless --json` 那条事件流（字段照真实输出写）。 */
const FAKE_DSH_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log(process.env.FAKE_DSH_VERSION || "0.2.0-rc.2"); process.exit(0); }
if (process.env.FAKE_DSH_ARGV_FILE) fs.appendFileSync(process.env.FAKE_DSH_ARGV_FILE, JSON.stringify(argv) + "\\n");
if (process.env.FAKE_DSH_ENV_FILE) fs.writeFileSync(process.env.FAKE_DSH_ENV_FILE, JSON.stringify({ OPENAI_API_KEY: process.env.OPENAI_API_KEY }));
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (process.env.FAKE_DSH_STDIN_FILE) fs.writeFileSync(process.env.FAKE_DSH_STDIN_FILE, input);
  const mode = process.env.FAKE_DSH_MODE || "success";
  const sessionId = argv.includes("--session-id") ? argv[argv.indexOf("--session-id") + 1] : "session-fake-1";
  const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
  emit({ type: "session", sessionId, cwd: process.cwd() });
  if (mode === "hang") { setInterval(() => {}, 1000); return; }
  if (mode === "crash") { process.stderr.write("dsh: llm-deepseek: MISSING_CREDENTIAL\\n"); process.exit(1); }
  emit({ type: "status", phase: "turn_start", turn: 1 });
  if (mode === "success") {
    emit({ type: "thinking", text: "let me think" });
    emit({ type: "text", text: "I'll run the command." });
    emit({ type: "tool_call", callId: "c1", tool: "bash", input: { command: "echo HELLO-42" } });
    emit({ type: "tool_result", callId: "c1", status: "completed", result: "HELLO-42\\n" });
    emit({ type: "text", text: "HELLO-42" });
  }
  if (mode === "failed-turn") {
    emit({ type: "text", text: "partial" });
    emit({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "error", message: "upstream boom" } });
    emit({ type: "final", text: "" });
    process.exit(1);
  }
  emit({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } });
  emit({ type: "final", text: "HELLO-42" });
});
`;

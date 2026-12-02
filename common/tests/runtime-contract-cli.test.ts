import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ContractCliRuntimeAdapter, contractPath, runToResult } from "../engine/runtime/index.js";
import type { AgentEvent, RuntimeSession } from "../engine/runtime/types.js";

const envRoots: string[] = [];
afterAll(async () => {
  await Promise.all(envRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface FakeEnv { script: string; agentPath: string; sessionsRoot: string; argvFile: string; stdinFile: string; }

async function fakeEnv(): Promise<FakeEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), "fake-contract-"));
  envRoots.push(root);
  const script = path.join(root, "mycli");
  await writeFile(script, FAKE_CLI_SOURCE, "utf8");
  await chmod(script, 0o755);
  const agentPath = path.join(root, "agent");
  await mkdir(agentPath, { recursive: true });
  await writeFile(path.join(agentPath, "agent.md"), "# 我的身份\n", "utf8");
  const sessionsRoot = path.join(root, "runtime");
  return { script, agentPath, sessionsRoot, argvFile: path.join(root, "argv.jsonl"), stdinFile: path.join(root, "stdin.txt") };
}

/** 把一份契约写进 `runtimeRoot/<name>/contract.json`——正是接入时元智能体要写的位置。 */
async function writeContract(env: FakeEnv, name: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const contract = {
    runtime: name,
    cliVersion: "1.0.0",
    helpFingerprint: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    derivedBy: "meta-agent",
    derivedAt: "2026-01-01T00:00:00.000Z",
    invoke: { args: ["--json"], task: "stdin" },
    session: { flag: "--session-id" },
    stream: {
      framing: "jsonl",
      rules: [
        { event: "session", when: [{ path: "type", equals: "session" }], from: { sessionId: "sessionId" } },
        { event: "reasoning", when: [{ path: "type", equals: "thinking" }], from: { text: "text" } },
        { event: "text", when: [{ path: "type", equals: "text" }], from: { text: "text" } },
        { event: "tool_started", when: [{ path: "type", equals: "tool_call" }], from: { tool: "tool", callId: "callId", input: "input" } },
        { event: "tool_completed", when: [{ path: "type", equals: "tool_result" }], from: { tool: "tool", callId: "callId", output: "result", status: "status" } },
        { event: "final", when: [{ path: "type", equals: "final" }], from: { text: "text" } },
        { event: "error", when: [{ path: "type", equals: "error" }], from: { message: "message" } },
      ],
    },
    systemPrompt: { flag: "--append-system-prompt" },
    model: { flag: "--model" },
    thinking: { flag: "--effort", levels: { low: "low", medium: "medium", high: "high", max: "max" } },
    permissions: { "read-only": { args: ["--deny-write"] }, "workspace-write": { args: ["--allow-write"] }, "danger-full-access": { args: ["--dangerously-skip-permissions"], escalates: true } },
    ...overrides,
  };
  await mkdir(path.dirname(contractPath(env.sessionsRoot, name)), { recursive: true });
  await writeFile(contractPath(env.sessionsRoot, name), `${JSON.stringify(contract, null, 2)}\n`, "utf8");
}

async function adapterSession(env: FakeEnv, name: string, mode: string, context: { preset?: "read-only" | "workspace-write" | "danger-full-access"; model?: string; effort?: "low" | "medium" | "high" | "max" } = {}): Promise<{ adapter: ContractCliRuntimeAdapter; session: RuntimeSession }> {
  const adapter = new ContractCliRuntimeAdapter({ name, command: env.script, sessionsRoot: env.sessionsRoot, environment: { FAKE_CLI_MODE: mode, FAKE_CLI_ARGV_FILE: env.argvFile, FAKE_CLI_STDIN_FILE: env.stdinFile }, timeoutSeconds: 10 });
  const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [], model: context.model, thinkingEffort: context.effort, permissions: context.preset ? { preset: context.preset } : undefined });
  return { adapter, session };
}

const launches = async (env: FakeEnv): Promise<string[][]> =>
  (await readFile(env.argvFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);

describe("ContractCliRuntimeAdapter（按契约驱动任意 CLI）", () => {
  it("按契约拼 argv（基础参数 + 身份 + 模型 + 思考档 + 权限档），任务走 stdin", async () => {
    const env = await fakeEnv();
    await writeContract(env, "mycli");
    const { adapter, session } = await adapterSession(env, "mycli", "success", { preset: "read-only", model: "some-model", effort: "max" });
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));

    const result = await runToResult(adapter, session, { prompt: "说 HELLO-42", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("success");
    expect(result.content).toBe("HELLO-42");
    expect(events[0]).toEqual({ type: "agent_started" });
    expect(events.filter((event) => event.type === "reasoning").map((event) => event.text)).toEqual(["let me think"]);
    expect(events.filter((event) => event.type === "message_delta").map((event) => event.text)).toEqual(["我在跑命令"]);
    expect(events.find((event) => event.type === "tool_started")).toMatchObject({ tool: "bash", callId: "c1", input: { command: "echo HELLO-42" } });
    expect(events.find((event) => event.type === "tool_completed")).toMatchObject({ tool: "bash", callId: "c1", output: "HELLO-42\n", isError: false });
    expect(events.at(-1)).toEqual({ type: "agent_completed", content: "HELLO-42" });

    const argv = (await launches(env))[0];
    expect(argv[0]).toBe("--json");
    expect(argv).toContain("--append-system-prompt");
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe("# 我的身份\n");
    expect(argv[argv.indexOf("--model") + 1]).toBe("some-model");
    expect(argv[argv.indexOf("--effort") + 1]).toBe("max");
    expect(argv).toContain("--deny-write");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    // 首轮不带会话 id（CLI 自己会吐）。
    expect(argv).not.toContain("--session-id");
    expect(await readFile(env.stdinFile, "utf8")).toBe("说 HELLO-42");
  });

  it("第二轮把 CLI 自己吐的会话 id 带回去，跨轮记忆靠它", async () => {
    const env = await fakeEnv();
    await writeContract(env, "mycli");
    const { adapter, session } = await adapterSession(env, "mycli", "success");
    await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });

    const calls = await launches(env);
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain("--session-id");
    expect(calls[1][calls[1].indexOf("--session-id") + 1]).toBe("mycli-session-1");
  });

  it("契约里的 error 事件是失败信号（哪怕退出码是 0）", async () => {
    const env = await fakeEnv();
    await writeContract(env, "mycli");
    const { adapter, session } = await adapterSession(env, "mycli", "error");
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("upstream boom");
  });

  it("没有 final 事件、进程非零退出时按失败结算，并把 stderr 尾巴带上", async () => {
    const env = await fakeEnv();
    await writeContract(env, "mycli");
    const { adapter, session } = await adapterSession(env, "mycli", "crash");
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("退出（code 1）");
    expect(result.content).toContain("MISSING_CREDENTIAL");
  });

  it("framing:text 且没有规则时，每一行就是一段正文（最小可用的输出协议）", async () => {
    const env = await fakeEnv();
    await writeContract(env, "textcli", { session: undefined, systemPrompt: undefined, stream: { framing: "text" } });
    const { adapter, session } = await adapterSession(env, "textcli", "lines");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("success");
    expect(events.filter((event) => event.type === "message_delta").map((event) => event.text)).toEqual(["first", "second"]);
  });

  it("没接入（契约不在）时给一句能照着做的错，contractStatus 报 missing / invalid / ready / stale", async () => {
    const env = await fakeEnv();
    const adapter = new ContractCliRuntimeAdapter({ name: "mycli", command: env.script, sessionsRoot: env.sessionsRoot, environment: { FAKE_CLI_MODE: "success" }, timeoutSeconds: 10 });
    expect(await adapter.contractStatus()).toMatchObject({ state: "missing" });
    const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [] });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("还没有接入");

    await writeContract(env, "mycli");
    expect(await adapter.contractStatus()).toMatchObject({ state: "ready", cliVersion: "1.0.0" });

    await writeContract(env, "mycli", { cliVersion: "2.0.0" });
    expect(await adapter.contractStatus()).toMatchObject({ state: "stale", cliVersion: "2.0.0", liveVersion: "1.0.0" });

    await writeContract(env, "mycli", { stream: { framing: "makefile" } });
    const broken = await adapter.contractStatus();
    expect(broken.state).toBe("invalid");
    expect(broken.problems?.join("")).toContain("stream.framing");
  });

  it("有契约但没配命令时，错误指向「去哪配」，不是拿 undefined 去 spawn", async () => {
    const env = await fakeEnv();
    await writeContract(env, "mycli");
    const adapter = new ContractCliRuntimeAdapter({ name: "mycli", sessionsRoot: env.sessionsRoot });
    const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [] });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("RUNTIME_MYCLI_COMMAND");
    expect(await adapter.healthCheck()).toBe(false);
  });

  it("取消就是 kill 这一轮的进程，按 run_cancelled 结算", async () => {
    const env = await fakeEnv();
    await writeContract(env, "mycli");
    const { adapter, session } = await adapterSession(env, "mycli", "hang");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));
    const done = runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    for (let i = 0; i < 200 && !events.some((event) => event.type === "agent_started"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await adapter.abort(session);
    const result = await done;
    expect(result.status).toBe("cancelled");
    expect(events.at(-1)).toEqual({ type: "run_cancelled" });
  });

  it("healthCheck 走 --version：探不出契约里记的那一版就是不可用", async () => {
    const env = await fakeEnv();
    expect(await new ContractCliRuntimeAdapter({ name: "mycli", command: env.script, sessionsRoot: env.sessionsRoot, environment: { FAKE_CLI_MODE: "success" } }).healthCheck()).toBe(true);
    expect(await new ContractCliRuntimeAdapter({ name: "mycli", command: path.join(env.agentPath, "nope"), sessionsRoot: env.sessionsRoot }).healthCheck()).toBe(false);
  });
});

/** 一个假 CLI：按 FAKE_CLI_MODE 吐契约里描述的那种按行 JSON 事件流。 */
const FAKE_CLI_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }
if (process.env.FAKE_CLI_ARGV_FILE) fs.appendFileSync(process.env.FAKE_CLI_ARGV_FILE, JSON.stringify(argv) + "\\n");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const mode = process.env.FAKE_CLI_MODE || "success";
if (mode === "hang") { setInterval(() => {}, 1000); process.stdin.resume(); return; }
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (process.env.FAKE_CLI_STDIN_FILE) fs.writeFileSync(process.env.FAKE_CLI_STDIN_FILE, input);
  if (mode === "lines") { process.stdout.write("first\\nsecond\\n"); return; }
  if (mode === "crash") { process.stderr.write("mycli: MISSING_CREDENTIAL\\n"); process.exit(1); }
  emit({ type: "session", sessionId: "mycli-session-1" });
  if (mode === "error") { emit({ type: "error", message: "upstream boom" }); return; }
  emit({ type: "thinking", text: "let me think" });
  emit({ type: "text", text: "我在跑命令" });
  emit({ type: "tool_call", callId: "c1", tool: "bash", input: { command: "echo HELLO-42" } });
  emit({ type: "tool_result", callId: "c1", tool: "bash", status: "completed", result: "HELLO-42\\n" });
  emit({ type: "final", text: "HELLO-42" });
});
`;

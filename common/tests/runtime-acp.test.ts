import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AcpRuntimeAdapter, desiredConfigOptions, runToResult } from "../engine/runtime/index.js";
import type { AcpModelRoutes } from "../engine/runtime/index.js";
import type { AgentEvent, PermissionPreset, RuntimeSession } from "../engine/runtime/types.js";

const envRoots: string[] = [];
afterAll(async () => {
  await Promise.all(envRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface FakeEnv { script: string; agentPath: string; sessionsRoot: string; argvFile: string; initFile: string; promptFile: string; permissionFile: string; cancelFile: string; loadFile: string; newFile: string; configFile: string; envFile: string; replayFile: string; }

async function fakeAcpEnv(): Promise<FakeEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), "fake-acp-"));
  envRoots.push(root);
  const script = path.join(root, "fake-acp");
  await writeFile(script, FAKE_ACP_SOURCE, "utf8");
  await chmod(script, 0o755);
  const agentPath = path.join(root, "agent");
  await mkdir(agentPath, { recursive: true });
  await writeFile(path.join(agentPath, "agent.md"), "# fake agent\n", "utf8");
  return {
    script, agentPath, sessionsRoot: path.join(root, "runtime"),
    argvFile: path.join(root, "argv.jsonl"), initFile: path.join(root, "init.json"), promptFile: path.join(root, "prompt.json"),
    permissionFile: path.join(root, "permission.json"), cancelFile: path.join(root, "cancel.json"), loadFile: path.join(root, "load.jsonl"), newFile: path.join(root, "new.json"), configFile: path.join(root, "config.jsonl"),
    envFile: path.join(root, "env.json"), replayFile: path.join(root, "replay.jsonl"),
  };
}

async function adapterSession(env: FakeEnv, mode: string, options: { preset?: "read-only" | "workspace-write" | "danger-full-access"; timeoutSeconds?: number; model?: string; effort?: "low" | "medium" | "high" | "max"; environmentMode?: "inherit" | "clean-anthropic"; connections?: Array<{ id: string; name: string; baseUrl: string; anthropicBaseUrl?: string; apiKey: string; createdAt: string; updatedAt: string }>; modelRoutes?: AcpModelRoutes; permissionEnv?: (preset: PermissionPreset) => Record<string, string>; fsPath?: string } = {}): Promise<{ adapter: AcpRuntimeAdapter; session: RuntimeSession }> {
  const adapter = new AcpRuntimeAdapter({
    command: env.script,
    sessionsRoot: env.sessionsRoot,
    environment: { FAKE_ACP_MODE: mode, FAKE_ACP_ENV_FILE: env.envFile, FAKE_ACP_ARGV_FILE: env.argvFile, FAKE_ACP_INIT_FILE: env.initFile, FAKE_ACP_PROMPT_FILE: env.promptFile, FAKE_ACP_PERMISSION_FILE: env.permissionFile, FAKE_ACP_CANCEL_FILE: env.cancelFile, FAKE_ACP_LOAD_FILE: env.loadFile, FAKE_ACP_NEW_FILE: env.newFile, FAKE_ACP_CONFIG_FILE: env.configFile, FAKE_ACP_REPLAY_FILE: env.replayFile, ...(options.fsPath ? { FAKE_ACP_FS_PATH: options.fsPath } : {}) },
    timeoutSeconds: options.timeoutSeconds ?? 10,
    environmentMode: options.environmentMode,
    modelRoutes: options.modelRoutes,
    permissionEnv: options.permissionEnv,
  });
  const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: options.connections ?? [], model: options.model, thinkingEffort: options.effort, permissions: options.preset ? { preset: options.preset } : undefined });
  return { adapter, session };
}

function readJson(file: string): Promise<unknown> {
  return readFile(file, "utf8").then((raw) => JSON.parse(raw) as unknown).catch(() => undefined);
}

describe("AcpRuntimeAdapter（任何讲 ACP 的外部 agent）", () => {
  it("把 ACP 通知流映射成平台事件，并按 agent 的选项自动答复权限询问", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "success", { preset: "workspace-write" });
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));

    const result = await runToResult(adapter, session, { prompt: "把 HELLO 说出来", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("success");
    expect(result.content).toBe("HELLO-42");
    expect(events[0]).toEqual({ type: "agent_started" });
    expect(events.filter((event) => event.type === "message_delta").map((event) => event.text)).toEqual(["HELLO-42"]);
    expect(events.filter((event) => event.type === "reasoning").map((event) => event.text)).toEqual(["let me think"]);
    expect(events.find((event) => event.type === "tool_started")).toMatchObject({ tool: "bash", callId: "c1" });
    expect(events.find((event) => event.type === "tool_completed")).toMatchObject({ tool: "bash", callId: "c1", isError: false });
    expect(events.at(-1)).toEqual({ type: "agent_completed", content: "HELLO-42" });

    // 权限档位真的传到了 agent 的选择上：workspace-write 偏好 allow_once。
    expect(await readJson(env.permissionFile)).toEqual({ outcome: "selected", optionId: "allow-once" });
    // initialize 声明的是平台的身份与协议版本。
    expect(await readJson(env.initFile)).toMatchObject({ protocolVersion: 1, clientInfo: { name: "proto-agent" } });
    // 会话建在 agent 工作区，会话 id 落到了 runtime-session.json。
    const sent = (await readJson(env.promptFile)) as { sessionId: string; prompt: Array<{ text: string }> };
    expect(sent.sessionId).toBe("acp-session-1");
    expect(sent.prompt[0].text.endsWith("把 HELLO 说出来")).toBe(true);
    // agent 没声明 systemPrompt 能力：身份搭在首轮提示前面发一次。
    expect(sent.prompt[0].text).toContain("# fake agent");
    const stored = JSON.parse(await readFile(path.join(env.sessionsRoot, "acp", "sessions", session.id, "runtime-session.json"), "utf8")) as { providerMetadata?: { acpSessionId?: string } };
    expect(stored.providerMetadata?.acpSessionId).toBe("acp-session-1");
  });

  it("把权限档位落成子进程的沙箱档位（dsh 的 DSH_PERMISSION_MODE）", async () => {
    // ACP 没有「改沙箱」的方法：只能在 spawn 时把 agent 自己的档位变量指过去。
    // 三个档位必须原值透传，否则界面写着「完全访问」、agent 仍在 workspace 沙箱里坐牢。
    for (const preset of ["read-only", "workspace-write", "danger-full-access"] as const) {
      const env = await fakeAcpEnv();
      const { adapter, session } = await adapterSession(env, "success", { preset, permissionEnv: (value) => ({ DSH_PERMISSION_MODE: value }) });
      await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
      expect(((await readJson(env.envFile)) as { permissionMode: string | null }).permissionMode).toBe(preset);
    }
    // 没接这个钩子的运行时（如 claude-acp）不凭空多出一个变量。
    const plain = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(plain, "success", { preset: "danger-full-access" });
    await runToResult(adapter, session, { prompt: "hi", cwd: plain.agentPath, timeoutSeconds: 10 });
    expect(((await readJson(plain.envFile)) as { permissionMode: string | null }).permissionMode).toBeNull();
  });

  it("中途改权限档会换掉子进程（沙箱档位只能在 spawn 时固定）", async () => {
    const env = await fakeAcpEnv();
    const permissionEnv = (value: PermissionPreset) => ({ DSH_PERMISSION_MODE: value });
    const { adapter, session } = await adapterSession(env, "success", { preset: "workspace-write", permissionEnv });
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(((await readJson(env.envFile)) as { permissionMode: string | null }).permissionMode).toBe("workspace-write");

    // 用户在聊天里把「工作区」切成「完全访问」：下一轮必须用新档位起新进程，不能沿用旧沙箱。
    const raised: RuntimeSession = { ...session, permissions: { preset: "danger-full-access" } };
    await runToResult(adapter, raised, { prompt: "again", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(((await readJson(env.envFile)) as { permissionMode: string | null }).permissionMode).toBe("danger-full-access");
  });

  it("read-only 档在 agent 的选项里挑拒绝，而不是替它挑一个最接近的", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "success", { preset: "read-only" });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("success");
    expect(await readJson(env.permissionFile)).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("clean-anthropic 的运行时只交会话选中的连接，不把宿主凭证与会话继承给 agent", async () => {
    const env = await fakeAcpEnv();
    const connection = { id: "conn-1", name: "Router", baseUrl: "", anthropicBaseUrl: "https://router.test/provider/v1/messages", apiKey: "conn-key", createdAt: "", updatedAt: "" };
    const saved = { base: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY, session: process.env.CLAUDE_CODE_SESSION_ID, claude: process.env.CLAUDECODE };
    process.env.ANTHROPIC_BASE_URL = "https://host.example/v1";
    process.env.ANTHROPIC_API_KEY = "host-key";
    process.env.CLAUDE_CODE_SESSION_ID = "host-session";
    process.env.CLAUDECODE = "1";
    try {
      const { adapter, session } = await adapterSession(env, "success", { environmentMode: "clean-anthropic", model: "connection:conn-1:claude-sonnet-4-6", connections: [connection] });
      await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
      // 地址按 Anthropic 端点规范化（去掉 `/v1/messages`）；密钥用连接自己的；宿主会话变量一个都不留。
      expect(await readJson(env.envFile)).toEqual({ baseUrl: "https://router.test/provider", apiKey: "conn-key", sessionId: null, claudeCode: null, dshKey: null, permissionMode: null });
    } finally {
      if (saved.base === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved.base;
      if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
      if (saved.session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = saved.session;
      if (saved.claude === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = saved.claude;
    }
  });

  it("inherit 模式保留宿主凭证，但宿主会话变量仍然剥掉（agent 不该以为自己属于那条会话）", async () => {
    const env = await fakeAcpEnv();
    const saved = { base: process.env.ANTHROPIC_BASE_URL, session: process.env.CLAUDE_CODE_SESSION_ID, claude: process.env.CLAUDECODE };
    process.env.ANTHROPIC_BASE_URL = "https://host.example/v1";
    process.env.CLAUDE_CODE_SESSION_ID = "host-session";
    process.env.CLAUDECODE = "1";
    try {
      const { adapter, session } = await adapterSession(env, "success", {});
      await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
      expect(await readJson(env.envFile)).toMatchObject({ baseUrl: "https://host.example/v1", sessionId: null, claudeCode: null });
    } finally {
      if (saved.base === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved.base;
      if (saved.session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = saved.session;
      if (saved.claude === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = saved.claude;
    }
  });

  it("多步回答在两步之间有分隔：出字 → 工具往返 → 再出字（裸拼会粘成一段）", async () => {
    // 2026-11-13 实盘：一条回复里经多次工具往返，各步正文之间一个换行都没有，存档 `text` 里粘成一整块。
    // ACP 没有显式的块开头事件，块边界只能从「中间插过工具调用」推出来（见 `AcpHandle.pendingBreak`）。
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "multi-step", { preset: "danger-full-access" });
    const deltas: string[] = [];
    adapter.subscribe(session, (event) => { if (event.type === "message_delta") deltas.push(event.text); });

    const result = await runToResult(adapter, session, { prompt: "两步", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("success");
    expect(deltas.join("")).toBe("第一段\n\n第二段");
    expect(result.content).toBe("第一段\n\n第二段");
  });

  it("开头的标题块不顶着分隔进来（这一轮还没出过字）", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "success", { preset: "danger-full-access" });
    const deltas: string[] = [];
    adapter.subscribe(session, (event) => { if (event.type === "message_delta") deltas.push(event.text); });
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    // 这轮里思考与工具调用都排在正文前面：它们不该在正文开头凭空加两个换行。
    expect(deltas.join("")).toBe("HELLO-42");
  });

  it("取消走 ACP 的 session/cancel，并按 run_cancelled 结算（不是错误）", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "hang");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));
    const done = runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    for (let i = 0; i < 200 && !events.some((event) => event.type === "agent_started"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await adapter.abort(session);

    const result = await done;
    expect(result.status).toBe("cancelled");
    expect(events.at(-1)).toEqual({ type: "run_cancelled" });
    // session/cancel 是 fire-and-forget：abort() 写进子进程 stdin 后立即结算，
    // 子进程落盘是异步的，结算早于落盘。所以这里等文件出现再断言——直接读会与写抢跑，
    // 全量并发跑时偶发拿到 undefined（本用例单独跑却总是过，就是这么来的）。
    let cancelled: unknown;
    for (let i = 0; i < 100 && cancelled === undefined; i += 1) {
      cancelled = await readJson(env.cancelFile);
      if (cancelled === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(cancelled).toEqual({ sessionId: "acp-session-1" });
  });

  it("一轮超时按失败结算并说清超时（取消走 run_cancelled，两者不能混）", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "hang", { timeoutSeconds: 1 });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 30 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("timed out");
  });

  it("身份只搭在第一轮：agent 不声明 systemPrompt 时，第二轮不再重发 agent.md（不抢上下文）", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "success", { preset: "danger-full-access" });
    await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(((await readJson(env.promptFile)) as { prompt: Array<{ text: string }> }).prompt[0].text).toContain("# fake agent");
    await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });
    const second = (await readJson(env.promptFile)) as { prompt: Array<{ text: string }> };
    expect(second.prompt[0].text).toBe("第二句");
  });

  it("agent 把模型 / 思考强度当会话配置选项给出来时，平台按用户选的去设；对不上的档位就不硬塞", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "config", { model: "deepseek-official/deepseek-v4-flash", effort: "max" });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("success");
    const calls = (await readFile(env.configFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { configId: string; value: string; sessionId: string });
    expect(calls).toEqual([
      { sessionId: "acp-session-1", configId: "model", value: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]) },
      { sessionId: "acp-session-1", configId: "reasoning_effort", value: "max" },
    ]);

    // 会话中途换模型：下一轮只重设**变了的那项**（已经是的就不重设）。
    session.providerMetadata = { ...session.providerMetadata, model: "deepseek-v4-pro" };
    const turn2 = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(turn2.status).toBe("success");
    const after = (await readFile(env.configFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { configId: string; value: string });
    expect(after.map((call) => [call.configId, call.value])).toEqual([
      ["model", JSON.stringify(["deepseek-official", "deepseek-v4-flash"])],
      ["reasoning_effort", "max"],
      ["model", "m2"],
    ]);

    // 平台有 `medium`，agent 只有 off/max：设不上就不设（保持它的默认），不是失败。
    const env2 = await fakeAcpEnv();
    const second = await adapterSession(env2, "config", { effort: "medium" });
    expect((await runToResult(second.adapter, second.session, { prompt: "hi", cwd: env2.agentPath, timeoutSeconds: 10 })).status).toBe("success");
    expect(await readFile(env2.configFile, "utf8").catch(() => "")).toBe("");
  });

  it("「运行时默认模型」= 平台不指定：不向 agent 下发模型", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "config", { model: "default" });
    expect((await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 })).status).toBe("success");
    // agent 自己有个叫 default 的值也不发：显式发过去只是多此一举，还可能撞上另一层含义。
    expect(await readFile(env.configFile, "utf8").catch(() => "")).toBe("");
  });

  it("agent 报 refusal 时是失败，不是「完成了但内容为空」", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "refusal");
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("refusal");
  });

  it("systemPrompt 只在 agent 声明 sessionCapabilities.systemPrompt 时才送，且送的是 agent.md", async () => {
    const env = await fakeAcpEnv();
    const silent = await adapterSession(env, "success");
    await runToResult(silent.adapter, silent.session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(await readFile(env.promptFile, "utf8")).not.toContain("systemPrompt");

    const env2 = await fakeAcpEnv();
    const eager = await adapterSession(env2, "systemPrompt");
    await runToResult(eager.adapter, eager.session, { prompt: "hi", cwd: env2.agentPath, timeoutSeconds: 10 });
    expect(JSON.parse(await readFile(env2.promptFile, "utf8"))).toMatchObject({ prompt: [{ text: "hi" }] });
    expect(JSON.parse(await readFile(env2.newFile, "utf8"))).toMatchObject({ systemPrompt: { mode: "append", content: [{ type: "text", text: "# fake agent\n" }] } });
  });

  it("agent 支持 loadSession 时，进程重建后第二轮走 session/load 续上同一段会话", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "loadable-exit");
    await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    // 第一轮结束时 agent 进程自己退了（跨进程续会话的唯一入口）；等它真的退出。
    await new Promise((resolve) => setTimeout(resolve, 300));
    await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });
    const calls = (await readFile(env.loadFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method: string; sessionId: string });
    expect(calls.filter((call) => call.method === "session/new")).toHaveLength(1);
    expect(calls.find((call) => call.method === "session/load")).toMatchObject({ sessionId: "acp-session-1" });
  });

  it("续会话时重放的历史不算这一轮的输出（claude-agent-acp 的 session/load 会重放）", async () => {
    // 真机证据（claude-agent-acp 0.93.0）：`session/load` 先把历史重放成 session/update
    // （user_message_chunk → agent_message_chunk），然后才回响应。当成增量收下的话，用户会看到
    // 上一轮的回答被当成本轮答案又吐一遍，而且它会拼进这一轮的 content（agent_completed）。
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "loadable-replay");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));
    const first = await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(first.content).toBe("HELLO-42");
    // 模拟空闲回收 / 崩溃：进程没了，下一句必须走 `session/load` 接回来。
    spawnSync("pkill", ["-KILL", "-P", String(process.pid), "-f", path.basename(env.script)]);
    events.length = 0;

    const second = await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });
    // 假 agent 确实重放了（否则下面两条断言是空对空）。
    expect((await readFile(env.replayFile, "utf8")).trim()).toContain("OLD-ANSWER");
    expect(second.status).toBe("success");
    expect(second.content).toBe("HELLO-42");
    expect(events.filter((event) => event.type === "message_delta").map((event) => (event as { text: string }).text)).toEqual(["HELLO-42"]);
  });

  it("healthCheck 就是「本机有没有这个可执行文件」：ACP 是长驻服务，不去探它的 --version", async () => {
    const env = await fakeAcpEnv();
    const healthy = new AcpRuntimeAdapter({ command: env.script, sessionsRoot: env.sessionsRoot });
    expect(await healthy.healthCheck()).toBe(true);
    expect(await new AcpRuntimeAdapter({ command: path.join(env.agentPath, "nope"), sessionsRoot: env.sessionsRoot }).healthCheck()).toBe(false);
    expect(await new AcpRuntimeAdapter({ sessionsRoot: env.sessionsRoot }).healthCheck()).toBe(false);
  });

  // `claude-acp` 的驱动包（claude-agent-acp）与 Claude Code 本体是两件事：预装包让驱动随包到达，
  // 但用户没装 `claude` 时不能说「可用」——否则一开聊就 spawn 失败。前置条件必须参与健康判定。
  it("前置条件不满足时 healthCheck 为 false（驱动在、背后的 CLI 不在）", async () => {
    const env = await fakeAcpEnv();
    let ready = true;
    const adapter = new AcpRuntimeAdapter({ command: env.script, sessionsRoot: env.sessionsRoot, prerequisite: () => ready });
    expect(await adapter.healthCheck()).toBe(true);
    ready = false;
    expect(await adapter.healthCheck()).toBe(false);
  });

  it("没配命令时给一句能照着做的错，不是「spawn 失败」", async () => {
    const env = await fakeAcpEnv();
    const adapter = new AcpRuntimeAdapter({ sessionsRoot: env.sessionsRoot });
    const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [] });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("RUNTIME_ACP_COMMAND");
  });

  it("能力如实：流式/取消/权限/续轮为真；`pathSandbox` 只在能真改 agent 沙箱档位时才声称（dsh 那条路）", async () => {
    const plain = await fakeAcpEnv();
    const { adapter } = await adapterSession(plain, "success");
    // 纯 ACP 的 agent 没有「改沙箱」的方法：档位只是 allow/reject 与 `mode`，不能声称工作区沙箱。
    expect(adapter.capabilities()).toMatchObject({ streaming: true, cancel: true, permissions: true, sessionResume: true, pathSandbox: false });
    expect(adapter.capabilities()).not.toHaveProperty("pathSandbox", true);
    // ACP 没有 client 侧选模型的标准方法，唯一诚实的选项就是「运行时默认模型」。
    expect(await adapter.listModels()).toEqual([{ id: "default", name: "运行时默认模型", detail: "acp" }]);

    const sandboxed = await fakeAcpEnv();
    const dshLike = await adapterSession(sandboxed, "success", { permissionEnv: (value) => ({ DSH_PERMISSION_MODE: value }) });
    expect(dshLike.adapter.capabilities().pathSandbox).toBe(true);
  });

  it("agent 只支持 `session/resume`（dsh 那条路）时，进程重建后第二轮走它续上同一段会话", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "resumable-exit");
    await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });
    const calls = (await readFile(env.loadFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method: string; sessionId: string });
    expect(calls.filter((call) => call.method === "session/new")).toHaveLength(1);
    expect(calls.find((call) => call.method === "session/resume")).toMatchObject({ sessionId: "acp-session-1" });
  });

  it("进程被杀掉、退出事件还没送达就发下一句：不复用死通道，换进程并续上会话", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "resumable");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));
    const first = await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(first.status).toBe("success");
    // 模拟空闲回收 / 崩溃：同步杀掉子进程。`spawnSync` 期间事件循环被占住，所以下面发起第二轮时
    // 退出事件**一定**还没送达——这正是真机上出现过「下一句直接报 ACP agent 退出」的那个窗口。
    spawnSync("pkill", ["-KILL", "-P", String(process.pid), "-f", path.basename(env.script)]);
    const second = await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(events.filter((event) => event.type === "agent_error")).toHaveLength(0);
    expect(second.status).toBe("success");
    const calls = (await readFile(env.loadFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method: string });
    expect(calls.filter((call) => call.method === "session/new")).toHaveLength(1);
    expect(calls.some((call) => call.method === "session/resume")).toBe(true);
  });

  it("续不上时开新会话，并把身份重新注入（新会话里没有既往对话，否则 agent 不认识自己）", async () => {
    const env = await fakeAcpEnv();
    // 这个 agent 不声明 loadSession / resume：进程自己退了之后只能 context 从零开始。
    const { adapter, session } = await adapterSession(env, "plain-exit");
    await runToResult(adapter, session, { prompt: "第一句", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(JSON.parse(await readFile(env.promptFile, "utf8")).prompt[0].text).toContain("# fake agent");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await runToResult(adapter, session, { prompt: "第二句", cwd: env.agentPath, timeoutSeconds: 10 });
    const sent = JSON.parse(await readFile(env.promptFile, "utf8")) as { prompt: Array<{ text: string }> };
    expect(sent.prompt[0].text).toContain("# fake agent");
    expect(sent.prompt[0].text).toContain("第二句");
  });

  it("取消后立刻再问：上一轮的迟到响应不会结算新一轮", async () => {
    const env = await fakeAcpEnv();
    const { adapter, session } = await adapterSession(env, "slow");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));
    const first = adapter.send(session, { type: "text", text: "第一句" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await adapter.abort(session);
    const second = adapter.send(session, { type: "text", text: "第二句" });
    await Promise.all([first, second]);
    // 等那一轮迟到的响应真的回来：它属于已取消的轮次，不能再结算一次。
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(events.some((event) => event.type === "run_cancelled")).toBe(true);
    const completed = events.filter((event) => event.type === "agent_completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ content: "HELLO-42" });
  });

  it("read-only 下 agent 让平台写文件 = 拒绝；workspace-write 只写工作区内（平台是文件代理，档位得在这儿生效）", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "acp-outside-"));
    envRoots.push(outside);
    const cases = [
      { preset: "read-only" as const, where: "inside" as const, expected: "denied" },
      { preset: "workspace-write" as const, where: "outside" as const, expected: "denied" },
      { preset: "workspace-write" as const, where: "inside" as const, expected: "written" },
      { preset: "danger-full-access" as const, where: "outside" as const, expected: "written" },
    ];
    for (const item of cases) {
      const env = await fakeAcpEnv();
      const target = item.where === "inside" ? path.join(env.agentPath, "notes.txt") : path.join(outside, `${item.preset}-${item.where}.txt`);
      const { adapter, session } = await adapterSession(env, "fs-write", { preset: item.preset, fsPath: target });
      const result = await runToResult(adapter, session, { prompt: "写一个文件", cwd: env.agentPath, timeoutSeconds: 10 });
      expect(`${item.preset}/${item.where}: ${result.content.startsWith(item.expected)}`).toBe(`${item.preset}/${item.where}: true`);
    }
  });

  it("discoverModels：把 agent 在 session/new 里报的模型列出来，选中后按 agent 给的原值下发", async () => {
    const env = await fakeAcpEnv();
    const adapter = new AcpRuntimeAdapter({
      command: env.script,
      sessionsRoot: env.sessionsRoot,
      environment: { FAKE_ACP_MODE: "config", FAKE_ACP_CONFIG_FILE: env.configFile },
      discoverModels: true,
    });
    // 结构化值（`["deepseek-official","deepseek-v4-flash"]`）读成 `provider/model`，裸值原样用。
    expect(await adapter.listModels()).toEqual([
      { id: "default", name: "运行时默认模型", detail: "acp" },
      { id: "deepseek-official/deepseek-v4-flash", detail: "acp" },
      { id: "m2", detail: "acp" },
    ]);

    // 选中那个 id：平台发的必须是 agent 自己的原始值，否则它不认（`session/set_config_option` 收不到）。
    const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [], model: "deepseek-official/deepseek-v4-flash" });
    expect((await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 })).status).toBe("success");
    const calls = (await readFile(env.configFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { configId: string; value: string });
    expect(calls).toEqual([{ sessionId: "acp-session-1", configId: "model", value: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]) }]);
  });

  it("discoverModels：agent 没报模型选项时只剩「运行时默认模型」，不报错", async () => {
    const env = await fakeAcpEnv();
    const adapter = new AcpRuntimeAdapter({ command: env.script, sessionsRoot: env.sessionsRoot, environment: { FAKE_ACP_MODE: "success" }, discoverModels: true });
    expect(await adapter.listModels()).toEqual([{ id: "default", name: "运行时默认模型", detail: "acp" }]);
  });

  it("连接路由：覆盖层走 `--patch`、密钥只进子进程环境、平台模型 id 翻成结构化值再下发", async () => {
    const env = await fakeAcpEnv();
    const patchFile = path.join(env.sessionsRoot, "dsh-acp", "connections.yml");
    await mkdir(path.dirname(patchFile), { recursive: true });
    await writeFile(patchFile, "- id: llm-pi-ai\n", "utf8");
    const routes = { prepare: async () => ({ patchFile, env: { PROTO_DSH_CONN_X_KEY: "sk-route" } }) };
    const adapter = new AcpRuntimeAdapter({
      command: env.script,
      sessionsRoot: env.sessionsRoot,
      environment: { FAKE_ACP_MODE: "config", FAKE_ACP_ENV_FILE: env.envFile, FAKE_ACP_ARGV_FILE: env.argvFile, FAKE_ACP_CONFIG_FILE: env.configFile, FAKE_ACP_EXTRA_MODELS: JSON.stringify([{ value: JSON.stringify(["connection-x", "m1"]), name: "m1" }]) },
      timeoutSeconds: 10,
      discoverModels: true,
      modelRoutes: routes,
      connectionModels: true,
    });
    const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [], model: "connection-x/m1" });
    expect((await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 })).status).toBe("success");

    // 覆盖层只以文件形式引用：进程表里看不到连接，更看不到密钥。
    const argv = JSON.parse((await readFile(env.argvFile, "utf8")).trim().split("\n").pop()!) as string[];
    expect(argv).toEqual(["--patch", patchFile]);
    const recorded = (await readJson(env.envFile)) as { dshKey: string | null };
    expect(recorded.dshKey).toBe("sk-route");
    // 模型 id 就是 dsh 自己的 `路由/模型`：按路径全等匹配到它那个结构化值再下发。
    const calls = (await readFile(env.configFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { configId: string; value: string });
    expect(calls).toEqual([{ sessionId: "acp-session-1", configId: "model", value: JSON.stringify(["connection-x", "m1"]) }]);
  });

  it("连接路由：覆盖层挂上后，路由模型直接来自 agent 自己的列表（默认模型排第一）", async () => {
    const env = await fakeAcpEnv();
    const routes = { prepare: async () => ({ env: {} }) };
    const adapter = new AcpRuntimeAdapter({
      command: env.script,
      sessionsRoot: env.sessionsRoot,
      environment: { FAKE_ACP_MODE: "config", FAKE_ACP_CONFIG_FILE: env.configFile, FAKE_ACP_EXTRA_MODELS: JSON.stringify([{ value: JSON.stringify(["connection-x", "m1"]), name: "m1" }]) },
      discoverModels: true,
      modelRoutes: routes,
    });
    // 只有一股来源：agent 自己报的（含覆盖层挂上去的路由模型），不额外再列一遍。
    expect(await adapter.listModels([])).toEqual([
      { id: "default", name: "运行时默认模型", detail: "acp" },
      { id: "deepseek-official/deepseek-v4-flash", detail: "acp" },
      { id: "m2", detail: "acp" },
      { id: "connection-x/m1", detail: "acp" },
    ]);
  });

  it("连接路由：覆盖层内容变了就重探模型（不等缓存过期），没变就继续用缓存", async () => {
    const env = await fakeAcpEnv();
    let signature = "a";
    const routes = { prepare: async () => ({ env: {}, signature }) };
    const adapter = new AcpRuntimeAdapter({
      command: env.script,
      sessionsRoot: env.sessionsRoot,
      environment: { FAKE_ACP_MODE: "config", FAKE_ACP_ARGV_FILE: env.argvFile, FAKE_ACP_CONFIG_FILE: env.configFile, FAKE_ACP_EXTRA_MODELS: JSON.stringify([{ value: JSON.stringify(["connection-x", "m1"]), name: "m1" }]) },
      discoverModels: true,
      modelRoutes: routes,
    });
    // 每次探测都会 spawn 一个子进程，并自己记一行 argv：行数就是探测次数。
    const probes = async () => (await readFile(env.argvFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length;
    await adapter.listModels([]);
    expect(await probes()).toBe(1);
    await adapter.listModels([]);
    expect(await probes()).toBe(1);
    signature = "b";
    await adapter.listModels([]);
    expect(await probes()).toBe(2);
  });

  it("连接路由：两条路由有同名模型时按路由路径全等匹配，不靠末段猜", () => {
    const options = [{ id: "model", category: "model", options: [{ group: "g", name: "G", options: [
      { value: JSON.stringify(["connection-x", "m1"]), name: "M1" },
      { value: JSON.stringify(["connection-y", "m1"]), name: "M1" },
    ] }] }];
    expect(desiredConfigOptions({ model: "connection-x/m1" }, options)).toEqual([{ configId: "model", value: JSON.stringify(["connection-x", "m1"]) }]);
    expect(desiredConfigOptions({ model: "connection-y/m1" }, options)).toEqual([{ configId: "model", value: JSON.stringify(["connection-y", "m1"]) }]);
    // 对不上的模型不猜：交给末段/显示名那两步，猜不着就不设。
    expect(desiredConfigOptions({ model: "connection:z:m1" }, options)).toEqual([]);
  });
});

/** 一个假 ACP agent：只实现平台真的用到的那几个方法（字段照 ACP v1 schema 写）。 */
const FAKE_ACP_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const argv = process.argv.slice(2);
if (process.env.FAKE_ACP_ARGV_FILE) fs.appendFileSync(process.env.FAKE_ACP_ARGV_FILE, JSON.stringify(argv) + "\\n");
// 平台给子进程的环境（只记这几个，够断言"宿主的凭证/会话有没有漏进来"，以及权限档有没有落成沙箱档位）。
if (process.env.FAKE_ACP_ENV_FILE) fs.writeFileSync(process.env.FAKE_ACP_ENV_FILE, JSON.stringify({
  baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  apiKey: process.env.ANTHROPIC_API_KEY ?? null,
  sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
  claudeCode: process.env.CLAUDECODE ?? null,
  dshKey: process.env.PROTO_DSH_CONN_X_KEY ?? null,
  permissionMode: process.env.DSH_PERMISSION_MODE ?? null,
}));
const mode = process.env.FAKE_ACP_MODE || "success";
// 真 agent（如 dsh 的 ACP 入口）会把「选哪个模型 / 多高的思考强度」当会话配置选项给出来。
const CONFIG_OPTIONS = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [
    { group: "deepseek-official", name: "DeepSeek", options: [ { value: JSON.stringify(["deepseek-official","deepseek-v4-flash"]), name: "deepseek-v4-flash" }, { value: "m2", name: "DeepSeek-V4-Pro" } ] },
    // 有的组合要模拟「agent 自己也有 connection- 开头的路由」（连接路由覆盖层）时才加。
    ...(process.env.FAKE_ACP_EXTRA_MODELS ? [{ group: "connection-x", name: "X", options: JSON.parse(process.env.FAKE_ACP_EXTRA_MODELS) }] : []),
  ] },
  { id: "reasoning_effort", name: "Reasoning", type: "select", currentValue: "off", options: [ { value: "off", name: "Off" }, { value: "max", name: "Max" } ] },
];
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
// agent 会**持有**自己的配置状态：设过一次之后就记住新值（真 agent 也这样，否则它会把上一次的选择忘掉）。
let configState = CONFIG_OPTIONS;
let sessionId = "";
let pendingPrompt = null;
let askedPermission = false;
let slowUsed = false;

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === 9001) { // 平台对权限询问的答复
    if (process.env.FAKE_ACP_PERMISSION_FILE) fs.writeFileSync(process.env.FAKE_ACP_PERMISSION_FILE, JSON.stringify(message.result));
    askedPermission = true;
    emitTurn(message.result && message.result.outcome);
    return;
  }
  if (message.id === 9002) { // 平台对 「fs/write_text_file」 请求的答复（决稿或错误）
    const text = message.error ? "denied:" + (message.error.message || "") : "written";
    if (process.env.FAKE_ACP_PROMPT_FILE) fs.writeFileSync(process.env.FAKE_ACP_PROMPT_FILE, JSON.stringify({ tool: "fs/write_text_file", text }));
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    if (pendingPrompt) { send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn" } }); pendingPrompt = null; }
    return;
  }
  if (message.method === "initialize") {
    if (process.env.FAKE_ACP_INIT_FILE) fs.writeFileSync(process.env.FAKE_ACP_INIT_FILE, JSON.stringify(message.params));
    send({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: mode === "loadable" || mode === "loadable-exit" || mode === "loadable-replay",
        // 「session/resume」 是 dsh 那条路（没有 「loadSession」，只有这个扩展方法）。
        ...(mode === "resumable-exit" || mode === "resumable" ? { sessionCapabilities: { resume: {} } } : {}),
        ...(mode === "systemPrompt" ? { sessionCapabilities: { systemPrompt: {} } } : {}),
      },
      agentInfo: { name: "fake-agent", version: "1.0.0" },
    } });
    return;
  }
  if (message.method === "session/new" || message.method === "session/load" || message.method === "session/resume") {
    sessionId = message.method === "session/new" ? "acp-session-1" : message.params.sessionId;
    if (process.env.FAKE_ACP_LOAD_FILE) fs.appendFileSync(process.env.FAKE_ACP_LOAD_FILE, JSON.stringify({ method: message.method, sessionId, ...(message.params.cwd ? { cwd: message.params.cwd } : {}) }) + "\\n");
    if (process.env.FAKE_ACP_NEW_FILE) fs.writeFileSync(process.env.FAKE_ACP_NEW_FILE, JSON.stringify(message.params));
    // 真 agent（claude-agent-acp）在 session/load 里会把**整段历史**重放成 session/update，
    // 然后才回响应。这里照此复现：重放一帧上一轮的回答。
    if (message.method === "session/load" && mode === "loadable-replay") {
      if (process.env.FAKE_ACP_REPLAY_FILE) fs.appendFileSync(process.env.FAKE_ACP_REPLAY_FILE, JSON.stringify({ sessionId, text: "OLD-ANSWER" }) + "\\n");
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD-ANSWER" } } } });
    }
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId, ...(mode === "config" ? { configOptions: CONFIG_OPTIONS } : {}) } });
    return;
  }
  if (message.method === "session/set_config_option") {
    if (process.env.FAKE_ACP_CONFIG_FILE) fs.appendFileSync(process.env.FAKE_ACP_CONFIG_FILE, JSON.stringify(message.params) + "\\n");
    configState = configState.map((option) => option.id === message.params.configId ? { ...option, currentValue: message.params.value } : option);
    send({ jsonrpc: "2.0", id: message.id, result: { configOptions: configState } });
    return;
  }
  if (message.method === "session/prompt") {
    pendingPrompt = message;
    if (process.env.FAKE_ACP_PROMPT_FILE) fs.writeFileSync(process.env.FAKE_ACP_PROMPT_FILE, JSON.stringify({ sessionId: message.params.sessionId, prompt: message.params.prompt, ...(message.params.systemPrompt ? { systemPrompt: message.params.systemPrompt } : {}) }));
    if (mode === "hang") return;
    if (mode === "refusal") { send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "refusal" } }); return; }
    // 两步回答：出字 → 一次工具往返 → 再出字。中间不补分隔就会在存档里粘成 "第一段第二段"。
    if (mode === "multi-step") {
      const notify = (update) => send({ method: "session/update", params: { sessionId, update } });
      notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一段" } });
      notify({ sessionUpdate: "tool_call", toolCallId: "c9", name: "bash", kind: "execute", status: "pending", rawInput: { command: "echo" } });
      notify({ sessionUpdate: "tool_call_update", toolCallId: "c9", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] });
      notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第二段" } });
      send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
      pendingPrompt = null;
      return;
    }
    // 让 agent 代办一次文件写入：平台在这条链路上是文件代理，权限档必须在这生效。
    if (mode === "fs-write") {
      send({ id: 9002, method: "fs/write_text_file", params: { sessionId, path: process.env.FAKE_ACP_FS_PATH, content: "written-by-agent" } });
      return;
    }
    // 慢回、且不理会 「session/cancel」：上一轮的响应会迟到到新一轮开始之后。
    // 第一轮回一个「空 turn」（一个字的正文都没有），这样「迟到的 end_turn 把新一轮提前结算」
    // 与「新一轮自己结算」在内容上分得开。
    if (mode === "slow") {
      const isFirst = !slowUsed;
      slowUsed = true;
      setTimeout(() => {
        if (!isFirst) send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HELLO-42" } } } });
        send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        pendingPrompt = null;
      }, 300);
      return;
    }
    send({ id: 9001, method: "session/request_permission", params: {
      sessionId,
      toolCall: { toolCallId: "c1" },
      options: [ { optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "reject-once", kind: "reject_once", name: "Reject" } ],
    } });
    return;
  }
  if (message.method === "session/cancel") {
    if (process.env.FAKE_ACP_CANCEL_FILE) fs.writeFileSync(process.env.FAKE_ACP_CANCEL_FILE, JSON.stringify(message.params));
    if (mode === "slow") return;
    if (pendingPrompt) { send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } }); pendingPrompt = null; }
    return;
  }
});

function emitTurn(outcome) {
  if (!pendingPrompt) return;
  const notify = (update) => send({ method: "session/update", params: { sessionId, update } });
  notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "let me think" } });
  notify({ sessionUpdate: "tool_call", toolCallId: "c1", name: "bash", kind: "execute", status: "pending", rawInput: { command: "echo HELLO-42" } });
  if (outcome !== "selected") { send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } }); pendingPrompt = null; return; }
  notify({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "HELLO-42" } }] });
  notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HELLO-42" } });
  send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn" } });
  pendingPrompt = null;
  // 「进程重建后能不能跨进程续上」靠这两个模式：第一轮回完就自己走。
  if (mode === "loadable-exit" || mode === "resumable-exit" || mode === "plain-exit") setTimeout(() => process.exit(0), 40);
}
`;

describe("AcpPeer 的权限映射（档位 → agent 选项）", () => {
  it("agent 只给没标 kind 的选项时按档位方向挑，read-only 宁可取消也不放行", async () => {
    const { permissionOutcome } = await import("../engine/runtime/index.js");
    const options = { options: [{ optionId: "x" }, { optionId: "y" }] };
    expect(permissionOutcome(options, "danger-full-access")).toEqual({ outcome: "selected", optionId: "x" });
    expect(permissionOutcome(options, "workspace-write")).toEqual({ outcome: "selected", optionId: "x" });
    expect(permissionOutcome(options, "read-only")).toEqual({ outcome: "cancelled" });
    expect(permissionOutcome({ options: [] }, "danger-full-access")).toEqual({ outcome: "cancelled" });
  });
});

describe("ACP 会话配置选项（模型 / 思考强度 → session/set_config_option）", () => {
  const grouped = [
    { id: "model", name: "Model", category: "model", options: [{ group: "g", name: "G", options: [{ value: "m-flash", name: "flash" }, { value: "m-pro", name: "pro" }] }] },
    { id: "reasoning_effort", name: "Reasoning", options: [{ value: "off", name: "Off" }, { value: "max", name: "Max" }] },
  ];

  it("分组的模型选项也能对上（命名空间取末段），思考强度按 value 全等", async () => {
    const { desiredConfigOptions } = await import("../engine/runtime/index.js");
    expect(desiredConfigOptions({ model: "vendor/m-flash", thinkingEffort: "max" }, grouped)).toEqual([{ configId: "model", value: "m-flash" }, { configId: "reasoning_effort", value: "max" }]);
  });

  it("对不上、有歧义、没这个选项时什么都不设（不是报错，是让它用默认值）", async () => {
    const { desiredConfigOptions } = await import("../engine/runtime/index.js");
    expect(desiredConfigOptions({ thinkingEffort: "medium" }, grouped)).toEqual([]);
    expect(desiredConfigOptions({ model: "nope" }, grouped)).toEqual([]);
    expect(desiredConfigOptions({ model: "m" }, grouped)).toEqual([]);
    expect(desiredConfigOptions({ model: "flash" }, [])).toEqual([]);
  });

  it("权限档 → agent 的 `mode` 选项：三档落成 plan / acceptEdits / bypassPermissions（claude-agent-acp 就是这一组）", async () => {
    const { desiredConfigOptions } = await import("../engine/runtime/index.js");
    const options = [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [
      { value: "default", name: "Manual" }, { value: "acceptEdits", name: "Accept edits" }, { value: "plan", name: "Plan" },
      { value: "auto", name: "Auto" }, { value: "bypassPermissions", name: "Bypass" },
    ] }];
    expect(desiredConfigOptions({ preset: "read-only" }, options)).toEqual([{ configId: "mode", value: "plan" }]);
    expect(desiredConfigOptions({ preset: "workspace-write" }, options)).toEqual([{ configId: "mode", value: "acceptEdits" }]);
    expect(desiredConfigOptions({ preset: "danger-full-access" }, options)).toEqual([{ configId: "mode", value: "bypassPermissions" }]);
    // agent 没报 mode 选项（dsh 那类）：什么都不设，权限只走 request_permission。
    expect(desiredConfigOptions({ preset: "danger-full-access" }, grouped)).toEqual([]);
  });

  it("选项的 id / 名字看不出是思考强度时，`category` 也能认出它（真机就是这么长的）", async () => {
    const { desiredConfigOptions } = await import("../engine/runtime/index.js");
    const options = [{ id: "opt-3", name: "Level", category: "thought_level", options: [{ value: "off", name: "Off" }, { value: "high", name: "High" }] }];
    expect(desiredConfigOptions({ thinkingEffort: "high" }, options)).toEqual([{ configId: "opt-3", value: "high" }]);
  });
});

describe("起不来时要说得出是哪一环（failureHint）", () => {
  /**
   * 真实故障的样子：驱动进程起不来（或握不上），界面/元智能体只看到一句转述不清的错误。
   * `failureHint` 是运行时挂上去的"现场诊断"，只能**追加**、不能替换原错误。
   */
  it("把现场诊断拼在原错误后面（原文案保留）", async () => {
    const env = await fakeAcpEnv();
    const adapter = new AcpRuntimeAdapter({
      name: "claude-acp",
      command: path.join(env.agentPath, "missing-acp-binary"),
      sessionsRoot: env.sessionsRoot,
      timeoutSeconds: 5,
      failureHint: async () => "运行时诊断（claude-acp）：✗ 交给驱动的 CLAUDE_CODE_EXECUTABLE：什么都没传",
    });
    const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [], permissions: { preset: "workspace-write" } });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 5 });
    expect(result.status).toBe("failed");
    // 失败原因在 `content`（`agent_error` 的 message，同 `logsRef`）。
    expect(result.content).toContain("什么都没传");
    expect(result.content).toContain("启动失败");
  });

  it("诊断自己炸了也不能盖住原错误", async () => {
    const env = await fakeAcpEnv();
    const adapter = new AcpRuntimeAdapter({
      name: "acp",
      command: path.join(env.agentPath, "missing-acp-binary"),
      sessionsRoot: env.sessionsRoot,
      timeoutSeconds: 5,
      failureHint: async () => { throw new Error("诊断挂了"); },
    });
    const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [], permissions: { preset: "workspace-write" } });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 5 });
    expect(result.status).toBe("failed");
    expect(result.content).not.toContain("诊断挂了");
    expect(result.content).toContain("启动失败");
  });
});

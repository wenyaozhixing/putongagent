import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ClaudeCliRuntimeAdapter } from "../engine/runtime/adapters/claude-cli.js";
import type { AgentEvent, RuntimeSession } from "../engine/runtime/types.js";

/**
 * 一个**假的 `claude`**：只实现平台真正依赖的那点协议，用来把适配器这一侧钉住。
 *
 * 为什么值得这么做：真二进制每次要联网、要登录、要几分钟，既跑不快也不该进测试。而适配器真正的
 * 风险不在"Claude 会不会回答"，在于**我们写对没写对这个子进程契约**——参数、stdin 的形状、
 * 五种 stdout 事件到 `AgentEvent` 的映射、以及刻意不映射的那些。所以：假的负责按协议应答，
 * 并且对参数做硬断言（少一个开关就退出码 2，测试立刻红），真的只用来做人工冒烟。
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
const argvFile = process.env.FAKE_CLAUDE_ARGV_FILE;
const envFile = process.env.FAKE_CLAUDE_ENV_FILE;
const args = process.argv.slice(2);
if (argvFile) require("node:fs").writeFileSync(argvFile, JSON.stringify(args));
if (envFile) require("node:fs").writeFileSync(envFile, JSON.stringify({
  reminder: process.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER ?? null,
  baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  apiKey: process.env.ANTHROPIC_API_KEY ?? null,
  messagingSocket: process.env.CLAUDE_CODE_MESSAGING_SOCKET ?? null,
  messagingToken: process.env.CLAUDE_CODE_MESSAGING_TOKEN ?? null,
  sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
  claudeCode: process.env.CLAUDECODE ?? null,
}));
if (args.includes("--version")) { process.stdout.write("2.1.263 (fake)\\n"); process.exit(0); }
// 契约：缺任何一个开关都不许开工。
const required = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
for (const flag of required) if (!args.includes(flag)) { process.stderr.write("missing " + flag + "\\n"); process.exit(2); }
if (!args.includes("--append-system-prompt") && !args.includes("--append-system-prompt-file")) { process.stderr.write("missing system prompt\\n"); process.exit(2); }
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let turn = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  turn += 1;
  out({ type: "system", subtype: "init", session_id: "fake-session" });
  const text = message.message.content[0].text;
  if (turn === 1) {
    // 一轮里有思考、有一个工具调用，然后是最终回答——正好覆盖三种映射。
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "先想一下" } } });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "true" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok", is_error: false }] } });
  }
  const answer = "echo:" + text;
  // 上下文压缩：真二进制在压缩完成时发这一帧（触发器 + 前后 token 数）。
  // 平台靠它知道「刚注入的规则可能已被摘要掉」，所以它必须原样传上来。
  if (text.includes("微压缩")) out({ type: "system", subtype: "microcompact_boundary" });
  else if (text.includes("压缩")) out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 100000, post_tokens: 20000 } });
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: answer } } });
  out({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
  out({ type: "result", subtype: "success", is_error: false, result: answer });
});
`;

/**
 * 引擎里的 claude 参数知识**全部**在这里——适配器与平台代码里已经一个 `--flag` 都没有了。
 *
 * 从前这份东西写死在 `claude-cli.ts`（一张 `CLAUDE_PERMISSION_MODES` 表 + 一个 `toClaudeEffort`），
 * 那等于"平台永远按 2.1.263 调用用户机器上的 claude"；现在它属于**接入时探出来的东西**，所以由测试
 * 提供一份固定版本，用来钉住"契约 → argv"这条路走对了。`cliVersion` 与假二进制的 `--version` 输出
 * 一致，于是这一版的状态是 `ready`；改一个字符就能构造出 `stale`。
 */
const CONTRACT = {
  runtime: "claude",
  cliVersion: "2.1.263 (fake)",
  helpFingerprint: `sha256:${"0".repeat(64)}`,
  derivedBy: "meta-agent",
  derivedAt: "2026-10-18T00:00:00.000Z",
  invoke: { args: ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages"] },
  systemPrompt: { flag: "--append-system-prompt" },
  model: { flag: "--model" },
  thinking: { flag: "--effort", levels: { low: "low", medium: "medium", high: "high", max: "max" } },
  permissions: {
    "read-only": { args: ["--permission-mode", "default", "--disallowed-tools", "Edit", "Write", "NotebookEdit", "Bash"] },
    "workspace-write": { args: ["--permission-mode", "acceptEdits"] },
    "danger-full-access": { args: ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"], escalates: true },
  },
};

let root: string;
let fake: string;
let argvFile: string;
let envFile: string;
let contractFile: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "runtime-claude-cli-"));
  fake = path.join(root, "claude");
  argvFile = path.join(root, "argv.json");
  envFile = path.join(root, "env.json");
  await writeFile(fake, FAKE_CLAUDE, { mode: 0o755 });
  await chmod(fake, 0o755);
  // 契约文件的位置就是适配器认的那个（`<sessionsRoot>/claude/contract.json`）。agent.md 也一并备好：
  // 有身份的会话才会带上系统提示（`--append-system-prompt`），而假 claude 要求它有。
  const sessionsRoot = path.join(root, "sessions");
  contractFile = path.join(sessionsRoot, "claude", "contract.json");
  await mkdir(path.dirname(contractFile), { recursive: true });
  await writeFile(contractFile, `${JSON.stringify(CONTRACT, null, 2)}\n`);
  await writeFile(path.join(root, "agent.md"), "# 身份\n测试用\n");
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

function makeAdapter(): ClaudeCliRuntimeAdapter {
  return new ClaudeCliRuntimeAdapter({ command: fake, sessionsRoot: path.join(root, "sessions"), timeoutSeconds: 20, idleSeconds: 0 });
}

/** 一个会话的前几轮事件；`send` 立刻返回，终态靠订阅拿到。 */
async function runTurn(adapter: ClaudeCliRuntimeAdapter, session: RuntimeSession, events: AgentEvent[], text: string): Promise<AgentEvent> {
  return new Promise<AgentEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`turn did not settle: ${text}`)), 15_000);
    const unsubscribe = adapter.subscribe(session, (event) => {
      events.push(event);
      if (event.type === "agent_completed" || event.type === "agent_error" || event.type === "run_cancelled") { clearTimeout(timer); unsubscribe(); resolve(event); }
    });
    void adapter.send(session, { type: "text", text }).catch((error) => { clearTimeout(timer); reject(error); });
  });
}

describe("ClaudeCliRuntimeAdapter", () => {
  it("reports unavailable instead of throwing when the user has no claude", async () => {
    const missing = new ClaudeCliRuntimeAdapter({ command: path.join(root, "not-here"), sessionsRoot: path.join(root, "sessions") });
    expect(await missing.healthCheck()).toBe(false);
    expect(await makeAdapter().healthCheck()).toBe(true);
  });

  it("reports the contract's state, and goes stale when the CLI version moves on", async () => {
    const adapter = makeAdapter();
    expect(await adapter.contractStatus()).toMatchObject({ state: "ready", cliVersion: "2.1.263 (fake)", derivedBy: "meta-agent" });

    // CLI 升级了：契约还在，但记的版本跟实况对不上。**不因此拒绝运行**——一次无害的小版本升级不该让
    // 整天在跑的东西停下——只是把"该重新接入了"摆到界面上（界面按 state 决定显示什么）。
    await writeFile(contractFile, JSON.stringify({ ...CONTRACT, cliVersion: "2.0.0 (fake)" }));
    expect(await adapter.contractStatus()).toMatchObject({ state: "stale", cliVersion: "2.0.0 (fake)", liveVersion: "2.1.263 (fake)" });

    // 形状坏了：不能只说一句"契约无效"，要说清哪里不对——那份东西是 AI 写的，人得能照着改。
    await writeFile(contractFile, JSON.stringify({ ...CONTRACT, thinking: undefined }));
    const broken = await adapter.contractStatus();
    expect(broken?.state).toBe("invalid");
    expect(broken?.problems?.join(" ")).toContain("thinking");
  });

  it("refuses to start a turn without a valid contract, instead of guessing the arguments", async () => {
    // 没接入 = 平台不知道该怎么调用它。宁可报一句能照着做的"要接入"，也不要拿猜出来的参数去起进程。
    await rm(contractFile, { force: true });
    try {
      const adapter = makeAdapter();
      expect(await adapter.contractStatus()).toMatchObject({ state: "missing" });
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      const outcome = await runTurn(adapter, session, [], "没契约");
      expect(outcome.type).toBe("agent_error");
      expect(outcome).toMatchObject({ message: expect.stringContaining("还没有接入") });
    } finally {
      await writeFile(contractFile, `${JSON.stringify(CONTRACT, null, 2)}\n`);
    }
  });

  it("runs a long-lived process, maps the five stdout event kinds, and keeps context across turns", async () => {
    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    const adapter = makeAdapter();
    try {
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      const events: AgentEvent[] = [];
      const first = await runTurn(adapter, session, events, "问题一");
      expect(first).toEqual({ type: "agent_completed", content: "echo:问题一" });
      // 增量正文与思考走 message_delta / reasoning；工具调用成对出现，参数与结果都在。
      expect(events.map((event) => event.type)).toEqual(["agent_started", "reasoning", "tool_started", "tool_completed", "message_delta", "agent_completed"]);
      expect(events[1]).toEqual({ type: "reasoning", text: "先想一下" });
      expect(events[2]).toMatchObject({ type: "tool_started", tool: "Bash", callId: "call-1", input: { command: "true" } });
      expect(events[3]).toMatchObject({ type: "tool_completed", callId: "call-1", output: "ok", isError: false });

      // 同一个进程、同一个会话：第二轮的 answer 里带着这一轮自己的输入，且没有再起一个进程。
      const second = await runTurn(adapter, session, [], "问题二");
      expect(second).toEqual({ type: "agent_completed", content: "echo:问题二" });
      const argv = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(argv.filter((arg) => arg === "--print")).toHaveLength(1);
    } finally {
      delete process.env.FAKE_CLAUDE_ARGV_FILE;
      await adapter.disposeSession("");
    }
  });

  it("reports a context compaction without settling the turn, and ignores the micro one", async () => {
    const adapter = makeAdapter();
    try {
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      const events: AgentEvent[] = [];
      // Claude Code 自己把上下文压成摘要了：平台必须知道（它注入的规则可能已经不在模型眼前），
      // 但这一轮照旧跑完。
      const compacted = await runTurn(adapter, session, events, "压缩一下");
      expect(compacted).toEqual({ type: "agent_completed", content: "echo:压缩一下" });
      const reported = events.filter((event) => event.type === "context_compacted");
      expect(reported).toEqual([{ type: "context_compacted", detail: "auto 100000→20000 tokens" }]);

      // microcompact 只清工具结果，带不走注入正文：报它就是让平台白重发 4K。
      const micro: AgentEvent[] = [];
      await runTurn(adapter, session, micro, "微压缩一下");
      expect(micro.some((event) => event.type === "context_compacted")).toBe(false);
    } finally {
      await adapter.disposeSession("");
    }
  });

  it("keeps a settled session hot for an hour by default, so the prompt cache survives between turns", async () => {
    // 回归钉子：默认闲置回收窗口是 1 小时，不是 SDK 适配器那样的 300 s。回收进程 = 丢热缓存，
    // 下一轮重建会话时整段历史要按新输入全价重算——这个数字被无意改小，账单会立刻变脸。
    const spy = vi.spyOn(globalThis, "setTimeout");
    const adapter = new ClaudeCliRuntimeAdapter({ command: fake, sessionsRoot: path.join(root, "sessions"), timeoutSeconds: 20 });
    try {
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      await runTurn(adapter, session, [], "闲置");
      const delays = spy.mock.calls.map((call) => call[1]);
      expect(delays).toContain(3_600_000);
      expect(delays).not.toContain(300_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("appends agent.md to Claude Code's own system prompt rather than replacing it", async () => {
    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    const adapter = makeAdapter();
    try {
      await writeFile(path.join(root, "agent.md"), "# 身份\n我是测试智能体\n");
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      await runTurn(adapter, session, [], "看一眼系统提示");
      const argv = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(argv[argv.indexOf("--append-system-prompt") + 1]).toContain("我是测试智能体");
      expect(argv).not.toContain("--system-prompt");
    } finally { delete process.env.FAKE_CLAUDE_ARGV_FILE; }
  });

  it("keeps agent.md out of the process table when the contract passes a file", async () => {
    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    const fileContract = { ...CONTRACT, systemPrompt: { flag: "--append-system-prompt-file", kind: "file" } };
    await writeFile(contractFile, JSON.stringify(fileContract));
    const adapter = makeAdapter();
    try {
      await writeFile(path.join(root, "agent.md"), "# 身份\n这段提示词不该出现在进程表里\n");
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      await runTurn(adapter, session, [], "看一眼文件");

      const argv = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      // argv 里只有路径，没有正文——`ps` 能看到的就是命令与路径。
      expect(argv).not.toContain("--append-system-prompt");
      const file = argv[argv.indexOf("--append-system-prompt-file") + 1];
      expect(file).toMatch(/system-prompt\.md$/);
      expect(argv.join(" ")).not.toContain("这段提示词");
      expect(await readFile(file, "utf8")).toContain("这段提示词");
      // 文件与会话数据同级，且只有本用户能读。
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally {
      delete process.env.FAKE_CLAUDE_ARGV_FILE;
      await writeFile(contractFile, `${JSON.stringify(CONTRACT, null, 2)}\n`);
    }
  });

  it("takes the mutating tools away under read-only, and skips checks only under danger-full-access", async () => {
    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    const adapter = makeAdapter();
    try {
      const readOnly = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [], permissions: { preset: "read-only" } });
      await runTurn(adapter, readOnly, [], "只读");
      const args = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
      // 只读没有对应模式，所以直接把会改机器的工具从表里拿掉——任何"允许"路径都再给不回来。
      expect(args.slice(args.indexOf("--disallowed-tools"))).toEqual(expect.arrayContaining(["Edit", "Write", "NotebookEdit", "Bash"]));
      expect(args).not.toContain("--dangerously-skip-permissions");

      const full = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [], permissions: { preset: "danger-full-access" } });
      await runTurn(adapter, full, [], "全权");
      const fullArgs = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(fullArgs).toContain("--dangerously-skip-permissions");
      expect(fullArgs).not.toContain("--disallowed-tools");
    } finally { delete process.env.FAKE_CLAUDE_ARGV_FILE; }
  });

  it("passes the session's thinking effort through as --effort, and sends nothing when it is unset", async () => {
    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    const adapter = makeAdapter();
    try {
      // 思考强度是会话级的，必须落到这一轮的命令行上——以前这里什么都不传，四档点起来毫无区别。
      const deep = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [], thinkingEffort: "max" });
      await runTurn(adapter, deep, [], "深想");
      const deepArgs = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(deepArgs[deepArgs.indexOf("--effort") + 1]).toBe("max");

      // 没选就是不传，交给 Claude Code 自己的默认档（与 codex / opencode 适配器同构）。
      const plain = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      await runTurn(adapter, plain, [], "默认");
      const plainArgs = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(plainArgs).not.toContain("--effort");
    } finally { delete process.env.FAKE_CLAUDE_ARGV_FILE; }
  });

  it("pins Claude Code's per-turn token countdown to a constant, so the prompt prefix stays cacheable", async () => {
    process.env.FAKE_CLAUDE_ENV_FILE = envFile;
    // 宿主（用户自己那份 Claude Code）常带着这个变量，而它的默认档位就是“每轮都变”的那一种——
    // 它正是 prompt 前缀缓存被打断的来源，所以必须被平台值盖掉。
    process.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER = "padded-countdown";
    try {
      const adapter = makeAdapter();
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      await runTurn(adapter, session, [], "缓存");
      expect(JSON.parse(await readFile(envFile, "utf8"))).toMatchObject({ reminder: "fixed" });

      // 要换档位只能由 `RUNTIME_ENVIRONMENT` 显式配置——这条路径仍然通。
      await rm(envFile, { force: true });
      const configured = new ClaudeCliRuntimeAdapter({ command: fake, sessionsRoot: path.join(root, "sessions"), timeoutSeconds: 20, idleSeconds: 0, environment: { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off" } });
      const other = await configured.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      await runTurn(configured, other, [], "缓存二");
      expect(JSON.parse(await readFile(envFile, "utf8"))).toMatchObject({ reminder: "off" });
    } finally {
      delete process.env.FAKE_CLAUDE_ENV_FILE;
      delete process.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER;
    }
  });

  it("refuses a model whose connection has no Anthropic base URL, instead of sending the request to the wrong account", async () => {
    const adapter = makeAdapter();
    await expect(adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [], model: "connection:2f1c0b1e-0000-4000-8000-000000000000:some-model" }))
      .rejects.toThrow(/Anthropic base URL/);
  });

  it("lists only the runtime default — no connection models and no aliases", async () => {
    const adapter = makeAdapter();
    // 2026-10-19 收敛为一条：连接模型会让 Claude Code 换减配装配（见适配器 listModels 注释），
    // 别名虽然安全，但和默认模型并列仍分不清哪个在生效，所以一并收起来，避免选择器制造困惑。
    const models = await adapter.listModels();
    expect(models).toEqual([
      { id: "default", name: "运行时默认模型", detail: "Claude" },
    ]);

    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    try {
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [], model: "default" });
      await runTurn(adapter, session, [], "默认");
      const args = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(args).not.toContain("--model");

      // 对照：裸模型 id 照旧原样传下去，保留项绝不能把真实模型也吃掉。
      const named = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [], model: "sonnet" });
      await runTurn(adapter, named, [], "指定");
      const namedArgs = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(namedArgs[namedArgs.indexOf("--model") + 1]).toBe("sonnet");
    } finally { delete process.env.FAKE_CLAUDE_ARGV_FILE; }
  });

  it("keeps a saved connection session runnable, but never hands the connection's model id to `--model`", async () => {
    // 已保存的会话不能被弄坏：`connection:<id>:<modelId>` 照旧解析（连接仍然供地址），但**模型名不进 argv**
    // ——非原生名会让 Claude Code 换一套减配装配，前缀缓存从那一轮起永久塌掉（见适配器 `nativeModelArg`）。
    const adapter = makeAdapter();
    const connection = { id: "2f1c0b1e-0000-4000-8000-000000000000", name: "Router", baseUrl: "https://router.test/v1", anthropicBaseUrl: "https://router.test/provider/v1", apiKey: "secret", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    process.env.FAKE_CLAUDE_ENV_FILE = envFile;
    try {
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [connection], model: `connection:${connection.id}:deepseek/deepseek-v4.1-flash` });
      await runTurn(adapter, session, [], "老会话");
      const args = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(args).not.toContain("--model");
      expect(JSON.parse(await readFile(envFile, "utf8"))).toMatchObject({ baseUrl: "https://router.test/provider/v1" });

      // 对照：连接里装的若是**原生名**（本地代理的常见配法），照旧原样传下去——拦住的不该是"连接"这件事。
      const native = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [connection], model: `connection:${connection.id}:claude-sonnet-4-6` });
      await runTurn(adapter, native, [], "原生名");
      const nativeArgs = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(nativeArgs[nativeArgs.indexOf("--model") + 1]).toBe("claude-sonnet-4-6");
    } finally { delete process.env.FAKE_CLAUDE_ARGV_FILE; delete process.env.FAKE_CLAUDE_ENV_FILE; }
  });

  it("drops a non-native model already saved in session metadata (existing sessions must stop paying for the collapsed prefix)", async () => {
    // 旧会话的 `providerMetadata.model` 里还躺着连接模型 id；解析发生在**起进程时**，所以这里必须也拦住，
    // 否则今天这些会话会继续按减配装配烧钱，改完代码也治不好。
    const adapter = makeAdapter();
    process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
    try {
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [], model: "sonnet" });
      session.providerMetadata = { ...session.providerMetadata, model: "deepseek/deepseek-v4.1-flash" };
      await runTurn(adapter, session, [], "旧会话");
      const args = JSON.parse(await readFile(argvFile, "utf8")) as string[];
      expect(args).not.toContain("--model");
    } finally { delete process.env.FAKE_CLAUDE_ARGV_FILE; }
  });

  it("strips the host Claude Code session plumbing from the child env", async () => {
    process.env.FAKE_CLAUDE_ENV_FILE = envFile;
    // 平台自己常常就跑在用户那份 Claude Code 里：这些值指向的是**宿主那条会话**的 IPC 通道。子进程
    // 继承到 `CLAUDE_CODE_MESSAGING_SOCKET` 会以为自己该往宿主 socket 上注册，`CLAUDE_CODE_SESSION_ID`
    // 会让它以为属于宿主会话——我们 spawn 的是一个独立的 `-p` 打印器，只该有它自己的会话。
    Object.assign(process.env, {
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
      CLAUDE_CODE_MESSAGING_TOKEN: "host-token",
      CLAUDE_CODE_SESSION_ID: "host-session",
      CLAUDECODE: "1",
    });
    try {
      const adapter = makeAdapter();
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] });
      await runTurn(adapter, session, [], "干净");
      expect(JSON.parse(await readFile(envFile, "utf8"))).toMatchObject({ messagingSocket: null, messagingToken: null, sessionId: null, claudeCode: null });
    } finally {
      delete process.env.FAKE_CLAUDE_ENV_FILE;
      for (const key of ["CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE"]) delete process.env[key];
    }
  });
});

import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSessionStore, SessionService, type SessionAgent } from "../engine/session/index.js";
import {
  archiveTurnLog,
  foldTrace,
  groupToolRounds,
  readTrace,
  redact,
  sweepTraces,
  TOOL_ROUND_GAP_MS,
  traceFile,
  TRACE_FIELD_MAX,
  type TraceHeaderRecord,
  type TraceRequest,
  type TraceToolRecord,
} from "../engine/session/trace.js";
import { turnLogFile } from "../engine/session/turn-log.js";
import { RuntimeRegistry } from "../engine/runtime/index.js";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";
import type { Session } from "../engine/session/types.js";

const roots: string[] = [];
delete process.env.PROTO_AGENT_API_BASE;

afterEach(async () => {
  delete process.env.PROTO_AGENT_TRACE;
  delete process.env.PROTO_AGENT_TRACE_REASONING;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** 一轮带工具调用的事件流，第二个 bash 报错——正是反思需要定位的那种现场。 */
const TOOL_EVENTS: AgentEvent[] = [
  { type: "agent_started" },
  { type: "reasoning", text: "先看看目录" },
  { type: "tool_started", tool: "bash", callId: "c1", input: { command: "ls /workspace" } },
  { type: "tool_completed", tool: "bash", callId: "c1", output: "agent.md\nskills" },
  { type: "message_delta", text: "查到两个文件，" },
  { type: "tool_started", tool: "bash", callId: "c2", input: { command: "cat /nowhere" } },
  { type: "tool_completed", tool: "bash", callId: "c2", output: "cat: /nowhere: No such file", isError: true },
  { type: "run_retry", attempt: 1, maxAttempts: 3, message: "provider timeout" },
  { type: "message_delta", text: "第二个失败了。" },
  { type: "agent_completed", content: "查到两个文件，第二个失败了。" },
];

const lines = (events: AgentEvent[], startMs = 1_700_000_000_000): string =>
  `${events.map((event, index) => JSON.stringify({ ...event, ts: startMs + index * 100 })).join("\n")}\n`;

describe("foldTrace", () => {
  it("按 callId 配对工具调用，保留失败标记与输出", () => {
    const folded = foldTrace(lines(TOOL_EVENTS));

    expect(folded.tools).toHaveLength(2);
    expect(folded.tools[0]).toMatchObject({ type: "tool", seq: 1, tool: "bash", callId: "c1", isError: false, durationMs: 100 });
    expect(folded.tools[0]!.input).toContain("ls /workspace");
    expect(folded.tools[0]!.output).toBe("agent.md\nskills");
    expect(folded.tools[1]).toMatchObject({ seq: 2, callId: "c2", isError: true, durationMs: 100 });
    expect(folded.tools[1]!.output).toContain("No such file");
    // 统计量：失败数 / 重试 / 思考长度都是"该看哪一轮"的信号。
    expect(folded.retries).toEqual([{ type: "retry", attempt: 1, maxAttempts: 3, message: "provider timeout" }]);
    expect(folded.reasoningChars).toBe("先看看目录".length);
    expect(folded.replyChars).toBe("查到两个文件，第二个失败了。".length);
    // 默认不存思考正文。
    expect(folded.reasoning).toBe("");
  });

  it("没有 callId 时按工具名配对，未配对的 completed 也能落一条", () => {
    const raw = lines([
      { type: "tool_started", tool: "read", callId: "", input: "a.md" },
      { type: "tool_completed", tool: "read", callId: "", output: "ok" },
      { type: "tool_completed", tool: "grep", callId: "", output: "hit", isError: true },
    ]);
    const folded = foldTrace(raw);
    expect(folded.tools.map((tool) => [tool.tool, tool.isError, tool.output])).toEqual([
      ["read", false, "ok"],
      ["grep", true, "hit"],
    ]);
  });

  it("截断大字段，并记下原始长度", () => {
    const huge = "x".repeat(TRACE_FIELD_MAX * 3);
    const folded = foldTrace(lines([
      { type: "tool_started", tool: "bash", callId: "c1", input: huge },
      { type: "tool_completed", tool: "bash", callId: "c1", output: huge },
    ]));
    const tool = folded.tools[0]!;
    expect(tool.input!.length).toBe(TRACE_FIELD_MAX + 1); // 含省略号
    expect(tool.inputChars).toBe(TRACE_FIELD_MAX * 3);
    expect(tool.outputChars).toBe(TRACE_FIELD_MAX * 3);
  });

  it("落盘前脱敏：Bearer / sk- / token= 都不留原值", () => {
    expect(redact("curl -H 'Authorization: Bearer abcdef123456789'")).not.toContain("abcdef123456789");
    expect(redact("key=sk-live-0123456789abcdef")).not.toContain("0123456789abcdef");
    expect(redact('{"appsecret": "s3cr3t-value"}')).not.toContain("s3cr3t-value");
    const folded = foldTrace(lines([
      { type: "tool_started", tool: "bash", callId: "c1", input: { command: "curl -H 'Authorization: Bearer tok_abcdef123456'" } },
      { type: "tool_completed", tool: "bash", callId: "c1", output: 'password=hunter2' },
    ]));
    expect(JSON.stringify(folded)).not.toContain("tok_abcdef123456");
    expect(JSON.stringify(folded)).not.toContain("hunter2");
  });

  it("撕裂的最后一行被跳过，不整轮丢失", () => {
    const raw = `${lines([{ type: "tool_started", tool: "bash", callId: "c1", input: "ls" }])}{"type":"tool_comp`;
    expect(foldTrace(raw).tools).toHaveLength(1);
  });

  it("model_call 计数就是真实模型请求数：并行一批仍是一个请求，重试也各算一次", () => {
    // 「用最少的模型请求次数」无法用 toolCount 验证：一批并行的工具调用只是一个请求（下界）。
    const folded = foldTrace(lines([
      { type: "model_call" },
      { type: "tool_started", tool: "bash", callId: "c1", input: "ls" },
      { type: "tool_completed", tool: "bash", callId: "c1", output: "ok" },
      { type: "tool_started", tool: "grep", callId: "c2", input: "x" },
      { type: "tool_completed", tool: "grep", callId: "c2", output: "ok" },
      { type: "run_retry", attempt: 1, maxAttempts: 3, message: "timeout" },
      { type: "model_call" },
      { type: "model_call" },
      { type: "agent_completed", content: "done" },
    ]));
    expect(folded.tools).toHaveLength(2);
    expect(folded.modelRequests).toBe(3);
  });
});

// ─── 轮次尺子 ──────────────────────────────────────────────────

describe("groupToolRounds", () => {
  const tool = (seq: number, startedAt?: string): TraceToolRecord => ({
    type: "tool", seq, tool: "bash", isError: false, ...(startedAt ? { startedAt } : {}),
  });

  it("同一批并行发出的调用算一轮：间隔小于阈值就并回同一轮", () => {
    const tools = [
      tool(1, "2026-11-04T06:00:00.000Z"),
      tool(2, "2026-11-04T06:00:00.080Z"),
      tool(3, "2026-11-04T06:00:00.150Z"),
    ];
    const rounds = groupToolRounds(tools);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.indexes).toEqual([0, 1, 2]);
    expect(rounds[0]!.spanMs).toBe(150);
  });

  it("间隔超过阈值就是新一轮（模型往返），并保留批大小", () => {
    const tools = [
      tool(1, "2026-11-04T06:00:00.000Z"),
      tool(2, "2026-11-04T06:00:01.000Z"),
      tool(3, "2026-11-04T06:00:09.000Z"),
      tool(4, "2026-11-04T06:00:09.050Z"),
    ];
    const rounds = groupToolRounds(tools);
    expect(rounds.map((round) => round.indexes)).toEqual([[0, 1], [2, 3]]);
  });

  it("阈值边界是「不超过即同轮」，并支持自定义阈值", () => {
    const tools = [tool(1, "2026-11-04T06:00:00.000Z"), tool(2, "2026-11-04T06:00:02.000Z")];
    expect(groupToolRounds(tools)).toHaveLength(1);
    expect(groupToolRounds(tools, 500)).toHaveLength(2);
    expect(TOOL_ROUND_GAP_MS).toBe(2000);
  });

  it("没有 startedAt 的旧记录不参与分组，也不污染相邻两轮", () => {
    const tools = [tool(1, "2026-11-04T06:00:00.000Z"), tool(2), tool(3, "2026-11-04T06:00:05.000Z")];
    const rounds = groupToolRounds(tools);
    expect(rounds.map((round) => round.indexes)).toEqual([[0], [2]]);
    expect(groupToolRounds([tool(1)])).toEqual([]);
  });

  it("折痕取到真实时间戳：foldTrace 把事件流的 ts 写进 startedAt", () => {
    const raw = [
      JSON.stringify({ type: "tool_started", tool: "bash", callId: "c1", input: "ls", ts: 1_700_000_000_000 }),
      JSON.stringify({ type: "tool_completed", tool: "bash", callId: "c1", output: "ok", ts: 1_700_000_000_020 }),
      JSON.stringify({ type: "tool_started", tool: "bash", callId: "c2", input: "pwd", ts: 1_700_000_009_000 }),
      JSON.stringify({ type: "tool_completed", tool: "bash", callId: "c2", output: "/", ts: 1_700_000_009_010 }),
    ].join("\n");
    const folded = foldTrace(raw);
    expect(folded.tools[0]!.startedAt).toBe(new Date(1_700_000_000_000).toISOString());
    expect(folded.tools[0]!.durationMs).toBe(20);
    expect(groupToolRounds(folded.tools)).toHaveLength(2);
  });
});

// ─── 归档（走真实的一轮） ─────────────────────────────────────────

interface FakeOptions { mode?: "success" | "tools-error" | "error"; }
function fakeRuntime(options: FakeOptions = {}): RuntimeAdapter {
  const handlers = new Map<string, Set<(event: AgentEvent) => void>>();
  return {
    name: "fake",
    async createSession(context: RuntimeContext): Promise<RuntimeSession> {
      const session: RuntimeSession = { id: "fake-1", runtime: "fake", agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString() };
      handlers.set(session.id, new Set());
      return session;
    },
    async resumeSession(id: string): Promise<RuntimeSession> { return { id, runtime: "fake", agentPath: "/demo", agentRevision: "r1", createdAt: new Date().toISOString() }; },
    subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void) {
      const set = handlers.get(session.id) ?? new Set();
      handlers.set(session.id, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    async send(session: RuntimeSession, _input: AgentInput): Promise<void> {
      const emit = (event: AgentEvent) => { for (const listener of handlers.get(session.id) ?? []) listener(event); };
      setTimeout(() => {
        emit({ type: "tool_started", tool: "bash", callId: "c1", input: { command: "npm run build" } });
        if (options.mode === "tools-error") {
          emit({ type: "tool_completed", tool: "bash", callId: "c1", output: "command not found: tsc", isError: true });
          emit({ type: "agent_error", message: "turn failed" });
          return;
        }
        emit({ type: "tool_completed", tool: "bash", callId: "c1", output: "ok" });
        emit({ type: "agent_completed", content: "done" });
      }, 1);
    },
    async disposeSession(): Promise<void> { return; },
    async cancel(): Promise<void> { return; },
    capabilities() { return { sessionResume: true }; },
  } as unknown as RuntimeAdapter;
}

function serviceFor(root: string, runtime: RuntimeAdapter): SessionService {
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const agents = { list: async (): Promise<SessionAgent[]> => [{ name: "demo", root: path.join(root, "demo") }] };
  const store = new FileSessionStore(agents);
  return new SessionService({
    store,
    runtimes: registry,
    modelConnections: { list: async () => [], get: async () => null, create: vi.fn(), update: vi.fn(), remove: vi.fn(), listForRuntime: async () => [], } as unknown as import("../engine/model-connections/store.js").ModelConnectionStore,
  });
}

async function settled(service: SessionService, id: string, timeoutMs = 4000): Promise<Session> {
  const start = Date.now();
  for (;;) {
    const session = await service.get(id);
    if (session.executionStatus !== "running") return session;
    if (Date.now() - start > timeoutMs) throw new Error("execution did not settle");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function newSession(root: string, runtime: RuntimeAdapter): Promise<{ service: SessionService; id: string }> {
  const service = serviceFor(root, runtime);
  const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
  return { service, id: session.id };
}

describe("turn trace 归档", () => {
  it("回合结束后生成独立 trace，草稿被清掉，失败的工具调用可离线定位", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    const { service, id } = await newSession(root, fakeRuntime({ mode: "tools-error" }));

    await service.startSendAndWait(id, "跑一下构建");
    const session = await settled(service, id);
    expect(session.executionStatus).toBe("failed");

    const dir = path.join(root, "demo", "sessions");
    const names = await readdir(dir);
    // 会话文件仍在顶层；草稿（.ndjson）已经变成 trace 了。
    expect(names.filter((name) => name.endsWith(".ndjson"))).toEqual([]);
    const traceNames = await readdir(path.join(dir, "traces"));
    expect(traceNames).toHaveLength(1);
    expect(traceNames[0]).toMatch(/\.jsonl$/);

    const records = await readTrace(path.join(root, "demo"), id, session.activeExecutionId ?? (traceNames[0]!.split(".")[1]!));
    const header = records[0] as TraceHeaderRecord;
    expect(header).toMatchObject({ type: "turn", version: 1, agent: "demo", sessionId: id, outcome: "failed", toolCount: 1, toolErrorCount: 1, error: "turn failed" });
    expect(header.durationMs).toBeGreaterThanOrEqual(0);
    const tool = records.find((record): record is TraceToolRecord => record.type === "tool")!;
    // 验收判据：不用重跑，就能拿到 tool + input + 错误输出。
    expect(tool.tool).toBe("bash");
    expect(tool.input).toContain("npm run build");
    expect(tool.output).toContain("command not found");
    expect(tool.isError).toBe(true);
    // 会话文件（用户资产）里没有任何 trace 字段：证据绝不进回灌上下文。
    const stored = JSON.parse(await readFile(path.join(dir, `${id}.json`), "utf8")) as Session;
    expect(JSON.stringify(stored)).not.toContain("command not found");
    // 权限：600 的独立文件。
    const mode = (await stat(path.join(dir, "traces", traceNames[0]!))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("成功的一轮也归档，且不含思考正文（只留长度信号）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const { service, id } = await newSession(root, runtime);
    await service.startSendAndWait(id, "打个招呼");

    const records = await readTrace(path.join(root, "demo"), id, (await settled(service, id)).messages.at(-1)!.executionId!);
    expect((records[0] as TraceHeaderRecord).outcome).toBe("completed");
    expect(records.some((record) => record.type === "reasoning")).toBe(false);
  });

  it("PROTO_AGENT_TRACE=off 时退回旧行为：不留 trace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    process.env.PROTO_AGENT_TRACE = "off";
    const { service, id } = await newSession(root, fakeRuntime());
    await service.startSendAndWait(id, "打个招呼");
    await settled(service, id);

    const dir = path.join(root, "demo", "sessions");
    expect(await readdir(path.join(dir, "traces")).catch(() => [])).toEqual([]);
    expect((await readdir(dir)).filter((name) => name.endsWith(".ndjson"))).toEqual([]);
  });

  it("删除会话时一并清掉它的 trace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    const { service, id } = await newSession(root, fakeRuntime());
    await service.startSendAndWait(id, "打个招呼");
    await settled(service, id);
    await mkdir(path.join(root, "demo", "sessions", "traces"), { recursive: true });
    expect((await readdir(path.join(root, "demo", "sessions", "traces"))).length).toBe(1);

    await service.delete(id);
    expect(await readdir(path.join(root, "demo", "sessions", "traces"))).toEqual([]);
  });
});

describe("sweepTraces", () => {
  const request = (sessionId: string): TraceRequest & { startedAt: string } => ({
    agentRoot: "", sessionId, executionId: "e1", agent: "demo", outcome: "completed", startedAt: new Date().toISOString(),
  });

  it("按年龄淘汰过期证据", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    const dir = path.join(root, "sessions", "traces");
    await mkdir(dir, { recursive: true });
    const old = path.join(dir, "old.e1.jsonl");
    const fresh = path.join(dir, "fresh.e1.jsonl");
    await writeFile(old, "{}\n");
    await writeFile(fresh, "{}\n");
    const aged = Date.now() / 1000 - 40 * 86_400;
    await utimes(old, aged, aged);

    expect(await sweepTraces(root, { retentionDays: 14 })).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(["fresh.e1.jsonl"]);
    void request;
  });

  it("超过总量上限时最旧先走", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    const dir = path.join(root, "sessions", "traces");
    await mkdir(dir, { recursive: true });
    for (const [name, age] of [["a.e1.jsonl", 3], ["b.e1.jsonl", 2], ["c.e1.jsonl", 1]] as const) {
      const file = path.join(dir, name);
      await writeFile(file, "x".repeat(600));
      await utimes(file, Date.now() / 1000 - age * 100, Date.now() / 1000 - age * 100);
    }
    const removed = await sweepTraces(root, { maxBytes: 1200 });
    expect(removed).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(["b.e1.jsonl", "c.e1.jsonl"]);
    void traceFile;
  });
});

describe("孤儿草稿", () => {
  it("启动扫描把孤儿草稿归档成 interrupted，而不是直接删", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "sessions"), { recursive: true });
    const draft = turnLogFile(agentRoot, "s1", "e1");
    await writeFile(draft, `${JSON.stringify({ type: "tool_started", tool: "bash", callId: "c1", input: "ls", ts: Date.now() })}\n`);

    const { sweepTurnLogs } = await import("../engine/session/turn-log.js");
    await sweepTurnLogs(agentRoot);

    expect(await readdir(path.join(agentRoot, "sessions"))).toEqual(["traces"]);
    const records = await readTrace(agentRoot, "s1", "e1");
    expect((records[0] as TraceHeaderRecord).outcome).toBe("interrupted");
    expect((records[0] as TraceHeaderRecord).toolCount).toBe(1);
    // 草稿里没有任何模型步进事件：trace 就不写这个字段，而不是写 0（没量 ≠ 一次都没发）。
    expect(records[0]).not.toHaveProperty("modelRequests");
  });
});

// ─── 思考正文开关 ──────────────────────────────────────────────

describe("PROTO_AGENT_TRACE_REASONING", () => {
  /** 直接走归档：一轮里有思考，看开关怎么取舍。 */
  const archive = async (outcome: "completed" | "failed", mode?: "off" | "failed" | "all"): Promise<ReturnType<typeof readTrace>> => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    const draft = turnLogFile(agentRoot, "s1", "e1");
    await mkdir(path.dirname(draft), { recursive: true });
    await writeFile(draft, [
      JSON.stringify({ type: "reasoning", text: "先看目录再动手" }),
      JSON.stringify({ type: "agent_completed", content: "好" }),
    ].join("\n"));
    await archiveTurnLog(draft, { agentRoot, sessionId: "s1", executionId: "e1", agent: "demo", outcome, startedAt: new Date().toISOString(), ...(mode ? { reasoningMode: mode } : {}) });
    return readTrace(agentRoot, "s1", "e1");
  };
  const text = (records: Awaited<ReturnType<typeof archive>>): string =>
    records.filter((record) => record.type === "reasoning").map((record) => (record as { text: string }).text).join("");

  it("缺省：失败轮存正文，成功轮只留长度", async () => {
    expect(text(await archive("failed"))).toContain("先看目录再动手");
    expect(text(await archive("completed"))).toBe("");
  });

  it("=all 时成功轮也存正文", async () => {
    process.env.PROTO_AGENT_TRACE_REASONING = "all";
    expect(text(await archive("completed"))).toContain("先看目录再动手");
  });

  it("=off 时连失败轮也不存：只留 reasoningChars", async () => {
    process.env.PROTO_AGENT_TRACE_REASONING = "off";
    const records = await archive("failed");
    expect(text(records)).toBe("");
    expect((records[0] as TraceHeaderRecord).reasoningChars).toBe("先看目录再动手".length);
  });

  // 配置层（`runtime/settings.json`）优先于启动期环境变量：前者改一次就生效，后者要重启。
  it("配置 all 压过环境 off：成功轮也存正文", async () => {
    process.env.PROTO_AGENT_TRACE_REASONING = "off";
    expect(text(await archive("completed", "all"))).toContain("先看目录再动手");
  });

  it("配置 off 压过环境 all：连失败轮也不存", async () => {
    process.env.PROTO_AGENT_TRACE_REASONING = "all";
    expect(text(await archive("failed", "off"))).toBe("");
  });
});

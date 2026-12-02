import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSessionStore, SessionService, type SessionAgent } from "../engine/session/index.js";
import { SESSION_TITLE_MAX, STABLE_AGE_LIMIT } from "../engine/session/service.js";
import { defaultInstruction } from "../engine/job/waiter.js";
import type { JobDefinition } from "../engine/job/types.js";
import { attachmentDir, describeAttachment, mimeForFile } from "../engine/session/attachments.js";
import { appendInbox, consumeInbox, inboxFile, readInbox, saidFile } from "../engine/session/inbox.js";
import type { Session } from "../engine/session/types.js";
import { RuntimeRegistry } from "../engine/runtime/index.js";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";

const roots: string[] = [];

// The turn-prefix includes a platform-control block (with `/api/sessions/<id>/restart`) only when the
// server publishes `PROTO_AGENT_API_BASE`. These tests assert on the prompt's attachment paths, so
// clear it to keep the expectation independent of the ambient deployment that launched vitest.
delete process.env.PROTO_AGENT_API_BASE;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root)));
});

/**
 * 删临时工作区，允许「删的同时还有后台写入」这件事存在。
 *
 * 这些用例里的补发计时器是故意异步的（reoffer 计时器几百毫秒后才去写收件箱），而用例结束时它们
 * 可能还没到点 —— `rm` 删除中途撞上新落盘的文件就抛 ENOTEMPTY（2026-11-01 全量跑红过一次，
 * 单跑不复现）。删到静下来为止，不把这段时序噪音变成一条随机红灯。
 */
async function removeTree(root: string): Promise<void> {
  const until = Date.now() + 5000;
  for (;;) {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

interface FakeRuntimeOptions {
  name?: string;
  resume?: boolean;
  cancel?: boolean;
  /** 'error' emits an agent_error terminal; 'error-after-text' streams an answer then errors; 'never' never settles; 'never-after-text' streams an answer then never settles; 'reasoning' streams thoughts then text; 'empty' completes with no text and no tools; 'tools-only' completes with no text but a tool call; otherwise success. */
  mode?: "success" | "error" | "error-after-text" | "never" | "never-after-text" | "reasoning" | "empty" | "tools-only";
  /** 声明这个运行时支持「插话」（`steer`）；不传则和大多数 CLI 类运行时一样没有这个能力。 */
  steer?: boolean;
  /**
   * 插进去之后这一轮还有没有输出：`true` 模拟模型真的读到了并在回复里顺带说了（判「送达」的正例），
   * 不传则插完就静默（话落在收尾的缝口里，即「插了也不算送达」）。
   */
  steerReplies?: boolean;
  /**
   * `abort()` 永远不返回：模拟适配器的停止卡在 provider 流上（pi-sdk 的 `agentSession.abort()`
   * 是没有上限的 await）。见 issue #18「点击停止无响应」。
   */
  hangOnAbort?: boolean;
  /**
   * 模拟 pi-sdk 的 busy 语义：上一轮还没 settle 时再 send 会抛 `Pi SDK session is busy`。
   *
   * 专门用来证明「平台汇报让位」必须真的 abort runtime，而不是只 abort 平台侧的 controller。
   */
  busyWhileRunning?: boolean;
  /**
   * 哪些轮（从 1 数）会报「我把上下文压了」（`context_compacted`，真实来源是 Claude Code 的
   * `system/compact_boundary`）。用来证明平台会在下一轮把稳定块补回去。
   */
  compactOnTurns?: number[];
  /**
   * `abort()` 永不返回：模拟真实运行时的取消要「等这一轮彻底安静」，而卡在里面的工具不响应取消信号。
   * 用户点停止不能挂在这上面（见 SessionService.abort 的顺序要求）。
   */
  abortHangs?: boolean;
}

/** An event-driven fake runtime: send emits a terminal after a tick. */
function fakeRuntime(options: FakeRuntimeOptions = {}): RuntimeAdapter & { calls: string[]; aborted: string[]; disposed: string[]; contexts: RuntimeContext[]; steered: string[]; releaseAbort: () => void } {
  const calls: string[] = [];
  const aborted: string[] = [];
  let abortGate: Promise<void> | undefined;
  let releaseAbort: () => void = () => undefined;
  const disposed: string[] = [];
  const contexts: RuntimeContext[] = [];
  const records = new Map<string, { session: RuntimeSession; listeners: Set<(event: AgentEvent) => void> }>();

  const runtimeName = options.name ?? "fake";
  /** 还没 settle 的轮次：`busyWhileRunning` 用它模拟 pi-sdk 的 `expectingTurn`。 */
  const activeTurns = new Set<string>();
  const steered: string[] = [];
  let turns = 0;
  const runtime: RuntimeAdapter & { calls: string[]; aborted: string[]; disposed: string[]; contexts: RuntimeContext[]; steered: string[]; releaseAbort: () => void } = {
    name: runtimeName,
    ...(options.steer ? { async steer(_session: RuntimeSession, text: string): Promise<boolean> {
      steered.push(text);
      if (options.steerReplies) {
        const rec = records.get(_session.id);
        setTimeout(() => {
          rec?.listeners.forEach((listener) => listener({ type: "message_delta", text: "顺带说一句：后台任务的结果是成功的。" }));
          rec?.listeners.forEach((listener) => listener({ type: "agent_completed", content: "" }));
        }, 5);
      }
      return true;
    } } : {}),
    async createSession(context: RuntimeContext): Promise<RuntimeSession> {
      calls.push(`create:${context.agentPath}:${context.agentRevision}`);
      contexts.push(context);
      const session: RuntimeSession = { id: `${runtimeName}-session-1`, runtime: runtimeName, agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString() };
      records.set(session.id, { session, listeners: new Set() });
      return session;
    },
    async resumeSession(id: string, _ctx: RuntimeContext): Promise<RuntimeSession> {
      calls.push(`resume:${id}`);
      // Emulate adapter disk persistence: any previously-created session (even one made
      // by a "previous process") can be rehydrated by id.
      let rec = records.get(id);
      if (!rec) {
        const session: RuntimeSession = { id, runtime: "fake", agentPath: "/workspace/demo", agentRevision: "r1", createdAt: new Date().toISOString() };
        records.set(id, { session, listeners: new Set() });
        rec = records.get(id)!;
      }
      return rec.session;
    },
    async send(session: RuntimeSession, input: AgentInput): Promise<void> {
      // pi-sdk 在上一轮没 settle 前会拒绝第二次 send；平台汇报让位必须真的 abort runtime。
      if (options.busyWhileRunning && activeTurns.has(session.id)) throw new Error(`Pi SDK session is busy: ${session.id}`);
      calls.push(`send:${session.id}:${input.text}`);
      activeTurns.add(session.id);
      turns += 1;
      const rec = records.get(session.id)!;
      const emit = (event: AgentEvent): void => rec.listeners.forEach((listener) => listener(event));
      if (options.compactOnTurns?.includes(turns)) emit({ type: "context_compacted", detail: "auto 100000→20000 tokens" });
      setTimeout(() => {
        if (options.mode === "error") {
          emit({ type: "agent_error", message: "Request timed out." });
        } else if (options.mode === "error-after-text") {
          // A wedged stream: the answer arrived in full, then the stream stalled and the adapter's
          // backstop settled the turn as an error. The streamed text must survive that.
          emit({ type: "message_delta", text: "The answer the user " });
          emit({ type: "message_delta", text: "already read." });
          emit({ type: "agent_error", message: "Pi SDK made no progress for 300s (last event: message:text_delta)" });
        } else if (options.mode === "never-after-text") {
          // Same wedge, but the user hits Escape: the abort must keep the text it had streamed.
          emit({ type: "message_delta", text: "Half an answer " });
          emit({ type: "message_delta", text: "before the stall." });
        } else if (options.mode === "reasoning") {
          // A streaming runtime interleaves chain-of-thought with the answer's text deltas.
          emit({ type: "reasoning", text: "SECRET-CHAIN-OF-THOUGHT" });
          emit({ type: "message_delta", text: "reply:" });
          emit({ type: "message_delta", text: "visible" });
          emit({ type: "agent_completed", content: "" });
        } else if (options.mode === "empty") {
          // A model that returns nothing at all: no text, no tools. The adapter still reports
          // completion, which is exactly the case the platform must not record as a success.
          emit({ type: "agent_completed", content: "" });
        } else if (options.mode === "tools-only") {
          // A real multi-step turn that only ran tools: empty prose is legitimate here and must not
          // be mistaken for the empty-reply failure.
          emit({ type: "tool_started", tool: "bash", callId: "c1" });
          emit({ type: "tool_completed", tool: "bash", callId: "c1", output: "ok" });
          emit({ type: "agent_completed", content: "" });
        } else if (options.mode !== "never") {
          emit({ type: "agent_completed", content: `reply:${input.text}` });
        }
        // 除了「一直不结束」的两种模式，其余分支都代表这一轮已经 settle。
        if (options.mode !== "never" && options.mode !== "never-after-text") activeTurns.delete(session.id);
      }, 5);
    },
    subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): () => void {
      const rec = records.get(session.id)!;
      rec.listeners.add(listener);
      return () => rec.listeners.delete(listener);
    },
    async abort(session: RuntimeSession): Promise<void> {
      aborted.push(session.id);
      if (options.abortHangs) return new Promise<void>(() => undefined);
      // 适配器卡死：先不回来（平台侧不能被它拖住）。用例收尾时用 `releaseAbort()` 放行，
      // 否则这一轮会一直挂着，后面的用例跟着受影响。
      if (options.hangOnAbort) { await (abortGate ??= new Promise<void>((resolve) => { releaseAbort = resolve; })); }
      // 真实适配器 abort 后会把在途轮 settle 掉；这里同样让 `expectingTurn` 清零，否则下一次 send 仍 busy。
      if (activeTurns.delete(session.id)) {
        records.get(session.id)?.listeners.forEach((listener) => listener({ type: "run_cancelled" }));
      }
    },
    capabilities() {
      return { sessionResume: options.resume === true, cancel: options.cancel !== false };
    },
    async disposeSession(id: string): Promise<void> {
      disposed.push(id);
      records.delete(id);
    },
    async healthCheck() {
      return true;
    },
    calls,
    aborted,
    disposed,
    contexts,
    steered,
    releaseAbort,
  };
  return runtime;
}

/** Build a store over agents, each owning a real `<root>/<name>` workspace. */
function storeFor(root: string, agents: string[]): FileSessionStore {
  return new FileSessionStore({
    list: async () => {
      const list: SessionAgent[] = [];
      for (const name of agents) {
        await mkdir(path.join(root, name), { recursive: true });
        list.push({ name, root: path.join(root, name) });
      }
      return list;
    },
  });
}

function stubModelConnections() {
  return { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn(), listForRuntime: vi.fn().mockResolvedValue([]) } as unknown as import("../engine/model-connections/store.js").ModelConnectionStore;
}

function serviceFor(root: string, ...runtimes: RuntimeAdapter[]) {
  const registry = new RuntimeRegistry();
  for (const runtime of runtimes) registry.register(runtime);
  return new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections() });
}

/** Poll until a condition holds (a fire-and-forget turn signals progress through side effects). */
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition was never met");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Poll until the session leaves the running state (event-driven execution settles async). */
async function settled(service: SessionService, id: string, timeoutMs = 2000): Promise<Session> {
  const start = Date.now();
  for (;;) {
    const session = await service.get(id);
    if (session.executionStatus !== "running") return session;
    if (Date.now() - start > timeoutMs) throw new Error("execution did not settle");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("SessionService", () => {
  it("creates a platform session bound to one agent revision", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);

    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "abc123", runtime: "fake" });

    expect(session.id).toBeDefined();
    expect(session.runtimeSessionId).toBeUndefined(); // Platform Session 先于 Runtime Session 存在
    expect(session).toMatchObject({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "abc123", runtime: "fake", status: "active" });
    expect(runtime.calls).toEqual([]); // 创建 Platform Session 时不创建 Runtime Session
  });

  it("renames a conversation without touching the runtime session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    const renamed = await service.setTitle(session.id, "  登录超时修复  ");
    expect(renamed.title).toBe("登录超时修复");
    // A title is UI metadata, not Runtime context: renaming must not dispose the live handle.
    expect(runtime.disposed).toEqual([]);
    expect((await service.get(session.id)).title).toBe("登录超时修复");

    // An empty title clears back to the derived label.
    expect((await service.setTitle(session.id, "   ")).title).toBeUndefined();
  });

  it("creates a conversation with an initial title (channels label their sessions up front)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const base = { agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" };

    expect((await service.create({ ...base, title: "  QQ · 你好  " })).title).toBe("QQ · 你好");
    // 空白标题按“没有标题”处理：侧栏继续靠首条消息推导，不落一个空串进去。
    expect((await service.create({ ...base, title: "   " })).title).toBeUndefined();
    // 超长标题在写入时就截断，不靠 setTitle 那条路径兜底。
    expect((await service.create({ ...base, title: "x".repeat(SESSION_TITLE_MAX + 50) })).title).toHaveLength(SESSION_TITLE_MAX);
  });

  it("persists user and assistant messages with a succeeded execution", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    const stored = await settled(service, session.id);

    expect(stored.executionStatus).toBe("succeeded");
    // 由于是第一次执行，会创建新的 Runtime Session，所以 prompt 是投影后的 transcript，
    // 外面再包一层平台每轮固定注入的段（交付附件契约，以及 Agent 自己的资产段）。
    expect(stored.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "hello"],
      ["assistant", expect.stringContaining("用户：\n" + "hello")],
    ]);
    // 验证文件被持久化
    const sessionFile = path.join(root, "demo", "sessions", `${session.id}.json`);
    const fileExists = await readFile(sessionFile, "utf8").then(() => true).catch(() => false);
    expect(fileExists).toBe(true);
  });

  it("streams reasoning to subscribers but never persists it in the transcript", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "reasoning" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    const seen: AgentEvent[] = [];
    const unsubscribe = service.subscribeEvents(session.id, (event) => seen.push(event));
    await service.startSend(session.id, "hello");
    const stored = await settled(service, session.id);
    unsubscribe();

    // Reasoning reaches the live stream (the UI's thinking box shows it for the run)...
    expect(seen.some((event) => event.type === "reasoning")).toBe(true);
    // ...but the transcript keeps only what the Agent answered. Chain-of-thought is never a message,
    // so it cannot be replayed into the next turn's context nor read back out of the session file.
    expect(stored.messages.filter((message) => message.role === "assistant").map((message) => message.text)).toEqual(["reply:visible"]);
    const raw = await readFile(path.join(root, "demo", "sessions", `${session.id}.json`), "utf8");
    expect(raw).not.toContain("SECRET-CHAIN-OF-THOUGHT");
  });

  it("recovers a killed turn's streamed reply from its write-ahead draft", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const agentRoot = path.join(root, "demo");
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    // Simulate the process dying mid-turn: the session is left `running`, and the draft of what the
    // turn had already streamed survives on disk. A `write()` that returned is owned by the kernel,
    // so the process's death cannot take it back — that is exactly what the draft is for.
    const executionId = "exec-crashed";
    const dir = path.join(agentRoot, "sessions");
    const draftFile = path.join(dir, `${session.id}.${executionId}.ndjson`);
    await writeFile(path.join(dir, `${session.id}.json`), JSON.stringify({
      ...session,
      executionStatus: "running",
      activeExecutionId: executionId,
      messages: [{ id: "m1", role: "user", text: "写个方案", status: "running", executionId, createdAt: session.createdAt }],
    }));
    await writeFile(draftFile, [
      JSON.stringify({ type: "reasoning", text: "SECRET-CHAIN-OF-THOUGHT" }),
      JSON.stringify({ type: "message_delta", text: "方案如下：" }),
      JSON.stringify({ type: "message_delta", text: "先做 A" }),
    ].join("\n") + "\n");

    expect(await service.recoverStaleExecutions()).toBe(1);

    const recovered = await service.get(session.id);
    expect(recovered.executionStatus).toBe("failed");
    expect(recovered.lastError).toContain("restart");
    // The reply the user would otherwise never see is now in the transcript...
    expect(recovered.messages.find((message) => message.role === "assistant")).toMatchObject({ text: "方案如下：先做 A", status: "cancelled" });
    // ...and the draft is consumed, not left behind to be folded in twice.
    await expect(readFile(draftFile, "utf8")).rejects.toThrow();
  });

  it("leaves no synthetic reply for an interrupted tool-phase turn, and keeps its evidence in the trace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const agentRoot = path.join(root, "demo");
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    // The dominant real-world kill: pi streams the answer's text only after the tool work, so a turn
    // that dies while it is still reading/editing has a draft full of tools and NO message_delta.
    const executionId = "exec-tools";
    const dir = path.join(agentRoot, "sessions");
    await writeFile(path.join(dir, `${session.id}.json`), JSON.stringify({
      ...session,
      executionStatus: "running",
      activeExecutionId: executionId,
      messages: [{ id: "m1", role: "user", text: "运行时离右边模型框太远了。", status: "running", executionId, createdAt: session.createdAt }],
    }));
    await writeFile(path.join(dir, `${session.id}.${executionId}.ndjson`), [
      JSON.stringify({ type: "agent_started" }),
      JSON.stringify({ type: "reasoning", text: "先看这个下拉组件的宽度" }),
      JSON.stringify({ type: "tool_started", tool: "Read", callId: "c1", input: { path: "RuntimePicker.tsx" } }),
      JSON.stringify({ type: "tool_completed", tool: "Read", callId: "c1", output: "..." }),
      JSON.stringify({ type: "tool_started", tool: "Edit", callId: "c2", input: { file_path: "RuntimePicker.tsx" } }),
    ].join("\n") + "\n");

    expect(await service.recoverStaleExecutions()).toBe(1);

    const recovered = await service.get(session.id);
    // 中断就中断：屏幕上不再补一段「中断前最后思考 / 已执行的工具」的合成自述。它不是 Agent 说过的
    // 话，还把真正的回答挤得更远；这一轮本来就没有回答，就该只剩那条用户消息。
    expect(recovered.messages.filter((message) => message.role === "assistant")).toEqual([]);
    expect(recovered.executionStatus).toBe("failed");
    // 证据不丢：草稿被归档成执行轨迹（思考与工具都在里面），草稿本身被消费掉。
    await expect(readFile(path.join(dir, `${session.id}.${executionId}.ndjson`), "utf8")).rejects.toThrow();
    const trace = await readFile(path.join(dir, "traces", `${session.id}.${executionId}.jsonl`), "utf8");
    expect(trace).toContain("先看这个下拉组件的宽度");
    expect(trace).toContain("RuntimePicker.tsx");
  });

  it("discards the draft once the turn settles, keeping the session directory clean", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const agentRoot = path.join(root, "demo");
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSendAndWait(session.id, "hello");

    const names = await readdir(path.join(agentRoot, "sessions"));
    expect(names.filter((name) => name.endsWith(".ndjson"))).toEqual([]);
    const stored = await service.get(session.id);
    expect(stored.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it("ignores a draft that belongs to another execution and sweeps it as an orphan", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const agentRoot = path.join(root, "demo");
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    // The session was interrupted in `exec-current`, but the only draft on disk is a stale one from
    // `exec-old` — a turn that settled long ago, whose cleanup never ran because the process died.
    const dir = path.join(agentRoot, "sessions");
    const orphan = path.join(dir, `${session.id}.exec-old.ndjson`);
    await writeFile(orphan, `${JSON.stringify({ type: "message_delta", text: "旧内容" })}\n`);
    await writeFile(path.join(dir, `${session.id}.json`), JSON.stringify({
      ...session,
      executionStatus: "running",
      activeExecutionId: "exec-current",
      messages: [{ id: "m1", role: "user", text: "hello", status: "running", executionId: "exec-current", createdAt: session.createdAt }],
    }));

    expect(await service.recoverStaleExecutions()).toBe(1);

    const recovered = await service.get(session.id);
    // An execution id mismatch must not fold an unrelated draft into this turn's reply.
    expect(recovered.messages.some((message) => message.role === "assistant")).toBe(false);
    // The boot sweep still clears the orphan.
    await expect(readFile(orphan, "utf8")).rejects.toThrow();
  });

  it("resumes the runtime session handle and sends through the event stream", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "next");
    await settled(service, session.id);

    // 第一次执行会创建新的 Runtime Session，而不是 resume
    // fakeRuntime 的 createSession 会返回固定的 fake-session-1
    expect(runtime.calls.some((call) => call.startsWith("send:fake-session-1:") && call.includes("用户：\nnext"))).toBe(true);
  });

  it("carries the earlier transcript into every turn for a Runtime that keeps no context of its own", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // sessionResume:false — the codex / *-headless shape: each send starts a fresh process, so the
    // Runtime itself remembers nothing between turns.
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSendAndWait(session.id, "帮我接入 Codex，它现在还不能用。");
    await service.startSendAndWait(session.id, "A");

    const sends = runtime.calls.filter((call) => call.startsWith("send:"));
    // The first exchange must ride along again, or a short reply like "A" reaches the Runtime with
    // nothing to refer to — and reads as an empty task.
    expect(sends[1]).toContain("帮我接入 Codex");
  });

  it("still sends only the new text when the Runtime keeps its own context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ resume: true });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSendAndWait(session.id, "帮我接入 Codex，它现在还不能用。");
    await service.startSendAndWait(session.id, "A");

    const sends = runtime.calls.filter((call) => call.startsWith("send:"));
    // No needless re-send: this Runtime holds the history itself. (The every-turn prefix still rides
    // along; what must not is the earlier transcript.)
    expect(sends[1]).not.toContain("帮我接入 Codex");
    // 用户的话仍由 `[Current Task Context]` 标题划界；工具策略段现在夹在标题与正文之间（
    // 位置实测见 `injection.ts` 的 `injectCore`），所以不能再断言「以用户原话结尾」，
    // 也不能断言「标题后直接就是正文」。
    expect(sends[1]).toContain("[Current Task Context]\n\n");
    // 任务正文回到了消息末尾：策略段在它正前方，不再压在它后面。
    expect(sends[1].trimEnd().endsWith("A")).toBe(true);
  });

  it("pins the reply language right before the user's words, and keeps those words last", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ resume: true });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSendAndWait(session.id, "开头语言不对--定位--方案");
    await service.startSendAndWait(session.id, "ok");

    const sends = runtime.calls.filter((call) => call.startsWith("send:"));
    // 语言提示站在任务正文正前方（生成第一句时它在眼前），但不能把用户原话挤出末尾。
    expect(sends[0]).toContain("## 回答语言");
    expect(sends[0].indexOf("## 回答语言")).toBeGreaterThan(sends[0].indexOf("[Current Task Context]"));
    expect(sends[0].indexOf("## 回答语言")).toBeLessThan(sends[0].indexOf("开头语言不对"));
    expect(sends[0].trimEnd().endsWith("开头语言不对--定位--方案")).toBe(true);
    // 「ok」这轮自己没有语言信号 → 回溯到上一条中文消息，提示照带，不因短回复漏掉。
    expect(sends[1]).toContain("## 回答语言");
  });

  it("states the attachment contract every turn, with the session's own directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    await settled(service, session.id);

    // The Agent has to know where to put a deliverable before it decides to produce one, so this
    // is injected even on turns that attach nothing. 2026-11-12 起这段话不止「交付写哪」：同一个
    // 决策（这件东西归哪档）还包括产物 / 中间件 / 过程记录 / 资产，五档必须一起出现。
    const sent = runtime.calls.find((call) => call.startsWith("send:fake-session-1:"))!;
    expect(sent).toContain("工作区目录规则");
    expect(sent).toContain(path.join(agentRoot, "sessions", "attachments", session.id));
    for (const lesson of ["`artifacts/`", "`tmp/`", "`tasks/`", "`skills/`"]) expect(sent).toContain(lesson);
    // 承诺了「写这里」就得真有这个目录：bash 的 cp、python 的 open、shell 重定向都不会替它建父目录，
    // 只有 write 这类工具会。缺了它，Agent 的第一条交付命令就白挨一次 ENOENT。
    await expect(readdir(attachmentDir(agentRoot, session.id))).resolves.toEqual([]);
  });

  it("records an uploaded attachment on the user message and names it by absolute path", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await mkdir(attachmentDir(agentRoot, session.id), { recursive: true });
    await writeFile(path.join(attachmentDir(agentRoot, session.id), "需求.md"), "# 需求");
    const attachment = (await describeAttachment(agentRoot, session.id, "需求.md", { direction: "in", name: "需求.md" }))!;

    await service.startSend(session.id, "看看这个", [attachment]);
    const stored = await settled(service, session.id);

    expect(stored.messages[0]?.attachments).toEqual([attachment]);
    const sent = runtime.calls.find((call) => call.startsWith("send:fake-session-1:"))!;
    expect(sent).toContain(path.join(agentRoot, "sessions", "attachments", session.id, "需求.md"));
    // The old field stored a url here, which the Agent's read tool cannot open.
    expect(sent).not.toContain("/api/sessions");
  });

  it("surfaces unreferenced files in the attachment directory as produced attachments", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    // What a Runtime does with the deliverable directory it was told about.
    await mkdir(attachmentDir(agentRoot, session.id), { recursive: true });
    await writeFile(path.join(attachmentDir(agentRoot, session.id), "报告.docx"), "x");

    await service.startSend(session.id, "写一份报告");
    const stored = await settled(service, session.id);

    expect(stored.messages.at(-1)?.attachments).toEqual([
      { id: "报告.docx", name: "报告.docx", mime: mimeForFile("报告.docx"), size: 1, direction: "out" },
    ]);
  });

  it("does not re-report a file that a message already carries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await mkdir(attachmentDir(agentRoot, session.id), { recursive: true });
    await writeFile(path.join(attachmentDir(agentRoot, session.id), "报告.docx"), "x");

    await service.startSend(session.id, "写一份报告");
    const first = await settled(service, session.id);
    expect(first.messages.at(-1)?.attachments).toHaveLength(1);

    await service.startSend(session.id, "再改一下");
    const second = await settled(service, session.id);
    expect(second.messages.at(-1)?.attachments).toBeUndefined();
  });

  it("re-reports a deliverable the Agent rewrote in place", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await mkdir(attachmentDir(agentRoot, session.id), { recursive: true });
    const deliverable = path.join(attachmentDir(agentRoot, session.id), "报告.docx");
    await writeFile(deliverable, "x");

    await service.startSend(session.id, "写一份报告");
    const first = await settled(service, session.id);
    expect(first.messages.at(-1)?.attachments).toHaveLength(1);

    // 同一个名字、新内容（评审回来改出的 v2）：文件名没变，但聊天里必须再出一次卡片——否则用户
    // 在回复里只看到一句路径，拿到的还是第一版。
    const revised = "v2：改过的稿子";
    await writeFile(deliverable, revised);
    await service.startSend(session.id, "按评审改一下");
    const second = await settled(service, session.id);
    expect(second.messages.at(-1)?.attachments).toEqual([
      { id: "报告.docx", name: "报告.docx", mime: mimeForFile("报告.docx"), size: Buffer.byteLength(revised), direction: "out" },
    ]);
  });

  it("prepends the agent.md sections marked gene:start/end, and never stores them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(agentRoot, { recursive: true });
    await writeFile(path.join(agentRoot, "agent.md"), "# Demo\n\n<!-- gene:start -->\nCORE-DIRECTIVE\n<!-- gene:end -->\n\n## Later\nunmarked text\n", "utf8");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    const stored = await settled(service, session.id);

    // The marked region leads the turn inside explicit section headers, ahead of the task context.
    const sent = runtime.calls.find((call) => call.startsWith("send:"));
    expect(sent).toContain("[Self-Evolution Gene]");
    expect(sent).toContain("CORE-DIRECTIVE");
    expect(sent).toContain("[Current Task Context]");
    expect(sent).not.toContain("unmarked text"); // only what agent.md marked is re-injected
    // ...while the stored transcript keeps only the user's own words（外加平台写进消息的那句开场）。
    expect(stored.messages[0].text).toBe("hello");
  });

  it("prefers gene.md as the whole gene, and never merges the agent.md markers on top of it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(agentRoot, { recursive: true });
    await writeFile(path.join(agentRoot, "agent.md"), "# Demo\n\n<!-- gene:start -->\nOLD-INLINE-GENE\n<!-- gene:end -->\n", "utf8");
    await writeFile(path.join(agentRoot, "gene.md"), "<!-- gene:start -->\nGENE-FILE-BODY\n<!-- gene:end -->\n", "utf8");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    await settled(service, session.id);

    const sent = runtime.calls.find((call) => call.startsWith("send:"));
    expect(sent).toContain("GENE-FILE-BODY");
    expect(sent).not.toContain("OLD-INLINE-GENE");
  });

  it("injects an unmarked gene.md in full, notes and all", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(agentRoot, { recursive: true });
    await writeFile(path.join(agentRoot, "gene.md"), "1 只认现场\n2 说人话\n", "utf8");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    await settled(service, session.id);

    const sent = runtime.calls.find((call) => call.startsWith("send:"));
    expect(sent).toContain("[Self-Evolution Gene]");
    expect(sent).toContain("2 说人话");
  });

  it("lists the Agent's Skills from the skills/ directory on every turn", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "skills", "alpha"), { recursive: true });
    await mkdir(path.join(agentRoot, "skills", "beta"), { recursive: true });
    await mkdir(path.join(agentRoot, "skills", "_spec"), { recursive: true }); // no SKILL.md → not a Skill
    await writeFile(path.join(agentRoot, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: 做 alpha 的事\n---\n\n# Alpha\n", "utf8");
    await writeFile(path.join(agentRoot, "skills", "beta", "SKILL.md"), "# Beta\n(no frontmatter)\n", "utf8");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hi");
    await settled(service, session.id);

    const sent = runtime.calls.find((call) => call.startsWith("send:"));
    expect(sent).toContain("当前可用能力");
    expect(sent).toContain("`alpha` — 做 alpha 的事"); // frontmatter description
    expect(sent).toContain("`beta`"); // no frontmatter → name only
    expect(sent).not.toContain("_spec"); // a directory without SKILL.md is not listed
  });

  it("re-sends memory and skills only when they changed — a resuming Runtime already has last turn's copy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "skills", "alpha"), { recursive: true });
    await mkdir(path.join(agentRoot, "memory"), { recursive: true });
    await writeFile(path.join(agentRoot, "gene.md"), "GENE-LINE\n", "utf8");
    await writeFile(path.join(agentRoot, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: 做 alpha 的事\n---\n", "utf8");
    await writeFile(path.join(agentRoot, "memory", "MEMORY.md"), "HOT-ONE\n", "utf8");
    const runtime = fakeRuntime({ resume: true });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });
    const sent = (): string[] => runtime.calls.filter((call) => call.startsWith("send:"));

    await service.startSend(session.id, "一");
    await settled(service, session.id);
    await service.startSend(session.id, "二");
    await settled(service, session.id);

    expect(sent()[0]).toContain("HOT-ONE");
    expect(sent()[0]).toContain("当前可用能力");
    // 第二轮：块还在 Runtime 的上下文里，不重发——但公理与环境一轮都不能缺。
    expect(sent()[1]).not.toContain("HOT-ONE");
    expect(sent()[1]).not.toContain("当前可用能力");
    expect(sent()[1]).toContain("GENE-LINE");
    expect(sent()[1]).toContain("## 环境（每轮）");

    // 轮内写了记忆：下一轮必须补上最新版，否则 Agent 自己刚记的东西自己看不见。
    await writeFile(path.join(agentRoot, "memory", "MEMORY.md"), "HOT-TWO\n", "utf8");
    await service.startSend(session.id, "三");
    await settled(service, session.id);
    expect(sent()[2]).toContain("HOT-TWO");
    expect(sent()[2]).not.toContain("HOT-ONE");
  });

  it("re-sends the stable block once after the Runtime compacts its own context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "skills", "alpha"), { recursive: true });
    await mkdir(path.join(agentRoot, "memory"), { recursive: true });
    await writeFile(path.join(agentRoot, "gene.md"), "GENE-LINE\n", "utf8");
    await writeFile(path.join(agentRoot, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: 做 alpha 的事\n---\n", "utf8");
    await writeFile(path.join(agentRoot, "memory", "MEMORY.md"), "HOT-ONE\n", "utf8");
    // 第一轮就跑一次压缩（auto compact）：之后模型眼前的对话只剩摘要，注入正文也跟着丢了。
    const runtime = fakeRuntime({ resume: true, compactOnTurns: [1] });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });
    const sent = (): string[] => runtime.calls.filter((call) => call.startsWith("send:"));

    await service.startSend(session.id, "一");
    await settled(service, session.id);
    await service.startSend(session.id, "二");
    await settled(service, session.id);
    await service.startSend(session.id, "三");
    await settled(service, session.id);

    // 压缩后的那一轮：块必须回来，并且告诉它「你眼前的对话已经不是原来的对话」。
    expect(sent()[1]).toContain("HOT-ONE");
    expect(sent()[1]).toContain("当前可用能力");
    expect(sent()[1]).toContain("## 上下文已压缩");
    // 补发**一次**就够：下一轮块又在了，重发会变成每轮 4K 的固定税。
    expect(sent()[2]).not.toContain("HOT-ONE");
    expect(sent()[2]).not.toContain("## 上下文已压缩");
    expect(sent()[2]).toContain("GENE-LINE");
  });

  it("re-sends the stable block alone, every STABLE_AGE_LIMIT turns, when the Runtime reports nothing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "memory"), { recursive: true });
    await writeFile(path.join(agentRoot, "gene.md"), "GENE-LINE\n", "utf8");
    await writeFile(path.join(agentRoot, "memory", "MEMORY.md"), "HOT-ONE\n", "utf8");
    // 静默的 Runtime（ACP 系没有 compact 通知）：平台只能靠轮数兜底。
    const runtime = fakeRuntime({ resume: true });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });
    const sent = (): string[] => runtime.calls.filter((call) => call.startsWith("send:"));

    for (let turn = 1; turn <= STABLE_AGE_LIMIT + 1; turn++) {
      await service.startSend(session.id, `第${turn}轮`);
      await settled(service, session.id);
    }

    for (let turn = 1; turn <= STABLE_AGE_LIMIT + 2; turn++) {
      await service.startSend(session.id, `第${turn}轮`);
      await settled(service, session.id);
    }

    // 第一次带过之后，第 2 轮起就不再重发；到第 STABLE_AGE_LIMIT + 1 轮才兜底补一次。
    const resent = sent().findIndex((text, index) => index > 0 && text.includes("HOT-ONE"));
    expect(resent).toBe(STABLE_AGE_LIMIT + 1);
    // 兜底补发要说明「这是定期补发」：平台并不知道它内部发生了什么，所以只能让模型自己核现场。
    expect(sent()[resent]).toContain("## 定期补发");
    // 但**不能**冒充「刚压缩过」：平台没收到压缩信号。
    expect(sent()[resent]).not.toContain("## 上下文已压缩");
  });

  it("re-sends the memory block when the budget changed, so a settings edit is live next turn", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "memory"), { recursive: true });
    await writeFile(path.join(agentRoot, "gene.md"), "GENE-LINE\n", "utf8");
    // 两行记忆：小上限下只能看到第一行，改大之后第二行必须出现。
    await writeFile(path.join(agentRoot, "memory", "MEMORY.md"), "LINE-ONE\nLINE-TWO\n", "utf8");
    // 上限每回合从设置重新解析 —— 所以改设置不能等 30 轮才生效。
    let hot = 8;
    const runtime = fakeRuntime({ resume: true });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({
      store: storeFor(root, ["demo"]),
      runtimes: registry,
      modelConnections: stubModelConnections(),
      settings: { memoryBudgets: async () => ({ hot, index: 2400 }) },
    });
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });
    const sent = (): string[] => runtime.calls.filter((call) => call.startsWith("send:"));

    await service.startSend(session.id, "一");
    await settled(service, session.id);
    await service.startSend(session.id, "二");
    await settled(service, session.id);
    // 内容没变、上限也没变：第二轮不重发。
    expect(sent()[0]).toContain("LINE-ONE");
    expect(sent()[0]).not.toContain("LINE-TWO");
    expect(sent()[1]).not.toContain("LINE-ONE");

    hot = 2400;
    await service.startSend(session.id, "三");
    await settled(service, session.id);
    // 上限变了 → 注入正文变了 → 必须重发，不能等 30 轮兜底。
    expect(sent()[2]).toContain("LINE-TWO");
  });

  it("adds no Agent-asset section when the Agent has neither agent.md nor Skills", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    await settled(service, session.id);

    const sent = runtime.calls.find((call) => call.startsWith("send:fake-session-1:"))!;
    expect(sent).not.toContain("[Self-Evolution Gene]");
    expect(sent).not.toContain("当前可用能力");
    expect(sent).toContain("用户：\nhello");
  });

  it("marks an agent_error terminal as failed with the reason — never a silent empty success", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "error" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "在哪个文件里配置的");
    const stored = await settled(service, session.id);

    expect(stored.executionStatus).toBe("failed");
    expect(stored.lastError).toContain("Request timed out.");
    expect(stored.messages.filter((message) => message.role === "assistant")).toHaveLength(0); // no fabricated empty reply
    expect(stored.messages[0]).toMatchObject({ role: "user", status: "failed" });
  });

  it("keeps the answer a stalled turn already streamed, instead of dropping it on the error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "error-after-text" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "讲一下");
    const stored = await settled(service, session.id);

    expect(stored.executionStatus).toBe("failed");
    expect(stored.lastError).toContain("no progress");
    const assistant = stored.messages.find((message) => message.role === "assistant");
    expect(assistant).toMatchObject({ text: "The answer the user already read.", status: "failed" });
  });

  it("reports a totally empty completion as a failure instead of a silent success", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // The Runtime still emits `agent_completed`; the platform must not read "no content" as "done".
    const runtime = fakeRuntime({ mode: "empty" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "ok, 开干");
    const stored = await settled(service, session.id);

    expect(stored.executionStatus).toBe("failed");
    expect(stored.lastError).toContain("模型返回空内容");
    expect(stored.messages.filter((message) => message.role === "assistant")).toHaveLength(0); // no blank assistant bubble
    expect(stored.messages[0]).toMatchObject({ role: "user", status: "failed" });
  });

  it("still completes a tool-only turn whose reply has no prose", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // "No text" is not the same as "nothing happened": a turn that ran tools is a real turn and the
    // empty-reply guard must not turn it into a failure.
    const runtime = fakeRuntime({ mode: "tools-only" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "跑一下");
    const stored = await settled(service, session.id);

    expect(stored.executionStatus).toBe("succeeded");
    expect(stored.lastError).toBeUndefined();
    expect(stored.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it("refuses concurrent sends while an execution is running", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "first");
    await expect(service.startSend(session.id, "second")).rejects.toThrow("Session is busy");
    // Stop the "never" turn before teardown: otherwise its runtime-session write races the temp-dir
    // removal (the turn is fire-and-forget by design).
    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("cancels the runtime and marks the session cancelled on abort", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "abc123", runtime: "fake" });

    await service.startSend(session.id, "hello");
    await new Promise((resolve) => setTimeout(resolve, 20)); // let execute() reach the runtime
    
    // 先获取最新的 session 状态，因为 runtimeSessionId 在第一次执行时会被设置
    const latestSession = await service.get(session.id);
    const aborted = await service.abort(session.id);

    // 如果 runtimeSessionId 存在，应该会被取消
    if (latestSession.runtimeSessionId) {
      expect(runtime.aborted).toEqual([latestSession.runtimeSessionId]);
    } else {
      expect(runtime.aborted).toEqual([]);
    }
    expect(aborted.status).toBe("aborted");
    const stored = await service.get(session.id);
    expect(stored.executionStatus).toBe("cancelled");
  });

  it("stops the session even when the runtime's abort never returns (issue #18)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // 现场：provider 的流挂死，适配器的 abort 就一直 await 着不返回。平台侧不该跟着一起卡住——
    // 否则用户点「停止」看到的是一动不动（没有状态变化、没有响应），模型那边却还在继续输出。
    const runtime = fakeRuntime({ mode: "never", hangOnAbort: true });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    await new Promise((resolve) => setTimeout(resolve, 20)); // 让这一轮真正跑到运行时上

    const seen: string[] = [];
    const unsubscribe = service.subscribeStatus((next) => { if (next.id === session.id) seen.push(next.executionStatus); });

    const startedAt = Date.now();
    const aborted = await service.abort(session.id);
    const elapsed = Date.now() - startedAt;

    // 界面靠 `status` 事件立刻变成「已停止」，HTTP 停止请求也在有界时间内返回（不会被适配器拖死）。
    expect(seen).toContain("cancelled");
    expect(aborted.status).toBe("aborted");
    expect(elapsed).toBeLessThan(3_000);
    // 平台照样真的去停了运行时（只是不等它确认）。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runtime.aborted.length).toBe(1);
    expect((await service.get(session.id)).executionStatus).toBe("cancelled");
    unsubscribe();

    // 收尾：放行那个卡住的适配器，让这一轮真的结束，别把挂着的回合留给后面的用例。
    runtime.releaseAbort();
    expect((await settled(service, session.id)).executionStatus).toBe("cancelled");
  });

  it("stops the turn even when the Runtime never confirms it stopped", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // pi 的 `AgentSession.abort()` 是「请求取消 + await waitForIdle」：一轮卡在不响应取消的工具里时它永不返回。
    // 曾经平台就等在这里，于是点停止后 controller 不 abort、状态不写 cancelled、界面一直显示运行中。
    const runtime = fakeRuntime({ mode: "never", abortHangs: true });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "abc123", runtime: "fake" });

    await service.startSend(session.id, "hello");
    await new Promise((resolve) => setTimeout(resolve, 20));

    const started = Date.now();
    const stopped = await service.abort(session.id);
    // 平台侧取消不等运行时：界面几百毫秒内就能变回空闲。
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(stopped.status).toBe("aborted");
    expect((await service.get(session.id)).executionStatus).toBe("cancelled");
    // 通知仍然发出去了——只是不等它的结果。
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runtime.aborted).toHaveLength(1);
    // 而且会话立刻可用：不是「停止无响应 + Session is busy」两连。
    await expect(service.startSend(session.id, "again")).resolves.toBeTruthy();

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("accepts the next message when the abort lands before the turn reaches the runtime", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // A turn "prepares" while the platform is still assembling its prompt. Hold it exactly there, so
    // the abort lands where it did in the wild: after `startSend` returned, before `awaitTurn` ever
    // registered a listener. An AbortSignal never replays `abort`, so that turn used to wait on a dead
    // Runtime forever, keep its registry slot, and reject the user's next message with
    // "Session is busy" — while the UI showed the Session as idle.
    let release: () => void = () => undefined;
    let reachedPreparation: () => void = () => undefined;
    const preparing = new Promise<void>((resolve) => { release = resolve; });
    const inPreparation = new Promise<void>((resolve) => { reachedPreparation = resolve; });
    const runtime = fakeRuntime({ mode: "never" });
    runtime.getModelContextLimit = async () => { reachedPreparation(); await preparing; return 100_000; };
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake", model: "fake-model" });

    await service.startSend(session.id, "first");
    await inPreparation;
    const aborted = await service.abort(session.id);
    expect(aborted.executionStatus).toBe("cancelled");
    release();
    await new Promise((resolve) => setTimeout(resolve, 20)); // the stopped turn unwinds

    // The stopped turn never reached the Runtime: sending it anyway is what left an orphaned child
    // process behind (a Runtime turn nobody waits for).
    expect(runtime.calls.some((call) => call.includes("first"))).toBe(false);
    // ...and it must stop claiming the Session and keep the door shut.
    const stored = await service.get(session.id);
    expect(stored.activeExecutionId).toBeUndefined();
    await service.startSend(session.id, "second");
    await waitFor(() => runtime.calls.some((call) => call.includes("second")));
  });

  it("takes the session over when the stopped turn never unwinds", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // The Runtime ignores the abort (here: the preparation gate never opens), so the stopped turn
    // can never release its slot on its own. Waiting forever would leave the user with a Session that
    // looks idle and refuses every message — the state that used to need a server restart.
    let reachedPreparation: () => void = () => undefined;
    const inPreparation = new Promise<void>((resolve) => { reachedPreparation = resolve; });
    const runtime = fakeRuntime({ mode: "never" });
    runtime.getModelContextLimit = async () => { reachedPreparation(); return new Promise<number>(() => undefined); };
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake", model: "fake-model" });

    await service.startSend(session.id, "first");
    await inPreparation;
    await service.abort(session.id);

    await expect(service.startSend(session.id, "second")).resolves.toBeTruthy();
  });

  it("never loses the user message when abort races the send's first persist", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const base = storeFor(root, ["demo"]);
    // The wild race: the send request has pushed the user message but its `store.update` is still in
    // flight; the abort request reads the old file (no message), then writes it back after the send's
    // write completes — silently erasing the message the user just sent. Hold the first update open
    // so the abort deterministically reads the pre-send file.
    const store = Object.create(base) as typeof base;
    store.update = async (session: Session) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await base.update(session);
    };
    const registry = new RuntimeRegistry();
    registry.register(fakeRuntime({ mode: "never" }));
    const service = new SessionService({ store, runtimes: registry, modelConnections: stubModelConnections() });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    const sending = service.startSend(session.id, "hello");
    await new Promise((resolve) => setTimeout(resolve, 10)); // let the send reach its delayed update
    await service.abort(session.id);
    await sending;

    const stored = await service.get(session.id);
    expect(stored.messages.some((message) => message.role === "user" && message.text === "hello")).toBe(true);
  });

  it("keeps the answer a wedged turn had streamed when the user aborts it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never-after-text" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "abc123", runtime: "fake" });

    await service.startSend(session.id, "讲一下");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service.abort(session.id);

    const stored = await service.get(session.id);
    expect(stored.executionStatus).toBe("cancelled");
    expect(stored.messages.find((message) => message.role === "assistant")).toMatchObject({ text: "Half an answer before the stall.", status: "cancelled" });
  });

  it("does not grow a duplicate bubble when an aborted turn replays the previous reply", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime({ mode: "never-after-text" }));
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    // Runtime resumption can replay the previous assistant message as this turn's only output.
    const seeded = await storeFor(root, ["demo"]).get(session.id);
    await storeFor(root, ["demo"]).update({
      ...seeded!,
      messages: [{ id: "old-reply", role: "assistant", text: "Half an answer before the stall.", status: "completed", createdAt: new Date().toISOString() }],
    });

    await service.startSend(session.id, "again");
    await new Promise((resolve) => setTimeout(resolve, 30)); // let the replay reach the turn log
    await service.abort(session.id);

    const stored = await service.get(session.id);
    expect(stored.messages.filter((message) => message.role === "assistant" && message.text.trim() === "Half an answer before the stall.")).toHaveLength(1);
  });

  it("runs a platform-initiated turn without inventing a user message", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSystemTurn(session.id, "服务已重启，请检测部署");
    const stored = await settled(service, session.id);

    // The instruction drives the Runtime but is not stored as a user turn...
    expect(stored.messages.filter((message) => message.role === "user")).toHaveLength(0);
    // ...so the only thing the user sees is the Agent's own reply.
    expect(stored.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(runtime.calls.some((call) => call.includes("服务已重启，请检测部署"))).toBe(true);
  });

  it("queues a system turn while the user is talking, then speaks once the session is idle", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    // 补发延迟压到 5ms：这条用例验证的是「延后一回合」，不是等待本身。
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "用户正在说的事");
    // 后台任务在这一轮跑着的时候结束：它不是报错，而是排进收件箱。
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束（退出码 0）" });

    const queued = await service.get(session.id);
    // 补发项不落在会话快照里，而是独立的收件箱文件：会话快照是整份覆盖写，回合结束时会被旧快照
    // 回写一次，把刚攒进去的回报静默抹掉。
    const pending = await readInbox(queued.agentRoot, queued.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.instruction).toBe("汇报后台任务结果");
    // 这一轮没有被打断；对话里也不塞平台占位行（那不是 Agent 说的话，只是噪音）——
    // 界面上什么都不出现，Agent 下一轮顺带说。
    expect(queued.executionStatus).toBe("running");
    expect(queued.messages.some((message) => message.text.startsWith("⏳"))).toBe(false);

    // 用户按停止：这一轮到此为止，排着的补发也一起压住——不许 2 秒后自己另开一轮
    // （现场就是「点了停止还在想」，见 runtime/designs/stop-mute.design.yaml）。
    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runtime.calls.some((call) => call.includes("汇报后台任务结果"))).toBe(false);

    // 等他下一次开口：结果不丢，跟着这一轮一起说。
    await service.startSend(session.id, "用户接着说");
    await waitFor(() => runtime.calls.some((call) => call.includes("汇报后台任务结果") && call.includes("用户接着说")));
    // 收件箱这时还不删：这一轮随时可能被他下一句话挤掉，一句都没说出去就删等于永久丢汇报。
    expect(await readInbox(queued.agentRoot, queued.id)).toHaveLength(1);
    // 他一开口，「别说」就解除了（否则往后的后台结果全都只能等他说下一句）。
    const unmuteBy = Date.now() + 500;
    let unmuted = false;
    while (!unmuted && Date.now() < unmuteBy) {
      const now = await readInbox(queued.agentRoot, queued.id);
      unmuted = now.length > 0 && now.every((item) => !item.muted);
      if (!unmuted) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(unmuted).toBe(true);

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("keeps the session quiet when a job result lands right after a stop", async () => {
    // 现场（Agent学院 24e68f42）：用户停掉自己那一轮 2 秒后，平台又自动开一轮汇报，跑了 46 秒，
    // 他只能再停一次。停止必须是「这个会话现在别自己开口」，不是「只停这一轮」——包括停之后才到的结果。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "用户正在说的事");
    await service.abort(session.id);
    // 停完之后后台任务才结束（真实回调就这条路径：空闲也先排队，deferIdle）。
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束（退出码 0）", deferIdle: true });

    // 补发计时器的 12 个间隔都没到，就开不出新轮。
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);

    // 他一开口就恢复：这条结果跟着这一轮说。
    await service.startSend(session.id, "用户接着说");
    await waitFor(() => runtime.calls.some((call) => call.includes("汇报后台任务结果") && call.includes("用户接着说")));
    await service.abort(session.id);
  });

  it("stops retrying a report that keeps failing, and says so once", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // 一个永远说不出话的模型：汇报轮每次都“成功返回空回复”，按失败处理。
    const runtime = fakeRuntime({ mode: "empty" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 40 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束（退出码 0）", createdAt: new Date().toISOString() }]);

    // 直接起一轮平台汇报：失败后重试（间隔就是上面压短的 5ms，生产是 8s/16s）。
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束（退出码 0）" });

    const attempts = (): number => runtime.calls.filter((call) => call.includes("汇报后台任务结果")).length;

    // 重试期间又有一件后台任务结束：它一次都还没试过，是**另一笔账**——不能被前一批的三次失败
    // 一起收口（那等于静默丢掉一条刚发生的汇报）。等到第 2 次尝试，说明第 1 次已经失败、预算的
    // 那一批已经定下来了，这时落盘才是「后来者」。
    // 上限给到 5s：重试间隔总共 5ms 级，但机器在跑全量测试时一次调度就可能慢上百毫秒。
    const retrying = Date.now() + 5000;
    while (attempts() < 2 && Date.now() < retrying) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(attempts()).toBeGreaterThanOrEqual(2);
    await appendInbox(session.agentRoot, session.id, [{ id: "deploy-1", instruction: "汇报部署结果", notice: "后台任务「部署」已结束", createdAt: new Date().toISOString() }]);

    const deadline = Date.now() + 3000;
    let latest = await service.get(session.id);
    while (!(latest.lastError ?? "").includes("没能说出口") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      latest = await service.get(session.id);
    }

    // 到顶就停：留一句看得见的真话，而不是把同一段错误无限刷进对话。
    expect(latest.lastError).toContain("没能说出口");
    expect(latest.lastError).toContain("后台任务「打包」已结束");
    // 新到的那件不在这一批里：它没被一起写进「没能说出口」，也没被一起清掉。
    expect(latest.lastError).not.toContain("后台任务「部署」已结束");
    // 结清而不是留在盘上：留着只会被下一次兜底对账捞起来再试一遍。
    const left = await readInbox(session.agentRoot, session.id);
    expect(left.some((item) => item.id === "report-1")).toBe(false);
    expect(left.some((item) => item.id === "deploy-1") || runtime.calls.some((call) => call.includes("汇报部署结果"))).toBe(true);
    expect(attempts()).toBe(3);

    // 再等一会儿也不会多出第四次：放弃是终态，不是又一个重试间隔。
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(attempts()).toBe(3);
  });

  it("carries a pending report inside the user's own turn, and keeps it until it has been said twice", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    // 用户那一轮还在说的时候后台任务结束了：落盘 + 内存标记，等这一轮收尾。
    await service.startSend(session.id, "用户正在说的事");
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束" });

    // 用户接着说下一句：这一轮自己就把待汇报带上（不必等「下次空闲」专门开一轮）。
    await service.abort(session.id);
    const before = await readInbox(session.agentRoot, session.id);
    expect(before).toHaveLength(1);
    await service.startSend(session.id, "用户接着说");
    await waitFor(() => runtime.calls.some((call) => call.includes("用户接着说") && call.includes("汇报后台任务结果")));

    // 用户那一轮说完了：这句话确实进过一轮上下文，但平台验不了他到底提没提——只记一次「提过」，留着。
    await settled(service, session.id).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const carried = await readInbox(session.agentRoot, session.id);
    expect(carried).toHaveLength(1);
    expect(carried[0]?.offers).toBe(1);

    // 也不马上再说一遍：刚进过上下文，下一次机会是用户再开口，兜底才等 8 倍延迟（这里 40 秒）。
    const sends = runtime.calls.filter((call) => call.startsWith("send:")).length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(runtime.calls.filter((call) => call.startsWith("send:")).length).toBe(sends);
  });

  it("does not repeat a report a few seconds after the user's own turn already said it", async () => {
    // 现场：一个补发计时器已经排上了（后台任务刚结束），用户在它到点前先开口，这一轮把结果顺手说了。
    // 那个计时器要是照旧到点开轮，用户刚读完的同一件事会很快又冒一遍。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 40 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束", deferIdle: true });
    await service.startSend(session.id, "先说我这句");
    await settled(service, session.id);
    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);

    // 原来那个 40ms 的计时器已经被换成长延迟（8 倍）：再等三个间隔也不会多出一轮。
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);
  });

  it("drops a report from the inbox only after the platform turn actually said it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "用户第一句");
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束" });
    // 用户这一轮自己说完（不按停止）→ 补发随后开跑。
    await settled(service, session.id);

    // 这一轮真的说完 → 收件箱清空；说的过程中它一直在盘上。
    const deadline = Date.now() + 2000;
    let remaining = await readInbox(session.agentRoot, session.id);
    while (remaining.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      remaining = await readInbox(session.agentRoot, session.id);
    }
    expect(remaining).toHaveLength(0);
    expect(runtime.calls.some((call) => call.includes("汇报后台任务结果"))).toBe(true);
  });

  it("does not queue a second copy when the session gets busy in the middle of a drain", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);

    // 补发读完收件箱、正要开跑的那一瞬用户开口了：这条本来就在盘上，不能再追加一份。
    await service.startSend(session.id, "用户抢先说了一句");
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束", inboxIds: ["report-1"] });
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("opens exactly one turn when two callers ask at the same instant", async () => {
    // 现场：同一会话的两个后台任务同时结束，等待器在同一刻叫醒两次。以前两条路都过了「空闲」检查，
    // 后一个把前一个的执行槽位覆盖掉——前一轮的 `settled` 永远不 resolve，任何 `awaitIdle` 都卡死。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await Promise.all([service.startSystemTurn(session.id, "第一件后台任务"), service.startSystemTurn(session.id, "第二件后台任务")]);
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));

    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);
    // 没抢到的那件没有丢：第一件先落盘开了轮，第二件也落盘等这一轮收尾（同一个事件被叫醒两次，
    // 收件箱里就该两条指令——宁可多说一遍，不可让某一次叫醒只活在调用参数里）。
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(2);

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("stays silent for inbox items that another turn already said", async () => {
    // 补发从读到开跑之间隔着几次读盘。盘上已经空了就说明这几件事刚被别的回合顺手说掉：
    // 再开一轮就是把同一件事说第二遍。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "success" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSystemTurn(session.id, "汇报后台任务结果", { inboxIds: ["report-1"] });

    expect(runtime.calls.some((call) => call.startsWith("send:"))).toBe(false);
    expect(service.activeExecutionId(session.id)).toBeUndefined();
  });

  it("steers the running turn but keeps the report queued when the turn never speaks again", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never", steer: true });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "用户正在说的事");
    // 等这一轮真的把指令交给 Runtime：活句柄是那时才登记上的（看不到句柄就没有插话可插）。
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束（退出码 0）" });

    // 插话就是把那条事实原样递进去：不包装、不劝、不教怎么说话（2026-11-07 简化定稿）。
    expect(runtime.steered).toHaveLength(1);
    expect(runtime.steered[0]).toBe("汇报后台任务结果");
    // 但它只是把话塞进了输入队列：这一轮之后一个字都没说（`never`），就不能算送达——
    // 那句话可能落在收尾的缝口里、模型根本没再思考过，所以落盘记录必须留着。
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);

    // 这一轮永远不会再说：他按停止。记录必须留着（插话不算送达），但也**不能**停完 2 秒后又自己开一轮。
    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runtime.calls.some((call) => call.includes("汇报后台任务结果"))).toBe(false);
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);

    // 他下一次开口：这条没送达的事实跟着新一轮走。
    await service.startSend(session.id, "用户接着说");
    await waitFor(() => runtime.calls.some((call) => call.includes("汇报后台任务结果") && call.includes("用户接着说")));
    // 还没说出口就不删：记录留到它真的说完为止，删早了就是永久丢。
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);
    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("steers the plain one-line fact, and only after it, says one thing about it", async () => {
    // 2026-11-07 定稿：插话只递一行事实。此前它后面还跟着「不许调工具、只回已结清、接着上一条说」，
    // 那些句子把插话变成「丢下活、当场收尾」（实盘：三条长回合插话后 4～21 秒停住）。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never", steer: true });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    const job: JobDefinition = {
      id: "job-1",
      agent: "demo",
      sessionId: session.id,
      title: "打包",
      wait: {},
      expiresAt: "2026-11-07T09:00:00.000Z",
      enabled: true,
      createdAt: "2026-11-07T08:00:00.000Z",
      origin: "agent",
    };
    const instruction = defaultInstruction(job, "exit", "退出码 0", { exitCode: 0 });
    expect(instruction).toBe("【后台任务】打包：结束（退出码 0）；别重跑");

    await service.startSend(session.id, "用户正在说的事");
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));
    await service.startSystemTurn(session.id, instruction, { notice: "后台任务「打包」已结束（退出码 0）" });

    expect(runtime.steered).toHaveLength(1);
    expect(runtime.steered[0]).toBe(instruction);
    // 那几句「怎么说」不能爬回来：它们就是让模型收尾的指令。
    for (const gone of ["已结清", "不要调用任何工具", "别另起一段", "接着你上一条回复"]) {
      expect(runtime.steered[0]).not.toContain(gone);
    }
    // 插进这一轮 ≠ 说过了、也没把这一轮结掉、也没另开一轮。
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);
    expect(service.activeExecutionId(session.id)).toBeDefined();
    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("counts a steered report as spoken once the turn goes on to answer", async () => {
    // 现场：用户和 Agent 正聊着别的，后台任务结束。平台把结果插进这一轮，Agent 接着说了一段话——
    // 它就是在这一轮里读到的（像读到一个工具结果），说完即结清：不再另开一轮把它再说一遍。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never", steer: true, steerReplies: true });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "用户正在说的事");
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束（退出码 0）" });

    expect(runtime.steered).toHaveLength(1);
    await settled(service, session.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    // 说出口了：收件箱清空，而且只有用户那一轮、没有为汇报另开的第二轮。
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(0);
    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);
  });

  it("lets the user speak first even when the session is idle and a job just ended", async () => {
    // 现场：后台任务结束时用户正停在输入框里想着要说什么。上一版直接开一轮汇报，用户回车那一刻
    // 唯一的回合已经归平台了，他的一句话要等一整轮汇报说完才轮到。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束", deferIdle: true });

    // 空闲也不先开口：先让出这几秒，谁先说话谁就占了这唯一的回合。
    expect(runtime.calls.some((call) => call.startsWith("send:"))).toBe(false);
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);

    // 用户开口了：他这一轮自己把结果带走，平台不必再专门开一轮。
    await service.startSend(session.id, "我要问的事");
    await waitFor(() => runtime.calls.some((call) => call.includes("我要问的事") && call.includes("汇报后台任务结果")));
    await settled(service, session.id);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);
    // 他说的是自己的事：平台验不了那条结果到底提没提，只记一次「提过」留着等下一次，不马上重来。
    const left = await readInbox(session.agentRoot, session.id);
    expect(left).toHaveLength(1);
    expect(left[0]?.offers).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runtime.calls.filter((call) => call.startsWith("send:")).length).toBe(1);
  });

  it("yields the turn to the user who speaks while the platform is reporting", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);

    // 平台正在说这件事（补发轮，一直在说）。
    await service.startSystemTurn(session.id, "汇报后台任务结果", { inboxIds: ["report-1"] });
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));

    // 用户这时开口：被让位的**只有**平台自己起的那一轮，用户自己的回合永远不被抢。
    await service.startSend(session.id, "我要说的事");
    await waitFor(() => runtime.calls.some((call) => call.includes("我要说的事")));
    // 被停掉的汇报没被当成「说完了」：记录还在盘上，跟着用户这一轮一起说。
    expect(runtime.calls.some((call) => call.includes("我要说的事") && call.includes("汇报后台任务结果"))).toBe(true);
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("aborts the runtime when a platform report yields, so the user's send is not rejected as busy", async () => {
    // 现场：pi-sdk 的上一轮没 settle 时，第二次 send 会抛 `Pi SDK session is busy`。平台汇报让位若只
    // abort 平台侧 controller、不 abort runtime，用户回车就会得到一条红色「执行失败」。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never", busyWhileRunning: true });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);

    await service.startSystemTurn(session.id, "汇报后台任务结果", { inboxIds: ["report-1"] });
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));

    await service.startSend(session.id, "我要说的事");
    await waitFor(() => runtime.calls.some((call) => call.includes("我要说的事")));
    // 关键证据：preempt 真的调用了 runtime.abort，而不是只 abort 平台侧 controller。
    expect(runtime.aborted.length).toBeGreaterThan(0);
    expect((await service.get(session.id)).executionStatus).not.toBe("failed");

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("does not re-open a turn after the user stopped the report", async () => {
    // 现场：用户按停止。上一版 8 秒后又自己开一轮，按三次之后留下一句「试了 3 次仍没说出口」——
    // 这三次全是他自己按的停止。停止就是「别再自己开口」，结果留给他下一次发言。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);

    await service.startSystemTurn(session.id, "汇报后台任务结果", { inboxIds: ["report-1"] });
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));
    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 停住就是停住：没有第二轮，也没有「试了 3 次」这种把用户的停止说成失败的话。
    expect(runtime.calls.filter((call) => call.startsWith("send:"))).toHaveLength(1);
    const stopped = await service.get(session.id);
    // 生产文案是「…件事没能说出口」；旧断言写的是一个从不出现的「没能汇报出来」，所以一直没抓到
    // 「停止也被记成一次失败」。
    expect(stopped.lastError ?? "").not.toContain("没能说出口");
    expect(stopped.lastError ?? "").not.toContain("试了");
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);

    // 他下次说话时一定带走：界面那句「结果会在你下次发言时一并说明」不是安慰话。
    await service.startSend(session.id, "现在说说吧");
    await waitFor(() => runtime.calls.some((call) => call.includes("现在说说吧") && call.includes("汇报后台任务结果")));
    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("does not count a user's stop as a failed report attempt", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);

    await service.startSystemTurn(session.id, "汇报后台任务结果", { inboxIds: ["report-1"] });
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));
    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 60));

    // 停止被 abort() 清掉后，execute 的 finally 不能再用 "unknown" 把它记回一次失败。
    expect((service as any).reportAttempts.get(session.id)).toBeUndefined();
  });

  it("starts a fresh retry budget when the failed batch changes", async () => {
    // 旧批次的计数不能算到新批次头上：否则新批次少一次机会，旧批次被提前收口。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "empty" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 10_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "new", instruction: "汇报新结果", notice: "新结果", createdAt: new Date().toISOString() }]);
    (service as any).reportAttempts.set(session.id, { count: 2, ids: ["old"] });

    await service.startSystemTurn(session.id, "汇报新结果", { inboxIds: ["new"] });
    await waitFor(() => ((service as any).reportAttempts.get(session.id)?.ids ?? []).includes("new"), 2_000);

    expect((service as any).reportAttempts.get(session.id)).toEqual({ count: 1, ids: ["new"] });
  });

  it("keeps a stopped report stopped across a restart", async () => {
    // suppressedReports 只在内存里；重启/部署后它随进程消失。盘上的 muted 必须让恢复流程也不开口。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const before = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(before);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);
    await service.startSystemTurn(session.id, "汇报后台任务结果", { inboxIds: ["report-1"] });
    await waitFor(() => before.calls.some((call) => call.startsWith("send:")));
    await service.abort(session.id);

    let muted = false;
    const deadline = Date.now() + 1_000;
    while (!muted && Date.now() < deadline) {
      muted = (await readInbox(session.agentRoot, session.id))[0]?.muted === true;
      if (!muted) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(muted).toBe(true);

    const after = fakeRuntime();
    const restarted = new RuntimeRegistry();
    restarted.register(after);
    const next = new SessionService({ store: storeFor(root, ["demo"]), runtimes: restarted, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    await next.recoverStaleExecutions();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(after.calls.some((call) => call.startsWith("send:"))).toBe(false);
  });

  it("does not let a fresh report wait behind the long reoffer timer", async () => {
    // 用户那一轮顺手提过一次 A → 排了 64s（测试里 160ms）的 reoffer；紧接着 B 结束。
    // B 从没进过任何上下文，不能被 A 的长计时器拖住。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    // 正常延迟 300ms、reoffer 2400ms（8 倍）：两者差得够开，判断才不靠"这台机器此刻有多闲"。
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 300 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "old", instruction: "旧的汇报", notice: "旧结果", createdAt: new Date().toISOString() }]);
    await service.startSend(session.id, "用户先说");
    await settled(service, session.id);
    // 用户这一轮把 old 顺带说了一次：reoffer 计时器（300 * 8 = 2400ms）已经排上。
    // 记账是异步落盘的（noteInboxOffered 在锁里读改写），轮询而不是立刻断言 —— 全量跑时这一段
    // 可能刚好还没写下去，2026-11-02 全量跑红过一次。上限 1500ms 仍短于 reoffer 的 2400ms：
    // 真到「只有 reoffer 时才记账」那就该红。
    const offered = async (): Promise<boolean> =>
      (await readInbox(session.agentRoot, session.id)).find((item) => item.id === "old")?.offers === 1;
    const offerDeadline = Date.now() + 1_500;
    while (!(await offered()) && Date.now() < offerDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await offered()).toBe(true);

    await service.startSystemTurn(session.id, "新的汇报", { notice: "新结果", deferIdle: true });
    // 轮询而不是固定 sleep：断言的是「按 300ms 的正常延迟起来了」，不是「90ms 内这台机器跑完了」。
    // 上限 1200ms 仍远小于 reoffer 的 2400ms —— 真排到长计时器后面，这条会红。
    const called = async (): Promise<boolean> => {
      const until = Date.now() + 1200;
      while (Date.now() < until) {
        if (runtime.calls.some((call) => call.includes("新的汇报"))) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return false;
    };
    expect(await called()).toBe(true);
  });

  it("does not leave a half report bubble when a platform report fails (it will retry)", async () => {
    // 用户自己那一轮的半截回复要保留（他已经读到了）；平台汇报轮的半截输出没人要过，而且会重试，
    // 留下只会变成一两条断掉的「报告」气泡。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "error-after-text" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 10_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);

    await service.startSystemTurn(session.id, "汇报后台任务结果", { inboxIds: ["report-1"] });
    const failed = await settled(service, session.id);
    expect(failed.executionStatus).toBe("failed");
    expect(failed.messages.filter((message) => message.role === "assistant")).toHaveLength(0);
    expect((await readInbox(session.agentRoot, session.id)).some((item) => item.id === "report-1")).toBe(true);
  });

  it("settles in one go a report carried by a platform turn (no second telling)", async () => {
    // 重启核验这一轮的指令是平台下的，回复也就这一份：说了就算说到，说完即结清。
    // 以前记成「顺手带上」，平台按「验不了提没提」要求提两次——同一件事 8 秒后被专门开一轮再概括
    // 一遍，用户看到的就是同一条汇报报两次。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 20 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await appendInbox(session.agentRoot, session.id, [{ id: "report-1", instruction: "汇报后台任务结果", notice: "后台任务「打包」已结束", createdAt: new Date().toISOString() }]);

    await service.startSystemTurn(session.id, "服务已重启，请检测部署");
    await settled(service, session.id);
    const sends = runtime.calls.filter((call) => call.startsWith("send:")).length;
    await new Promise((resolve) => setTimeout(resolve, 200)); // > 正常延迟 20ms，也 > reoffer 160ms

    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(0);
    expect(runtime.calls.filter((call) => call.startsWith("send:")).length).toBe(sends);
  });

  it("keeps the platform's own instruction when the user talks over it", async () => {
    // 现场：平台刚起了一轮（重启后要核验部署），用户马上又说了句话。这一轮让位是对的，但**它要说的
    // 那句话必须已经落盘**。以前指令只活在调用参数里，让位就等于永远消失：用户看到「正在重启…」，
    // 然后没有下文。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSystemTurn(session.id, "服务已重启，请核验部署");
    await waitFor(() => runtime.calls.filter((call) => call.startsWith("send:")).length === 1);

    await service.startSend(session.id, "等一下，我先说一句");
    // 被让位的那句话进了用户这一轮的上下文：这件事没有被让位吞掉。
    await waitFor(() => runtime.calls.some((call) => call.includes("等一下，我先说一句") && call.includes("服务已重启")));
    expect((await readInbox(session.agentRoot, session.id)).some((item) => item.instruction.includes("服务已重启"))).toBe(true);

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("does not leave a half-written bubble when the user talks over a report", async () => {
    // 用户按停止要留住已经吐出来的字（他确实在读），但**他没要过的输出**不能留半截气泡——
    // 下一句回复还得跟它并排站着。两者的区别就是「谁让这一轮停下的」。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never-after-text" });
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束" });
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));
    // 等这几个字真的流出来：否则测的是「本来就没内容」。
    await new Promise((resolve) => setTimeout(resolve, 40));

    await service.startSend(session.id, "我打断一下");
    const latest = await service.get(session.id);
    expect(latest.messages.filter((message) => message.role === "assistant")).toHaveLength(0);

    await service.abort(session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("keeps a corrupt inbox file aside instead of silently dropping the reports", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const file = inboxFile(session.agentRoot, session.id);
    await writeFile(file, "{ 这不是 JSON");

    // 读不通的队列不能当成「什么都没有」：那是这批后台结果永远没人说。
    const recovered = await readInbox(session.agentRoot, session.id);
    expect(recovered).toHaveLength(1);
    // 而且得是**看得见**的一条：平台下一轮会把「这批没能汇报」告诉用户。
    expect(recovered[0]?.notice).toContain("收件箱损坏");
    expect(recovered[0]?.instruction).toContain("没能自动汇报");
    // 但证据必须留在盘上，而不是被下一次写入覆盖掉。
    const kept = (await readdir(path.dirname(file))).filter((name) => name.startsWith(`${session.id}.inbox.json.corrupt-`));
    expect(kept).toHaveLength(1);
    expect(await readFile(path.join(path.dirname(file), kept[0]!), "utf8")).toBe("{ 这不是 JSON");
  });

  it("treats an unreadable inbox as an error, not as empty (never deletes the queue)", async () => {
    // 只有 ENOENT 才是空。EACCES/EMFILE/EIO 被当成空的话，读-改-写会把它写回空、rm 掉整批汇报。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const file = inboxFile(session.agentRoot, session.id);
    await writeFile(file, JSON.stringify([{ id: "report-1", instruction: "汇报", notice: "后台结果", createdAt: new Date().toISOString() }]), "utf8");
    await chmod(file, 0o000);
    const readablyFails = await readFile(file, "utf8").then(() => false, () => true);
    if (!readablyFails) return; // root / 平台不支持权限位：这个用例没有意义

    // 启动恢复不能被一个读不出的收件箱拖垮。
    await expect(service.recoverStaleExecutions()).resolves.toBe(0);
    // 读-改-写必须中止：不能 rm 掉整条队列。
    await expect(consumeInbox(session.agentRoot, session.id, ["report-1"])).rejects.toThrow();
    expect((await readdir(path.dirname(file))).includes(path.basename(file))).toBe(true);
  });

  it("does not speak up in an archived conversation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 5 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await service.setArchived(session.id, true);

    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "后台任务「打包」已结束", deferIdle: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
    // 归档的会话已经不在侧栏里，突然冒出一轮回复比不说更让人意外。
    expect(runtime.calls.some((call) => call.startsWith("send:"))).toBe(false);
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(1);

    // 取消归档：盘上的待汇报重新入库，不会被忘掉。
    await service.setArchived(session.id, false);
    await waitFor(() => runtime.calls.some((call) => call.startsWith("send:")));
    await settled(service, session.id).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await readInbox(session.agentRoot, session.id)).toHaveLength(0);
  });

  it("rebinds the open session to another Runtime and keeps its messages", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const first = fakeRuntime();
    const second = fakeRuntime({ name: "other" });
    const service = serviceFor(root, first, second);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "hello");
    const settledSession = await settled(service, session.id);
    expect(settledSession.runtimeSessionId).toBeDefined();

    const rebound = await service.setRuntime(session.id, "other");
    expect(rebound.runtime).toBe("other");
    expect(rebound.runtimeSessionId).toBeUndefined(); // forces a rebuild on the next send
    expect(rebound.messages).toHaveLength(settledSession.messages.length); // history survives

    await expect(service.setRuntime(session.id, "does-not-exist")).rejects.toThrow(/not registered/i);
  });

  it("heals sessions pinned to a Runtime that no longer exists at start-up", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["demo"]);
    await store.create({ ...sessionFor(root, "demo", "stale-bind", new Date().toISOString()), runtime: "pi", runtimeSessionId: "pi-session" });

    const registry = new RuntimeRegistry();
    registry.register(fakeRuntime());
    const service = new SessionService({ store, runtimes: registry, modelConnections: stubModelConnections(), fallbackRuntime: "fake" });

    expect(await service.recoverStaleRuntimeBindings()).toBe(1);
    const healed = await service.get("stale-bind");
    expect(healed.runtime).toBe("fake");
    expect(healed.runtimeSessionId).toBeUndefined();
  });

  it("still runs a turn when the session's Runtime vanished while the server was up", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["demo"]);
    await store.create({ ...sessionFor(root, "demo", "stale-send", new Date().toISOString()), runtime: "pi", runtimeSessionId: "pi-session" });

    const registry = new RuntimeRegistry();
    registry.register(fakeRuntime());
    const service = new SessionService({ store, runtimes: registry, modelConnections: stubModelConnections(), fallbackRuntime: "fake" });

    await service.startSend("stale-send", "hello");
    const final = await settled(service, "stale-send");

    expect(final.executionStatus).toBe("succeeded");
    expect(final.runtime).toBe("fake");
  });

  it("filters sessions by agent and sorts newest first", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a", "b"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    await store.create(sessionFor(root, "b", "2", "2026-01-02T00:00:00.000Z"));
    await store.create(sessionFor(root, "a", "3", "2026-01-03T00:00:00.000Z"));

    expect((await store.list("a")).map((item) => item.id)).toEqual(["3", "1"]);
    expect((await store.list("b")).map((item) => item.id)).toEqual(["2"]);
  });

  it("recovers sessions left running by a previous process", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    await storeFor(root, ["demo"]).create(staleRunningSession(path.join(root, "demo")));

    const service = serviceFor(root, fakeRuntime());
    expect(await service.recoverStaleExecutions()).toBe(1);

    const recovered = await service.get("stale");
    expect(recovered.executionStatus).toBe("failed");
    expect(recovered.lastError).toMatch(/restart/i);
    expect(recovered.messages[0]).toMatchObject({ status: "failed" });
    expect(recovered.activeExecutionId).toBeUndefined();
  });

  it("unblocks a stale running session on send after a restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    await storeFor(root, ["demo"]).create(staleRunningSession(path.join(root, "demo")));

    const service = serviceFor(root, fakeRuntime());
    await service.startSend("stale", "again");
    const final = await settled(service, "stale");

    expect(final.executionStatus).toBe("succeeded");
    // The leftover handle carries no asset fingerprint, so the send rebuilds the runtime session
    // from the projected transcript rather than resuming — the prompt is the replayed history.
    expect(final.messages.at(-1)).toMatchObject({
      role: "assistant",
      text: expect.stringContaining("用户：\nhi\n\n用户：\nagain"),
    });
    expect(final.messages[0]).toMatchObject({ status: "failed" });
  });

  it("clears runtimeSessionId when model is switched", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    // 先执行一次，创建 runtimeSessionId
    await service.startSend(session.id, "hello");
    await settled(service, session.id);
    const afterFirstSend = await service.get(session.id);
    expect(afterFirstSend.runtimeSessionId).toBeDefined();
    const firstRuntimeSessionId = afterFirstSend.runtimeSessionId;

    // 切换模型
    const afterModelSwitch = await service.setModel(session.id, "gpt-4");
    expect(afterModelSwitch.model).toBe("gpt-4");
    expect(afterModelSwitch.runtimeSessionId).toBeUndefined(); // 应该被清除

    // 再次执行，应该创建新的 Runtime Session
    await service.startSend(session.id, "hello again");
    await settled(service, session.id);
    const afterSecondSend = await service.get(session.id);
    expect(afterSecondSend.runtimeSessionId).toBeDefined();
    // 验证 runtime 被调用了两次 create（因为 runtimeSessionId 被清除了）
    expect(runtime.calls.filter((c) => c.startsWith("create:")).length).toBe(2);
  });

  it("rebuilds the runtime session when the injected assets change, so an Evolution lands in this conversation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "skills", "demo"), { recursive: true });
    await writeFile(path.join(agentRoot, "agent.md"), "# agent v1\n", "utf8");
    await writeFile(path.join(agentRoot, "skills", "demo", "SKILL.md"), "# skill v1\n", "utf8");
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "one");
    await settled(service, session.id);
    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(1);

    // Unchanged assets reuse the existing runtime session — no needless context rebuild.
    await service.startSend(session.id, "two");
    await settled(service, session.id);
    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(1);
    expect(runtime.calls).toContain("resume:fake-session-1");

    // agent.md is the system prompt, baked in at creation: rewriting it must rebuild.
    await writeFile(path.join(agentRoot, "agent.md"), "# agent v2\n", "utf8");
    await service.startSend(session.id, "three");
    await settled(service, session.id);
    expect(runtime.disposed).toEqual(["fake-session-1"]);
    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(2);

    // skills/ is injected at creation too, so a skill change also rebuilds.
    await writeFile(path.join(agentRoot, "skills", "demo", "SKILL.md"), "# skill v2\n", "utf8");
    await service.startSend(session.id, "four");
    await settled(service, session.id);
    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(3);
  });

  it("does not rebuild for knowledge/ or workflows/ changes — the model reads those on demand", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const agentRoot = path.join(root, "demo");
    await mkdir(path.join(agentRoot, "knowledge", "wiki"), { recursive: true });
    await mkdir(path.join(agentRoot, "workflows", "demo"), { recursive: true });
    await writeFile(path.join(agentRoot, "agent.md"), "# agent\n", "utf8");
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "one");
    await settled(service, session.id);

    await writeFile(path.join(agentRoot, "knowledge", "wiki", "note.yaml"), "id: note\n", "utf8");
    await writeFile(path.join(agentRoot, "workflows", "demo", "workflow.yaml"), "name: demo\n", "utf8");
    await service.startSend(session.id, "two");
    await settled(service, session.id);

    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(1);
    expect(runtime.disposed).toEqual([]);
  });

  it("hands the rebuilt runtime session the Agent's current revision", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(agentRoot, { recursive: true });
    await writeFile(path.join(agentRoot, "agent.md"), "# agent v1\n", "utf8");
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    let revision = "rev-1";
    const service = new SessionService({ store: storeFor(root, ["demo"]), runtimes: registry, modelConnections: stubModelConnections(), agentRevision: async () => revision });
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "rev-1", runtime: "fake" });

    await service.startSend(session.id, "one");
    await settled(service, session.id);
    expect(runtime.calls).toContain(`create:${agentRoot}:rev-1`);

    revision = "rev-2"; // the Evolution commit lands
    await writeFile(path.join(agentRoot, "agent.md"), "# agent v2\n", "utf8");
    await service.startSend(session.id, "two");
    await settled(service, session.id);

    expect(runtime.calls).toContain(`create:${agentRoot}:rev-2`);
    expect((await service.get(session.id)).agentRevision).toBe("rev-2");
  });

  it("rebuilds once for a session recorded before fingerprints existed, then resumes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(agentRoot, { recursive: true });
    await writeFile(path.join(agentRoot, "agent.md"), "# agent\n", "utf8");
    const store = storeFor(root, ["demo"]);
    await store.create(sessionFor(root, "demo", "legacy", new Date().toISOString()));

    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store, runtimes: registry, modelConnections: stubModelConnections() });

    await service.startSend("legacy", "one");
    await settled(service, "legacy");
    expect(runtime.disposed).toEqual(["r-legacy"]);
    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(1);
    expect((await service.get("legacy")).assetsFingerprint).toBeDefined();

    await service.startSend("legacy", "two");
    await settled(service, "legacy");
    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(1); // resumes the rebuilt session
  });

  it("defaults new sessions to full access and clears the runtime handle on permission switch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    expect(session.permissions).toMatchObject({ preset: "danger-full-access", approval: "never" });

    await service.startSend(session.id, "hello");
    await settled(service, session.id);
    expect((await service.get(session.id)).runtimeSessionId).toBeDefined();

    const updated = await service.setPermissions(session.id, { preset: "read-only" });
    expect(updated.permissions).toEqual({ preset: "read-only", approval: "never" });
    expect(updated.runtimeSessionId).toBeUndefined();
  });

  it("refuses to change permissions while a turn is running", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = fakeRuntime({ mode: "never" });
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "slow");
    await expect(service.setPermissions(session.id, { preset: "read-only" })).rejects.toThrow(/busy/i);
    await service.abort(session.id);
  });

  it("carries thinking effort into the Runtime context and rebuilds when it changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const agentRoot = path.join(root, "demo");
    await mkdir(agentRoot, { recursive: true });
    await writeFile(path.join(agentRoot, "agent.md"), "# agent\n", "utf8");
    const runtime = fakeRuntime();
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot, agentRevision: "r1", runtime: "fake" });
    expect(session.thinkingEffort).toBe("medium"); // no "default": a session always runs at a concrete level

    await service.startSend(session.id, "one");
    await settled(service, session.id);
    expect(runtime.contexts[0]?.thinkingEffort).toBe("medium");

    const updated = await service.setThinkingEffort(session.id, "high");
    expect(updated.thinkingEffort).toBe("high");
    expect(updated.runtimeSessionId).toBeUndefined(); // forces the next send to rebuild with the new level

    await service.startSend(session.id, "two");
    await settled(service, session.id);
    expect(runtime.contexts.at(-1)?.thinkingEffort).toBe("high");
    expect(runtime.calls.filter((call) => call.startsWith("create:"))).toHaveLength(2);
  });

  it("rejects clearing a thinking-effort override — every session runs at a concrete level", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake", thinkingEffort: "max" });
    expect(session.thinkingEffort).toBe("max");

    await expect(service.setThinkingEffort(session.id, undefined as never)).rejects.toThrow(/invalid thinking effort/i);
  });

  it("rejects a thinking effort outside the platform vocabulary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await expect(service.setThinkingEffort(session.id, "xhigh" as never)).rejects.toThrow(/invalid thinking effort/i);
  });
});

describe("FileSessionStore list projection", () => {
  it("returns summaries without transcripts, with a truncated preview, newest first", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a", "b"]);
    await store.create({ ...sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"), messages: [{ id: "m1", role: "user", text: "x".repeat(500), createdAt: "2026-01-01T00:00:00.000Z" }] });
    await store.create({ ...sessionFor(root, "b", "2", "2026-01-02T00:00:00.000Z"), archived: true });
    await store.create({ ...sessionFor(root, "a", "3", "2026-01-03T00:00:00.000Z"), title: "自定义标题" });

    const list = await store.listSummaries("a");
    expect(list.map((item) => item.id)).toEqual(["3", "1"]);
    expect(list[0]).toMatchObject({ id: "3", agent: "a", archived: false, title: "自定义标题", preview: "", messageCount: 0 });
    // The transcript is not carried, and a pasted wall of text cannot reach the list intact.
    expect("messages" in list[1]!).toBe(false);
    expect(list[1]!.preview).toHaveLength(200);

    expect((await store.listSummaries(undefined, true)).map((item) => item.id)).toEqual(["2"]);
    expect((await store.listSummaries(undefined, false)).map((item) => item.id)).toEqual(["3", "1"]);
  });

  it("does not mistake an inbox sidecar for a session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    // 收件箱与会话快照同目录（`<id>.inbox.json`）。它是数组、没有 updatedAt；曾被 list() 当成
    // 会话参与排序，启动时的 recoverStaleExecutions() 因此抛 TypeError 并让整个平台起不来。
    await writeFile(inboxFile(path.join(root, "a"), "1"), JSON.stringify([
      { id: "i1", instruction: "回报后台结果", notice: "后台结果", createdAt: "2026-01-02T00:00:00.000Z" },
    ]), "utf8");

    expect((await store.list()).map((session) => session.id)).toEqual(["1"]);
    expect((await store.list("a")).map((session) => session.id)).toEqual(["1"]);
    expect((await store.listSummaries()).map((session) => session.id)).toEqual(["1"]);
    expect((await store.countByAgent()).get("a")).toBe(1);
  });

  it("按目录拿 Agent 根目录，不把每个 Agent 完整加载一遍", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    // 会话列表只需要「名字 → 根目录」。走完整 `agents.list()` 会给每个 Agent 读 manifest、起一次
    // git 探版本号，而这条路是 5 秒一次的轮询——这里用一个 `list()` 必炸的 provider 把这条路钉住。
    const store = new FileSessionStore({
      list: async () => { throw new Error("会话列表不应该走完整 agents.list()"); },
      listRoots: async () => [{ name: "a", root: path.join(root, "a") }],
    });
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));

    expect((await store.listSummaries()).map((session) => session.id)).toEqual(["1"]);
    expect((await store.list()).map((session) => session.id)).toEqual(["1"]);
    expect((await store.countByAgent()).get("a")).toBe(1);
  });

  it("does not mistake a said-ledger sidecar for a session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    // 「已说账本」与会话快照同目录（`<id>.said.json`）。它是数组、没有 updatedAt；曾被 list()
    // 当成会话参与排序，启动时的 recoverStaleExecutions() 因此抛 TypeError 并让整个平台起不来。
    await writeFile(saidFile(path.join(root, "a"), "1"), JSON.stringify([
      { key: "job:1:exit", at: "2026-01-02T00:00:00.000Z" },
    ]), "utf8");

    expect((await store.list()).map((session) => session.id)).toEqual(["1"]);
    expect((await store.list("a")).map((session) => session.id)).toEqual(["1"]);
    expect((await store.listSummaries()).map((session) => session.id)).toEqual(["1"]);
    expect((await store.countByAgent()).get("a")).toBe(1);
  });

  it("sees its own writes at once and picks up an external rewrite", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    expect((await store.listSummaries("a"))[0]!.preview).toBe(""); // warms the cache

    const session = (await store.get("1"))!;
    await store.update({ ...session, messages: [{ id: "m1", role: "user", text: "hello", createdAt: "x" }] });
    expect((await store.listSummaries("a"))[0]!.preview).toBe("hello");

    const file = path.join(root, "a", "sessions", "1.json");
    await writeFile(file, JSON.stringify({ ...session, messages: [{ id: "m1", role: "user", text: "changed on disk", createdAt: "x" }] }), "utf8");
    expect((await store.listSummaries("a"))[0]!.preview).toBe("changed on disk");
  });

  it("counts sessions per agent from the directory, never parsing the files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    // 计数只看名字，所以这份坏文件被算进去；需要内容的投影必须**跳过**它，而不是让整个列表 500。
    await writeFile(path.join(root, "a", "sessions", "broken.json"), "{ not json", "utf8");

    expect((await store.countByAgent()).get("a")).toBe(2);
    expect((await store.listSummaries("a")).map((session) => session.id)).toEqual(["1"]);
  });

  it("survives any other json in the sessions directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    const dir = path.join(root, "a", "sessions");
    // 会话目录是用户的目录：同步软件的冲突副本、手工建的备注、打包工具的解压残留都会出现在这里。
    // 每一个都曾在某条链路上把平台弄成「起不来」或「列表整页 500」。
    await writeFile(path.join(dir, "notes.json"), JSON.stringify({ hello: "world" }), "utf8");
    await writeFile(path.join(dir, "draft.json"), JSON.stringify([{ id: "x" }]), "utf8");
    await writeFile(path.join(dir, "2.json"), JSON.stringify({ ...sessionFor(root, "a", "2", "not-a-date") }), "utf8");
    await writeFile(path.join(dir, "3.json"), JSON.stringify({ ...sessionFor(root, "a", "other", "2026-01-02T00:00:00.000Z") }), "utf8");
    await writeFile(path.join(dir, "4.json"), "{ truncated", "utf8");
    await writeFile(path.join(dir, "sync.conflict.json"), "[]", "utf8");
    await mkdir(path.join(dir, "5.json"), { recursive: true });

    // 三个读路径都要给出同一份「只有一个真会话」的答案，而且都不抛。
    expect((await store.list()).map((session) => session.id)).toEqual(["1"]);
    expect((await store.list("a")).map((session) => session.id)).toEqual(["1"]);
    expect((await store.listSummaries()).map((session) => session.id)).toEqual(["1"]);
    // 启动链路：`recoverStaleExecutions()` 直接吃 `list()`，它不抛，平台就起得来。
    const service = new SessionService({ store, runtimes: new RuntimeRegistry(), modelConnections: stubModelConnections() });
    await expect(service.recoverStaleExecutions()).resolves.toBe(0);
    // 坏文件留在盘上，不动用户的目录。
    expect((await readdir(dir)).sort()).toEqual(["1.json", "2.json", "3.json", "4.json", "5.json", "draft.json", "notes.json", "sync.conflict.json"]);
  });

  it("reports the latest session write per agent without parsing files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a", "b"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    // 损坏文件也会被 stat 到；只取 mtime，不解析，所以不抛。
    await writeFile(path.join(root, "a", "sessions", "broken.json"), "{ not json", "utf8");

    const activity = await store.lastActivityByAgent();
    expect(activity.get("a")).toBeGreaterThan(0);
    expect(activity.has("b")).toBe(false); // 从未用过 = 缺席
  });

  it("does not re-list agents when the caller already has the list", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const listed = vi.fn(async (): Promise<SessionAgent[]> => [
      { name: "a", root: path.join(root, "a") },
      { name: "b", root: path.join(root, "b") },
    ]);
    const store = new FileSessionStore({ list: listed, listRoots: listed });
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));

    // `/api/agent-ui` 手上已经有一份 Agent 列表：再列一次就是白把每个 Agent 重读一遍。
    listed.mockClear();
    const activity = await store.lastActivityByAgent([{ name: "a", root: path.join(root, "a") }]);
    expect(activity.has("a")).toBe(true);
    expect(listed).not.toHaveBeenCalled();
  });

  it("boot recovery reuses one session snapshot instead of scanning twice", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    await store.create(sessionFor(root, "a", "1", "2026-01-01T00:00:00.000Z"));
    const service = new SessionService({ store, runtimes: new RuntimeRegistry(), modelConnections: stubModelConnections() });
    const snapshot = await store.list();
    const scanned = vi.spyOn(store, "list");
    await service.recoverStaleExecutions(snapshot);
    await service.recoverStaleRuntimeBindings(snapshot);
    expect(scanned).not.toHaveBeenCalled();
  });

  it("shows a service-side rename in the list projection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await service.setTitle(session.id, "改了名");
    const summary = (await service.listSummaries("demo")).find((item) => item.id === session.id);
    expect(summary?.title).toBe("改了名");
  });
});

/**
 * 会话消息是**只追加**的：任何一次 read-modify-write 都可能拿着发送前的快照（停止、改名、置顶、
 * 另一个写者），原样写回就会把刚发的 user message 从会话文件里抹掉。store 层按 id 合并，保证
 * 已经落盘的消息不会因为一次陈旧写入而消失。
 */
describe("FileSessionStore message merge", () => {
  it("keeps messages that a stale snapshot does not know about", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    const base = sessionFor(root, "a", "merge", "2026-01-01T00:00:00.000Z");
    const first = { id: "m1", role: "user" as const, text: "hello", createdAt: "2026-01-01T00:00:00.000Z" };
    await store.create({ ...base, messages: [first] });

    const stale = await store.get("merge"); // e.g. abort read this before the send persisted
    const current = await store.get("merge");
    await store.update({ ...current!, messages: [...current!.messages, { id: "m2", role: "assistant" as const, text: "reply", createdAt: "2026-01-01T00:00:01.000Z" }] });
    await store.update(stale!); // the stale writer lands last

    const stored = await store.get("merge");
    expect(stored!.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
  });

  it("lets the incoming status win for the same message id", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["a"]);
    const base = sessionFor(root, "a", "merge-status", "2026-01-01T00:00:00.000Z");
    const message = { id: "m1", role: "user" as const, text: "hello", status: "running" as const, createdAt: "2026-01-01T00:00:00.000Z" };
    await store.create({ ...base, messages: [message] });
    await store.update({ ...base, messages: [{ ...message, status: "cancelled" }] });
    const stored = await store.get("merge-status");
    expect(stored!.messages[0]).toMatchObject({ id: "m1", status: "cancelled" });
  });
});

function sessionFor(root: string, agent: string, id: string, updatedAt: string): Session {
  return {
    id,
    runtimeSessionId: `r-${id}`,  // 测试数据，实际使用中应该是可选的
    agent,
    agentRoot: path.join(root, agent),
    agentRevision: "1",
    runtime: "fake",
    status: "active",
    executionStatus: "idle",
    messages: [],
    createdAt: updatedAt,
    updatedAt,
  };
}

/** A session persisted mid-execution by a process that then died: the classic restart leftover. */
function staleRunningSession(agentRoot: string): Session {
  const now = new Date().toISOString();
  return {
    id: "stale",
    runtimeSessionId: "rs-1",
    agent: "demo",
    agentRoot,
    agentRevision: "r1",
    runtime: "fake",
    status: "active",
    executionStatus: "running",
    activeExecutionId: "exec-1",
    messages: [{ id: "m1", role: "user", text: "hi", createdAt: now, status: "running", executionId: "exec-1" }],
    createdAt: now,
    updatedAt: now,
  };
}

describe("live subscription (global stream + replay)", () => {
  /** A runtime that streams a fixed list of events and never terminates, so a turn stays "running". */
  function streamingRuntime(events: AgentEvent[]): RuntimeAdapter {
    const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
    return {
      name: "fake",
      async createSession(context: RuntimeContext): Promise<RuntimeSession> {
        const session: RuntimeSession = { id: "stream-1", runtime: "fake", agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString() };
        listeners.set(session.id, new Set());
        return session;
      },
      async resumeSession(id: string): Promise<RuntimeSession> { return { id, runtime: "fake", agentPath: "/workspace/demo", agentRevision: "r1", createdAt: new Date().toISOString() }; },
      async send(session: RuntimeSession): Promise<void> { const set = listeners.get(session.id) ?? new Set(); for (const event of events) for (const listener of set) listener(event); },
      subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): () => void { const set = listeners.get(session.id) ?? new Set(); set.add(listener); listeners.set(session.id, set); return () => set.delete(listener); },
      async abort(): Promise<void> { /* not exercised */ },
      capabilities() { return { sessionResume: true, cancel: true }; },
    } as RuntimeAdapter;
  }

  async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("replays the in-flight turn to a subscriber that arrives late", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const runtime = streamingRuntime([{ type: "reasoning", text: "think " }, { type: "reasoning", text: "more" }]);
    const service = serviceFor(root, runtime);
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await service.startSend(session.id, "go");
    await waitFor(() => service.bufferedEvents(session.id).length >= 2);

    // Subscribing now (a tab switch / reconnect) must receive what was already emitted.
    const replayed: AgentEvent[] = [];
    const unsub = service.subscribeEvents(session.id, (event) => replayed.push(event));
    unsub();

    expect(replayed.map((event) => event.type)).toEqual(["reasoning", "reasoning"]);
    expect(replayed.map((event) => (event as { text: string }).text).join("")).toBe("think more");
  });

  it("tags every live event with its session, Agent and execution", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const seen: Array<[string, string, string]> = [];
    const executions: Array<string | undefined> = [];
    service.subscribeLive((sessionId, agent, event, executionId) => { seen.push([sessionId, agent, event.type]); executions.push(executionId); });

    await service.startSend(session.id, "hi");
    await settled(service, session.id);

    expect(seen).toContainEqual([session.id, "demo", "agent_completed"]);
    // 客户端按执行分桶挂过程块（见 ui/src/live.ts）：没有这个 id，它只能按会话折，于是后台任务
    // 回调 / 重启续跑的回合会把自己的思考混进上一轮，被画到新回复前面。
    expect(new Set(executions).size).toBe(1);
    expect(executions[0]).toBeTruthy();
  });

  it("gives a system turn its own execution id, so its live events cannot join the previous turn", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const executions: Array<string | undefined> = [];
    service.subscribeLive((_sessionId, _agent, _event, executionId) => executions.push(executionId));

    await service.startSend(session.id, "hi");
    await settled(service, session.id);
    const first = executions[0];
    expect(first).toBeTruthy();

    // 回调 / 续跑回合不走 send，也不写 user 消息——但它仍然是**另一轮**。
    await service.startSystemTurn(session.id, "汇报后台任务结果");
    await settled(service, session.id);

    const ids = [...new Set(executions)];
    expect(ids).toEqual([first, expect.any(String)]);
    expect(ids[1]).not.toBe(first);
  });

  /**
   * 「运行中」有两种：用户自己说的那一轮，和平台自己起的那一轮（后台汇报、重启续跑）。
   *
   * 界面必须能分清——用户没发过东西却看到「运行中」加一个停止键，会以为会话被别人占了。
   * 所以状态里带 `systemTurn`：用户轮为 false，平台轮为 true，回合结束一律清掉。
   */
  it("tells the client whether the running turn was started by the platform", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const flags: boolean[] = [];
    service.subscribeStatus((_changed, systemTurn) => flags.push(systemTurn));

    await service.startSend(session.id, "hi");
    await settled(service, session.id);
    expect(flags[0]).toBe(false);
    expect(flags.at(-1)).toBe(false);

    await service.startSystemTurn(session.id, "汇报后台任务结果");
    await settled(service, session.id);
    expect(flags.at(-2)).toBe(true);
    expect(flags.at(-1)).toBe(false);
  });

  it("terminal status carries the finished execution id", async () => {
    // 终态时 activeExecutionId 已经清空；界面要靠这个 id 找到刚流出来的过程/正文，
    // 否则平台轮（没有 user 消息当锚）结束时会有一百多毫秒的空白。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const finished: Array<string | undefined> = [];
    service.subscribeStatus((changed, _systemTurn, finishedExecutionId) => { if (changed.executionStatus !== "running") finished.push(finishedExecutionId); });

    await service.startSend(session.id, "hi");
    await settled(service, session.id);
    const executed = (await service.get(session.id)).messages.find((message) => message.role === "user")?.executionId;
    expect(finished.length).toBeGreaterThan(0);
    expect(finished.at(-1)).toBe(executed);
  });

  it("emits running then the terminal status for a turn", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const statuses: string[] = [];
    service.subscribeStatus((changed) => statuses.push(changed.executionStatus));

    await service.startSend(session.id, "hi");
    await settled(service, session.id);

    expect(statuses[0]).toBe("running");
    expect(statuses.at(-1)).toBe("succeeded");
  });
});

/**
 * 置顶（pin）是会话记录上的一个字段，跟 `archived` 同一套路：写在会话文件里，因而天然
 * 「按 Agent 各自独立」、跨重启仍在、也不会留下需要清理的孤儿数据。
 */
describe("session pinning", () => {
  it("persists pinned into the session file and carries it in the list summary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["demo"]);
    const service = serviceFor(root, fakeRuntime());
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    const pinned = await service.setPinned(session.id, true);
    expect(pinned.pinned).toBe(true);
    // 置顶故意不动 updatedAt：否则置顶项在置顶组里也会跳到最前，且「最近活动」时间会被说错。
    expect(pinned.updatedAt).toBe(session.updatedAt);
    // 落盘：另一个读同一目录的 store 立刻看得见（重启后读的也是这个文件）。
    expect(JSON.parse(await readFile(path.join(root, "demo", "sessions", `${session.id}.json`), "utf8")).pinned).toBe(true);
    expect((await store.listSummaries("demo")).find((item) => item.id === session.id)?.pinned).toBe(true);

    await service.setPinned(session.id, false);
    expect((await store.listSummaries("demo")).find((item) => item.id === session.id)?.pinned).toBe(false);
  });

  it("does not resurrect a session deleted while a system turn was starting", async () => {
    // 现场：平台轮已经读到会话、正等着写盘；用户这时删掉会话。没有墓碑的话，store.update 会把
    // 会话文件重新写出来，已删除的对话「复活」，还可能留下一条待汇报。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const base = storeFor(root, ["demo"]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let slowOnce = false;
    const store = Object.create(base) as FileSessionStore;
    store.get = async (id: string) => {
      const session = await base.get(id);
      if (slowOnce) { slowOnce = false; await gate; }
      return session;
    };
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const service = new SessionService({ store, runtimes: registry, modelConnections: stubModelConnections(), inboxDrainDelayMs: 10_000 });
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    slowOnce = true;
    const starting = service.startSystemTurn(session.id, "汇报后台任务结果");
    await new Promise((resolve) => setTimeout(resolve, 20)); // 让它读完会话、卡在写盘之前
    await service.delete(session.id);
    release();
    await expect(starting).rejects.toThrow(/not found/i);

    const left = await readdir(path.join(root, "demo", "sessions"));
    expect(left.filter((name) => name.startsWith(session.id))).toEqual([]);
  });

  it("leaves no pinned record behind when the session is deleted", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const store = storeFor(root, ["demo"]);
    const service = serviceFor(root, fakeRuntime());
    const keep = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    const gone = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
    await service.setPinned(gone.id, true);
    // What a real session leaves on disk beside its transcript: the attachments it received/produced
    // and (after a crash) a turn draft.
    const goneRoot = path.join(root, "demo");
    await mkdir(attachmentDir(goneRoot, gone.id), { recursive: true });
    await writeFile(path.join(attachmentDir(goneRoot, gone.id), "报告.docx"), "x");
    await writeFile(path.join(goneRoot, "sessions", `${gone.id}.exec-1.ndjson`), "{}\n");

    await service.delete(gone.id);

    const list = await store.listSummaries("demo");
    expect(list.map((item) => item.id)).toEqual([keep.id]);
    expect(list.some((item) => item.pinned)).toBe(false);
    // Deleting a session deletes its payload too: the attachment directory and the draft used to
    // survive, which is how files of deleted conversations came to dominate the data root.
    expect(await readdir(attachmentDir(goneRoot, gone.id)).catch(() => null)).toBeNull();
    expect((await readdir(path.join(goneRoot, "sessions"))).filter((name) => name.startsWith(`${gone.id}.`))).toEqual([]);
  });
});

/**
 * 存盘失败 ≠ 执行失败：会话文件是平台的唯一真相，而写文件在 Windows 上会撞 EPERM
 * （目标被 Defender/索引/备份瞬时占用）。这两个用例钉住 2026-10-18 事故的两个后果：
 * ① 本轮回复不能随写失败一起消失；② 连兜底写也失败时，草稿（唯一拷贝）不能被删掉。
 */
describe("SessionService 存盘失败路径", () => {
  /** 回复内容固定的 runtime：本文件那个 fake 会回显整段 prompt，不适合断言"回复是否还在"。 */
  function fixedReplyRuntime(reply: string): RuntimeAdapter {
    const records = new Map<string, { session: RuntimeSession; listeners: Set<(event: AgentEvent) => void> }>();
    return {
      name: "fake",
      async createSession(context) {
        const session: RuntimeSession = { id: "fixed-session-1", runtime: "fake", agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString() };
        records.set(session.id, { session, listeners: new Set() });
        return session;
      },
      async resumeSession(id) { return records.get(id)!.session; },
      async send(session) {
        const listeners = records.get(session.id)!.listeners;
        setTimeout(() => {
          listeners.forEach((listener) => listener({ type: "message_delta", text: reply }));
          listeners.forEach((listener) => listener({ type: "agent_completed", content: reply }));
        }, 5);
      },
      subscribe(session, listener) { records.get(session.id)!.listeners.add(listener); return () => records.get(session.id)!.listeners.delete(listener); },
      async abort() {},
      capabilities() { return { sessionResume: true, cancel: true }; },
      async disposeSession(id) { records.delete(id); },
      async healthCheck() { return true; },
    };
  }

  /** 一个 update 会按条件抛 EPERM 的 store：只替换 update，其余行为与 FileSessionStore 一致。 */
  function storeFailingOn(root: string, shouldFail: (session: Session) => boolean) {
    const base = storeFor(root, ["demo"]);
    const failed: string[] = [];
    const store = Object.create(base) as FileSessionStore;
    store.update = async (session: Session) => {
      if (shouldFail(session)) { failed.push(session.executionStatus); throw Object.assign(new Error("EPERM: operation not permitted, rename 's.json.1.2.tmp' -> 's.json'"), { code: "EPERM" }); }
      return base.update(session);
    };
    return { store, failed };
  }

  function serviceWith(root: string, store: FileSessionStore, ...runtimes: RuntimeAdapter[]) {
    const registry = new RuntimeRegistry();
    for (const runtime of runtimes) registry.register(runtime);
    return new SessionService({ store, runtimes: registry, modelConnections: stubModelConnections() });
  }

  it("首次落盘失败会释放执行槽，下一次发送不会永久 busy", async () => {
    // beginExecution 在 store.update 之前；写盘失败时不回滚槽位，之后每次发送都会 Session is busy，
    // 收件箱也永远 drain 不动，只能重启进程。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const base = storeFor(root, ["demo"]);
    let failNextRunningWrite = true;
    const store = Object.create(base) as FileSessionStore;
    store.update = async (session: Session) => {
      if (failNextRunningWrite && session.executionStatus === "running") {
        failNextRunningWrite = false;
        throw Object.assign(new Error("EPERM: operation not permitted, rename 's.json.1.2.tmp' -> 's.json'"), { code: "EPERM" });
      }
      return base.update(session);
    };
    const service = serviceWith(root, store, fixedReplyRuntime("好了"));
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await expect(service.startSend(session.id, "第一次")).rejects.toThrow("EPERM");
    // 第二次必须真的能开跑，而不是被上一轮留下的槽位挡成永久 busy。
    await service.startSend(session.id, "第二次");
    const done = await settled(service, session.id);
    expect(done.executionStatus).toBe("succeeded");
  });

  it("平台轮首次落盘失败也会释放执行槽和系统轮标记", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const base = storeFor(root, ["demo"]);
    let failNextRunningWrite = true;
    const store = Object.create(base) as FileSessionStore;
    store.update = async (session: Session) => {
      if (failNextRunningWrite && session.executionStatus === "running") {
        failNextRunningWrite = false;
        throw Object.assign(new Error("EPERM: operation not permitted, rename 's.json.1.2.tmp' -> 's.json'"), { code: "EPERM" });
      }
      return base.update(session);
    };
    const service = serviceWith(root, store, fixedReplyRuntime("好了"));
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await expect(service.startSystemTurn(session.id, "汇报后台任务结果")).rejects.toThrow("EPERM");
    expect(service.isSystemTurn(session.id)).toBe(false);
    await service.startSend(session.id, "用户来了");
    const done = await settled(service, session.id);
    expect(done.executionStatus).toBe("succeeded");
  });

  it("首次落盘失败不会把派生 Promise 的 rejection 丢给进程", async () => {
    // `pendingPersists` 里存的是 `persist.then(...)` 的派生 Promise；原始 persist 被 startSend await，
    // 派生那个没有人接。一次 EPERM 就会变成 unhandledRejection，Node 默认直接终止整个平台。
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const { store } = storeFailingOn(root, (session) => session.executionStatus === "running");
    const service = serviceWith(root, store, fixedReplyRuntime("x"));
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(service.startSend(session.id, "讲一下")).rejects.toThrow("EPERM");
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("最终存盘失败时把草稿折回会话：回复还在，轮次标失败", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const { store, failed } = storeFailingOn(root, (session) => session.executionStatus === "succeeded");
    const service = serviceWith(root, store, fixedReplyRuntime("那条我已经读到的回复"));
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    await service.startSend(session.id, "讲一下");
    const stored = await settled(service, session.id);

    expect(failed).toEqual(["succeeded"]);
    expect(stored.executionStatus).toBe("failed");
    expect(stored.lastError).toContain("EPERM");
    // 用户已经读到的那条回复必须留在记录里 —— 否则刷新一下它就"从来没存在过"。
    expect(stored.messages.find((message) => message.role === "assistant")).toMatchObject({ text: "那条我已经读到的回复", status: "failed" });
  });

  it("兜底写也失败时保留草稿，下次启动由恢复流程折回（不删唯一拷贝）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-test-"));
    roots.push(root);
    const { store, failed } = storeFailingOn(root, (session) => session.executionStatus === "succeeded" || session.executionStatus === "failed");
    const service = serviceWith(root, store, fixedReplyRuntime("那条我已经读到的回复"));
    const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });

    const outcome = await service.startSendAndWait(session.id, "讲一下");
    expect(outcome.kind).toBe("error");
    expect(failed).toEqual(["succeeded", "failed"]);
    // 两次写都没落盘：磁盘上仍是 running，草稿是回复的唯一拷贝，必须还在。
    const drafts = (await readdir(path.join(root, "demo", "sessions"))).filter((name) => name.endsWith(".ndjson"));
    expect(drafts.length).toBe(1);

    // 重启后的恢复流程把它折回来，而不是当成"上一轮的正常残留"扫掉。
    const rebooted = serviceWith(root, storeFor(root, ["demo"]), fixedReplyRuntime("x"));
    expect(await rebooted.recoverStaleExecutions()).toBe(1);
    const recovered = await rebooted.get(session.id);
    expect(recovered.executionStatus).toBe("failed");
    expect(recovered.messages.find((message) => message.role === "assistant")?.text).toBe("那条我已经读到的回复");
  });
});

/**
 * 会话的模型绑定会失效：模型连接被删掉重建（连的是新 id），或者会话创建时平台还没配过模型。
 * 以前两种都在下次发言时炸掉 —— 死引用把 `... model connection not found: <uuid>` 直接甩给用户，
 * 缺 model 则退回运行时自带的默认模型，而平台塞给 SDK 的凭据库是空的（「No API key found」）；
 * 只能手工改会话文件。现在起轮前就地救回平台默认模型，存量对话不用迁移。
 */
describe("SessionService 模型绑定自愈", () => {
  const live = { id: "live", name: "Live", baseUrl: "https://live.example/v1", apiKey: "sk-live", createdAt: "", updatedAt: "" };
  type Connections = import("../engine/model-connections/store.js").ModelConnectionStore;

  async function setup(fallbackModel?: string) {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-model-heal-"));
    roots.push(root);
    const runtime = fakeRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const modelConnections = {
      list: vi.fn().mockResolvedValue([live]),
      listForRuntime: vi.fn().mockResolvedValue([live]),
    } as unknown as Connections;
    const service = new SessionService({
      store: storeFor(root, ["demo"]),
      runtimes: registry,
      modelConnections,
      ...(fallbackModel === undefined ? {} : { fallbackModel: () => fallbackModel }),
    });
    const create = (model?: string) => service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake", ...(model ? { model } : {}) });
    return { service, runtime, create };
  }

  it("连接被删掉重建：下次发言切到平台默认模型，本轮真的用它跑完", async () => {
    const { service, runtime, create } = await setup("connection:live:model-b");
    const session = await create("connection:gone:model-a");

    const outcome = await service.startSendAndWait(session.id, "继续");

    expect(outcome.kind).toBe("completed");
    expect((await service.get(session.id)).model).toBe("connection:live:model-b");
    expect(runtime.contexts.at(-1)?.model).toBe("connection:live:model-b");
  });

  it("从没绑过模型：同样切到平台默认模型", async () => {
    const { service, runtime, create } = await setup("connection:live:model-b");
    const session = await create();

    await service.startSendAndWait(session.id, "继续");

    expect((await service.get(session.id)).model).toBe("connection:live:model-b");
    expect(runtime.contexts.at(-1)?.model).toBe("connection:live:model-b");
  });

  it("绑定还有效：一个字都不改（也不写盘）", async () => {
    const { service, create } = await setup("connection:live:model-b");
    const session = await create("connection:live:model-a");

    await service.startSendAndWait(session.id, "继续");

    expect((await service.get(session.id)).model).toBe("connection:live:model-a");
  });

  it("没有平台默认模型可回落时不瞎猜：保持原样，失败照旧暴露", async () => {
    const { service, create } = await setup();
    const session = await create("connection:gone:model-a");

    await service.startSendAndWait(session.id, "继续");

    expect((await service.get(session.id)).model).toBe("connection:gone:model-a");
  });
});

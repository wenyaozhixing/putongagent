import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_PHASE_BUDGETS, DEFAULT_RETRY_MAX_ATTEMPTS, PiSdkRuntimeAdapter, resolveRetryMaxAttempts, silenceBudgetSeconds } from "../engine/runtime/adapters/pi-sdk.js";
import { DEFAULT_HEADERS_TIMEOUT_MS } from "../engine/runtime/network.js";
import type { ModelConnection } from "../engine/model-connections/types.js";
import type { AgentEvent, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";

let root: string;
beforeAll(async () => { root = await mkdtemp(path.join(os.tmpdir(), "pi-sdk-test-")); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

// A closed port: any real request to it fails. Used to show that building a session never probes it.
const deadConnection = {
  id: "dead",
  name: "DeadProvider",
  baseUrl: "http://127.0.0.1:1",
  apiKey: "x",
  createdAt: "",
  updatedAt: "",
} as unknown as ModelConnection;

function context(overrides: Partial<RuntimeContext>): RuntimeContext {
  return { agentPath: root, agentRevision: "rev-1", connections: [], ...overrides } as unknown as RuntimeContext;
}

describe("PiSdkRuntimeAdapter model resolution", () => {
  it("builds a session from the selected connection model without probing the provider", async () => {
    // The endpoint is a closed port. With no /models probe at build time, creating the session must
    // not care: a dead endpoint belongs on the real request, in the chat, not on session creation.
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
    const session = await adapter.createSession(context({ model: "connection:dead:some-model", connections: [deadConnection] }));
    expect(session.providerMetadata?.model).toBe("connection:dead:some-model");
    await adapter.disposeSession(session.id);
  });

  it("says the connection is missing when the model names one that is not configured", async () => {
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
    const attempt = adapter.createSession(context({ model: "connection:missing:whatever" }));
    await expect(attempt).rejects.toThrow(/model connection not found/);
  });

  it("speaks an Anthropic-only connection (no OpenAI base URL) instead of refusing it", async () => {
    // 内置的 Anthropic 提供商就长这样：只有一个 `anthropicBaseUrl`。以前这里会报
    // "has no OpenAI base URL" —— 用户按提示填了 Key 却用不了。
    const anthropic = { id: "anthropic", name: "Anthropic", baseUrl: "", anthropicBaseUrl: "https://api.anthropic.com", apiKey: "k", createdAt: "", updatedAt: "" } as unknown as ModelConnection;
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
    const session = await adapter.createSession(context({ model: "connection:anthropic:claude-sonnet-4-5", connections: [anthropic] }));
    expect(session.providerMetadata?.model).toBe("connection:anthropic:claude-sonnet-4-5");
    await adapter.disposeSession(session.id);
  });

  it("lists pi's shipped Claude catalogue under an Anthropic-only connection", async () => {
    // `api.anthropic.com` 没有 `/models`，不补上这套目录就是一个空的选择器——用户填了 Key 也找不到模型。
    const anthropic = { id: "anthropic", name: "Anthropic", baseUrl: "", anthropicBaseUrl: "https://api.anthropic.com", apiKey: "k", createdAt: "", updatedAt: "" } as unknown as ModelConnection;
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
    const models = await adapter.listModels([anthropic]);
    const claude = models.filter((model) => model.id.startsWith("connection:anthropic:"));
    expect(claude.length).toBeGreaterThan(0);
    expect(claude.every((model) => (model.detail ?? "").includes("Anthropic"))).toBe(true);
  });

  it("hides builtin providers the platform cannot authenticate, keeping the rest", async () => {
    // bedrock 要 AWS 账号 + 区域，平台连接只交 base URL + key，填不出来；列出来近百条用不了的模型只会把
    // 用户真正能用的连接模型挤出视野。目录里其余内置提供商照旧列出。
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
    const models = await adapter.listModels([]);
    expect(models.some((model) => model.id.startsWith("amazon-bedrock/"))).toBe(false);
    expect(models.some((model) => !model.id.startsWith("connection:"))).toBe(true);
  });

  it("declares both connection protocols, so the picker does not hide Anthropic", () => {
    expect(new PiSdkRuntimeAdapter({ sessionsRoot: root }).capabilities().connectionProtocols).toEqual(["openai", "anthropic"]);
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for events");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 503s every completion — a *retryable* failure. Session creation no longer probes, so nothing is served here. */
async function serveRetryableProvider(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((_request, response) => {
    response.statusCode = 503;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ error: { message: "provider returned error" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe("PiSdkRuntimeAdapter turn state", () => {
  it("pi 自动重试期间不把这一轮判负，之后的发送也不会卡在 already processing", async () => {
    const provider = await serveRetryableProvider();
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60 });
      const connection = { ...deadConnection, id: "flaky", name: "Flaky", baseUrl: provider.baseUrl } as ModelConnection;
      const session = await adapter.createSession(context({ model: "connection:flaky:m", connections: [connection] }));
      const events: AgentEvent[] = [];
      adapter.subscribe(session, (event) => events.push(event));

      void adapter.send(session, { type: "text", text: "hi" });
      await waitFor(() => events.some((event) => event.type === "agent_started"));
      // pi emits `agent_end` for the failed attempt and THEN retries it after a 2s backoff. Past that
      // window the platform must still be waiting — settling there is exactly what wedged the session
      // ("Agent is already processing") and lost the retry's answer.
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(events.filter((event) => event.type === "agent_completed" || event.type === "agent_error")).toEqual([]);

      // abort 同时掐掉在退避的重试，句柄回到可用
      await adapter.abort(session);
      await waitFor(() => events.some((event) => event.type === "run_cancelled"));

      // 下一次发送必须能正常开始（修复前这里会被 pi 的守卫弹回 already processing）
      const before = events.length;
      void adapter.send(session, { type: "text", text: "again" }).catch(() => undefined);
      await waitFor(() => events.slice(before).some((event) => event.type === "agent_started"));
      await adapter.abort(session); // 收尾：别再让它在后台重试
    } finally {
      await provider.close();
    }
  }, 30000);
});

describe("PiSdkRuntimeAdapter 插话的送达判据", () => {
  // pi 会告诉你这句话是进了输入队列（`queued`）还是被扩展的输入处理器吃掉了（`handled`，见
  // `docs/sdk.md:68`）。后者模型压根读不到，算成功就等于平台骗自己「它已经知道了」——后台结果会被
  // 当成已经说过而静默删掉。
  it("被扩展吃掉的插话不算插进去", async () => {
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60 });
    const session = { id: "steer-probe", runtime: "pi-sdk", agentPath: root, agentRevision: "r1", createdAt: new Date().toISOString() } as unknown as RuntimeSession;
    let disposition: "queued" | "handled" = "handled";
    // 只有「一轮确实在跑」才谈得上插话，所以直接放一个活句柄进去（`steer` 只读这两个字段）。
    // `isIdle` 必须显式给：漏了它，「一轮在不在跑」的判据就变成未定义行为——2026-11-07 插话判据错用
    // `isStreaming`（工具执行期恒 false）时，正是这张缺字段的替身让用例一直绿着，缺陷活了很久。
    (adapter as unknown as { handles: Map<string, unknown> }).handles.set(session.id, {
      expectingTurn: true,
      agentSession: { isStreaming: true, isIdle: false, steer: async () => disposition },
    });

    expect(await adapter.steer(session, "后台任务结束了")).toBe(false);
    disposition = "queued";
    expect(await adapter.steer(session, "后台任务结束了")).toBe(true);
  });

  /**
   * 「一轮在不在跑」只能用 `isIdle` 判，不能用 `isStreaming`。
   *
   * `isStreaming` 只在模型吐字时为真；等工具结果、跑一条 bash 的时候它恒为 false——那正是后台任务
   * 最可能结束的时刻。用旧判据时插话永远失败，结果只能等这一轮收尾再补说一遍，用户看到的就是同一件
   * 事说两遍（2026-11-07 实盘）。这条用例就是那个分支的看门人：改回 `isStreaming` 立刻红。
   */
  it("工具执行期（不吐字，但一轮还在跑）照样能插话", async () => {
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60 });
    const session = { id: "steer-tool-window", runtime: "pi-sdk", agentPath: root, agentRevision: "r1", createdAt: new Date().toISOString() } as unknown as RuntimeSession;
    const handles = (adapter as unknown as { handles: Map<string, unknown> }).handles;
    const stub = (isIdle: boolean) => ({
      expectingTurn: true,
      agentSession: { isStreaming: false, isIdle, steer: async () => "queued" as const },
    });

    handles.set(session.id, stub(false));
    expect(await adapter.steer(session, "后台任务结束了")).toBe(true);
    // 反过来也要管住：pi 真的空了（`isIdle`）就不能插——那句话会悬到下一次 prompt，被当成新任务。
    handles.set(session.id, stub(true));
    expect(await adapter.steer(session, "后台任务结束了")).toBe(false);
  });

  /**
   * `queued` 不等于「模型会读到」：pi 收下后队列被清空（收尾、`clearQueue`），这句话就永远到不了模型，
   * 而平台却把它记成「已经说过了」——结果是同一件后台结果没人说，或者轮末再补说一遍。
   * 2026-11-07 实盘：任务在轮中结束，平台没报插话失败，这一轮却没收到那句话。
   */
  it("pi 收下了但待投递队列是空的，算没插进去", async () => {
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60 });
    const session = { id: "steer-dropped", runtime: "pi-sdk", agentPath: root, agentRevision: "r1", createdAt: new Date().toISOString() } as unknown as RuntimeSession;
    const handles = (adapter as unknown as { handles: Map<string, unknown> }).handles;
    handles.set(session.id, {
      expectingTurn: true,
      agentSession: { isStreaming: false, isIdle: false, steer: async () => "queued" as const, pendingMessageCount: 0 },
    });
    expect(await adapter.steer(session, "后台任务结束了")).toBe(false);
    handles.set(session.id, {
      expectingTurn: true,
      agentSession: { isStreaming: false, isIdle: false, steer: async () => "queued" as const, pendingMessageCount: 1 },
    });
    expect(await adapter.steer(session, "后台任务结束了")).toBe(true);
  });
});

describe("PiSdkRuntimeAdapter 上下文压缩", () => {
  /** 只测映射本身：`applyPiEvent` 是事件到 `AgentEvent` 的唯一出口，不需要真跑一轮对话。 */
  function apply(adapter: PiSdkRuntimeAdapter, events: AgentEvent[]): (event: unknown) => void {
    const inner = adapter as unknown as { applyPiEvent(handle: unknown, event: unknown): void };
    const handle = { listeners: new Set([(event: AgentEvent) => events.push(event)]), aborting: false };
    return (event: unknown) => inner.applyPiEvent.call(adapter, handle, event);
  }

  it("报出一次成功的压缩，但不结算这一轮", () => {
    const events: AgentEvent[] = [];
    const send = apply(new PiSdkRuntimeAdapter({ sessionsRoot: root }), events);
    send({ type: "compaction_end", reason: "threshold", result: { summary: "s" }, aborted: false, willRetry: false });
    expect(events).toEqual([{ type: "context_compacted", detail: "pi threshold" }]);
  });

  it("失败的压缩不算：上下文没被换掉，重发就是白花钱", () => {
    const events: AgentEvent[] = [];
    const send = apply(new PiSdkRuntimeAdapter({ sessionsRoot: root }), events);
    send({ type: "compaction_end", reason: "overflow", result: { summary: "s" }, aborted: true, willRetry: false });
    send({ type: "compaction_end", reason: "overflow", result: undefined, aborted: false, willRetry: false });
    send({ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: true, errorMessage: "summarizer failed" });
    send({ type: "compaction_start", reason: "threshold" });
    expect(events).toEqual([]);
  });
});

describe("PiSdkRuntimeAdapter 多步分段", () => {
  /**
   * 2026-11-13 实盘：一条回复里经多次工具往返（pi 每经一次就新起一个文字块），各步的正文被裸拼，
   * 存档 `sessions/<id>.json` 里那条 `text` 一个换行都没有，界面渲染成一整块。
   * 修法：新文字块（`text_start`）开头补一个 `\n\n` 增量，只在「这一轮已经出过字」时补。
   */
  function harness() {
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
    const events: AgentEvent[] = [];
    const handle = {
      listeners: new Set([(event: AgentEvent) => events.push(event)]),
      aborting: false,
      expectingTurn: true,
      turnContent: "",
      stepOutputStarted: false,
      emittedText: false,
      pendingTools: new Set<string>(),
      lastActivityAt: Date.now(),
      lastActivity: "turn started",
    };
    const inner = adapter as unknown as { applyPiEvent(handle: unknown, event: unknown): void };
    const send = (event: unknown) => inner.applyPiEvent.call(adapter, handle, event);
    const text = (delta: string) => send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: {} } });
    const textStart = () => send({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: {} } });
    const turnStart = () => send({ type: "turn_start" });
    return { events, handle, send, text, textStart, turnStart };
  }

  it("出字 → 工具往返 → 再出字：两步之间有 \\n\\n（裸拼会粘成一段）", () => {
    const { events, handle, send, text, textStart, turnStart } = harness();
    turnStart();
    textStart(); text("第一段".slice(0, 2)); text("第一段".slice(2));
    send({ type: "tool_execution_start", toolName: "bash", toolCallId: "c1", args: { command: "echo hi" } });
    send({ type: "tool_execution_end", toolName: "bash", toolCallId: "c1", result: { content: [{ type: "text", text: "hi" }] }, isError: false });
    turnStart();
    textStart(); text("第二段");

    const deltas = events.filter((event) => event.type === "message_delta").map((event) => (event as { text: string }).text).join("");
    expect(deltas).toBe("第一段\n\n第二段");
    // 存档用的 `turnContent` 必须与推给界面的增量完全一致：两边不一致的话，落库的和看到的就会不一样。
    expect(handle.turnContent).toBe("第一段\n\n第二段");
  });

  it("重试清空后不多出分隔（重试是同一轮的重来，作废尝试的分隔一起作废）", () => {
    const { events, handle, text, textStart, send } = harness();
    textStart(); text("作废的一次");
    send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "upstream exploded" });
    textStart(); text("重试后的正文");

    const deltas = events.filter((event) => event.type === "message_delta").map((event) => (event as { text: string }).text).join("");
    expect(deltas).toBe("作废的一次重试后的正文");
    expect(handle.turnContent).toBe("重试后的正文");
    expect(handle.turnContent.startsWith("\n")).toBe(false);
  });

  it("同一块里的逐字增量不插分隔，块开头的标题也不顶着分隔进来", () => {
    const { events, text, textStart } = harness();
    textStart(); text("你"); text("好");
    const deltas = events.filter((event) => event.type === "message_delta").map((event) => (event as { text: string }).text);
    expect(deltas).toEqual(["你", "好"]);
  });
});

describe("PiSdkRuntimeAdapter 收尾信号", () => {
  // 真事 2026-11-06 16:51（会话 2032e018）：pi 压完上下文只发了 `agent_settled`，没发 `agent_end`，
  // 平台一直等到 60s 静默看门狗把一轮已经完整出字的回答判成失败，界面上「正在生成回复」转个不停。
  // `agent_settled` 本是 pi 的权威收尾信号（`docs/json.md:48`），必须由它当场结算。
  type PiMessage = { role?: string; stopReason?: string; errorMessage?: string };
  function harness(messages: PiMessage[], turnContent = "答案正文") {
    const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
    const events: AgentEvent[] = [];
    const handle = {
      listeners: new Set([(event: AgentEvent) => events.push(event)]),
      aborting: false,
      expectingTurn: true,
      turnContent,
      stepOutputStarted: true,
      pendingTools: new Set<string>(),
      lastActivityAt: Date.now(),
      lastActivity: "agent_settled",
      agentSession: { isStreaming: false, retryAttempt: 0, messages },
    };
    const inner = adapter as unknown as { applyPiEvent(handle: unknown, event: unknown): void };
    const send = (event: unknown) => inner.applyPiEvent.call(adapter, handle, event);
    return { events, handle, send };
  }

  it("只收到 agent_settled（没有 agent_end）也要当场结算，不把整轮交给看门狗", async () => {
    const { events, handle, send } = harness([{ role: "assistant", stopReason: "stop" }]);
    send({ type: "agent_settled", aborted: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([{ type: "agent_completed", content: "答案正文" }]);
    expect(handle.expectingTurn).toBe(false);
  });

  it("agent_end 已经结算过的一轮，迟到的 agent_settled 不再重复报一次", async () => {
    const { events, send } = harness([{ role: "assistant", stopReason: "stop" }]);
    send({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }], willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    send({ type: "agent_settled", aborted: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([{ type: "agent_completed", content: "答案正文" }]);
  });

  it("settled 不等于成功：消息里是错误就按失败报，不把半截正文当结果", async () => {
    const { events, send } = harness([{ role: "assistant", stopReason: "error", errorMessage: "upstream exploded" }]);
    send({ type: "agent_settled", aborted: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events.some((event) => event.type === "agent_error")).toBe(true);
    expect(events.some((event) => event.type === "agent_completed")).toBe(false);
  });

  it("确认窗口过期的占位不能把后面真正的 agent_settled 锁死", async () => {
    // 2026-11-10 线上：`agent_end` 之后 pi 还在跑阈值压缩，10s 确认窗口过期；占位没清，压完发来的
    // `agent_settled` 被「已经有人负责」挡回去，这一轮谁都结算不了，60s 后看门狗把一条已答完的回复
    // 判成失败。用假时钟走完 10s 窗口，不真等。
    vi.useFakeTimers();
    try {
      const { events, handle, send } = harness([{ role: "assistant", stopReason: "stop" }]);
      handle.agentSession.isStreaming = true; // pi 收尾中（压缩）：还不是真结束
      send({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }], willRetry: false });
      await vi.advanceTimersByTimeAsync(10_500);
      expect(events).toEqual([]);
      expect(handle.expectingTurn).toBe(true);

      handle.agentSession.isStreaming = false; // 压缩跑完，pi 发权威收尾信号
      send({ type: "agent_settled", aborted: false });
      await vi.advanceTimersByTimeAsync(50);
      expect(events).toEqual([{ type: "agent_completed", content: "答案正文" }]);
      expect(handle.expectingTurn).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PiSdkRuntimeAdapter 无进展看门狗", () => {
  it("上游流挂住时，按无进展超时结束该轮，并报出最后事件", async () => {
    const provider = await serveHangingProvider();
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60, noProgressSeconds: 1 });
      const connection = { ...deadConnection, id: "hang", name: "Hang", baseUrl: provider.baseUrl } as ModelConnection;
      const session = await adapter.createSession(context({ model: "connection:hang:m", connections: [connection] }));
      const events: AgentEvent[] = [];
      adapter.subscribe(session, (event) => events.push(event));

      void adapter.send(session, { type: "text", text: "hi" }).catch(() => undefined);
      await waitFor(() => events.some((event) => event.type === "agent_error"));
      const error = events.find((event) => event.type === "agent_error");
      expect(error && "message" in error ? error.message : "").toMatch(/no progress/);
      await adapter.disposeSession(session.id);
    } finally {
      await provider.close();
    }
  }, 30000);

  it("运行中的工具不算卡住——长命令不会被无进展看门狗切断", async () => {
    // 这一条是上一版看门狗被整个 revert 的原因：只按「多久没有事件」判定，一次几十秒不出声的
    // 构建/测试就被当成挂死掐掉。工具在跑时不检查，看门狗就只在「模型流断供」时开火。
    const provider = await serveToolThenTextProvider("sleep 3");
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60, noProgressSeconds: 1 });
      const connection = { ...deadConnection, id: "tools", name: "Tools", baseUrl: provider.baseUrl } as ModelConnection;
      const session = await adapter.createSession(context({ model: "connection:tools:m", connections: [connection] }));
      const events: AgentEvent[] = [];
      adapter.subscribe(session, (event) => events.push(event));

      void adapter.send(session, { type: "text", text: "hi" }).catch(() => undefined);
      await waitFor(() => events.some((event) => event.type === "agent_completed"), 20000);
      expect(events.filter((event) => event.type === "agent_error")).toEqual([]);
      await adapter.disposeSession(session.id);
    } finally {
      await provider.close();
    }
  }, 30000);
});

describe("PiSdkRuntimeAdapter 静默预算按阶段分档", () => {
  // 真事 2026-10-22：上游把整段答案流完之后既不关流也不发结束事件（靠心跳保活），平台按单一的
  // 300s 预算认定卡住，界面上答案明明已经全在，却「运行中」挂了 6 分半。答完之后的静默必须比
  // 出字之前短：前者是丢了一个结束事件，后者是真慢。
  it("答完之后的静默按 120s 算，还没出字时按 300s 算", () => {
    // 300s 必须大于 network.ts 的 headersTimeout（120s）：首字阶段先让传输层失败（可被 pi 退避重试），
    // 两者撞成同一个数时看门狗会抢先结束整个 turn（2026-10-24 代码动画那轮）。
    // 120s 而不是 60s（2026-11-29）：60s 把「还在推理的长回合」裁成了半句（`api.log` 静默 60s 收尾）。
    expect(silenceBudgetSeconds(false)).toBe(300);
    expect(silenceBudgetSeconds(true)).toBe(120);
    expect(DEFAULT_PHASE_BUDGETS.firstOutputSeconds).toBeGreaterThan(DEFAULT_HEADERS_TIMEOUT_MS / 1000);
  });

  it("两档可以分别覆盖，只改一档时另一档仍是默认", () => {
    expect(silenceBudgetSeconds(false, undefined, { firstOutputSeconds: 30 })).toBe(30);
    expect(silenceBudgetSeconds(true, undefined, { firstOutputSeconds: 30 })).toBe(120);
    expect(silenceBudgetSeconds(true, undefined, { streamSilenceSeconds: 5 })).toBe(5);
    expect(silenceBudgetSeconds(false, undefined, { streamSilenceSeconds: 5 })).toBe(300);
  });

  it("显式配置的 RUNTIME_NO_PROGRESS_SECONDS 两段都用它，0 仍然关闭", () => {
    expect(silenceBudgetSeconds(false, 30)).toBe(30);
    expect(silenceBudgetSeconds(true, 30)).toBe(30);
    expect(silenceBudgetSeconds(true, 0)).toBe(0);
  });

  it("预算按步算：上一步出过字，也不能把下一步的 prefill 压到 60s 档", async () => {
    // 真事 2026-10-23：「no progress for 60s after the answer started (last event: turn_start)」。
    // 一次 run 里每个模型调用都会发 `turn_start`，各自从头 prefill；用「整个 run 有没有出过字」
    // 判阶段，第一步说过话之后每一步的 prefill 都只准 60s，工具刚交回来的长上下文一慢就被掐死。
    const provider = await serveToolThenSlowTextProvider("echo hi", 1500);
    try {
      const adapter = new PiSdkRuntimeAdapter({
        sessionsRoot: root, timeoutSeconds: 60,
        phaseBudgets: { firstOutputSeconds: 5, streamSilenceSeconds: 1 },
      });
      const connection = { ...deadConnection, id: "step-gap", name: "StepGap", baseUrl: provider.baseUrl } as ModelConnection;
      const session = await adapter.createSession(context({ model: "connection:step-gap:m", connections: [connection] }));
      const events: AgentEvent[] = [];
      adapter.subscribe(session, (event) => events.push(event));

      void adapter.send(session, { type: "text", text: "hi" }).catch(() => undefined);
      await waitFor(() => events.some((event) => event.type === "agent_completed"), 20000);
      // 第二步沉默 1.5s：走过 60s 档（这里缩成 1s）就说明还在拿第一步的字算阶段。
      expect(events.filter((event) => event.type === "agent_error")).toEqual([]);
      expect(events.some((event) => event.type === "message_delta" && "text" in event && event.text.includes("第二步"))).toBe(true);
      // 同一处给的读数：工具往返 + 结尾文本 = 2 次真模型请求（不是 2 次工具调用、也不是猜的）。
      expect(events.filter((event) => event.type === "model_call")).toHaveLength(2);
      await adapter.disposeSession(session.id);
    } finally {
      await provider.close();
    }
  }, 30000);

  it("答完之后流断供，按 60s 档收口成结束，不挂一条无进展错误", async () => {
    // 2026-11-10 用户要求：超时不要显示技术错误——答案已经在屏幕上了，这一轮就算结束。
    const provider = await serveTextThenHangProvider("整段答案");
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60, noProgressSeconds: 1 });
      const connection = { ...deadConnection, id: "tail-hang", name: "TailHang", baseUrl: provider.baseUrl } as ModelConnection;
      const session = await adapter.createSession(context({ model: "connection:tail-hang:m", connections: [connection] }));
      const events: AgentEvent[] = [];
      adapter.subscribe(session, (event) => events.push(event));

      void adapter.send(session, { type: "text", text: "hi" }).catch(() => undefined);
      await waitFor(() => events.some((event) => event.type === "agent_completed"), 20000);
      // 已经流出来的文字要在收尾之前到达（平台会把它留在会话里，见 dbe1aec）。
      expect(events.some((event) => event.type === "message_delta" && "text" in event && event.text.includes("整段答案"))).toBe(true);
      const completed = events.find((event) => event.type === "agent_completed");
      expect(completed && "content" in completed ? completed.content : "").toContain("整段答案");
      expect(events.filter((event) => event.type === "agent_error")).toEqual([]);
      await adapter.disposeSession(session.id);
    } finally {
      await provider.close();
    }
  }, 30000);
});

/**
 * Streams one text delta, then keeps the connection warm with SSE comments and never closes it — the
 * 2026-10-22 incident: the whole answer is on screen, no `agent_end` ever arrives, and the turn reads
 * as "running" until something else ends it.
 */
async function serveTextThenHangProvider(text: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const timers: NodeJS.Timeout[] = [];
  const chunk = (delta: Record<string, unknown>, finishReason: string | null): string => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(chunk({ content: text }, null));
    // No finish_reason, no [DONE], no end(): a keep-alive comment every 400ms keeps undici's body
    // timeout from firing, which is why a silence-based watchdog is the only thing that catches it.
    timers.push(setInterval(() => response.write(": keep-alive\n\n"), 400));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => { for (const timer of timers) clearInterval(timer); server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

/** Accepts the request and never answers — the provider stream stalls mid-turn. */
async function serveHangingProvider(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((request, _response) => { request.resume(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

/**
 * First request answers with a `bash` tool call, the next answers with text — enough of the
 * OpenAI-compatible SSE shape to make pi run a real tool between two model turns.
 */
async function serveToolThenTextProvider(command: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let calls = 0;
  const chunk = (delta: Record<string, unknown>, finishReason: string | null): string => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  const server = createServer((request, response) => {
    request.resume();
    calls += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (calls === 1) {
      response.write(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] }, null));
      response.write(chunk({}, "tool_calls"));
    } else {
      response.write(chunk({ content: "done" }, null));
      response.write(chunk({}, "stop"));
    }
    response.write("data: [DONE]\n\n");
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

describe("PiSdkRuntimeAdapter discovery failure logging", () => {
  it("reports one connection's failure once instead of on every listing", async () => {
    // `listModels` runs on every UI load; an identically failing connection must say its piece once,
    // not once per listing (the 167-lines-a-day Xiaomi case this guards against).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
      const dead = { ...deadConnection, id: "dead-log", name: "DeadLogProvider" } as unknown as ModelConnection;
      await adapter.listModels([dead]);
      await adapter.listModels([dead]);
      expect(warn.mock.calls.filter(([message]) => String(message).includes("DeadLogProvider"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("reports again once the credential changes, so a fixed key is not hidden by the cooldown", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
      const first = { ...deadConnection, id: "dead-key", name: "DeadKeyProvider", apiKey: "old" } as unknown as ModelConnection;
      const second = { ...first, apiKey: "new" } as unknown as ModelConnection;
      await adapter.listModels([first]);
      await adapter.listModels([second]);
      expect(warn.mock.calls.filter(([message]) => String(message).includes("DeadKeyProvider"))).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * 第一轮先出一段文字并调 `bash`，第二轮**先沉默一段时间再出字**：多步 run 里最常见、也最容易被
 * 看门狗误杀的形状（工具把一大段上下文交回来，下一轮 prefill 慢）。
 */
async function serveToolThenSlowTextProvider(command: string, silentMs: number): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let calls = 0;
  const chunk = (delta: Record<string, unknown>, finishReason: string | null): string => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  const timers: NodeJS.Timeout[] = [];
  const server = createServer((request, response) => {
    request.resume();
    calls += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (calls === 1) {
      response.write(chunk({ content: "先看一下" }, null));
      response.write(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] }, null));
      response.write(chunk({}, "tool_calls"));
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    timers.push(setTimeout(() => {
      response.write(chunk({ content: "第二步" }, null));
      response.write(chunk({}, "stop"));
      response.write("data: [DONE]\n\n");
      response.end();
    }, silentMs));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => { for (const timer of timers) clearTimeout(timer); server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

/**
 * 记录请求体、回一句文本的 OpenAI 兼容端点。用来断言 pi **真正发出去**的是什么，而不是只信平台
 * 内部的映射表：思考档位在 pi 里还要过一道 `clampThinkingLevel`，映射对了照样可能被夹掉。
 */
async function serveRecordingProvider(): Promise<{ baseUrl: string; bodies: Array<Record<string, unknown>>; auths: string[]; close: () => Promise<void> }> {
  const bodies: Array<Record<string, unknown>> = [];
  /** 每个请求带的 `authorization`，用来断言「真正发出去的 Key 是哪一枚」。 */
  const auths: string[] = [];
  const chunk = (delta: Record<string, unknown>, finishReason: string | null): string => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  const server = createServer((request, response) => {
    let raw = "";
    auths.push(String(request.headers.authorization ?? ""));
    request.setEncoding("utf8");
    request.on("data", (piece) => { raw += piece; });
    request.on("end", () => {
      try { bodies.push(JSON.parse(raw) as Record<string, unknown>); } catch { bodies.push({}); }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ content: "ok" }, null));
      response.write(chunk({}, "stop"));
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, bodies, auths, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

describe("PiSdkRuntimeAdapter 换 Key 立即生效", () => {
  // 用户的期待是「改完 Key，下一条消息就用新的」，而不是「重开会话试试」。pi 的凭据每次请求现解析，
  // 所以平台只要在每轮派发前把最新连接重新注册一遍——会话、上下文一个字都不用动。
  it("同一条会话的下一条消息就用新 Key，不需要重开会话", async () => {
    const provider = await serveRecordingProvider();
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60 });
      const connection = { ...deadConnection, id: "rotate", name: "Rotate", baseUrl: provider.baseUrl, apiKey: "old-key" } as ModelConnection;
      const model = "connection:rotate:m";
      const session = await adapter.createSession(context({ model, connections: [connection] }));
      const runTurn = async (connections: ModelConnection[]): Promise<void> => {
        // 平台每轮就是这么调的：带最新 connections 的 `resumeSession` → `send`。
        const resumed = await adapter.resumeSession(session.id, context({ model, connections }));
        const events: AgentEvent[] = [];
        const unsubscribe = adapter.subscribe(resumed, (event) => events.push(event));
        try {
          void adapter.send(resumed, { type: "text", text: "hi" }).catch(() => undefined);
          await waitFor(() => events.some((event) => event.type === "agent_completed"), 20000);
        } finally { unsubscribe(); }
      };
      await runTurn([connection]);
      await runTurn([{ ...connection, apiKey: "new-key" } as ModelConnection]);
      expect(provider.auths).toEqual(["Bearer old-key", "Bearer new-key"]);
      await adapter.disposeSession(session.id);
    } finally {
      await provider.close();
    }
  }, 30000);
});

describe("PiSdkRuntimeAdapter 思考档位", () => {
  it("「最高」以 max 原样发出去，不被 pi 降回 high", async () => {
    // 连接里声明的模型没有目录信息，不带 `thinkingLevelMap` 时 pi 认为它最高只到 `high`，把平台的
    // `xhigh` 夹回 `high` —— 用户选「最高」，收到的其实是「高」。CommandCode 上的 deepseek-v4.1-flash
    // 实测也是：`xhigh` 不被认（思考 ≈210–310 tokens），`max` 才真的多想（≈475–506）。
    const provider = await serveRecordingProvider();
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60 });
      const connection = { ...deadConnection, id: "thinking", name: "Thinking", baseUrl: provider.baseUrl } as ModelConnection;
      const run = async (thinkingEffort: "high" | "max"): Promise<void> => {
        const session = await adapter.createSession(context({ model: "connection:thinking:m", connections: [connection], thinkingEffort }));
        const events: AgentEvent[] = [];
        adapter.subscribe(session, (event) => events.push(event));
        void adapter.send(session, { type: "text", text: "hi" }).catch(() => undefined);
        await waitFor(() => events.some((event) => event.type === "agent_completed"), 20000);
        await adapter.disposeSession(session.id);
      };
      await run("max");
      await run("high");
      expect(provider.bodies.map((body) => body.reasoning_effort)).toEqual(["max", "high"]);
    } finally {
      await provider.close();
    }
  }, 30000);
});

describe("pi-sdk 首段身份句", () => {
  // pi 的系统提示第一段永远是「你是编码助手」，而 Agent 的身份只能追在末尾的 `<addendum>` 里。
  // 这条用例不看映射表、看**真正发出去的请求体**：首条 system 消息里不能再有那句编码助手。
  it("真正发给提供商的系统提示里没有 pi 的编码助手身份句", async () => {
    const provider = await serveRecordingProvider();
    try {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 60 });
      const connection = { ...deadConnection, id: "preamble", name: "Preamble", baseUrl: provider.baseUrl } as ModelConnection;
      const session = await adapter.createSession(context({ model: "connection:preamble:m", connections: [connection] }));
      const events: AgentEvent[] = [];
      adapter.subscribe(session, (event) => events.push(event));
      void adapter.send(session, { type: "text", text: "hi" }).catch(() => undefined);
      await waitFor(() => events.some((event) => event.type === "agent_completed"), 20000);

      const system = (provider.bodies[0]?.messages as Array<{ role: string; content: unknown }> | undefined)?.find((message) => message.role === "system");
      const text = typeof system?.content === "string" ? system.content : JSON.stringify(system?.content ?? "");
      expect(text).not.toContain("expert coding assistant");
      // 工具清单照旧由 pi 现算，不是被整段替换掉（整段替换就得平台自己维护工具表）。
      expect(text).toContain("<tools>");
      await adapter.disposeSession(session.id);
    } finally {
      await provider.close();
    }
  }, 30000);
});

describe("pi-sdk retry policy", () => {
  // pi's own default (3) leaves ~6 minutes of tolerance at the 120s headers budget, which is what let a
  // transient gateway stall kill an hour-long turn. The platform passes its own number instead.
  it("defaults above pi's chat-sized 3 and honours PROTO_AGENT_RETRY_MAX", () => {
    expect(DEFAULT_RETRY_MAX_ATTEMPTS).toBeGreaterThan(3);
    expect(resolveRetryMaxAttempts({})).toBe(DEFAULT_RETRY_MAX_ATTEMPTS);
    expect(resolveRetryMaxAttempts({ PROTO_AGENT_RETRY_MAX: " 0 " })).toBe(0);
    expect(resolveRetryMaxAttempts({ PROTO_AGENT_RETRY_MAX: "9" })).toBe(9);
    // A typo must not silently disable retries: fall back to the default.
    expect(resolveRetryMaxAttempts({ PROTO_AGENT_RETRY_MAX: "many" })).toBe(DEFAULT_RETRY_MAX_ATTEMPTS);
    expect(resolveRetryMaxAttempts({ PROTO_AGENT_RETRY_MAX: "-2" })).toBe(DEFAULT_RETRY_MAX_ATTEMPTS);
  });
});

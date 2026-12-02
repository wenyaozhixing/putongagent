import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";
import { summarizeMessagesWithRuntime } from "../engine/session/runtime-summary.js";
import type { SessionMessage } from "../engine/session/types.js";

function message(role: "user" | "assistant", text: string, id?: string): SessionMessage {
  return { id: id ?? `${role}-${Math.random()}`, role, text, createdAt: new Date().toISOString() };
}

interface FakeRuntimeOptions {
  mode?: "success" | "error";
}

/** A runtime that records every create/send and always returns a short canned summary. */
function fakeRuntime(options: FakeRuntimeOptions = {}) {
  const calls: string[] = [];
  const sessions = new Map<string, { listeners: Set<(event: AgentEvent) => void> }>();
  let nextId = 1;

  const runtime: RuntimeAdapter & { calls: string[] } = {
    name: "fake-summary",
    capabilities: () => ({ sessionResume: true, cancel: true }),
    async createSession(_ctx: RuntimeContext): Promise<RuntimeSession> {
      calls.push("create");
      const id = `r${nextId++}`;
      sessions.set(id, { listeners: new Set() });
      return { id, runtime: "fake-summary", agentPath: "/workspace/demo", agentRevision: "r1", createdAt: new Date().toISOString() };
    },
    async resumeSession(id: string, _ctx: RuntimeContext): Promise<RuntimeSession> {
      calls.push(`resume:${id}`);
      const rec = sessions.get(id)!;
      return { id, runtime: "fake-summary", agentPath: "/workspace/demo", agentRevision: "r1", createdAt: new Date().toISOString() };
    },
    async send(session: RuntimeSession, input: AgentInput): Promise<void> {
      calls.push(`send:${session.id}:${input.text.length}`);
      const rec = sessions.get(session.id)!;
      setTimeout(() => {
        const listeners = [...rec.listeners];
        if (options.mode === "error") {
          listeners.forEach((l) => l({ type: "agent_error", message: "summary boom" }));
          return;
        }
        // Make the fake content different per session so merge/test can see it.
        listeners.forEach((l) => l({ type: "agent_completed", content: `summary:${session.id}` }));
      }, 2);
    },
    subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void) {
      const rec = sessions.get(session.id);
      if (!rec) throw new Error("unknown session");
      rec.listeners.add(listener);
      return () => rec.listeners.delete(listener);
    },
    async abort() { calls.push("abort"); },
    async disposeSession(id: string): Promise<void> { calls.push(`dispose:${id}`); sessions.delete(id); },
    calls,
  };

  return runtime;
}

const basicCtx = {
  agentPath: "/workspace/demo",
  sessionId: "session-1",
  agentRevision: "r1",
  connections: [] as never[],
};

describe("summarizeMessagesWithRuntime", () => {
  it("uses a single runtime session when history is short enough", async () => {
    const runtime = fakeRuntime();
    const messages = [
      message("user", "重构认证模块"),
      message("assistant", "修改 auth.ts 完成"),
      message("assistant", "测试通过"),
    ];

    const result = await summarizeMessagesWithRuntime({ runtime, ...basicCtx, maxInputTokens: 100_000 }, messages);

    expect(result).toBe("summary:r1");
    expect(runtime.calls.filter((c) => c === "create").length).toBe(1);
    expect(runtime.calls.filter((c) => c.startsWith("send:")).length).toBe(1);
  });

  it("batches long history into multiple local summaries and merges them", async () => {
    const runtime = fakeRuntime();
    const messages: SessionMessage[] = [];

    // ~1k chars each, 4 messages → > singleChunkBudget with tiny ctx.
    for (let i = 0; i < 4; i++) {
      messages.push(message("user", `任务 ${i}：` + "x".repeat(900)));
      messages.push(message("assistant", `处理 ${i}：` + "修改文件并运行测试。".repeat(60)));
    }

    // Deliberately small maxInputTokens to force batching even on a short test.
    // singleChunkBudget(maxInputTokens) uses max(2000, ...) so 100 tokens still gives 2000 chars;
    // the 4*~1000 messages force at least two chunks.
    const result = await summarizeMessagesWithRuntime({ runtime, ...basicCtx, maxInputTokens: 100 }, messages);

    expect(typeof result).toBe("string");
    // At least one create for chunk summaries plus one create for merge.
    expect(runtime.calls.filter((c) => c === "create").length).toBeGreaterThanOrEqual(2);
  });

  it("returns undefined when the runtime fails, so the caller can fall back", async () => {
    const runtime = fakeRuntime({ mode: "error" });
    const messages = [message("user", "hello"), message("assistant", "world")];

    const result = await summarizeMessagesWithRuntime({ runtime, ...basicCtx, maxInputTokens: 10_000 }, messages);

    expect(result).toBeUndefined();
  });

  it("does not throw on empty history", async () => {
    const runtime = fakeRuntime();
    const result = await summarizeMessagesWithRuntime({ runtime, ...basicCtx }, []);

    expect(result).toBe("");
    expect(runtime.calls.filter((c) => c.startsWith("create")).length).toBe(0);
  });

  it("disposes every runtime session it opens, so a process-per-session runtime cannot leak", async () => {
    const runtime = fakeRuntime();
    const messages: SessionMessage[] = [];
    for (let i = 0; i < 4; i++) {
      messages.push(message("user", `任务 ${i}：` + "x".repeat(900)));
      messages.push(message("assistant", `处理 ${i}：` + "修改文件并运行测试。".repeat(60)));
    }

    await summarizeMessagesWithRuntime({ runtime, ...basicCtx, maxInputTokens: 100 }, messages);

    const created = runtime.calls.filter((c) => c === "create").length;
    const disposed = runtime.calls.filter((c) => c.startsWith("dispose:"));
    expect(created).toBeGreaterThanOrEqual(2);
    expect(disposed.length).toBe(created);
  });

  it("disposes the runtime session even when the summary turn fails", async () => {
    const runtime = fakeRuntime({ mode: "error" });

    const result = await summarizeMessagesWithRuntime({ runtime, ...basicCtx, maxInputTokens: 10_000 }, [message("user", "hello"), message("assistant", "world")]);

    expect(result).toBeUndefined();
    expect(runtime.calls.filter((c) => c === "create").length).toBe(1);
    expect(runtime.calls.filter((c) => c.startsWith("dispose:")).length).toBe(1);
  });
});

import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PiRuntimeAdapter, runToResult } from "../engine/runtime/index.js";
import type { AgentEvent, RuntimeSession } from "../engine/runtime/types.js";

const envRoots: string[] = [];
afterAll(async () => {
  await Promise.all(envRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface FakeEnv { script: string; agentPath: string; sessionsRoot: string; }

async function fakePiEnv(mode: string): Promise<FakeEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), "fake-pi-env-"));
  envRoots.push(root);
  const script = path.join(root, "fake-pi");
  await writeFile(script, FAKE_PI_SOURCE, "utf8");
  await chmod(script, 0o755);
  const agentPath = path.join(root, "agent");
  await mkdir(agentPath, { recursive: true });
  await writeFile(path.join(agentPath, "agent.md"), "# fake agent\n", "utf8");
  return { script, agentPath, sessionsRoot: path.join(root, "runtime") };
}

async function newSession(env: FakeEnv, mode: string): Promise<{ adapter: PiRuntimeAdapter; session: RuntimeSession }> {
  const adapter = new PiRuntimeAdapter({ command: env.script, sessionsRoot: env.sessionsRoot, environment: { FAKE_PI_MODE: mode }, timeoutSeconds: 10 });
  const session = await adapter.createSession({ agentPath: env.agentPath, agentRevision: "r1", connections: [] });
  return { adapter, session };
}

describe("PiRuntimeAdapter (capabilities/health)", () => {
  it("exposes the runtime capabilities required by the design", () => {
    const adapter = new PiRuntimeAdapter({ command: "pi", sessionsRoot: ".runtime-test" });
    expect(adapter.name).toBe("pi");
    expect(adapter.capabilities()).toEqual(expect.objectContaining({
      shell: true, filesystem: true, sessionResume: true, streaming: true, cancel: true,
    }));
  });

  it("reports health without requiring a real Pi installation", async () => {
    const env = await fakePiEnv("normal");
    const adapter = new PiRuntimeAdapter({ command: env.script, sessionsRoot: env.sessionsRoot });
    expect(await adapter.healthCheck()).toBe(true);
  });
});

describe("PiRuntimeAdapter event stream (fake pi process)", () => {
  it("streams text deltas and completes with the accumulated content", async () => {
    const env = await fakePiEnv("normal");
    const { adapter, session } = await newSession(env, "normal");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath });

    expect(result.status).toBe("success");
    expect(result.content).toBe("partial answer");
    expect(events.some((event) => event.type === "message_delta")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "agent_completed", content: "partial answer" });
  });

  it("does NOT settle an empty error end that pi will retry — it keeps the retried answer", async () => {
    const env = await fakePiEnv("retry");
    const { adapter, session } = await newSession(env, "retry");

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    // Regression: pi emits agent_end(willRetry:true, empty, error) first, then retries and
    // delivers the real text. The adapter must wait for the retry and hand back the answer,
    // never a silent empty success.
    expect(result.status).toBe("success");
    expect(result.content).toBe("real answer");
  });

  it("turns an empty error terminal into a failed run instead of a silent empty success", async () => {
    const env = await fakePiEnv("error");
    const { adapter, session } = await newSession(env, "error");

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("failed");
    expect(result.content).toContain("Request timed out.");
  });

  it("maps tool_execution_* events onto tool_started / tool_completed", async () => {
    const env = await fakePiEnv("tool");
    const { adapter, session } = await newSession(env, "tool");
    const events: AgentEvent[] = [];
    adapter.subscribe(session, (event) => events.push(event));

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("success");
    const tools = events.filter((event) => event.type === "tool_started" || event.type === "tool_completed");
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ type: "tool_started", tool: "bash", callId: "c1" });
    expect(tools[1]).toMatchObject({ type: "tool_completed", tool: "bash", callId: "c1", isError: false, output: "ok" });
  });

  it("resolves an aborted prompt as cancelled instead of success", async () => {
    const env = await fakePiEnv("abort");
    const { adapter, session } = await newSession(env, "abort");

    const pending = runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    await delay(100); // let the prompt reach the process before cancelling
    await adapter.abort(session);
    const result = await pending;

    expect(result.status).toBe("cancelled");
  });

  it("rejects createSession when the binary is missing instead of crashing the process", async () => {
    const adapter = new PiRuntimeAdapter({ command: "/nonexistent/pi-binary", sessionsRoot: ".runtime-test", timeoutSeconds: 2 });
    await expect(adapter.createSession({ agentPath: process.cwd(), agentRevision: "r", connections: [] })).rejects.toThrow();
  });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A pi-shaped RPC process driven by FAKE_PI_MODE. */
const FAKE_PI_SOURCE = String.raw`#!/usr/bin/env node
const readline = require("node:readline");
const mode = process.env.FAKE_PI_MODE || "normal";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const endWith = (willRetry, message, stop) => {
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: message } });
  send({ type: "agent_end", willRetry, messages: [{ role: "assistant", content: [], stopReason: stop, errorMessage: stop === "error" ? "Request timed out." : undefined }] });
  send({ type: "agent_settled" });
  setTimeout(() => process.exit(0), 20);
};
rl.on("line", (line) => {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (event.type === "get_state") {
    send({ id: event.id, type: "response", success: true, data: { sessionFile: "fake.session", sessionId: "fake-1" } });
    return;
  }
  if (event.type === "abort") {
    send({ type: "agent_settled" });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  if (event.type !== "prompt") return;
  if (mode === "normal") {
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial " } });
    setTimeout(() => endWith(false, "answer", "stop"), 200);
  } else if (mode === "retry") {
    // empty error end, willRetry true -> pi retries and finally answers
    send({ type: "agent_end", willRetry: true, messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "Request timed out." }] });
    setTimeout(() => {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "real answer" } });
      send({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", content: [], stopReason: "stop" }] });
      send({ type: "agent_settled" });
      setTimeout(() => process.exit(0), 20);
    }, 400);
  } else if (mode === "error") {
    // final end with error and no answer
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "some text" } });
    send({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "Request timed out." }] });
    send({ type: "agent_settled" });
    setTimeout(() => process.exit(0), 20);
  } else if (mode === "tool") {
    send({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "echo hi" } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "out" } });
    send({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: "ok", isError: false });
    send({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", content: [], stopReason: "stop" }] });
    send({ type: "agent_settled" });
    setTimeout(() => process.exit(0), 20);
  } else if (mode === "abort") {
    // stays alive until an abort arrives
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
  }
});
`;

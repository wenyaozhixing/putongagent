import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexRuntimeAdapter } from "../engine/runtime/adapters/codex.js";
import { runToResult } from "../engine/runtime/index.js";
import type { AgentEvent, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";
import type { ModelConnection } from "../engine/model-connections/types.js";

/**
 * A stand-in for the real `codex` CLI. It speaks the same JSONL event protocol the official
 * `@openai/codex-sdk` parses (`exec --experimental-json`), so the adapter's mapping can be driven
 * without a Codex install, auth, or network. Behaviour is switched by `FAKE_CODEX_MODE`.
 */
const FAKE_CODEX_SOURCE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { process.stdout.write("codex-cli 0.0.0-fake\n"); process.exit(0); }
if (process.env.FAKE_CODEX_ARGV_FILE) fs.writeFileSync(process.env.FAKE_CODEX_ARGV_FILE, JSON.stringify(process.argv));
if (process.env.FAKE_CODEX_KEY_FILE) fs.writeFileSync(process.env.FAKE_CODEX_KEY_FILE, process.env.PROTO_AGENT_CODEX_API_KEY || "");
const mode = process.env.FAKE_CODEX_MODE || "success";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (process.env.FAKE_CODEX_PROMPT_FILE) fs.writeFileSync(process.env.FAKE_CODEX_PROMPT_FILE, input);
  if (mode === "hang") { emit({ type: "thread.started", thread_id: "t1" }); return; }
  if (mode === "error") { emit({ type: "thread.started", thread_id: "t1" }); emit({ type: "turn.failed", error: { message: "boom" } }); process.exit(0); return; }
  if (mode === "crash") { process.stderr.write("login required: run codex login\n"); process.exit(3); }
  if (mode === "tool_fail") {
    emit({ type: "thread.started", thread_id: "t1" });
    emit({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "false", aggregated_output: "nope", exit_code: 2, status: "failed" } });
    emit({ type: "turn.completed", usage: {} });
    process.exit(0);
    return;
  }
  emit({ type: "thread.started", thread_id: "t1" });
  emit({ type: "turn.started" });
  // A non-fatal item-level error (real codex emits these, e.g. unknown model metadata): must not
  // abort the turn.
  emit({ type: "item.completed", item: { id: "e0", type: "error", message: "Model metadata not found." } });
  emit({ type: "item.started", item: { id: "r1", type: "reasoning", text: "" } });
  emit({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "let me think" } });
  emit({ type: "item.started", item: { id: "c1", type: "command_execution", command: "ls -la", aggregated_output: "", status: "in_progress" } });
  emit({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "ls -la", aggregated_output: "file.txt", exit_code: 0, status: "completed" } });
  emit({ type: "item.started", item: { id: "w1", type: "web_search", query: "weather" } });
  emit({ type: "item.completed", item: { id: "w1", type: "web_search", query: "weather" } });
  emit({ type: "item.started", item: { id: "m1", type: "agent_message", text: "" } });
  emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "first" } });
  emit({ type: "item.completed", item: { id: "m2", type: "agent_message", text: "second" } });
  emit({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } });
  process.exit(0);
});
`;

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
const live: Array<{ adapter: CodexRuntimeAdapter; session: RuntimeSession }> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  await Promise.all(live.splice(0).map(({ adapter, session }) => adapter.disposeSession(session.id).catch(() => undefined)));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface FakeEnv { script: string; agentPath: string; root: string; }

async function fakeCodexEnv(): Promise<FakeEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), "fake-codex-"));
  roots.push(root);
  const script = path.join(root, "fake-codex");
  await writeFile(script, FAKE_CODEX_SOURCE, "utf8");
  await chmod(script, 0o755);
  const agentPath = path.join(root, "agent");
  await mkdir(agentPath, { recursive: true });
  await writeFile(path.join(agentPath, "agent.md"), "# Test Agent\n", "utf8");
  return { script, agentPath, root };
}

/** A loopback provider whose `/models` returns the given models — the shared, protocol-agnostic discovery. */
async function serveListing(entries: Array<string | { id: string; endpoints?: string[] }>): Promise<string> {
  const data = entries.map((entry) => typeof entry === "string" ? { id: entry } : { id: entry.id, ...(entry.endpoints ? { supported_endpoints: entry.endpoints } : {}) });
  const server = createServer((_request, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ data })); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

function connection(overrides: Partial<ModelConnection> = {}): ModelConnection {
  return { id: "c", name: "C", baseUrl: "https://example.invalid/v1", apiKey: "k", createdAt: "", updatedAt: "", ...overrides };
}

function context(agentPath: string, overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  return { agentPath, agentRevision: "r1", connections: [], ...overrides };
}

async function start(env: FakeEnv, mode: string, overrides: Partial<RuntimeContext> = {}, adapterOptions: { env?: Record<string, string> } = {}): Promise<{ adapter: CodexRuntimeAdapter; session: RuntimeSession }> {
  const adapter = new CodexRuntimeAdapter({ command: env.script, environment: { FAKE_CODEX_MODE: mode, ...adapterOptions.env }, timeoutSeconds: 10 });
  const session = await adapter.createSession(context(env.agentPath, overrides));
  live.push({ adapter, session });
  return { adapter, session };
}

function collect(adapter: CodexRuntimeAdapter, session: RuntimeSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  adapter.subscribe(session, (event) => events.push(event));
  return events;
}

describe("CodexRuntimeAdapter", () => {
  it("declares a real sandbox + streaming, and can drive Responses-capable connections", () => {
    const adapter = new CodexRuntimeAdapter({});
    expect(adapter.capabilities()).toMatchObject({ streaming: true, sessionResume: true, cancel: true, permissions: true, pathSandbox: true });
    // Codex only speaks the Responses wire protocol, so it can use OpenAI-compatible connections
    // (per-model filtering keeps out the ones a connection serves on other endpoints).
    expect(adapter.capabilities().connectionProtocols).toEqual(["openai"]);
  });

  it("offers only the default model when there are no connections", async () => {
    const adapter = new CodexRuntimeAdapter({});
    expect((await adapter.listModels([])).map((model) => model.id)).toEqual(["default"]);
  });

  it("lists a connection's models served on /responses, dropping the rest", async () => {
    const adapter = new CodexRuntimeAdapter({});
    const baseUrl = await serveListing([
      { id: "deepseek-chat", endpoints: ["/responses"] },
      { id: "deepseek-chat-old", endpoints: ["/chat/completions"] },
      { id: "undeclared" },
    ]);
    const models = await adapter.listModels([connection({ id: "ds", baseUrl })]);
    // `/responses`-only kept, `/chat/completions`-only dropped, undeclared left in rather than guessed at.
    expect(models.map((model) => model.id)).toEqual(["default", "connection:ds:deepseek-chat", "connection:ds:undeclared"]);
  });

  it("resolves a connection model to its connection, and refuses an unknown one", async () => {
    const env = await fakeCodexEnv();
    const adapter = new CodexRuntimeAdapter({ command: env.script });
    const session = await adapter.createSession(context(env.agentPath, { model: "connection:deepseek:deepseek-chat", connections: [connection({ id: "deepseek", baseUrl: "https://api.deepseek.com" })] }));
    live.push({ adapter, session });
    expect(session.providerMetadata).toMatchObject({ model: "deepseek-chat", connectionId: "deepseek" });
    await expect(adapter.createSession(context(env.agentPath, { model: "connection:missing:m", connections: [] }))).rejects.toThrow(/baseUrl/);
  });

  it("maps the JSONL turn onto the unified event stream, ignoring the non-fatal item error", async () => {
    const env = await fakeCodexEnv();
    const { adapter, session } = await start(env, "success");
    const events = collect(adapter, session);

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    expect(result.status).toBe("success");
    // Two agent_message items in one turn are separate paragraphs; the persisted answer keeps them apart.
    expect(result.content).toBe("first\n\nsecond");
    expect(events.map((event) => event.type)).toEqual([
      "agent_started", "reasoning", "tool_started", "tool_completed", "tool_started", "tool_completed", "message_delta", "message_delta", "agent_completed",
    ]);
    expect(events.find((event) => event.type === "reasoning")).toMatchObject({ text: "let me think" });
    expect(events.find((event) => event.type === "tool_started")).toMatchObject({ tool: "ls -la", callId: "c1" });
    expect(events.find((event) => event.type === "tool_completed")).toMatchObject({ callId: "c1", output: "file.txt", isError: false });
    expect(events.filter((event) => event.type === "tool_started")[1]).toMatchObject({ tool: "web_search" });
  });

  it("flags a command that exited non-zero as a tool error", async () => {
    const env = await fakeCodexEnv();
    const { adapter, session } = await start(env, "tool_fail");
    const events = collect(adapter, session);

    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(events.find((event) => event.type === "tool_completed")).toMatchObject({ callId: "c1", isError: true });
  });

  it("reports a failed turn as an agent error", async () => {
    const env = await fakeCodexEnv();
    const { adapter, session } = await start(env, "error");

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toBe("boom");
  });

  it("carries the exit code and stderr tail when Codex dies without a terminal event", async () => {
    const env = await fakeCodexEnv();
    const { adapter, session } = await start(env, "crash");

    const result = await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(result.status).toBe("failed");
    expect(result.content).toContain("code 3");
    expect(result.content).toContain("login required");
  });

  it("surfaces a missing binary as unavailable and as a failed run", async () => {
    const adapter = new CodexRuntimeAdapter({ command: "/nonexistent/codex-binary" });
    expect(await adapter.healthCheck()).toBe(false);
    const session = await adapter.createSession(context(process.cwd()));
    live.push({ adapter, session });
    const result = await runToResult(adapter, session, { prompt: "hi", cwd: process.cwd(), timeoutSeconds: 5 });
    expect(result.status).toBe("failed");
  });

  it("reports health true for an installed binary", async () => {
    const env = await fakeCodexEnv();
    expect(await new CodexRuntimeAdapter({ command: env.script }).healthCheck()).toBe(true);
  });

  it("launches with the sandbox preset, reasoning effort, model, and the agent.md project-doc fallback", async () => {
    const env = await fakeCodexEnv();
    const argvFile = path.join(env.root, "argv.json");
    const { adapter, session } = await start(
      env,
      "success",
      { model: "gpt-5-codex", permissions: { preset: "danger-full-access" }, thinkingEffort: "high" },
      { env: { FAKE_CODEX_ARGV_FILE: argvFile } },
    );
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    const argv = (JSON.parse(await readFile(argvFile, "utf8")) as string[]).slice(2); // [node, script, ...args]
    expect(argv.slice(0, 2)).toEqual(["exec", "--experimental-json"]);
    expect(argv).toContain("--cd");
    expect(argv[argv.indexOf("--cd") + 1]).toBe(env.agentPath);
    expect(argv[argv.indexOf("--sandbox") + 1]).toBe("danger-full-access");
    expect(argv[argv.indexOf("--model") + 1]).toBe("gpt-5-codex");
    expect(argv.join(" ")).toContain('model_reasoning_effort="high"');
    // Without this, Codex never loads the Agent's agent.md, so the Agent has no identity.
    expect(argv.join(" ")).toContain('project_doc_fallback_filenames=["agent.md","AGENTS.md"]');
    // Not --ephemeral: the thread must persist so later turns can `resume` it.
    expect(argv).not.toContain("--ephemeral");
    expect(argv).toContain("--skip-git-repo-check");
  });

  it("resumes codex's own thread on later turns, so only the new message is sent", async () => {
    const env = await fakeCodexEnv();
    const argvFile = path.join(env.root, "argv.json");
    const { adapter, session } = await start(env, "success", {}, { env: { FAKE_CODEX_ARGV_FILE: argvFile } });

    await runToResult(adapter, session, { prompt: "first task", cwd: env.agentPath, timeoutSeconds: 10 });
    const first = (JSON.parse(await readFile(argvFile, "utf8")) as string[]).slice(2); // [node, script, ...args]
    expect(first).not.toContain("resume"); // a new thread on the first turn

    await runToResult(adapter, session, { prompt: "A", cwd: env.agentPath, timeoutSeconds: 10 });
    const second = (JSON.parse(await readFile(argvFile, "utf8")) as string[]).slice(2);
    // The thread id came from `thread.started`; `resume <id>` rides at the end, like the SDK.
    expect(second.slice(-2)).toEqual(["resume", "t1"]);
  });

  it("injects a connection's provider config, keeping the key in the child env (never argv)", async () => {
    const env = await fakeCodexEnv();
    const argvFile = path.join(env.root, "argv.json");
    const keyFile = path.join(env.root, "key.txt");
    const { adapter, session } = await start(
      env,
      "success",
      { model: "connection:deepseek:deepseek-chat", connections: [connection({ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "sk-secret-value" })] },
      { env: { FAKE_CODEX_ARGV_FILE: argvFile, FAKE_CODEX_KEY_FILE: keyFile } },
    );
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });

    const argv = (JSON.parse(await readFile(argvFile, "utf8")) as string[]).slice(2);
    const joined = argv.join(" ");
    expect(joined).toContain('model_provider="connection-deepseek"');
    expect(joined).toContain('model_providers.connection-deepseek.base_url="https://api.deepseek.com"');
    expect(joined).toContain('model_providers.connection-deepseek.env_key="PROTO_AGENT_CODEX_API_KEY"');
    expect(argv[argv.indexOf("--model") + 1]).toBe("deepseek-chat");
    // The credential must travel through the environment, never the command line.
    expect(joined).not.toContain("sk-secret-value");
    expect(await readFile(keyFile, "utf8")).toBe("sk-secret-value");
  });

  it("omits --model for the default, and sends no reasoning effort when unset", async () => {
    const env = await fakeCodexEnv();
    const argvFile = path.join(env.root, "argv.json");
    const { adapter, session } = await start(env, "success", {}, { env: { FAKE_CODEX_ARGV_FILE: argvFile } });
    await runToResult(adapter, session, { prompt: "hi", cwd: env.agentPath, timeoutSeconds: 10 });
    const argv = (JSON.parse(await readFile(argvFile, "utf8")) as string[]).slice(2); // [node, script, ...args]

    expect(argv).not.toContain("--model");
    expect(argv.join(" ")).not.toContain("model_reasoning_effort");
    expect(argv.join(" ")).not.toContain("model_provider");
  });

  it("writes the prompt to stdin, not argv", async () => {
    const env = await fakeCodexEnv();
    const promptFile = path.join(env.root, "prompt.txt");
    const { adapter, session } = await start(env, "success", {}, { env: { FAKE_CODEX_PROMPT_FILE: promptFile } });
    await runToResult(adapter, session, { prompt: "the actual prompt", cwd: env.agentPath, timeoutSeconds: 10 });
    expect(await readFile(promptFile, "utf8")).toBe("the actual prompt");
  });

  it("rejects a second send while the first is still running", async () => {
    const env = await fakeCodexEnv();
    const { adapter, session } = await start(env, "hang");
    const started = new Promise<void>((resolve) => adapter.subscribe(session, (event) => { if (event.type === "agent_started") resolve(); }));
    void adapter.send(session, { type: "text", text: "one" });
    await started;
    await expect(adapter.send(session, { type: "text", text: "two" })).rejects.toThrow(/busy/);
  });

  it("reports an aborted run as cancelled", async () => {
    const env = await fakeCodexEnv();
    const { adapter, session } = await start(env, "hang");
    const events = collect(adapter, session);
    const started = new Promise<void>((resolve) => adapter.subscribe(session, (event) => { if (event.type === "agent_started") resolve(); }));
    void adapter.send(session, { type: "text", text: "one" });
    await started;
    await adapter.abort(session);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events.at(-1)).toMatchObject({ type: "run_cancelled" });
  });
});

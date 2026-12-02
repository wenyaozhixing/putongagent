import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessRuntimeAdapter, RuntimeRegistry, runToResult } from "../engine/runtime/index.js";
import type { RuntimeResult, RuntimeSession } from "../engine/runtime/types.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("RuntimeRegistry", () => {
  it("registers, sorts and resolves adapters", () => {
    const make = (name: string) => new ProcessRuntimeAdapter({ name, command: process.execPath, args: ["-e", "process.stdout.write('ok')"], capabilities: {}, sessionsRoot: "/tmp/runtime-tests" });
    const registry = new RuntimeRegistry();
    registry.register(make("zeta"));
    registry.register(make("alpha"));

    expect(registry.has("alpha")).toBe(true);
    expect(registry.get("alpha").name).toBe("alpha");
    expect(registry.names()).toEqual(["alpha", "zeta"]);
    expect(() => registry.get("missing")).toThrow("Runtime not registered");
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** createSession + runToResult — the one-shot blocking shape the new API preserves. */
async function runPrompt(adapter: ProcessRuntimeAdapter, cwd: string, prompt: string): Promise<RuntimeResult> {
  const session: RuntimeSession = await adapter.createSession({ agentPath: cwd, agentRevision: "abc123", connections: [] });
  return runToResult(adapter, session, { prompt, cwd });
}

describe("ProcessRuntimeAdapter", () => {
  it("creates a persistent runtime session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-test-"));
    roots.push(root);
    const adapter = new ProcessRuntimeAdapter({ name: "test", command: process.execPath, args: ["-e", "process.stdout.write('ok')"], capabilities: {}, sessionsRoot: root });

    const session = await adapter.createSession({ agentPath: root, agentRevision: "abc123", connections: [] });
    expect(session.runtime).toBe("test");
    expect(session.agentPath).toBe(root);
    expect(session.agentRevision).toBe("abc123");
    expect(await readFile(path.join(root, "test", "sessions", session.id, "session.json"), "utf8")).toContain(session.id);
  });

  it("runs a prompt in the working directory and returns its stdout", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-test-"));
    roots.push(root);
    const adapter = new ProcessRuntimeAdapter({ name: "test", command: process.execPath, args: ["-e", "process.stdout.write(process.argv[1])"], capabilities: {}, sessionsRoot: root });

    const result = await runPrompt(adapter, root, "hello");
    expect(result).toMatchObject({ status: "success", content: "hello" });
  });

  it("reports failed when the process exits non-zero", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-test-"));
    roots.push(root);
    const adapter = new ProcessRuntimeAdapter({ name: "test", command: process.execPath, args: ["-e", "process.stderr.write('bad');process.exit(2)"], capabilities: {}, sessionsRoot: root });

    const result = await runPrompt(adapter, root, "ignored");
    expect(result.status).toBe("failed");
    expect(`${result.content} ${result.logsRef ?? ""}`).toContain("bad");
  });

  it("surfaces an adapter-level timeout as a failed run with a clear message", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-test-"));
    roots.push(root);
    const adapter = new ProcessRuntimeAdapter({ name: "test", command: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"], capabilities: {}, sessionsRoot: root, timeoutSeconds: 0.05 });

    const result = await runPrompt(adapter, root, "ignored");
    expect(result.status).toBe("failed");
    expect(result.content).toContain("timed out");
  });

  it("resumes an existing session handle by id", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-test-"));
    roots.push(root);
    const adapter = new ProcessRuntimeAdapter({ name: "test", command: process.execPath, args: ["-e", "process.stdout.write('ok')"], capabilities: {}, sessionsRoot: root });

    const session = await adapter.createSession({ agentPath: root, agentRevision: "abc123", connections: [] });
    const resumed = await adapter.resumeSession(session.id, { agentPath: root, agentRevision: "abc123", connections: [] });
    expect(resumed.id).toBe(session.id);
    await expect(adapter.resumeSession("does-not-exist", { agentPath: root, agentRevision: "abc123", connections: [] })).rejects.toThrow(/not found/i);
  });

  it("emits a synthetic terminal through subscribe (no streaming deltas)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-test-"));
    roots.push(root);
    const adapter = new ProcessRuntimeAdapter({ name: "test", command: process.execPath, args: ["-e", "process.stdout.write('ok')"], capabilities: { streaming: false }, sessionsRoot: root });
    const session = await adapter.createSession({ agentPath: root, agentRevision: "r1", connections: [] });

    const events: string[] = [];
    adapter.subscribe(session, (event) => {
      if (event.type === "agent_completed" || event.type === "agent_error") events.push(event.type);
    });
    void adapter.send(session, { type: "text", text: "hi" });
    await waitFor(() => events.length > 0);

    expect(events).toEqual(["agent_completed"]);
    expect(adapter.capabilities().streaming).toBe(false);
  });

  it("reports command health accurately", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-test-"));
    roots.push(root);
    const healthy = new ProcessRuntimeAdapter({ name: "healthy", command: process.execPath, capabilities: {}, sessionsRoot: root });
    const missing = new ProcessRuntimeAdapter({ name: "missing", command: "definitely-not-installed-runtime", capabilities: {}, sessionsRoot: root });
    expect(await healthy.healthCheck()).toBe(true);
    expect(await missing.healthCheck()).toBe(false);
  });
});

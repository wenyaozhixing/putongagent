import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import { AgentLockManager } from "../server/agent-lock.js";
import { AgentPasswordStore } from "../engine/agent/passwords.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";

const apiFetch: typeof fetch = (input, init) => fetch(input, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });

const servers: ReturnType<typeof createServer>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function deps(passwordFile: string) {
  const agent = (name: string) => ({ name, description: `${name} desc`, root: `/agents/${name}`, revision: "rev-1", manifest: { name } });
  const agents = {
    list: vi.fn().mockResolvedValue([agent("demo"), agent("other")]),
    load: vi.fn().mockImplementation(async (name: string) => agent(name)),
    currentRevision: vi.fn().mockResolvedValue("rev-1"),
    create: vi.fn(), fork: vi.fn(), remove: vi.fn().mockResolvedValue(undefined),
  } as unknown as AgentRepository;
  const runtime = { name: "pi", capabilities: () => ({ shell: true }), healthCheck: vi.fn().mockResolvedValue(true) };
  const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
  const session = (overrides: Record<string, unknown> = {}) => ({ id: "s1", agent: "demo", runtime: "pi", agentRevision: "rev-1", status: "active", executionStatus: "idle", messages: [], createdAt: "2026-01-01", updatedAt: "2026-01-01", ...overrides });
  const sessions = {
    create: vi.fn().mockImplementation(async (input: { agent: string }) => session({ agent: input.agent })),
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(session()),
    startSend: vi.fn().mockResolvedValue(session({ executionStatus: "running" })),
    send: vi.fn(), complete: vi.fn(), abort: vi.fn(), setPermissions: vi.fn(),
  } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 3600 };
  const modelConnections = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn(), listForRuntime: vi.fn().mockResolvedValue([]) } as unknown as import("../engine/model-connections/store.js").ModelConnectionStore;
  const scheduler = { start: vi.fn(), stop: vi.fn(), reconcile: vi.fn().mockResolvedValue(undefined), isRegistered: vi.fn(), runNow: vi.fn() } as unknown as import("../engine/schedule/scheduler.js").Scheduler;
  const scheduleStore = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn() } as unknown as import("../engine/schedule/types.js").ScheduleStore;
  const scheduleState = { all: vi.fn().mockResolvedValue({}), get: vi.fn().mockResolvedValue({}), set: vi.fn(), prune: vi.fn() } as unknown as import("../engine/schedule/types.js").ScheduleStateStore;
  return {
    agents, runtimes, runtimeProfile, sessions, modelConnections, scheduler, scheduleStore, scheduleState,
    agentPasswords: new AgentPasswordStore(passwordFile),
    agentLocks: new AgentLockManager(),
  };
}

async function startApi() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-lock-"));
  dirs.push(dir);
  const d = deps(path.join(dir, "passwords.json"));
  const server = createApiServer(d);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return { d, base: `http://127.0.0.1:${address.port}` };
}

async function json(url: string, init?: RequestInit) {
  const response = await apiFetch(url, init);
  const body = await response.json().catch(() => ({}));
  return { response, body };
}
const withToken = (token: string): Record<string, string> => ({ "x-agent-token": token });

describe("AgentPasswordStore", () => {
  it("verifies only the right password and clears cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agent-lock-store-"));
    dirs.push(dir);
    const store = new AgentPasswordStore(path.join(dir, "passwords.json"));
    expect(await store.isLocked("demo")).toBe(false);
    await store.set("demo", "s3cret");
    expect(await store.isLocked("demo")).toBe(true);
    expect(await store.verify("demo", "s3cret")).toBe(true);
    expect(await store.verify("demo", "wrong")).toBe(false);
    // Persists across instances (same file).
    expect(await new AgentPasswordStore(path.join(dir, "passwords.json")).isLocked("demo")).toBe(true);
    await store.set("demo", null);
    expect(await store.isLocked("demo")).toBe(false);
    expect(await store.verify("demo", "s3cret")).toBe(false);
  });
});

describe("Agent lock guard", () => {
  it("leaves agents reachable while no password is set", async () => {
    const { base } = await startApi();
    expect((await json(`${base}/api/agents/demo`)).response.status).toBe(200);
    expect((await json(`${base}/api/agents`)).body.data[0].locked).toBe(false);
  });

  it("blocks every Agent-scoped route once locked, and lets the unlock token through", async () => {
    const { d, base } = await startApi();
    await d.agentPasswords.set("demo", "pw");

    // The list stays reachable — the UI needs it to draw the lock — and reports the state.
    const list = await json(`${base}/api/agents`);
    expect(list.response.status).toBe(200);
    expect(list.body.data.find((a: { name: string }) => a.name === "demo").locked).toBe(true);

    // Reads, bodies, and session-scoped writes are all blocked by the same choke point.
    expect((await json(`${base}/api/agents/demo`)).response.status).toBe(401);
    expect((await json(`${base}/api/agents/demo/prompt`)).response.status).toBe(401);
    // Deletes too: the card's delete button must not reach the server without the password.
    expect((await json(`${base}/api/agents/demo`, { method: "DELETE" })).response.status).toBe(401);
    const create = await json(`${base}/api/sessions`, { method: "POST", body: JSON.stringify({ agent: "demo" }) });
    expect(create.response.status).toBe(401);
    expect(create.body.data.code).toBe("AGENT_LOCKED");
    expect(create.body.data.agent).toBe("demo");
    expect((await json(`${base}/api/sessions/s1/messages`, { method: "POST", body: JSON.stringify({ prompt: "hi" }) })).response.status).toBe(401);

    // Wrong password never unlocks.
    expect((await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "nope" }) })).response.status).toBe(401);

    const unlocked = await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "pw" }) });
    expect(unlocked.response.status).toBe(200);
    const token = unlocked.body.data.token as string;
    expect(typeof token).toBe("string");

    expect((await json(`${base}/api/agents/demo`, { headers: withToken(token) })).response.status).toBe(200);
    expect((await json(`${base}/api/sessions`, { method: "POST", headers: withToken(token), body: JSON.stringify({ agent: "demo" }) })).response.status).toBe(201);
    // A token for another agent does not open this one.
    await d.agentPasswords.set("other", "other-pw");
    const otherToken = (await json(`${base}/api/agents/other/unlock`, { method: "POST", body: JSON.stringify({ password: "other-pw" }) })).body.data.token as string;
    expect((await json(`${base}/api/agents/demo`, { headers: withToken(otherToken) })).response.status).toBe(401);
    expect((await json(`${base}/api/agents/other`, { headers: withToken(otherToken) })).response.status).toBe(200);
  });

  it("requires an unlock to change or clear an existing password", async () => {
    const { d, base } = await startApi();
    await d.agentPasswords.set("demo", "pw");

    expect((await json(`${base}/api/agents/demo/password`, { method: "POST", body: JSON.stringify({ password: "next" }) })).response.status).toBe(401);

    const token = (await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "pw" }) })).body.data.token as string;
    expect((await json(`${base}/api/agents/demo/password`, { method: "POST", headers: withToken(token), body: JSON.stringify({ password: "next" }) })).response.status).toBe(200);
    // Rotated: old password is dead, new one works.
    expect((await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "pw" }) })).response.status).toBe(401);
    const fresh = (await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "next" }) })).body.data.token as string;

    expect((await json(`${base}/api/agents/demo/password`, { method: "POST", headers: withToken(fresh), body: JSON.stringify({ password: null }) })).response.status).toBe(200);
    // Cleared: the Agent is open again, and the list says so.
    expect((await json(`${base}/api/agents/demo`)).response.status).toBe(200);
    const cleared = await json(`${base}/api/agents`);
    expect(cleared.body.data.find((a: { name: string }) => a.name === "demo").locked).toBe(false);
  });

  it("用显示名进来的请求，密码与解锁令牌都记在身份名下（同一个 Agent 不能有两套锁）", async () => {
    const { d, base } = await startApi();
    // 请求里可能是显示名别名，但 `load()` 会解析回身份名：存储键必须是身份名。
    (d.agents.load as unknown as { mockImplementation: (fn: (name: string) => Promise<unknown>) => void }).mockImplementation(async (name: string) => ({ name: name === "演示名" ? "demo" : name, description: "", root: "/agents/demo", revision: "rev-1", manifest: { name: "demo" } }));

    const set = await json(`${base}/api/agents/${encodeURIComponent("演示名")}/password`, { method: "POST", body: JSON.stringify({ password: "pw" }) });
    expect(set.response.status).toBe(200);

    // 用别名访问也必须被拦住：锁挂在身份名上，不解析别名就等于「用中文名绕过锁」。
    expect((await json(`${base}/api/agents/${encodeURIComponent("演示名")}/prompt`)).response.status).toBe(401);
    // 用身份名访问同一个 Agent：应当已被锁住（说明密码记在 demo 名下）。
    expect((await json(`${base}/api/agents/demo`)).response.status).toBe(401);
    const unlocked = await json(`${base}/api/agents/${encodeURIComponent("演示名")}/unlock`, { method: "POST", body: JSON.stringify({ password: "pw" }) });
    expect(unlocked.response.status).toBe(200);
    // 令牌同一个：别名换到身份名也认得。
    const token = unlocked.body.data.token as string;
    expect((await json(`${base}/api/agents/demo`, { headers: withToken(token) })).response.status).toBe(200);
  });

  it("删掉 Agent 时把密码也清掉（否则同名重建的新 Agent 一出生就锁死）", async () => {
    const { d, base } = await startApi();
    // 密码存在 `<agentsRoot>/.platform/passwords.json`，不在 Agent 工作区里：删目录带不走它。
    // 旧行为：清密码的接口自己要求先解锁 → 忘了旧密码的人只能得到「被锁住，解不开也删不掉」。
    await d.agentPasswords.set("demo", "pw");
    const token = (await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "pw" }) })).body.data.token as string;

    expect((await json(`${base}/api/agents/demo`, { method: "DELETE", headers: withToken(token) })).response.status).toBe(200);
    expect(await d.agentPasswords.isLocked("demo")).toBe(false);
    // 同名重建（这里用 mock 的 load 模拟“这个名字又存在了”）时不再被锁拦住。
    expect((await json(`${base}/api/agents/demo`)).response.status).toBe(200);
  });

  it("never blocks platform-level routes", async () => {
    const { base } = await startApi();
    expect((await json(`${base}/api/health`)).response.status).toBe(200);
    expect((await json(`${base}/api/runtime`)).response.status).toBe(200);
  });
});

import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import { request } from "node:http";
import { ConflictError, NotFoundError } from "../engine/errors.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";
import { PlatformDefaultsStore } from "../engine/defaults/store.js";
import { AppearanceStore } from "../engine/appearance/store.js";
import { LegalAcceptanceStore } from "../engine/legal/store.js";


/**
 * 本机 API 只接受 JSON 写请求（`text/plain` 属于简单请求，浏览器不预检，任意网页因此能跨站驱动它）。
 * 测试作为客户端也要带上这个头——跟真实 UI 的 `request()` 一致。
 */
const apiFetch: typeof fetch = (input, init) => fetch(input, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });

const servers: ReturnType<typeof createServer>[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function deps() {
  const agent = { name: "demo", description: "Demo", root: "/agents/demo", revision: "rev-1", manifest: { name: "demo", description: "Demo" } };
  const agents = { list: vi.fn().mockResolvedValue([agent]), load: vi.fn().mockResolvedValue(agent), currentRevision: vi.fn().mockResolvedValue("rev-1"), create: vi.fn().mockResolvedValue(agent), fork: vi.fn().mockResolvedValue({ ...agent, name: "child" }), remove: vi.fn().mockResolvedValue(undefined), setRuntime: vi.fn().mockResolvedValue(agent) } as unknown as AgentRepository;
  const runtime = { name: "pi", capabilities: () => ({ shell: true, filesystem: true, sessionResume: true, cancel: true }), healthCheck: vi.fn().mockResolvedValue(true) };
  const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
  const sessions = {
    create: vi.fn().mockResolvedValue({ id: "s1", runtimeSessionId: "rs1", agent: "demo", runtime: "pi", agentRevision: "rev-1", status: "active", executionStatus: "idle", messages: [], createdAt: "2026-01-01", updatedAt: "2026-01-01", agentRoot: "/agents/demo" }),
    list: vi.fn().mockResolvedValue([]), listSummaries: vi.fn().mockResolvedValue([]), countByAgent: vi.fn().mockResolvedValue(new Map<string, number>([["demo", 0]])),
    get: vi.fn().mockResolvedValue({ id: "s1", status: "active", executionStatus: "idle" }),
    startSend: vi.fn().mockResolvedValue({ id: "s1", status: "active", executionStatus: "running", messages: [] }),
    send: vi.fn(), complete: vi.fn().mockResolvedValue({ id: "s1", status: "completed" }), abort: vi.fn().mockResolvedValue({ id: "s1", status: "aborted" }),
    setPermissions: vi.fn().mockResolvedValue({ id: "s1", permissions: { preset: "read-only", approval: "never" } }),
    setArchived: vi.fn().mockResolvedValue({ id: "s1", archived: true }),
    setPinned: vi.fn().mockResolvedValue({ id: "s1", pinned: true }),
    setTitle: vi.fn().mockResolvedValue({ id: "s1", title: "我的对话" }),
    setRuntime: vi.fn().mockResolvedValue({ id: "s1", agent: "demo", runtime: "pi", model: "test-model" }),
    setModel: vi.fn().mockResolvedValue({ id: "s1", agent: "demo", runtime: "pi", model: "test-model" }),
  } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 3600 };
  const modelConnections = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn(), listForRuntime: vi.fn().mockResolvedValue([]) } as unknown as import("../engine/model-connections/store.js").ModelConnectionStore;
  const scheduler = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined), reconcile: vi.fn().mockResolvedValue(undefined), isRegistered: vi.fn().mockReturnValue(false), runNow: vi.fn().mockResolvedValue({}) } as unknown as import("../engine/schedule/scheduler.js").Scheduler;
  const scheduleStore = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn() } as unknown as import("../engine/schedule/types.js").ScheduleStore;
  const scheduleState = { all: vi.fn().mockResolvedValue({}), get: vi.fn().mockResolvedValue({}), set: vi.fn(), prune: vi.fn() } as unknown as import("../engine/schedule/types.js").ScheduleStateStore;
  return { agents, runtimes, runtimeProfile, sessions, modelConnections, scheduler, scheduleStore, scheduleState };
}

async function startApi(extra: Partial<import("../server/http.js").ApiDependencies> = {}) {
  const d = { ...deps(), ...extra } as ReturnType<typeof deps>; const server = createApiServer(d); servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("server did not bind");
  return { d, base: `http://127.0.0.1:${address.port}` };
}
async function json(url: string, init?: RequestInit) { const response = await apiFetch(url, init); const body = await response.json(); return { response, body }; }

describe("API", () => {
  it("returns the configured runtime profile", async () => { const { base } = await startApi(); const { response, body } = await json(`${base}/api/runtime`); expect(response.status).toBe(200); expect(body.data).toMatchObject({ provider: "pi", runtime: "pi", model: "test-model", healthy: true }); });
  // 全平台默认运行时/模型：设置页改它，新建的智能体与会话、定时任务、渠道、Workflow 的兜底都读它。
  // 所以这里要验的不是"接口 200"，而是"存下去之后共享 profile 真的变了"——消费者读的是那个对象。
  it("saves the platform default runtime/model and mutates the shared profile", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "proto-defaults-route-")); roots.push(root);
    const defaults = new PlatformDefaultsStore(root);
    const { d, base } = await startApi({ defaults, startupDefaults: { runtime: "pi", model: "test-model" } });
    (d.runtimes as unknown as { has: { mockImplementation: (fn: (name: string) => boolean) => void } }).has.mockImplementation((name) => name === "pi");

    const before = await json(`${base}/api/defaults`);
    expect(before.body.data).toEqual({ runtime: "pi", model: "test-model", startup: { runtime: "pi", model: "test-model" } });

    // 没注册过的运行时：拒绝，且不能动 profile —— 否则新会话会绑到一个不存在的 runtime 上。
    const bad = await json(`${base}/api/defaults`, { method: "POST", body: JSON.stringify({ runtime: "nope", model: "x" }) });
    expect(bad.response.status).toBe(400);
    expect(d.runtimeProfile.provider).toBe("pi");

    const ok = await json(`${base}/api/defaults`, { method: "POST", body: JSON.stringify({ runtime: "pi", model: " deepseek/deepseek-v4.1-flash " }) });
    expect(ok.response.status).toBe(200);
    expect(ok.body.data).toMatchObject({ runtime: "pi", model: "deepseek/deepseek-v4.1-flash" });
    expect(d.runtimeProfile.provider).toBe("pi");
    expect(d.runtimeProfile.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(defaults.read()).toEqual({ runtime: "pi", model: "deepseek/deepseek-v4.1-flash" });

    // 模型留空 = 交还给运行时自选
    await json(`${base}/api/defaults`, { method: "POST", body: JSON.stringify({ runtime: "pi", model: "" }) });
    expect(d.runtimeProfile.model).toBeUndefined();
    expect(defaults.read()).toEqual({ runtime: "pi" });
  });
  // 全平台皮肤：设置页改它，前端把结果贴到 <html data-skin>。这里验的是"存下去之后读得回"+"陌生值被拒"。
  it("saves the platform skin and rejects unknown ones", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "proto-appearance-route-")); roots.push(root);
    const appearance = new AppearanceStore(root);
    const { base } = await startApi({ appearance });

    const before = await json(`${base}/api/appearance`);
    expect(before.response.status).toBe(200);
    expect(before.body.data).toEqual({ skin: "warm", skins: ["warm", "dark", "indigo", "coral", "violet", "teal", "magenta", "midnight"] });

    const bad = await json(`${base}/api/appearance`, { method: "POST", body: JSON.stringify({ skin: "neon" }) });
    expect(bad.response.status).toBe(400);
    expect(appearance.read()).toEqual({ skin: "warm" });

    const ok = await json(`${base}/api/appearance`, { method: "POST", body: JSON.stringify({ skin: "dark" }) });
    expect(ok.response.status).toBe(200);
    expect(ok.body.data).toMatchObject({ skin: "dark" });
    expect(appearance.read()).toEqual({ skin: "dark" });
  });
  // 条款接受记录：**服务端才是真相**（`<dataRoot>/legal-acceptance.json`）。
  // 只存 localStorage 时，换 API_PORT / 清站点数据 / 换浏览器就会让"我同意过"凭空消失——
  // 那是合规漏洞（用户以为同意过，系统里没有记录），不是体验问题。
  it("条款接受记录落在数据目录里，畸形记录不会变成已同意", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "proto-legal-acceptance-")); roots.push(root);
    const legalAcceptance = new LegalAcceptanceStore(root);
    const { base } = await startApi({ legalAcceptance });

    const before = await json(`${base}/api/legal/acceptance`);
    expect(before.response.status).toBe(200);
    expect(before.body.data.acceptance).toBeNull();

    const record = { versions: { terms: "2026-10-21", privacy: "2026-10-10", "third-party": "2026-10-10" }, acceptedAt: "2026-10-21T06:03:00.000Z" };
    const put = await json(`${base}/api/legal/acceptance`, { method: "PUT", body: JSON.stringify(record) });
    expect(put.response.status).toBe(200);
    expect(put.body.data.acceptance).toMatchObject(record);
    // 记一下是在哪类系统上同意的（只为出问题时说得清），不记 IP / 机器名 / 用户名。
    expect(put.body.data.acceptance.platform).toBe(process.platform);

    // 换个 store 实例读 = 模拟重启（记录必须落盘，不是进程内状态）。
    expect(await new LegalAcceptanceStore(root).get()).toMatchObject(record);
    const after = await json(`${base}/api/legal/acceptance`);
    expect(after.body.data.acceptance).toMatchObject(record);

    // 畸形记录（版本号不是字符串、文档 id 不认识、时间不是时间）一律 400，且不覆盖已有记录。
    for (const bad of [{ versions: { terms: 42 } }, { versions: { "../../etc": "x" } }, { versions: {} }, { versions: { terms: "2026-10-21" }, acceptedAt: "not-a-date" }]) {
      const res = await json(`${base}/api/legal/acceptance`, { method: "PUT", body: JSON.stringify(bad) });
      expect(res.response.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await legalAcceptance.get()).toMatchObject(record);
  });
  // 精简包首启门的「不同意，退出」：精简版没有 preload 桥（用的是系统 Edge），点 ✗ 只是收进托盘，
  // 所以退出走同源 POST → 后端写一张纸条 → 启动器读到就关窗、停后端、退托盘。
  // 接口**只在启动器在跑时**存在：源码检出 / 浏览器里给它一条 404，界面就不会摆一个按不动的按钮。
  it("启动器在跑时才提供「退出应用」接口，且写的是启动器认的那张纸条", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "proto-quit-")); roots.push(root);
    const platformInfo = { version: "0.1.54", repoRoot: root, dataRoot: root, agentsRoot: root, runtimeRoot: root, gitAvailable: true };

    const withoutLauncher = await startApi({ platformInfo });
    expect((await json(`${withoutLauncher.base}/api/platform`)).body.data.launcher).toBe(false);
    const missing = await json(`${withoutLauncher.base}/api/desktop/quit`, { method: "POST", body: "{}" });
    expect(missing.response.status).toBe(404);

    const withLauncher = await startApi({ platformInfo, launcher: true });
    expect((await json(`${withLauncher.base}/api/platform`)).body.data.launcher).toBe(true);
    const quit = await json(`${withLauncher.base}/api/desktop/quit`, { method: "POST", body: "{}" });
    expect(quit.response.status).toBe(200);
    // 文件名必须与 launcher.js 的 QUIT_FILE（`<数据目录>/quit.requested`）逐字一致，否则界面点了没反应。
    expect(await readFile(path.join(root, "quit.requested"), "utf8")).toContain("api");
  });
  it("lists hosted runtimes under the canonical runtimes endpoint", async () => { const { base } = await startApi(); const { response, body } = await json(`${base}/api/runtime/runtimes`); expect(response.status).toBe(200); expect(body.data).toHaveLength(1); expect(body.data[0]).toMatchObject({ runtime: "pi", provider: "pi", healthy: true, models: [] }); });
  it("只在目录里列扫到的运行时：没装的（healthCheck=false）不出现", async () => {
    const healthy = { name: "pi", capabilities: () => ({ shell: true }), healthCheck: vi.fn().mockResolvedValue(true) };
    const absent = { name: "ghost", capabilities: () => ({ shell: true }), healthCheck: vi.fn().mockResolvedValue(false) };
    const runtimes = { names: () => ["pi", "ghost"], has: () => true, get: (name: string) => (name === "pi" ? healthy : absent) } as unknown as RuntimeRegistry;
    const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi", "ghost"], capabilities: { shell: true }, timeout_seconds: 3600 };
    const { base } = await startApi({ runtimes, runtimeProfile });
    const { body } = await json(`${base}/api/runtime/runtimes`);
    expect(body.data.map((entry: { runtime: string }) => entry.runtime)).toEqual(["pi"]);
  });
  it("默认运行时即使当下不可用也保留——那是要让用户看见的故障，不能被悄悄藏掉", async () => {
    const absent = { name: "ghost", capabilities: () => ({ shell: true }), healthCheck: vi.fn().mockResolvedValue(false) };
    const runtimes = { names: () => ["ghost"], has: () => true, get: () => absent } as unknown as RuntimeRegistry;
    const runtimeProfile: RuntimeProfile = { provider: "ghost", providers: ["ghost"], capabilities: { shell: true }, timeout_seconds: 3600 };
    const { base } = await startApi({ runtimes, runtimeProfile });
    const { body } = await json(`${base}/api/runtime/runtimes`);
    expect(body.data.map((entry: { runtime: string }) => entry.runtime)).toEqual(["ghost"]);
  });
  it("lists agents", async () => { const { base } = await startApi(); const { response, body } = await json(`${base}/api/agents`); expect(response.status).toBe(200); expect(body.data[0].name).toBe("demo"); });
  it("counts an Agent's sessions without loading any transcript", async () => {
    const { d, base } = await startApi();
    (d.sessions as unknown as { countByAgent: { mockResolvedValue: (value: unknown) => void } }).countByAgent.mockResolvedValue(new Map([["demo", 7]]));
    const { body } = await json(`${base}/api/agents/summary`);
    expect(body.data[0].sessionCount).toBe(7);
    expect(d.sessions.list).not.toHaveBeenCalled();
  });
  it("returns session summaries, never transcripts", async () => {
    const { d, base } = await startApi();
    const summary = { id: "s1", agent: "demo", archived: false, preview: "hi", executionStatus: "idle", status: "active", messageCount: 1, updatedAt: "2026-01-01" };
    (d.sessions as unknown as { listSummaries: { mockResolvedValue: (value: unknown) => void } }).listSummaries.mockResolvedValue([summary]);
    const { response, body } = await json(`${base}/api/sessions?agent=demo`);
    expect(response.status).toBe(200);
    expect(body.data[0]).toMatchObject({ id: "s1", preview: "hi" });
    expect(body.data[0].messages).toBeUndefined();
    expect(d.sessions.list).not.toHaveBeenCalled();
  });
  it("serves upgrade-status as its own route, not as an agent named upgrade-status", async () => { const { base } = await startApi(); const { response, body } = await json(`${base}/api/agents/upgrade-status`); expect(response.status).toBe(200); expect(body.data).toEqual({ count: 0, agents: [] }); });
  // 全量审计一次 0.8s，而首页挂载/切回窗口/每轮结束都会来问同一个数字：TTL 内必须不重算。
  it("upgrade-status 用短缓存：缓存期内不重算，?fresh=1 立刻重算", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "proto-upgrade-cache-")); roots.push(tmp);
    const agentsRoot = path.join(tmp, "agents");
    const repoRoot = path.join(tmp, "repo");
    await mkdir(path.join(repoRoot, "meta-agent", "skills", "a"), { recursive: true });
    await writeFile(path.join(repoRoot, "meta-agent", "skills", "a", "SKILL.md"), "a v2\n", "utf8");
    await mkdir(path.join(agentsRoot, "meta-agent"), { recursive: true });
    const platformInfo = { version: "test", repoRoot, dataRoot: tmp, agentsRoot, runtimeRoot: path.join(tmp, "runtime") };
    const { base } = await startApi({ platformInfo });

    expect((await json(`${base}/api/agents/upgrade-status`)).body.data.count).toBe(1);

    // 缓存期内文件补上了也还是旧答案——这正是「不为一个数字等 0.8s」的代价，换来的是每次挂载都不等。
    await mkdir(path.join(agentsRoot, "meta-agent", "skills", "a"), { recursive: true });
    await writeFile(path.join(agentsRoot, "meta-agent", "skills", "a", "SKILL.md"), "a v2\n", "utf8");
    expect((await json(`${base}/api/agents/upgrade-status`)).body.data.count).toBe(1);

    // 刚升完级要现在的结果：?fresh=1 丢缓存同步重建。
    expect((await json(`${base}/api/agents/upgrade-status?fresh=1`)).body.data.count).toBe(0);
  });
  // 新升级机制：元智能体只升自己 + 共享池。别的 Agent 落后是它们自己的事（共享资产靠 pool adopt 收引用），
  // 把它们算进来，用户点标记进去只会拿到一个不该做的任务。
  it("upgrade-status 不因别的 agent 落后而点亮：只有元智能体自己落后才算", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "proto-upgrade-meta-")); roots.push(tmp);
    const agentsRoot = path.join(tmp, "agents");
    const repoRoot = path.join(tmp, "repo");
    await mkdir(path.join(repoRoot, "meta-agent", "skills", "a"), { recursive: true });
    await writeFile(path.join(repoRoot, "meta-agent", "skills", "a", "SKILL.md"), "a v2\n", "utf8");
    // 元智能体自己是最新的
    await mkdir(path.join(agentsRoot, "meta-agent", "skills", "a"), { recursive: true });
    await writeFile(path.join(agentsRoot, "meta-agent", "skills", "a", "SKILL.md"), "a v2\n", "utf8");
    // 另一个 Agent 落后一大截
    await mkdir(path.join(agentsRoot, "design"), { recursive: true });
    const platformInfo = { version: "test", repoRoot, dataRoot: tmp, agentsRoot, runtimeRoot: path.join(tmp, "runtime") };
    const { base } = await startApi({ platformInfo });
    const { body } = await json(`${base}/api/agents/upgrade-status`);
    expect(body.data.count).toBe(0);
    // 明细只含元智能体：别家的状态没有任何消费者，为一个布尔把数据根里所有工作区扫一遍不值。
    expect(body.data.agents.map((a: { name: string }) => a.name)).toEqual(["meta-agent"]);
  });
  it("upgrade-status 把共享池落后也算成可升级：池落后于安装包自带的那份", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "proto-upgrade-pool-")); roots.push(tmp);
    const agentsRoot = path.join(tmp, "agents");
    const repoRoot = path.join(tmp, "repo");
    await mkdir(path.join(repoRoot, "meta-agent"), { recursive: true });
    await mkdir(path.join(agentsRoot, "meta-agent"), { recursive: true });
    const shipped = path.join(repoRoot, "shared-pool");
    const local = path.join(tmp, "shared-pool");
    await mkdir(path.join(shipped, "skills", "s"), { recursive: true });
    await writeFile(path.join(shipped, "shared-pool.yaml"), "version: 2\n", "utf8");
    await writeFile(path.join(shipped, "skills", "s", "SKILL.md"), "s v2\n", "utf8");
    await mkdir(path.join(local, "skills", "s"), { recursive: true });
    await writeFile(path.join(local, "shared-pool.yaml"), "version: 1\n", "utf8");
    await writeFile(path.join(local, "skills", "s", "SKILL.md"), "s v1\n", "utf8");
    const platformInfo = { version: "test", repoRoot, dataRoot: tmp, agentsRoot, runtimeRoot: path.join(tmp, "runtime") };
    const { base } = await startApi({ platformInfo });

    expect((await json(`${base}/api/agents/upgrade-status`)).body.data.count).toBe(1);

    // 池也对上了就不该再点亮
    await writeFile(path.join(local, "shared-pool.yaml"), "version: 2\n", "utf8");
    await writeFile(path.join(local, "skills", "s", "SKILL.md"), "s v2\n", "utf8");
    expect((await json(`${base}/api/agents/upgrade-status?fresh=1`)).body.data.count).toBe(0);
  });
  it("creates a session from the loaded agent revision", async () => { const { d, base } = await startApi(); const { response } = await json(`${base}/api/sessions`, { method: "POST", body: JSON.stringify({ agent: "demo" }) }); expect(response.status).toBe(201); expect(d.sessions.create).toHaveBeenCalledWith({ agent: "demo", agentRoot: "/agents/demo", agentRevision: "rev-1", runtime: "pi", model: "test-model" }); });
  it("starts message execution asynchronously", async () => { const { d, base } = await startApi(); const { response, body } = await json(`${base}/api/sessions/s1/messages`, { method: "POST", body: JSON.stringify({ prompt: "hello" }) }); expect(response.status).toBe(202); expect(body.data.executionStatus).toBe("running"); expect(d.sessions.startSend).toHaveBeenCalledWith("s1", "hello", []); });
  it("rejects an empty message", async () => { const { base } = await startApi(); const { response } = await json(`${base}/api/sessions/s1/messages`, { method: "POST", body: JSON.stringify({ prompt: "   " }) }); expect(response.status).toBe(400); });
  // 「这一轮还没收尾」是状态冲突（409 + SESSION_BUSY），不是服务端故障（500）。
  // 以前它冒成 500，界面只能靠文案里的 busy 猜出「该排队」；文案一改排队就变成弹红字，
  // 2026-11-29 那次则是永远排队、消息发不出去（用户看到「输入就排队」）。
  it("reports a busy session as 409 SESSION_BUSY, not 500", async () => {
    const { d, base } = await startApi();
    vi.mocked(d.sessions.startSend).mockRejectedValueOnce(new ConflictError("Session is busy: s1"));
    const { response, body } = await json(`${base}/api/sessions/s1/messages`, { method: "POST", body: JSON.stringify({ prompt: "hello" }) });
    expect(response.status).toBe(409);
    expect(body.data).toMatchObject({ code: "SESSION_BUSY" });
  });
  it("supports session abort", async () => { const { d, base } = await startApi(); const { response } = await json(`${base}/api/sessions/s1/abort`, { method: "POST" }); expect(response.status).toBe(200); expect(d.sessions.abort).toHaveBeenCalledWith("s1"); });
  it("updates session permissions", async () => { const { d, base } = await startApi(); const { response, body } = await json(`${base}/api/sessions/s1/permissions`, { method: "POST", body: JSON.stringify({ preset: "read-only" }) }); expect(response.status).toBe(200); expect(body.data.permissions.preset).toBe("read-only"); expect(d.sessions.setPermissions).toHaveBeenCalledWith("s1", { preset: "read-only", approval: "never" }); });
  // The header's Runtime/model picker is the Agent's default too: changing it must persist to the
  // Agent's runtime.yaml, or the next new Session would silently fall back to the old choice.
  it("keeps a Session's chosen Runtime + model as the Agent default", async () => {
    const { d, base } = await startApi();
    (d.sessions as unknown as { setRuntime: { mockResolvedValue: (value: unknown) => void } }).setRuntime.mockResolvedValue({ id: "s1", agent: "demo", runtime: "opencode", model: "connection:c:m" });
    const { response } = await json(`${base}/api/sessions/s1/runtime`, { method: "POST", body: JSON.stringify({ runtime: "opencode" }) });
    expect(response.status).toBe(200);
    expect(d.agents.setRuntime).toHaveBeenCalledWith("demo", { provider: "opencode", model: "connection:c:m" });
  });
  it("keeps a Session's chosen model as the Agent default", async () => {
    const { d, base } = await startApi();
    (d.sessions as unknown as { setModel: { mockResolvedValue: (value: unknown) => void } }).setModel.mockResolvedValue({ id: "s1", agent: "demo", runtime: "opencode", model: "connection:c:next" });
    const { response } = await json(`${base}/api/sessions/s1/model`, { method: "POST", body: JSON.stringify({ model: "connection:c:next" }) });
    expect(response.status).toBe(200);
    expect(d.agents.setRuntime).toHaveBeenCalledWith("demo", { provider: "opencode", model: "connection:c:next" });
  });
  it("rejects an invalid permission preset", async () => { const { base } = await startApi(); const { response } = await json(`${base}/api/sessions/s1/permissions`, { method: "POST", body: JSON.stringify({ preset: "root" }) }); expect(response.status).toBe(400); });
  it("renames a session via PATCH", async () => { const { d, base } = await startApi(); const { response, body } = await json(`${base}/api/sessions/s1`, { method: "PATCH", body: JSON.stringify({ title: "我的对话" }) }); expect(response.status).toBe(200); expect(body.data.title).toBe("我的对话"); expect(d.sessions.setTitle).toHaveBeenCalledWith("s1", "我的对话"); expect(d.sessions.setArchived).not.toHaveBeenCalled(); });
  it("still archives a session via PATCH", async () => { const { d, base } = await startApi(); const { response } = await json(`${base}/api/sessions/s1`, { method: "PATCH", body: JSON.stringify({ archived: true }) }); expect(response.status).toBe(200); expect(d.sessions.setArchived).toHaveBeenCalledWith("s1", true); expect(d.sessions.setTitle).not.toHaveBeenCalled(); });
  it("pins a session via PATCH", async () => { const { d, base } = await startApi(); const { response, body } = await json(`${base}/api/sessions/s1`, { method: "PATCH", body: JSON.stringify({ pinned: true }) }); expect(response.status).toBe(200); expect(body.data.pinned).toBe(true); expect(d.sessions.setPinned).toHaveBeenCalledWith("s1", true); expect(d.sessions.setArchived).not.toHaveBeenCalled(); });
  it("rejects a non-boolean pinned", async () => { const { d, base } = await startApi(); const { response } = await json(`${base}/api/sessions/s1`, { method: "PATCH", body: JSON.stringify({ pinned: "yes" }) }); expect(response.status).toBe(400); expect(d.sessions.setPinned).not.toHaveBeenCalled(); });
  it("rejects a PATCH with no updatable field", async () => { const { base } = await startApi(); const { response } = await json(`${base}/api/sessions/s1`, { method: "PATCH", body: JSON.stringify({}) }); expect(response.status).toBe(400); });
  it("deletes an agent", async () => { const { d, base } = await startApi(); const { response } = await json(`${base}/api/agents/demo`, { method: "DELETE" }); expect(response.status).toBe(200); expect(d.agents.remove).toHaveBeenCalledWith("demo"); });
  // 删除会中断正在跑的那一轮：不能看一眼就删。先 409 把数量报回去让界面弹提示，用户确认（`?force=1`）才中断并删。
  it("refuses to delete an agent that still has a running task, until force is given", async () => {
    const { d, base } = await startApi();
    const running = { id: "s2", agent: "demo", status: "active", executionStatus: "running" };
    vi.mocked(d.sessions.list).mockResolvedValue([running] as never);

    const first = await json(`${base}/api/agents/demo`, { method: "DELETE" });
    expect(first.response.status).toBe(409);
    expect(first.body.data).toMatchObject({ code: "AGENT_RUNNING", running: 1 });
    expect(d.agents.remove).not.toHaveBeenCalled();
    expect(d.sessions.abort).not.toHaveBeenCalled();

    const forced = await json(`${base}/api/agents/demo?force=1`, { method: "DELETE" });
    expect(forced.response.status).toBe(200);
    expect(d.sessions.abort).toHaveBeenCalledWith("s2");
    expect(d.agents.remove).toHaveBeenCalledWith("demo");
  });
  // The read route always checked the listing; the run route did not, so a `..%2F` value there read
  // and ran a file outside the Agent's own skills/ (a neighbouring Agent's Skill). Both must miss
  // the whitelist and 404 before touching the filesystem.
  it("refuses a path-traversal skill name on run, not just on read", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "proto-skill-traversal-")); roots.push(root);
    const agentsRoot = path.join(root, "agents");
    await mkdir(path.join(agentsRoot, "other", "skills", "secret"), { recursive: true });
    await writeFile(path.join(agentsRoot, "other", "skills", "secret", "SKILL.md"), "SECRET\n", "utf8");
    const attacker = { name: "demo", description: "", root: path.join(agentsRoot, "demo"), revision: "rev-1", manifest: { name: "demo" } };
    await mkdir(attacker.root, { recursive: true });
    const { d, base } = await startApi();
    (d.agents as unknown as { load: { mockResolvedValue: (value: unknown) => void } }).load.mockResolvedValue(attacker);
    const run = await json(`${base}/api/agents/demo/skills/..%2F..%2Fother%2Fskills%2Fsecret/run`, { method: "POST", body: JSON.stringify({ goal: "x" }) });
    expect(run.response.status).toBe(404);
    const read = await json(`${base}/api/agents/demo/skills/..%2F..%2Fother%2Fskills%2Fsecret`);
    expect(read.response.status).toBe(404);
  });
  it("rejects malformed JSON", async () => { const { base } = await startApi(); const response = await apiFetch(`${base}/api/sessions`, { method: "POST", body: "{" }); expect(response.status).toBe(400); });
});

/**
 * 本机 API 也要认来源。只把服务绑在 127.0.0.1 挡不住"用户浏览器里的任意网页"：CORS 只挡跨源
 * **读**响应、不挡**写**请求，所以非白名单来源必须直接拒绝，而不是"不加响应头"。
 */
function rawStatus(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    // Host 是 fetch 的禁止头名，会被 undici 静默丢掉——要显式发就得走 node:http。
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    req.end();
  });
}

describe("local API trust", () => {
  it("rejects a non-loopback Host (DNS rebinding)", async () => {
    const { base } = await startApi();
    const port = Number(new URL(base).port);
    expect(await rawStatus(port, "/api/health", { host: "evil.example" })).toBe(403);
  });

  it("rejects a non-allowlisted Origin (cross-site write)", async () => {
    const { base } = await startApi();
    const port = Number(new URL(base).port);
    expect(await rawStatus(port, "/api/schedules", { origin: "https://evil.example" })).toBe(403);
  });

  it("accepts the loopback origin the app itself uses", async () => {
    const { base } = await startApi();
    const port = Number(new URL(base).port);
    expect(await rawStatus(port, "/api/health", { origin: new URL(base).origin })).toBe(200);
  });

  it("rejects a write whose body is not JSON (a browser simple request would not preflight)", async () => {
    const { base } = await startApi();
    const response = await fetch(`${base}/api/sessions`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ agent: "demo" }) });
    expect(response.status).toBe(415);
  });

  it("caps the request body", async () => {
    const { base } = await startApi();
    const response = await apiFetch(`${base}/api/sessions`, { method: "POST", body: JSON.stringify({ agent: "x".repeat(9 * 1024 * 1024) }) });
    expect(response.status).toBe(413);
  });

  it("reports a missing resource as 404 rather than 500", async () => {
    const d = deps();
    (d.sessions as unknown as { get: unknown }).get = vi.fn().mockRejectedValue(new NotFoundError("Session not found: nope"));
    const server = createApiServer(d); servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server did not bind");
    const response = await apiFetch(`http://127.0.0.1:${address.port}/api/sessions/nope`);
    expect(response.status).toBe(404);
  });

  it("queues a restart instead of killing the running turn", async () => {
    const d = deps();
    const restart = { request: vi.fn().mockResolvedValue({ id: "r1" }) };
    (d as unknown as { restart: unknown }).restart = restart;
    const server = createApiServer(d); servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server did not bind");
    const { response, body } = await json(`http://127.0.0.1:${address.port}/api/sessions/s1/restart`, { method: "POST", body: JSON.stringify({ reason: "部署", expectVersion: "0.1.11" }) });
    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({ ok: true, restartId: "r1" });
    expect(restart.request).toHaveBeenCalledWith("s1", { reason: "部署", expectVersion: "0.1.11", instruction: undefined });
  });

  it("reports the restart endpoint as unavailable when no controller is wired", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/sessions/s1/restart`, { method: "POST", body: JSON.stringify({}) });
    expect(response.status).toBe(503);
  });

  it("serves an Agent's memory layers and blocks path traversal into entries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "api-memory-"));
    roots.push(root);
    await mkdir(path.join(root, "memory", "entries"), { recursive: true });
    await writeFile(path.join(root, "memory", "MEMORY.md"), "- 不吃辣\n");
    await writeFile(path.join(root, "memory", "entries", "双实例.md"), "SECRET_BODY");

    const d = deps();
    (d.agents as unknown as { load: unknown }).load = vi.fn().mockResolvedValue({ name: "demo", description: "Demo", root, revision: "rev-1", manifest: { name: "demo" } });
    const server = createApiServer(d); servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server did not bind");
    const base = `http://127.0.0.1:${address.port}`;

    const { body } = await json(`${base}/api/agents/demo/memory`);
    expect(body.data).toMatchObject({ hot: "- 不吃辣", index: null, entries: ["双实例"] });
    const entry = await json(`${base}/api/agents/demo/memory/${encodeURIComponent("双实例")}`);
    expect(entry.body.data).toBe("SECRET_BODY");
    // 名字先对白名单，`..` 连文件系统都碰不到。
    const escape = await fetch(`${base}/api/agents/demo/memory/${encodeURIComponent("../../agent.md")}`);
    expect(escape.status).toBe(404);
  });

  // 「列得出来」不等于「能跑」：写坏的 workflow.yaml 以前在列表里和正常的一模一样，
  // 点运行先返回 running、再在后台炸。列表要说出错，运行要当场退 400。
  it("reports a broken workflow in the listing and refuses to start it with the reason", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "api-workflow-"));
    roots.push(root);
    await mkdir(path.join(root, "workflows", "good"), { recursive: true });
    await writeFile(path.join(root, "workflows", "good", "workflow.yaml"), "spec: 3\nname: good\nunits:\n  - { id: only, run: platform check repo_clean, terminal: true }\n");
    await mkdir(path.join(root, "workflows", "old"), { recursive: true });
    await writeFile(path.join(root, "workflows", "old", "workflow.yaml"), "spec: 3\nname: old\nunits:\n  - { id: only, run: platform check repo_clean, type: review }\n");

    const d = deps();
    (d.agents as unknown as { load: unknown }).load = vi.fn().mockResolvedValue({ name: "demo", description: "Demo", root, revision: "rev-1", manifest: { name: "demo" } });
    const server = createApiServer(d); servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server did not bind");
    const base = `http://127.0.0.1:${address.port}`;

    const listed = await json(`${base}/api/agents/demo/workflows`);
    const byId = Object.fromEntries(listed.body.data.map((item: { id: string }) => [item.id, item]));
    expect(byId.good.invalid).toBeUndefined();
    expect(byId.old.invalid).toBe(true);
    expect(byId.old.error).toMatch(/type/);

    const run = await json(`${base}/api/agents/demo/workflows/old/run`, { method: "POST", body: JSON.stringify({ goal: "试试" }) });
    expect(run.response.status).toBe(400);
    expect(String(run.body.data.error)).toMatch(/无法加载/);
  });

  it("serves an Agent's MCP servers from its own two mcp.json files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "api-mcp-"));
    roots.push(root);
    await mkdir(path.join(root, ".agent", "pi"), { recursive: true });
    await writeFile(path.join(root, ".agent", "pi", "mcp.json"), JSON.stringify({ mcpServers: { files: { command: "npx", args: ["-y", "server-files"] } } }));
    await mkdir(path.join(root, ".pi"), { recursive: true });
    await writeFile(path.join(root, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { local: { url: "https://local.example/mcp" } } }));

    const d = deps();
    (d.agents as unknown as { load: unknown }).load = vi.fn().mockResolvedValue({ name: "demo", description: "Demo", root, revision: "rev-1", manifest: { name: "demo" } });
    const server = createApiServer(d); servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("server did not bind");
    const base = `http://127.0.0.1:${address.port}`;

    const { body } = await json(`${base}/api/agents/demo/mcp`);
    expect(body.data.servers.filter((entry: { builtin?: boolean }) => !entry.builtin).map((entry: { name: string }) => entry.name).sort()).toEqual(["files", "local"]);
    expect(body.data.servers.find((entry: { name: string }) => entry.name === "local").scope).toBe("workspace");
  });
});

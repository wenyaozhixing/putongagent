import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import { AgentLockManager } from "../server/agent-lock.js";
import { AgentPasswordStore } from "../engine/agent/passwords.js";
import { AgentRepository, AgentWorkspace } from "../engine/agent/index.js";
import { AgentUiStore, imageExtensionFor, isSafeBackgroundFile } from "../engine/agent/ui-store.js";
import { GitRepository } from "../engine/storage/git.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const tempRoots: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];
const gitEnv = { GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL };

beforeAll(() => {
  process.env.GIT_AUTHOR_NAME = "self-improve-agents-test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
  process.env.GIT_COMMITTER_NAME = "self-improve-agents-test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";
});
afterAll(() => { for (const [key, value] of Object.entries(gitEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const tmp = async (prefix: string) => { const dir = await mkdtemp(path.join(os.tmpdir(), prefix)); tempRoots.push(dir); return dir; };

describe("AgentUiStore", () => {
  it("falls back to empty on a missing or corrupt file", async () => {
    const dir = await tmp("agent-ui-store-");
    const store = new AgentUiStore(dir);
    expect(await store.read()).toEqual({ groups: [], agents: {}, membership: {} });
    await writeFile(path.join(dir, "agent-ui.json"), "{ not json", "utf8");
    expect(await store.read()).toEqual({ groups: [], agents: {}, membership: {} });
    await writeFile(path.join(dir, "agent-ui.json"), JSON.stringify({ groups: [{ id: "g_1", name: "开发", order: 0 }, { id: "g_1", name: "重复", order: 1 }, { id: "all", name: "保留 id", order: 2 }], membership: { a: "g_1", b: "ghost" }, agents: { a: { displayName: "甲" }, c: { background: "../evil" } } }), "utf8");
    const data = await store.read();
    expect(data.agents.a?.displayName).toBe("甲");
    expect(data.agents.c).toBeUndefined(); // 非法背景文件名 = 丢弃
    expect(data.groups).toEqual([{ id: "g_1", name: "开发", order: 0 }]); // 重复 id / 非 g_ 前缀 = 丢弃
    expect(data.membership).toEqual({ a: ["g_1"] }); // 老格式（单个字符串）归一成数组；指向不存在的组 = 丢弃，不留幽灵组
  });

  it("creates, renames and deletes groups, and tracks membership", async () => {
    const store = new AgentUiStore(await tmp("agent-ui-store-"));
    const dev = await store.createGroup("开发");
    const ops = await store.createGroup("运维");
    expect(dev.order).toBeLessThan(ops.order);
    await expect(store.createGroup("开发")).rejects.toThrow(/已存在/);

    await store.setMembership("demo", dev.id);
    expect(await store.groupMembers(dev.id)).toEqual(["demo"]);
    await expect(store.setMembership("demo", "g_missing")).rejects.toThrow(/不存在/);

    await store.renameGroup(dev.id, "研发");
    expect((await store.read()).groups.find((g) => g.id === dev.id)?.name).toBe("研发");
    await expect(store.renameGroup(dev.id, "运维")).rejects.toThrow(/已存在/);

    await store.deleteGroup(dev.id);
    const data = await store.read();
    expect(data.groups.map((g) => g.id)).toEqual([ops.id]);
    expect(data.membership.demo).toBeUndefined(); // 删组 → 成员转为未分组，不删 Agent
  });

  it("一个 Agent 可以同时在多个组：加/退只动那一组，删组只退那一组", async () => {
    const store = new AgentUiStore(await tmp("agent-ui-store-"));
    const dev = await store.createGroup("开发");
    const ops = await store.createGroup("运维");

    await store.addMembership("demo", dev.id);
    await store.addMembership("demo", ops.id);
    expect((await store.read()).membership.demo).toEqual([dev.id, ops.id]); // 多组 = 数组，不是互相覆盖
    expect(await store.groupMembers(dev.id)).toEqual(["demo"]);
    expect(await store.groupMembers(ops.id)).toEqual(["demo"]);

    await expect(store.addMembership("demo", "g_missing")).rejects.toThrow(/不存在/);
    await store.removeMembership("demo", dev.id);
    expect((await store.read()).membership.demo).toEqual([ops.id]);

    // 删掉一个组：只退出这一组，别的组的成员关系不能跟着掉。
    await store.addMembership("demo", dev.id);
    await store.deleteGroup(dev.id);
    expect((await store.read()).membership.demo).toEqual([ops.id]);
    await store.removeMembership("demo", ops.id);
    expect((await store.read()).membership.demo).toBeUndefined(); // 空数组不落盘
  });

  it("老版本存在平台侧的显示名读得出来、清得掉（写入点已收敛到 manifest）", async () => {
    const root = await tmp("agent-ui-store-");
    // 模拟升级前留下的值：直接写文件（store 已经没有写显示名的公开入口了）。
    await writeFile(path.join(root, "agent-ui.json"), JSON.stringify({ groups: [], membership: {}, agents: { demo: { displayName: "  演示  ", icon: "code" } } }));
    const store = new AgentUiStore(root);
    expect((await store.read()).agents.demo?.displayName).toBe("演示");
    await store.clearDisplayName("demo");
    // 只删显示名，外观留着（迁移只搬名字，不动形象/背景）。
    // 只有 `icon` 的老条目被读成 `mascot`（同义别名），所以两个字段都在——界面因此只认一个字段。
    expect((await store.read()).agents.demo).toEqual({ icon: "code", mascot: "code" });
  });

  it("hides a group without losing it or its members, and unhides it back", async () => {
    const store = new AgentUiStore(await tmp("agent-ui-store-"));
    const camp = await store.createGroup("训练营");
    await store.setMembership("demo", camp.id);

    await store.setGroupHidden(camp.id, true);
    let data = await store.read();
    expect(data.groups.find((group) => group.id === camp.id)?.hidden).toBe(true);
    // 隐藏只是「页签不显示」：组与成员都还在，和删除有本质区别。
    expect(data.membership.demo).toEqual([camp.id]);

    await store.setGroupHidden(camp.id, false);
    data = await store.read();
    expect(data.groups.find((group) => group.id === camp.id)?.hidden).toBeUndefined();
    expect(data.membership.demo).toEqual([camp.id]);
    await expect(store.setGroupHidden("g_missing", true)).rejects.toThrow(/不存在/);
  });

  it("sets and clears card appearance (mascot / placement / colour) with key validation", async () => {
    const store = new AgentUiStore(await tmp("agent-ui-store-"));
    await store.setAppearance("demo", { mascot: "owl", color: "indigo" });
    const entry = (await store.read()).agents.demo;
    expect(entry).toMatchObject({ mascot: "owl", color: "indigo" });
    // undefined = 这一项不动，只清颜色
    await store.setAppearance("demo", { color: null });
    expect((await store.read()).agents.demo).toMatchObject({ mascot: "owl" });
    // 形象与颜色都清了就不该留空壳
    await store.setAppearance("demo", { mascot: null });
    expect((await store.read()).agents.demo).toBeUndefined();
    await expect(store.setAppearance("demo", { mascot: "../evil" })).rejects.toThrow(/不合法/);
    await expect(store.setAppearance("demo", { color: "9lives" })).rejects.toThrow(/不合法/);
  });

  it("keeps `icon` and `mascot` in sync so upgrading and rolling back both keep the choice", async () => {
    const store = new AgentUiStore(await tmp("agent-ui-store-"));
    // 旧界面只发 `icon`
    await store.setAppearance("demo", { icon: "cat" });
    expect((await store.read()).agents.demo).toMatchObject({ icon: "cat", mascot: "cat" });
    // 新界面只发 `mascot`：`icon` 跟着写成同一个值，回退到旧版本也不会丢
    await store.setAppearance("demo", { mascot: "dog" });
    expect((await store.read()).agents.demo).toMatchObject({ icon: "dog", mascot: "dog" });
    // 清掉形象：两个字段一起消失
    await store.setAppearance("demo", { mascot: null });
    expect((await store.read()).agents.demo).toBeUndefined();
  });

  it("stores the mascot placement and drops an invalid one", async () => {
    const store = new AgentUiStore(await tmp("agent-ui-store-"));
    await store.setAppearance("demo", { mascot: "owl", placement: "card" });
    expect((await store.read()).agents.demo).toMatchObject({ mascot: "owl", placement: "card" });
    // undefined = 不动落点，只改颜色
    await store.setAppearance("demo", { color: "teal" });
    expect((await store.read()).agents.demo).toMatchObject({ placement: "card" });
    // 归回默认（null）时字段消失，数据里不写 `icon` 这个缺省值
    await store.setAppearance("demo", { placement: null });
    expect((await store.read()).agents.demo?.placement).toBeUndefined();
    await expect(store.setAppearance("demo", { placement: "Card Side" })).rejects.toThrow(/不合法/);
  });

  it("drops a hand-edited invalid appearance key instead of trusting the file", async () => {
    const dir = await tmp("agent-ui-store-");
    await writeFile(path.join(dir, "agent-ui.json"), JSON.stringify({ agents: { a: { icon: "bad key", color: "green" } } }), "utf8");
    expect((await new AgentUiStore(dir).read()).agents.a).toEqual({ color: "green" });
  });

  it("removeAgent purges its entry and background file", async () => {
    const dir = await tmp("agent-ui-store-");
    const store = new AgentUiStore(dir);
    await mkdir(store.backgroundsDir, { recursive: true });
    const file = "bg_keep.png";
    await writeFile(path.join(store.backgroundsDir, file), PNG);
    await store.setBackground("demo", file);
    await store.removeAgent("demo");
    const data = await store.read();
    expect(data.agents.demo).toBeUndefined();
    await expect(readFile(path.join(store.backgroundsDir, file))).rejects.toThrow();
  });

  it("detects images by magic bytes and guards file names", () => {
    expect(imageExtensionFor(PNG)).toBe("png");
    expect(imageExtensionFor(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpg");
    expect(imageExtensionFor(Buffer.from("GIF89a"))).toBe("gif");
    expect(imageExtensionFor(Buffer.from("RIFF____WEBPVP8 "))).toBe("webp");
    expect(imageExtensionFor(Buffer.from("hello world"))).toBeNull();
    expect(isSafeBackgroundFile("bg_ab12.png")).toBe(true);
    expect(isSafeBackgroundFile("../evil.png")).toBe(false);
    expect(isSafeBackgroundFile("a/b.png")).toBe(false);
  });
});

describe("AgentRepository.setDescription", () => {
  it("rewrites the manifest and commits just that file", async () => {
    const root = await tmp("agent-desc-");
    const workspace = new AgentWorkspace(path.join(root, "demo"));
    await workspace.ensure();
    await workspace.writeManifest({ name: "demo", description: "旧描述", foundation: { source: "meta-agent" } });
    await writeFile(path.join(workspace.root, "agent.md"), "# demo\n", "utf8");
    const git = new GitRepository(workspace.root);
    await git.init();
    await git.addAll();
    await git.commit("init");

    const repo = new AgentRepository(root);
    const before = await repo.load("demo");
    const updated = await repo.setDescription("demo", "新描述");
    expect(updated.description).toBe("新描述");
    expect(updated.revision).not.toBe(before.revision);
    expect(updated.manifest.foundation?.source).toBe("meta-agent"); // 其它字段不丢
    expect(await readFile(path.join(workspace.root, ".agent", "manifest.yaml"), "utf8")).toContain("新描述");
  });
});

function deps(uiRoot: string, passwordFile: string) {
  // 显示名住在 Agent 资产里（manifest.display_name），所以这个假仓库要像真的一样把它写回去。
  const agent = (name: string, displayName?: string) => ({ name, description: `${name} desc`, root: `/agents/${name}`, revision: "rev-1", manifest: { name, ...(displayName ? { display_name: displayName } : {}) }, displayName: displayName ?? null });
  const agents = {
    list: vi.fn().mockResolvedValue([agent("demo"), agent("other")]),
    load: vi.fn().mockImplementation(async (name: string) => agent(name)),
    currentRevision: vi.fn().mockResolvedValue("rev-1"),
    create: vi.fn(), fork: vi.fn(), remove: vi.fn().mockResolvedValue(undefined),
    setDescription: vi.fn().mockImplementation(async (name: string, description: string) => ({ ...agent(name), description })),
    setDisplayName: vi.fn().mockImplementation(async (name: string, displayName: string | null) => agent(name, (displayName ?? "").trim() || undefined)),
  } as unknown as AgentRepository;
  const runtime = { name: "pi", capabilities: () => ({ shell: true }), healthCheck: vi.fn().mockResolvedValue(true) };
  const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
  const session = { id: "s1", agent: "demo", runtime: "pi", agentRevision: "rev-1", status: "active", executionStatus: "idle", messages: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const sessions = { create: vi.fn(), list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(session), startSend: vi.fn(), send: vi.fn(), complete: vi.fn(), abort: vi.fn(), setPermissions: vi.fn(), lastActivityByAgent: vi.fn().mockResolvedValue(new Map([["demo", 1700000000000]])) } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 3600 };
  const modelConnections = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn(), listForRuntime: vi.fn().mockResolvedValue([]) } as unknown as import("../engine/model-connections/store.js").ModelConnectionStore;
  const scheduler = { start: vi.fn(), stop: vi.fn(), reconcile: vi.fn().mockResolvedValue(undefined), isRegistered: vi.fn(), runNow: vi.fn() } as unknown as import("../engine/schedule/scheduler.js").Scheduler;
  const scheduleStore = { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn() } as unknown as import("../engine/schedule/types.js").ScheduleStore;
  const scheduleState = { all: vi.fn().mockResolvedValue({}), get: vi.fn().mockResolvedValue({}), set: vi.fn(), prune: vi.fn() } as unknown as import("../engine/schedule/types.js").ScheduleStateStore;
  return { agents, runtimes, runtimeProfile, sessions, modelConnections, scheduler, scheduleStore, scheduleState, agentUi: new AgentUiStore(uiRoot), agentPasswords: new AgentPasswordStore(passwordFile), agentLocks: new AgentLockManager() };
}

/** 模拟升级前的老数据：显示名只躺在平台的 `agent-ui.json` 里（manifest 没有该字段）。 */
async function legacy(root: string, name: string, displayName: string): Promise<void> {
  const file = path.join(root, "agent-ui.json");
  const data = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as Record<string, unknown>;
  const agents = (data.agents ?? {}) as Record<string, unknown>;
  agents[name] = { ...(agents[name] as object ?? {}), displayName };
  await writeFile(file, JSON.stringify({ ...data, agents }));
}

async function startApi() {
  const dir = await tmp("agent-ui-api-");
  const d = deps(dir, path.join(dir, "passwords.json"));
  const server = createApiServer(d);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return { d, dir, base: `http://127.0.0.1:${address.port}` };
}

async function json(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });
  return { response, body: await response.json().catch(() => ({})) };
}

describe("agent-ui routes", () => {
  it("stores a display name and clears it with null", async () => {
    const { base } = await startApi();
    const set = await json(`${base}/api/agent-ui/agents/demo`, { method: "POST", body: JSON.stringify({ displayName: "演示" }) });
    expect((set.body.data as { displayName: string }).displayName).toBe("演示");
    const cleared = await json(`${base}/api/agent-ui/agents/demo`, { method: "POST", body: JSON.stringify({ displayName: null }) });
    expect((cleared.body.data as { displayName: string | null }).displayName).toBeNull();
  });

  it("平台侧旧显示名不再参与显示：查重看不见的名字不能出现在界面上", async () => {
    const { dir, base } = await startApi();
    // 模拟老版本：显示名只在 `agent-ui.json` 里，manifest 没有这个字段。
    await legacy(dir, "demo", "演示");
    // 界面上必须回退身份名：否则「界面叫演示」而「查重里没有演示」，就能再造一张同名的卡。
    expect(((await json(`${base}/api/agent-ui`)).body.data as { agents: Record<string, { displayName: string | null }> }).agents.demo?.displayName ?? null).toBeNull();

    // 用户改名后，平台侧旧值连根拔掉（键是身份名，请求里可能是显示名）。
    await json(`${base}/api/agent-ui/agents/demo`, { method: "POST", body: JSON.stringify({ displayName: "演示" }) });
    expect((await new AgentUiStore(dir).read()).agents.demo?.displayName).toBeUndefined();
  });

  it("exposes recency timestamps for catalog sorting", async () => {
    const { base } = await startApi();
    const view = (await json(`${base}/api/agent-ui`)).body.data as { activity: Record<string, number>; createdAt: Record<string, number> };
    expect(view.activity.demo).toBe(1700000000000);
    expect(view.createdAt).toEqual({}); // 目录不存在 = 缺席，前端回退名称
  });

  it("stores card appearance and rejects a malformed key", async () => {
    const { base } = await startApi();
    const set = await json(`${base}/api/agent-ui/agents/demo/appearance`, { method: "POST", body: JSON.stringify({ mascot: "owl", placement: "card", color: "violet" }) });
    expect(set.response.status).toBe(200);
    expect(set.body.data).toMatchObject({ mascot: "owl", placement: "card", color: "violet" });
    // 目录接口要把外观带出来，否则刷新后卡片又变回默认形象
    const view = (await json(`${base}/api/agent-ui`)).body.data as { agents: Record<string, { mascot: string | null; placement: string | null; color: string | null }> };
    expect(view.agents.demo).toMatchObject({ mascot: "owl", placement: "card", color: "violet" });

    const bad = await json(`${base}/api/agent-ui/agents/demo/appearance`, { method: "POST", body: JSON.stringify({ mascot: "Bad Key" }) });
    expect(bad.response.status).toBe(400);
    const badPlacement = await json(`${base}/api/agent-ui/agents/demo/appearance`, { method: "POST", body: JSON.stringify({ placement: "Card Side" }) });
    expect(badPlacement.response.status).toBe(400);
  });

  it("still accepts the old `icon` field and answers both names", async () => {
    const { base } = await startApi();
    // 旧版本界面只会发 `icon`：照样得能设、能读回来
    const set = await json(`${base}/api/agent-ui/agents/demo/appearance`, { method: "POST", body: JSON.stringify({ icon: "cat", color: "green" }) });
    expect(set.response.status).toBe(200);
    expect(set.body.data).toMatchObject({ icon: "cat", mascot: "cat", color: "green", placement: null });
  });

  it("uploads a background image (by magic bytes) and serves it back", async () => {
    const { base } = await startApi();
    const upload = await fetch(`${base}/api/agent-ui/agents/demo/background`, { method: "POST", body: PNG });
    expect(upload.status).toBe(200);
    const entry = (await upload.json()).data as { background: { url: string } | null };
    expect(entry.background).not.toBeNull();

    const served = await fetch(`${base}${entry.background!.url}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await served.arrayBuffer())).toEqual(PNG);
  });

  it("rejects a non-image upload", async () => {
    const { base } = await startApi();
    const upload = await fetch(`${base}/api/agent-ui/agents/demo/background`, { method: "POST", body: Buffer.from("not an image") });
    expect(upload.status).toBe(400);
  });

  it("clears agent metadata when the agent is deleted", async () => {
    const { base } = await startApi();
    await json(`${base}/api/agent-ui/agents/demo`, { method: "POST", body: JSON.stringify({ displayName: "演示" }) });
    const group = (await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: "开发" }) })).body.data as { id: string };
    await json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify({ agent: "demo", groupId: group.id }) });
    await json(`${base}/api/agents/demo`, { method: "DELETE" });
    const view = (await json(`${base}/api/agent-ui`)).body.data as { agents: Record<string, unknown>; membership: Record<string, string[]> };
    expect(view.agents.demo).toBeUndefined();
    expect(view.membership.demo).toBeUndefined();
  });

  it("creates, renames, deletes groups and moves an agent between them", async () => {
    const { base } = await startApi();
    const created = await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: " 开发 " }) });
    expect(created.response.status).toBe(200);
    const group = created.body.data as { id: string; name: string };
    expect(group.name).toBe("开发");

    const duplicate = await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: "开发" }) });
    expect(duplicate.response.status).toBe(409);
    const empty = await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: "   " }) });
    expect(empty.response.status).toBe(400);

    const moved = (await json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify({ agent: "demo", groupId: group.id }) })).body.data as { membership: Record<string, string[]> };
    expect(moved.membership.demo).toEqual([group.id]);

    await json(`${base}/api/agent-ui/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ name: "研发" }) });
    const view = (await json(`${base}/api/agent-ui`)).body.data as { groups: { id: string; name: string }[] };
    expect(view.groups.find((g) => g.id === group.id)?.name).toBe("研发");

    await json(`${base}/api/agent-ui/groups/${group.id}`, { method: "DELETE" });
    const after = (await json(`${base}/api/agent-ui`)).body.data as { groups: unknown[]; membership: Record<string, string[]> };
    expect(after.groups).toEqual([]);
    expect(after.membership.demo).toBeUndefined();
  });

  it("hides a group over HTTP: hidden 落盘、改名不受影响、非法入参拒绝", async () => {
    const { base } = await startApi();
    const camp = (await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: "训练营" }) })).body.data as { id: string };
    await json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify({ agent: "demo", groupId: camp.id }) });

    const hidden = await json(`${base}/api/agent-ui/groups/${camp.id}`, { method: "PATCH", body: JSON.stringify({ hidden: true }) });
    expect(hidden.response.status).toBe(200);
    const view = (await json(`${base}/api/agent-ui`)).body.data as { groups: { id: string; hidden?: boolean }[]; membership: Record<string, string[]> };
    expect(view.groups.find((group) => group.id === camp.id)?.hidden).toBe(true);
    expect(view.membership.demo).toEqual([camp.id]);

    // 只发 name（老调用）仍然只是改名，不会把 hidden 碰掉。
    await json(`${base}/api/agent-ui/groups/${camp.id}`, { method: "PATCH", body: JSON.stringify({ name: "训练营2" }) });
    const renamed = (await json(`${base}/api/agent-ui`)).body.data as { groups: { id: string; name: string; hidden?: boolean }[] };
    expect(renamed.groups.find((group) => group.id === camp.id)).toMatchObject({ name: "训练营2", hidden: true });

    const shown = await json(`${base}/api/agent-ui/groups/${camp.id}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) });
    expect(shown.response.status).toBe(200);
    const after = (await json(`${base}/api/agent-ui`)).body.data as { groups: { id: string; hidden?: boolean }[] };
    expect(after.groups.find((group) => group.id === camp.id)?.hidden).toBeUndefined();

    expect((await json(`${base}/api/agent-ui/groups/${camp.id}`, { method: "PATCH", body: JSON.stringify({ hidden: "yes" }) })).response.status).toBe(400);
    expect((await json(`${base}/api/agent-ui/groups/${camp.id}`, { method: "PATCH", body: JSON.stringify({}) })).response.status).toBe(400);
    expect((await json(`${base}/api/agent-ui/groups/g_missing`, { method: "PATCH", body: JSON.stringify({ hidden: true }) })).response.status).toBe(404);
  });

  it("一个 Agent 可以同时在多个组：加一个不顶掉别的组，能读回自己的组与同组成员", async () => {
    const { base } = await startApi();
    const dev = (await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: "开发" }) })).body.data as { id: string };
    const ops = (await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: "运维" }) })).body.data as { id: string };
    const post = (body: unknown) => json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify(body) });
    const membershipOf = async (body: unknown) => ((await post(body)).body.data as { membership: Record<string, string[]> }).membership.demo;

    expect(await membershipOf({ agent: "demo", groupId: dev.id })).toEqual([dev.id]);
    // 缺省 action = add：老调用（只说 groupId）不会把已有的组顶掉。
    expect(await membershipOf({ agent: "demo", groupId: ops.id })).toEqual([dev.id, ops.id]);
    expect(await membershipOf({ agent: "demo", groupId: dev.id, action: "remove" })).toEqual([ops.id]);

    const own = (await json(`${base}/api/agent-ui/agents/demo/groups`)).body.data as { agent: string; groups: { id: string; name: string; members: { name: string }[] }[] };
    expect(own.agent).toBe("demo");
    expect(own.groups.map((group) => group.name)).toEqual(["运维"]);
    expect(own.groups[0]?.members.map((member) => member.name)).toEqual(["demo"]);

    // 认不出的 action 必须报错，不能静默当成 add。
    expect((await post({ agent: "demo", groupId: dev.id, action: "toggle" })).response.status).toBe(400);
    // groupId: null 仍是「退出所有组」。
    expect(await membershipOf({ agent: "demo", groupId: null })).toBeUndefined();
  });

  it("updates a description through the agent route", async () => {
    const { d, base } = await startApi();
    const result = await json(`${base}/api/agents/demo/description`, { method: "POST", body: JSON.stringify({ description: " 新描述 " }) });
    expect(result.response.status).toBe(200);
    expect((d.agents.setDescription as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith("demo", "新描述");
  });

  it("requires unlock for agent-ui writes on a locked agent", async () => {
    const { d, base } = await startApi();
    await d.agentPasswords.set("demo", "s3cret");
    const blocked = await json(`${base}/api/agent-ui/agents/demo`, { method: "POST", body: JSON.stringify({ displayName: "演示" }) });
    expect(blocked.response.status).toBe(401);

    const unlock = await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "s3cret" }) });
    const token = (unlock.body.data as { token: string }).token;
    const allowed = await json(`${base}/api/agent-ui/agents/demo`, { method: "POST", body: JSON.stringify({ displayName: "演示" }), headers: { "x-agent-token": token } });
    expect(allowed.response.status).toBe(200);
  });

  it("locks membership and group writes (including the trim bypass)", async () => {
    const { d, base } = await startApi();
    const group = (await json(`${base}/api/agent-ui/groups`, { method: "POST", body: JSON.stringify({ name: "开发" }) })).body.data as { id: string };
    await json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify({ agent: "demo", groupId: group.id }) });

    await d.agentPasswords.set("demo", "s3cret");
    // 空格变体不能绕过锁：锁与路由必须同一处 trim。
    expect((await json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify({ agent: " demo ", groupId: null }) })).response.status).toBe(401);
    // 组里有锁定成员 → 改名/删除都要先解锁。
    expect((await json(`${base}/api/agent-ui/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ name: "研发" }) })).response.status).toBe(401);
    expect((await json(`${base}/api/agent-ui/groups/${group.id}`, { method: "DELETE" })).response.status).toBe(401);

    const token = ((await json(`${base}/api/agents/demo/unlock`, { method: "POST", body: JSON.stringify({ password: "s3cret" }) })).body.data as { token: string }).token;
    expect((await json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify({ agent: " demo ", groupId: null }), headers: { "x-agent-token": token } })).response.status).toBe(200);
  });

  it("rejects an empty groupId and a missing group with distinct statuses", async () => {
    const { base } = await startApi();
    expect((await json(`${base}/api/agent-ui/membership`, { method: "POST", body: JSON.stringify({ agent: "demo", groupId: "" }) })).response.status).toBe(400);
    expect((await json(`${base}/api/agent-ui/groups/g_none`, { method: "PATCH", body: JSON.stringify({ name: "研发" }) })).response.status).toBe(404);
  });
});

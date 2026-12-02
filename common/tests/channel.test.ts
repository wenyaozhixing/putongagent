import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { ChannelManager, channelSessionTitle, chunkText } from "../engine/channel/manager.js";
import { decryptSecret, QrLoginService } from "../engine/channel/qr.js";
import { ChannelQrRegistry } from "../engine/channel/qr-registry.js";
import { allowInbound } from "../engine/channel/policy.js";
import { FileChannelSessionStore, FileChannelStateStore, FileChannelStore } from "../engine/channel/store.js";
import { validateAccount } from "../engine/channel/validate.js";
import { createFeishuAdapter } from "../engine/channel/feishu.js";
import { imageExtensionForMime, inboundMediaOf, outboundPlanFor, sniffImageMime } from "../engine/channel/feishu-media.js";
import { createWeixinAdapter, stripMarkdown } from "../engine/channel/weixin.js";
import {
  aesEcbPaddedSize,
  decryptAesEcb,
  downloadWeixinMedia,
  encryptAesEcb,
  mediaMessageItem,
  mediaTypeForMime,
  parseAesKey,
  uploadWeixinMedia,
  WeixinMediaType,
} from "../engine/channel/weixin-media.js";
import type { WeixinUploadUrlRequest } from "../engine/channel/weixin-media.js";
import type { ChannelAccount, ChannelAdapter, ChannelAdapterHooks, ChannelInbound, ChannelOutboundFile, QrBindService, QrSessionView } from "../engine/channel/types.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";
import { SESSION_TITLE_MAX } from "../engine/session/service.js";
import { createApiServer } from "../server/app.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

let dirCounter = 0;
function tmpDir(): string {
  const dir = path.join(os.tmpdir(), `channel-test-${process.pid}-${++dirCounter}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

function makeAccount(overrides: Partial<ChannelAccount> = {}): ChannelAccount {
  return {
    id: "bot-1",
    kind: "qqbot",
    name: "测试机器人",
    enabled: true,
    appId: "1903267060",
    appSecret: "secret",
    agent: "demo",
    dm: { mode: "allowlist", allow: ["openid-1"] },
    group: { mode: "disabled", allow: [] },
    requireMentionInGroup: true,
    rateLimitPerMinute: 6,
    // 轮换策略落盘后会被校验器补全默认值，所以跨过 store 的比较必须以"补全后"的形状为准。
    rotation: { enabled: true, idleHours: 48, maxMessages: 80, maxTokens: 60_000, intentJudge: "rule+ai", archivePrevious: true },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

// ─── channelSessionTitle ─────────────────────────────────────────────

describe("channelSessionTitle", () => {
  it("给首条消息加上渠道前缀，并把多行压成一行", () => {
    expect(channelSessionTitle(makeAccount(), "  你好   世界\n第二行 ")).toBe("QQ · 你好 世界");
  });

  it("空消息只留前缀，不产出“QQ · ”这种半截标题", () => {
    expect(channelSessionTitle(makeAccount(), "   \n  ")).toBe("QQ");
  });

  it("超长首条消息截到标题上限，不把整段贴成名字", () => {
    const title = channelSessionTitle(makeAccount(), "长".repeat(500));
    expect(title.startsWith("QQ · ")).toBe(true);
    expect(title.endsWith("…")).toBe(true);
    expect([...title].length).toBeLessThanOrEqual(SESSION_TITLE_MAX);
  });
});

// ─── validateAccount ─────────────────────────────────────────────────

describe("validateAccount", () => {
  it("接受一个完整的账号，并原样保留策略", () => {
    const result = validateAccount(makeAccount());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account).toMatchObject({ id: "bot-1", kind: "qqbot", agent: "demo", dm: { mode: "allowlist", allow: ["openid-1"] } });
  });

  it("默认收口：私聊走空白名单、群聊 disabled——新建渠道不等于把 Agent 交给所有人", () => {
    const result = validateAccount({ id: "bot-1", agent: "demo", appId: "1" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.dm).toEqual({ mode: "allowlist", allow: [] });
    expect(result.account.group).toEqual({ mode: "disabled", allow: [] });
    expect(result.account.requireMentionInGroup).toBe(true);
  });

  it("缺 agent / appId 时报可读原因", () => {
    expect(validateAccount({ id: "bot-1", appId: "1" })).toMatchObject({ ok: false, reason: expect.stringContaining("agent") });
    expect(validateAccount({ id: "bot-1", agent: "demo" })).toMatchObject({ ok: false, reason: expect.stringContaining("appId") });
  });

  it("拒绝会跑出文件名的 id", () => {
    expect(validateAccount({ id: "../etc/passwd", agent: "demo", appId: "1" })).toMatchObject({ ok: false, reason: expect.stringContaining("id") });
    expect(validateAccount({ id: "", agent: "demo", appId: "1" }).ok).toBe(false);
  });

  it("拒绝非法的作用域 mode，并去掉空白项", () => {
    expect(validateAccount({ id: "b", agent: "d", appId: "1", dm: { mode: "everyone" } })).toMatchObject({ ok: false, reason: expect.stringContaining("mode") });
    const result = validateAccount({ id: "b", agent: "d", appId: "1", dm: { mode: "open", allow: ["  a  ", "", 3, "b"] } });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.account.dm.allow).toEqual(["a", "b"]);
  });

  it("限流值取整并有上限", () => {
    const result = validateAccount({ id: "b", agent: "d", appId: "1", rateLimitPerMinute: 9999 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.account.rateLimitPerMinute).toBe(600);
    expect(validateAccount({ id: "b", agent: "d", appId: "1", rateLimitPerMinute: -1 }).ok).toBe(false);
  });
});

// ─── FileChannelStore ────────────────────────────────────────────────

describe("FileChannelStore", () => {
  it("文件不存在时是空列表，不抛", async () => {
    expect(await new FileChannelStore(tmpDir()).list()).toEqual([]);
  });

  it("create / get / update / remove", async () => {
    const store = new FileChannelStore(tmpDir());
    const account = makeAccount();
    await store.create(account);
    expect(await store.get("bot-1")).toEqual(account);

    await store.update({ ...account, agent: "other" });
    expect((await store.get("bot-1"))?.agent).toBe("other");

    await store.remove("bot-1");
    expect(await store.get("bot-1")).toBeNull();
    await expect(store.remove("bot-1")).rejects.toThrow(/not found/i);
  });

  it("拒绝重复 id", async () => {
    const store = new FileChannelStore(tmpDir());
    await store.create(makeAccount());
    await expect(store.create(makeAccount())).rejects.toThrow(/already exists/i);
  });

  it("宽容读取：坏记录被跳过，好记录照常", async () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "channels.json"), JSON.stringify({ accounts: [{ id: "bad" }, makeAccount()] }));
    const accounts = await new FileChannelStore(dir).list();
    expect(accounts.map((a) => a.id)).toEqual(["bot-1"]);
  });

  it("文件不是合法 JSON 时按空处理，不抛", async () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "channels.json"), "{ not json");
    expect(await new FileChannelStore(dir).list()).toEqual([]);
  });
});

// ─── FileChannelSessionStore ─────────────────────────────────────────

describe("FileChannelSessionStore", () => {
  it("set / get / entries / clear", async () => {
    const store = new FileChannelSessionStore(tmpDir());
    await store.set("bot-1", "c2c:u1", "s1");
    await store.set("bot-1", "group:g1", "s2");
    await store.set("bot-2", "c2c:u2", "s3");

    expect(await store.get("bot-1", "c2c:u1")).toBe("s1");
    expect(await store.entries("bot-1")).toEqual({ "c2c:u1": "s1", "group:g1": "s2" });

    await store.clear("bot-1", "c2c:u1");
    expect(await store.entries("bot-1")).toEqual({ "group:g1": "s2" });

    await store.clear("bot-1");
    expect(await store.entries("bot-1")).toEqual({});
    expect(await store.entries("bot-2")).toEqual({ "c2c:u2": "s3" });
  });
});

// ─── chunkText ───────────────────────────────────────────────────────

describe("chunkText", () => {
  it("短文本原样一段", () => {
    expect(chunkText("hello")).toEqual(["hello"]);
  });

  it("超长文本按行切开且不丢内容", () => {
    const text = Array.from({ length: 40 }, () => "x".repeat(100)).join("\n");
    const parts = chunkText(text, 300);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 300)).toBe(true);
    expect(parts.join("\n").replace(/\n+/g, "")).toBe(text.replace(/\n+/g, ""));
  });
});

// ─── ChannelManager ──────────────────────────────────────────────────

function mockDeps() {
  const agent = { name: "demo", root: "/agents/demo", revision: "rev-1" };
  const agents = { load: vi.fn().mockResolvedValue(agent) } as unknown as AgentRepository;
  const runtimes = { has: vi.fn().mockReturnValue(true), names: vi.fn().mockReturnValue(["pi"]) } as unknown as RuntimeRegistry;
  // 每个 deps 自带一个从 s1 开始的序号：测试里"第几个会话"必须可预测，不能全局累加。
  let created = 0;
  const sessions = {
    create: vi.fn().mockImplementation(async () => ({ id: `s${created += 1}`, status: "active" })),
    get: vi.fn().mockResolvedValue({ id: "s1", status: "active" }),
    startSendAndWait: vi.fn().mockResolvedValue({ kind: "completed", content: "回答" }),
  } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 3600 };
  return { agents, runtimes, sessions, runtimeProfile };
}

/** 假适配器的把手：测试往里推消息、看它有没有被停。 */
interface AdapterRecorder {
  hooks?: ChannelAdapterHooks;
  stopped: number;
  fail?: Error;
}

function newRecorder(options: { fail?: Error } = {}): AdapterRecorder {
  return options.fail ? { stopped: 0, fail: options.fail } : { stopped: 0 };
}

/** 假适配器：把 hooks 存下来，测试自己往里推消息。 */
function fakeAdapter(state: AdapterRecorder) {
  return async (_account: ChannelAccount, hooks: ChannelAdapterHooks): Promise<ChannelAdapter> => {
    if (state.fail) throw state.fail;
    state.hooks = hooks;
    return { stop: async () => { state.stopped += 1; } };
  };
}

function manager(dir: string, state: AdapterRecorder, overrides: Partial<ConstructorParameters<typeof ChannelManager>[0]> = {}) {
  const store = new FileChannelStore(dir);
  const sessionStore = new FileChannelSessionStore(dir);
  const deps = mockDeps();
  const instance = new ChannelManager({ store, sessionStore, createAdapter: fakeAdapter(state), ...deps, ...overrides });
  return { store, sessionStore, deps, manager: instance };
}

function inbound(text: string, overrides: Partial<ChannelInbound> = {}): { message: ChannelInbound; replies: string[] } {
  const replies: string[] = [];
  return {
    replies,
    message: {
      conversationKey: "c2c:openid-1",
      senderId: "openid-1",
      text,
      sceneLabel: "私聊",
      reply: async (value: string) => { replies.push(value); },
      ...overrides,
    },
  };
}

describe("ChannelManager", () => {
  it("启动时拉起已启用的账号，跳过停用的", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance } = manager(dir, recorder);
    await store.create(makeAccount({ id: "on", enabled: true }));
    await store.create(makeAccount({ id: "off", enabled: false }));

    await instance.start();

    const views = await instance.views();
    expect(views.find((v) => v.id === "on")?.status.state).toBe("connecting");
    expect(views.find((v) => v.id === "off")?.status.state).toBe("stopped");
  });

  it("适配器构造失败只让这个渠道进 error，不抛", async () => {
    const dir = tmpDir();
    const recorder = newRecorder({ fail: new Error("appId 无效") });
    const { store, manager: instance } = manager(dir, recorder);
    await store.create(makeAccount());

    await expect(instance.start()).resolves.toBeUndefined();

    const [view] = await instance.views();
    expect(view?.status.state).toBe("error");
    expect(view?.status.lastError).toContain("appId 无效");
  });

  it("reconcile：新启用的账号被拉起，删掉的账号被停掉", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance } = manager(dir, recorder);
    await instance.start();

    await store.create(makeAccount({ id: "late" }));
    await instance.reconcile();
    expect((await instance.views())[0]?.status.state).toBe("connecting");

    await store.remove("late");
    await instance.reconcile();
    expect(recorder.stopped).toBe(1);
    expect(await instance.views()).toEqual([]);
  });

  it("reconcile：连接相关配置变了就重启适配器，没变则不动", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance } = manager(dir, recorder);
    await store.create(makeAccount());
    await instance.start();

    await instance.reconcile();
    expect(recorder.stopped).toBe(0);

    await store.update(makeAccount({ agent: "other" }));
    await instance.reconcile();
    expect(recorder.stopped).toBe(1);
  });

  it("入站消息：建会话、发 prompt、把回答分块发回去", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    await store.create(makeAccount());
    await instance.start();

    const { message, replies } = inbound("你好");
    await recorder.hooks!.onMessage(message);

    expect(deps.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ agent: "demo", runtime: "pi", model: "test-model" }));
    expect(deps.sessions.startSendAndWait).toHaveBeenCalledWith("s1", "你好", []);
    expect(replies).toEqual(["回答"]);
  });

  it("入站消息建的会话带“QQ · ”标题，侧栏里能和 WebUI 的对话区分开", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    await store.create(makeAccount());
    await instance.start();

    await recorder.hooks!.onMessage(inbound("帮我看看这个报错\n堆栈在下面").message);

    expect(deps.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ title: "QQ · 帮我看看这个报错" }));
  });

  it("同一会话复用同一个 Session，不同会话各建各的", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps, sessionStore } = manager(dir, recorder);
    await store.create(makeAccount());
    await instance.start();

    await recorder.hooks!.onMessage(inbound("第一条").message);
    await recorder.hooks!.onMessage(inbound("第二条").message);
    expect(deps.sessions.create).toHaveBeenCalledTimes(1);
    expect(await sessionStore.entries("bot-1")).toEqual({ "c2c:openid-1": "s1" });

    await recorder.hooks!.onMessage(inbound("群里", { conversationKey: "group:g1" }).message);
    expect(deps.sessions.create).toHaveBeenCalledTimes(2);
    expect(await sessionStore.entries("bot-1")).toEqual({ "c2c:openid-1": "s1", "group:g1": "s2" });
  });

  it("映射还在但 Session 已被删除时重建，而不是一直用一个死 id", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps, sessionStore } = manager(dir, recorder);
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Session not found: s-old"));
    await store.create(makeAccount());
    await instance.start();
    await sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    await recorder.hooks!.onMessage(inbound("你好").message);

    expect(deps.sessions.create).toHaveBeenCalledTimes(1);
    expect(deps.sessions.startSendAndWait).toHaveBeenCalledWith("s1", "你好", []);
  });

  it("Gate 判定消费掉消息时不发 prompt——「批准」不是提问", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const decideGate = vi.fn().mockResolvedValue(true);
    const { store, manager: instance, deps } = manager(dir, recorder, { decideGate });
    await store.create(makeAccount());
    await instance.start();

    const { message, replies } = inbound("批准");
    await recorder.hooks!.onMessage(message);

    expect(decideGate).toHaveBeenCalledWith("s1", "批准");
    expect(deps.sessions.startSendAndWait).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it("Agent 报错时把错误如实回给用户", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    (deps.sessions.startSendAndWait as ReturnType<typeof vi.fn>).mockResolvedValue({ kind: "error", message: "模型超时" });
    await store.create(makeAccount());
    await instance.start();

    const { message, replies } = inbound("你好");
    await recorder.hooks!.onMessage(message);

    expect(replies[0]).toContain("模型超时");
  });

  it("语音/图片等无文本的消息被忽略，不触发 Agent", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    await store.create(makeAccount());
    await instance.start();

    await recorder.hooks!.onMessage(inbound("   ").message);
    expect(deps.sessions.startSendAndWait).not.toHaveBeenCalled();
  });

  it("入站文件：下载进会话附件目录，并把路径交给 Agent", async () => {
    const dir = tmpDir();
    const agentRoot = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    (deps.sessions.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "s1", agentRoot, status: "active" });
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "s1", agentRoot, status: "active", messages: [] });
    await store.create(makeAccount());
    await instance.start();

    const url = `data:text/plain;base64,${Buffer.from("报价单内容").toString("base64")}`;
    const { message, replies } = inbound("   ", { files: [{ url, name: "报价.txt", mime: "text/plain" }] });
    await recorder.hooks!.onMessage(message);

    expect(replies).toEqual(["回答"]);
    const [sessionId, prompt, attachments] = (deps.sessions.startSendAndWait as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(sessionId).toBe("s1");
    // 只有文件时给一句占位，真正给模型看的是渲染出来的附件路径。
    expect(prompt).toBe("（发来文件）");
    expect(attachments).toEqual([expect.objectContaining({ id: "报价.txt", name: "报价.txt", direction: "in" })]);
    expect(readFileSync(path.join(agentRoot, "sessions", "attachments", "s1", "报价.txt"), "utf8")).toBe("报价单内容");
  });

  it("入站文件：渠道自己解密的（微信那种）也能落进会话附件，且不靠 url", async () => {
    const dir = tmpDir();
    const agentRoot = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    (deps.sessions.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "s1", agentRoot, status: "active" });
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "s1", agentRoot, status: "active", messages: [] });
    await store.create(makeAccount());
    await instance.start();

    const { message, replies } = inbound("", { files: [{ name: "报表.csv", load: async () => Buffer.from("a,b") }] });
    await recorder.hooks!.onMessage(message);

    expect(replies).toEqual(["回答"]);
    expect((deps.sessions.startSendAndWait as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toEqual([
      expect.objectContaining({ name: "报表.csv", direction: "in" }),
    ]);
    expect(readFileSync(path.join(agentRoot, "sessions", "attachments", "s1", "报表.csv"), "utf8")).toBe("a,b");
  });

  it("一个文件下载失败时如实告知，不静默吞掉", async () => {
    const dir = tmpDir();
    const agentRoot = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    (deps.sessions.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "s1", agentRoot, status: "active" });
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "s1", agentRoot, status: "active", messages: [] });
    await store.create(makeAccount());
    await instance.start();

    const { message, replies } = inbound("", { files: [{ url: "http://127.0.0.1:1/missing.pdf", name: "报告.pdf" }] });
    await recorder.hooks!.onMessage(message);

    expect(deps.sessions.startSendAndWait).not.toHaveBeenCalled();
    expect(replies[0]).toContain("报告.pdf");
  });

  it("Agent 产出的文件会随回复一起发回渠道", async () => {
    const dir = tmpDir();
    const agentRoot = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "s1",
      agentRoot,
      status: "active",
      messages: [{
        id: "m1", role: "assistant", text: "报表做好了", status: "completed", createdAt: "2026-01-01T00:00:00.000Z",
        attachments: [{ id: "报表.csv", name: "报表.csv", mime: "text/csv", size: 3, direction: "out" }],
      }],
    });
    await store.create(makeAccount());
    await instance.start();

    const sent: ChannelOutboundFile[][] = [];
    const { message, replies } = inbound("做个报表", { sendFiles: async (files) => { sent.push(files); } });
    await recorder.hooks!.onMessage(message);

    expect(replies).toEqual(["回答"]);
    expect(sent).toEqual([[{
      path: path.join(agentRoot, "sessions", "attachments", "s1", "报表.csv"),
      name: "报表.csv",
      mime: "text/csv",
      size: 3,
    }]]);
  });

  it("渠道发不了文件时说明文件留在会话里，而不是假装发出去了", async () => {
    const dir = tmpDir();
    const agentRoot = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    (deps.sessions.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "s1", agentRoot, status: "active",
      messages: [{ id: "m1", role: "assistant", text: "好了", status: "completed", createdAt: "2026-01-01T00:00:00.000Z", attachments: [{ id: "a.txt", name: "a.txt", mime: "text/plain", size: 1, direction: "out" }] }],
    });
    await store.create(makeAccount());
    await instance.start();

    const { message, replies } = inbound("给我个文件");
    await recorder.hooks!.onMessage(message);

    expect(replies.at(-1)).toContain("发不了文件");
  });

  it("forget 清掉映射，下一条消息开新会话", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance, deps } = manager(dir, recorder);
    await store.create(makeAccount());
    await instance.start();
    await recorder.hooks!.onMessage(inbound("你好").message);
    expect(deps.sessions.create).toHaveBeenCalledTimes(1);

    await instance.forget("bot-1", "c2c:openid-1");
    await recorder.hooks!.onMessage(inbound("再来").message);
    expect(deps.sessions.create).toHaveBeenCalledTimes(2);
  });

  it("stop 会停掉所有适配器并把状态归为 stopped", async () => {
    const dir = tmpDir();
    const recorder = newRecorder();
    const { store, manager: instance } = manager(dir, recorder);
    await store.create(makeAccount());
    await instance.start();

    await instance.stop();

    expect(recorder.stopped).toBe(1);
    expect((await instance.views())[0]?.status.state).toBe("stopped");
  });
});

// ─── 路由 ────────────────────────────────────────────────────────────

const servers: ReturnType<typeof createServer>[] = [];

/** 真实的 fetch，在模块加载时就抓牢：有些测试会 stub 全局 fetch（扫码绑定），那是被测代码的出网口，
 * 不是测试自己的 HTTP 客户端——绑住之后两边互不干扰。 */
const realFetch = globalThis.fetch.bind(globalThis);

const apiFetch: typeof fetch = (input, init) => realFetch(input, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });

async function startApi(qrLogin?: QrBindService) {
  const dir = tmpDir();
  const recorder = newRecorder();
  const store = new FileChannelStore(dir);
  const sessionStore = new FileChannelSessionStore(dir);
  const stateStore = new FileChannelStateStore(dir);
  const deps = mockDeps();
  const channelManager = new ChannelManager({ store, sessionStore, stateStore, createAdapter: fakeAdapter(recorder), ...deps });
  const server = createApiServer({
    ...deps,
    modelConnections: { listForRuntime: vi.fn().mockResolvedValue([]) } as never,
    scheduler: { reconcile: vi.fn().mockResolvedValue(undefined) } as never,
    scheduleStore: { list: vi.fn().mockResolvedValue([]) } as never,
    scheduleState: { all: vi.fn().mockResolvedValue({}) } as never,
    channelStore: store,
    channelManager,
    ...(qrLogin ? { channelQr: qrLogin } : {}),
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return { base: `http://127.0.0.1:${address.port}`, store, channelManager };
}

async function json(url: string, init?: RequestInit) {
  const response = await apiFetch(url, init);
  return { response, body: await response.json() };
}

describe("渠道 API", () => {
  it("新建 → 列表：**不回传 appSecret**，只报 hasSecret", async () => {
    const { base } = await startApi();
    const created = await json(`${base}/api/channels`, { method: "POST", body: JSON.stringify({ name: "我的机器人", appId: "123", appSecret: "s3cret", agent: "demo", dm: { mode: "open", allow: [] } }) });
    expect(created.response.status).toBe(201);
    expect(created.body.data).toMatchObject({ kind: "qqbot", agent: "demo", hasSecret: true, dm: { mode: "open" } });
    expect(JSON.stringify(created.body)).not.toContain("s3cret");
  });

  it("未知 Agent 当场报错——不存一个永远没人回话的黑洞", async () => {
    const { base } = await startApi();
    const { response } = await json(`${base}/api/channels`, { method: "POST", body: JSON.stringify({ appId: "1", appSecret: "s", agent: "" }) });
    expect(response.status).toBe(400);
  });

  it("PATCH 不带 appSecret 时保持原密钥", async () => {
    const { base, store } = await startApi();
    const created = await json(`${base}/api/channels`, { method: "POST", body: JSON.stringify({ appId: "123", appSecret: "keep-me", agent: "demo" }) });
    const id = created.body.data.id;

    const patched = await json(`${base}/api/channels/${id}`, { method: "PATCH", body: JSON.stringify({ name: "改名了" }) });

    expect(patched.body.data.name).toBe("改名了");
    expect(patched.body.data.hasSecret).toBe(true);
    expect((await store.get(id))?.appSecret).toBe("keep-me");
  });

  it("DELETE 删掉账号并清掉会话映射", async () => {
    const { base, store, channelManager } = await startApi();
    const created = await json(`${base}/api/channels`, { method: "POST", body: JSON.stringify({ appId: "123", appSecret: "s", agent: "demo" }) });
    const id = created.body.data.id;
    await json(`${base}/api/channels/${id}/conversations`);

    const removed = await json(`${base}/api/channels/${id}`, { method: "DELETE" });

    expect(removed.response.status).toBe(200);
    expect(await store.get(id)).toBeNull();
    expect(await channelManager.conversations(id)).toEqual({});
  });

  it("没有渠道子系统时 /api/channels 不存在（不误伤测试构造的 deps）", async () => {
    const server = createApiServer({ ...mockDeps(), modelConnections: {} as never, scheduler: {} as never, scheduleStore: {} as never, scheduleState: {} as never });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");

    const { response } = await json(`http://127.0.0.1:${address.port}/api/channels`);
    expect(response.status).toBe(404);
  });
});

// ─── 扫码连接 ────────────────────────────────────────────────────────

/** 腾讯回传的 AppSecret 是 AES-256-GCM 密文，密钥就是我们建任务时自己发的那个 key。 */
function sealSecret(plain: string, key: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), iv);
  return Buffer.concat([iv, cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

const asResponse = (data: unknown): Response => ({ ok: true, status: 200, json: async () => data }) as unknown as Response;

/**
 * 假的 QQ 绑定服务。`scanned()` 决定这次 poll 是否"已经扫完了"——测试用它控制时序，
 * 不需要真去扫一张码。
 */
function fakeBindServer(options: { scanned: () => boolean; appId?: string; secret?: string; openid?: string; expireOnce?: boolean }) {
  const state = { key: "", taskSeq: 0, polled: 0 };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
    if (url.endsWith("/lite/create_bind_task")) {
      state.key = body.key ?? "";
      state.taskSeq += 1;
      return asResponse({ retcode: 0, msg: "success", data: { task_id: `task-${state.taskSeq}` } });
    }
    if (url.endsWith("/lite/poll_bind_result")) {
      state.polled += 1;
      if (options.expireOnce && state.polled === 1) {
        return asResponse({ retcode: 0, msg: "success", data: { status: 3, bot_appid: "", bot_encrypt_secret: "", user_openid: "" } });
      }
      const done = options.scanned();
      return asResponse({
        retcode: 0, msg: "success",
        data: {
          status: done ? 2 : 1,
          bot_appid: done ? options.appId ?? "1903271487" : "0",
          bot_encrypt_secret: done ? sealSecret(options.secret ?? "scanned-secret", state.key) : "",
          user_openid: done ? options.openid ?? "SCANNER-OPENID" : "",
        },
      });
    }
    throw new Error(`unexpected outbound fetch: ${url}`);
  }));
  return state;
}

async function until(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("等待超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("扫码连接（QrLoginService）", () => {
  it("扫码成功后给出凭据；而给 UI 看的视图里**从来没有 appSecret**", async () => {
    let scanned = false;
    fakeBindServer({ scanned: () => scanned, secret: "s3cret-from-qr" });
    const qr = new QrLoginService(5);
    try {
      const started = await qr.start();
      expect(started.state).toBe("pending");
      expect(started.url).toContain("task_id=task-1");
      expect(JSON.stringify(started)).not.toContain("s3cret");

      scanned = true;
      await until(() => qr.view(started.id)?.state === "ready");

      const view = qr.view(started.id)!;
      expect(view).toMatchObject({ state: "ready", appId: "1903271487", userOpenid: "SCANNER-OPENID" });
      expect(JSON.stringify(view)).not.toContain("s3cret-from-qr");
      expect(qr.credentials(started.id)).toMatchObject({ appId: "1903271487", appSecret: "s3cret-from-qr", userOpenid: "SCANNER-OPENID" });
    } finally { qr.close(); }
  });

  it("二维码过期不是失败：换一张新码接着等", async () => {
    fakeBindServer({ scanned: () => false, expireOnce: true });
    const qr = new QrLoginService(5);
    try {
      const started = await qr.start();
      await until(() => (qr.view(started.id)?.url ?? "").includes("task-2"));
      const view = qr.view(started.id)!;
      expect(view.state).toBe("pending");
      expect(view.error).toBeUndefined();
    } finally { qr.close(); }
  });

  it("取消后立刻停止轮询，会话也不再可见", async () => {
    const state = fakeBindServer({ scanned: () => false });
    const qr = new QrLoginService(5);
    const started = await qr.start();
    qr.cancel(started.id);
    const polled = state.polled;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.polled).toBe(polled);
    expect(qr.view(started.id)).toBeUndefined();
    qr.close();
  });

  it("解密失败就明确失败——绝不把密文当密钥存下去", () => {
    expect(() => decryptSecret(sealSecret("real-secret", randomBytes(32).toString("base64")), randomBytes(32).toString("base64"))).toThrow();
  });
});

describe("扫码连接的 API", () => {
  it("扫码建渠道：凭据来自扫码，扫码人自动进白名单，响应里没有密钥", async () => {
    let scanned = false;
    fakeBindServer({ scanned: () => scanned, appId: "1903271487", secret: "s3cret-from-qr", openid: "SCANNER-OPENID" });
    const qr = new QrLoginService(5);
    const { base, store } = await startApi(qr);
    try {
      const started = await json(`${base}/api/channels/qr`, { method: "POST" });
      expect(started.response.status).toBe(200);
      expect(started.body.data.state).toBe("pending");
      expect(started.body.data.url).toContain("q.qq.com");
      const sessionId = started.body.data.id as string;

      // 还没扫完就保存：当场报错，不落库。
      const tooEarly = await json(`${base}/api/channels`, { method: "POST", body: JSON.stringify({ name: "抢跑", agent: "demo", qrId: sessionId, dm: { mode: "allowlist", allow: [] } }) });
      expect(tooEarly.response.status).toBe(400);
      expect(tooEarly.body.data.error).toContain("还没扫码");

      scanned = true;
      await until(() => qr.view(sessionId)?.state === "ready");

      const created = await json(`${base}/api/channels`, {
        method: "POST",
        body: JSON.stringify({ name: "扫来的机器人", agent: "demo", qrId: sessionId, dm: { mode: "allowlist", allow: ["朋友-A"] }, group: { mode: "disabled", allow: [] } }),
      });
      expect(created.response.status).toBe(201);
      // AppID 与密钥都来自扫码，没人手抄过；白名单里除了手填的那个还多了扫码人自己。
      expect(created.body.data).toMatchObject({ appId: "1903271487", hasSecret: true, dm: { mode: "allowlist", allow: ["朋友-A", "SCANNER-OPENID"] } });
      expect(JSON.stringify(created.body)).not.toContain("s3cret-from-qr");
      expect((await store.get(created.body.data.id))?.appSecret).toBe("s3cret-from-qr");
      // 会话用掉就该消失：一个 qrId 不该能建出两个渠道。
      expect(qr.view(sessionId)).toBeUndefined();
    } finally { qr.close(); }
  });

  it("不存在的 qrId 直接 400，而不是存一个连不上的渠道", async () => {
    const { base } = await startApi();
    const { response, body } = await json(`${base}/api/channels`, { method: "POST", body: JSON.stringify({ name: "x", agent: "demo", qrId: "nope" }) });
    expect(response.status).toBe(400);
    expect(body.data.error).toContain("扫码会话");
  });
});

/** 只带一个渠道账号该有的字段，用来单独考准入规则。 */
function accountWith(over: Record<string, unknown> = {}): ChannelAccount {
  const result = validateAccount({ id: "a", appId: "1", appSecret: "s", agent: "demo", ...over });
  if (!result.ok) throw new Error(result.reason);
  return result.account;
}

describe("渠道准入（allowInbound）", () => {
  it("默认收口：私聊空白名单，谁都进不来", () => {
    const account = accountWith();
    expect(allowInbound(account, { scope: "dm", id: "someone" })).toBe(false);
  });

  it("白名单命中、open、disabled 三种模式各按各自的意思办", () => {
    expect(allowInbound(accountWith({ dm: { mode: "allowlist", allow: ["me"] } }), { scope: "dm", id: "me" })).toBe(true);
    expect(allowInbound(accountWith({ dm: { mode: "allowlist", allow: ["me"] } }), { scope: "dm", id: "other" })).toBe(false);
    expect(allowInbound(accountWith({ dm: { mode: "open", allow: [] } }), { scope: "dm", id: "anyone" })).toBe(true);
    expect(allowInbound(accountWith({ dm: { mode: "disabled", allow: ["me"] } }), { scope: "dm", id: "me" })).toBe(false);
    expect(allowInbound(accountWith({ dm: { mode: "allowlist", allow: ["*"] } }), { scope: "dm", id: "anyone" })).toBe(true);
  });

  it("群聊默认关闭；开了白名单也还要 @ 机器人", () => {
    expect(allowInbound(accountWith(), { scope: "group", id: "g1", mentionedBot: true })).toBe(false);
    const open = accountWith({ group: { mode: "allowlist", allow: ["g1"] } });
    expect(allowInbound(open, { scope: "group", id: "g1", mentionedBot: false })).toBe(false);
    expect(allowInbound(open, { scope: "group", id: "g1", mentionedBot: true })).toBe(true);
    // 关掉"必须 @"之后，白名单命中就放行。
    const loose = accountWith({ group: { mode: "allowlist", allow: ["g1"] }, requireMentionInGroup: false });
    expect(allowInbound(loose, { scope: "group", id: "g1", mentionedBot: false })).toBe(true);
  });

  it("拿不到身份一律不放行——不知道是谁不等于谁都可以", () => {
    expect(allowInbound(accountWith({ dm: { mode: "open", allow: [] } }), { scope: "dm", id: "" })).toBe(false);
  });
});

describe("微信：纯文本化", () => {
  it("剥掉 Markdown 标记，保留代码里的内容", () => {
    expect(stripMarkdown("**粗体** 与 `code`")).toBe("粗体 与 code");
    expect(stripMarkdown("```js\nconst a = 1;\n```")).toBe("const a = 1;\n");
    expect(stripMarkdown("## 标题\n[链接](https://example.com)")).toBe("标题\n链接");
  });
});

describe("适配器状态存储（FileChannelStateStore）", () => {
  it("落盘、按账号分片、可单键或整账号清除", async () => {
    const dir = tmpDir();
    const store = new FileChannelStateStore(dir);
    await store.set("a", "cursor", "c1");
    await store.set("a", "other", "x");
    await store.set("b", "cursor", "c2");

    // 换一个实例读：证明它真的在磁盘上（重启后要接着上次的游标）。
    const reopened = new FileChannelStateStore(dir);
    expect(await reopened.get("a", "cursor")).toBe("c1");
    expect(await reopened.get("b", "cursor")).toBe("c2");

    await reopened.clear("a", "cursor");
    expect(await reopened.get("a", "cursor")).toBeUndefined();
    expect(await reopened.get("a", "other")).toBe("x");
    await reopened.clear("a");
    expect(await reopened.get("a", "other")).toBeUndefined();
    expect(await reopened.get("b", "cursor")).toBe("c2");
  });
});

describe("扫码登记处（ChannelQrRegistry）", () => {
  function fakeService(id: string): QrBindService & { cancelled: string[] } {
    const session: QrSessionView = { id, state: "ready" };
    return {
      cancelled: [],
      start: async () => session,
      view: (key) => (key === id ? session : undefined),
      credentials: (key) => (key === id ? { appId: `bot-${id}`, appSecret: `token-${id}` } : undefined),
      cancel(key) { this.cancelled.push(key); },
    };
  }

  it("按 kind 分发，之后按会话 id 找到原来的实现", async () => {
    const qq = fakeService("qq-1");
    const wx = fakeService("wx-1");
    const registry = new ChannelQrRegistry({ qqbot: qq, weixin: wx });

    const started = await registry.start("weixin");
    expect(started.id).toBe("wx-1");
    expect(registry.view("wx-1")).toEqual(started);
    expect(registry.credentials("wx-1")).toMatchObject({ appId: "bot-wx-1" });
    expect(registry.view("nope")).toBeUndefined();

    registry.cancel("wx-1");
    expect(wx.cancelled).toEqual(["wx-1"]);
    // 取消之后 id 不再归任何人，凭据也拿不到了。
    expect(registry.credentials("wx-1")).toBeUndefined();
    registry.close();
  });

  it("不支持扫码的渠道直接报错，而不是给一张扫不出东西的码", async () => {
    const registry = new ChannelQrRegistry({ qqbot: fakeService("qq-1") });
    await expect(registry.start("feishu")).rejects.toThrow(/不支持扫码/);
  });
});

describe("多渠道的账号校验", () => {
  it("老记录没有 kind 字段时按 qqbot 读，不能因此把已有渠道读丢", () => {
    const result = validateAccount({ id: "old", appId: "1", appSecret: "s", agent: "demo" });
    expect(result.ok && result.account.kind).toBe("qqbot");
  });

  it("飞书 / 微信都是合法类型，未知类型当场拒掉", () => {
    expect(validateAccount({ id: "f", kind: "feishu", appId: "cli_x", appSecret: "s", agent: "demo", baseUrl: "lark" }).ok).toBe(true);
    const wx = validateAccount({ id: "w", kind: "weixin", appId: "bot-1", appSecret: "token", agent: "demo", baseUrl: "https://ilink.example.com" });
    expect(wx.ok && wx.account.baseUrl).toBe("https://ilink.example.com");
    expect(validateAccount({ id: "t", kind: "telegram", appId: "1", appSecret: "s", agent: "demo" })).toMatchObject({ ok: false, reason: expect.stringContaining("不支持的渠道类型") });
  });

  it("baseUrl 不填就不写这个字段", () => {
    const result = validateAccount({ id: "n", appId: "1", appSecret: "s", agent: "demo" });
    expect(result.ok && "baseUrl" in result.account).toBe(false);
  });
});

describe("渠道 API：微信走扫码建渠道", () => {
  /** 假的微信扫码服务：真实的那个要连微信网关，接口形状一样。 */
  function fakeWeixinQr(): QrBindService {
    const session: QrSessionView = { id: "wx-scan", state: "ready", appId: "bot-1", userOpenid: "wx-user" };
    return {
      start: async () => session,
      view: (id) => (id === "wx-scan" ? session : undefined),
      credentials: (id) => (id === "wx-scan" ? { appId: "bot-1", appSecret: "wx-token", userOpenid: "wx-user", baseUrl: "https://ilink.example.com" } : undefined),
      cancel: () => undefined,
    };
  }

  it("扫码给什么就用什么：bot id、token、网关地址全来自扫码，扫码人进白名单", async () => {
    const { base, store } = await startApi(fakeWeixinQr());
    const created = await json(`${base}/api/channels`, {
      method: "POST",
      body: JSON.stringify({ kind: "weixin", name: "我的微信", agent: "demo", qrId: "wx-scan", dm: { mode: "allowlist", allow: [] } }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body.data).toMatchObject({ kind: "weixin", appId: "bot-1", hasSecret: true, baseUrl: "https://ilink.example.com", dm: { mode: "allowlist", allow: ["wx-user"] } });
    expect(JSON.stringify(created.body)).not.toContain("wx-token");
    expect((await store.get(created.body.data.id))?.appSecret).toBe("wx-token");
  });

  it("start 会把 kind 传下去；未知 kind 直接 400", async () => {
    const { base } = await startApi(fakeWeixinQr());
    const started = await json(`${base}/api/channels/qr`, { method: "POST", body: JSON.stringify({ kind: "weixin" }) });
    expect(started.response.status).toBe(200);
    expect(started.body.data.id).toBe("wx-scan");
    const bad = await json(`${base}/api/channels`, { method: "POST", body: JSON.stringify({ kind: "telegram", appId: "1", appSecret: "s", agent: "demo" }) });
    expect(bad.response.status).toBe(400);
    expect(bad.body.data.error).toContain("不支持的渠道类型");
  });
});

// ─── 微信文件收发（ilink CDN + AES-128-ECB） ───────────────────────────

/** 假 Response：CDN 那套只用到 status / headers.get / arrayBuffer。 */
function cdnResponse(options: { status?: number; body?: Buffer | string; headers?: Record<string, string> } = {}): Response {
  const headers = new Map(Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  const body = options.body ?? Buffer.alloc(0);
  return {
    ok: (options.status ?? 200) < 400,
    status: options.status ?? 200,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    arrayBuffer: async () => (typeof body === "string" ? Buffer.from(body) : body),
    text: async () => (typeof body === "string" ? body : ""),
  } as unknown as Response;
}

describe("微信文件：加解密与协议字段", () => {
  it("aes_key 的两种编码都还原成同一把 16 字节密钥", () => {
    const key = randomBytes(16);
    expect(parseAesKey(key.toString("base64")).equals(key)).toBe(true);
    // 参考实现对文件/语音/视频发的是「十六进制字符串的 base64」，入站要能认。
    expect(parseAesKey(Buffer.from(key.toString("hex")).toString("base64")).equals(key)).toBe(true);
    expect(() => parseAesKey(Buffer.from("short").toString("base64"))).toThrow();
  });

  it("下载：优先用服务端给的 full_url，并按 aes_key 解密", async () => {
    const key = randomBytes(16);
    const cipher = encryptAesEcb(Buffer.from("季度报表内容"), key);
    const urls: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      urls.push(String(input));
      return cdnResponse({ body: cipher });
    }) as unknown as typeof fetch;

    const data = await downloadWeixinMedia(
      { full_url: "https://cdn.example.com/download?x=1", aes_key: Buffer.from(key.toString("hex")).toString("base64") },
      { fetchImpl },
    );

    expect(data.toString()).toBe("季度报表内容");
    expect(urls).toEqual(["https://cdn.example.com/download?x=1"]);
  });

  it("下载：只给 encrypt_query_param 时按 CDN 基址拼，且没有 aes_key 就当明文", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      urls.push(String(input));
      return cdnResponse({ body: Buffer.from("明文") });
    }) as unknown as typeof fetch;

    const data = await downloadWeixinMedia({ encrypt_query_param: "p 1" }, { cdnBaseUrl: "https://cdn.test/c2c", fetchImpl });

    expect(data.toString()).toBe("明文");
    expect(urls).toEqual(["https://cdn.test/c2c/download?encrypted_query_param=p%201"]);
  });

  it("上传：按协议问地址、POST 密文，用响应头拿下载参数", async () => {
    const data = Buffer.from("报告内容");
    let asked: WeixinUploadUrlRequest | undefined;
    let posted: { url: string; body: Buffer } | undefined;
    const fetchImpl = (async (input: unknown, init?: { body?: unknown }) => {
      posted = { url: String(input), body: Buffer.from(init?.body as Uint8Array) };
      return cdnResponse({ headers: { "x-encrypted-param": "param-1" } });
    }) as unknown as typeof fetch;

    const uploaded = await uploadWeixinMedia({
      data,
      mediaType: WeixinMediaType.FILE,
      toUserId: "wx-user",
      getUploadUrl: async (body) => { asked = body; return { upload_full_url: "https://cdn.example.com/upload?sig=1" }; },
      fetchImpl,
    });

    expect(asked).toMatchObject({ media_type: 3, to_user_id: "wx-user", rawsize: data.length, no_need_thumb: true });
    expect(asked!.filesize).toBe(aesEcbPaddedSize(data.length));
    expect(asked!.rawfilemd5).toBe(createHash("md5").update(data).digest("hex"));
    expect(posted!.url).toBe("https://cdn.example.com/upload?sig=1");
    // 上传的确实是密文：用协议里报的密钥能解回原文。
    expect(decryptAesEcb(posted!.body, Buffer.from(asked!.aeskey, "hex")).toString()).toBe("报告内容");
    expect(uploaded.encryptQueryParam).toBe("param-1");
  });

  it("上传：CDN 4xx 直接失败，不重试", async () => {
    const fetchImpl = (async () => cdnResponse({ status: 403, headers: { "x-error-message": "签名过期" } })) as unknown as typeof fetch;
    await expect(uploadWeixinMedia({
      data: Buffer.from("x"),
      mediaType: WeixinMediaType.FILE,
      toUserId: "u",
      getUploadUrl: async () => ({ upload_full_url: "https://cdn.example.com/upload" }),
      fetchImpl,
    })).rejects.toThrow("403");
  });

  it("拼消息项：文件带原始大小与文件名，图片/视频各用自己那一种", () => {
    const uploaded = { filekey: "k", encryptQueryParam: "p", aesKey: randomBytes(16).toString("hex"), rawSize: 12, cipherSize: 16 };
    expect(mediaMessageItem(uploaded, WeixinMediaType.FILE, "报告.pdf")).toEqual({
      type: 4,
      file_item: {
        media: { encrypt_query_param: "p", aes_key: Buffer.from(uploaded.aesKey).toString("base64"), encrypt_type: 1 },
        file_name: "报告.pdf",
        len: "12",
      },
    });
    expect(mediaMessageItem(uploaded, WeixinMediaType.IMAGE, "a.png")).toMatchObject({ type: 2, image_item: { mid_size: 16 } });
    expect(mediaMessageItem(uploaded, WeixinMediaType.VIDEO, "a.mp4")).toMatchObject({ type: 5, video_item: { video_size: 16 } });
  });

  it("按 MIME 选上传类型：图片/视频能直接预览，其余当文件", () => {
    expect(mediaTypeForMime("image/png")).toBe(WeixinMediaType.IMAGE);
    expect(mediaTypeForMime("video/mp4")).toBe(WeixinMediaType.VIDEO);
    expect(mediaTypeForMime("application/pdf")).toBe(WeixinMediaType.FILE);
    expect(mediaTypeForMime("text/csv")).toBe(WeixinMediaType.FILE);
  });
});

describe("微信文件：适配器端到端", () => {
  it("收文件时解密进会话附件，出站时加密上传再发文件消息", async () => {
    const key = randomBytes(16);
    const cipher = encryptAesEcb(Buffer.from("报价单内容"), key);
    const sent: Array<Record<string, any>> = [];
    const uploads: Buffer[] = [];
    let polls = 0;

    // 用普通函数而不是 vi.fn：轮询会调很多次，mock 会把每次调用都记下来。
    vi.stubGlobal("fetch", async (input: unknown, init?: { body?: unknown }) => {
      const url = String(input);
      if (url.includes("/ilink/bot/getupdates")) {
        polls += 1;
        // 第一轮给一条带文件的消息，之后按长轮询的样子慢慢返回空（不能让循环空转）。
        if (polls > 1) { await new Promise((resolve) => setTimeout(resolve, 100)); return cdnResponse({ body: "" }); }
        return cdnResponse({ body: JSON.stringify({
          get_updates_buf: "buf-1",
          msgs: [{
            message_id: "m1", from_user_id: "wx-user", msg_type: 1, context_token: "ctx-1",
            item_list: [{ type: 4, file_item: { file_name: "报价.txt", len: "15", media: { full_url: "https://cdn.example.com/download?x=1", aes_key: Buffer.from(key.toString("hex")).toString("base64") } } }],
          }],
        }) });
      }
      if (url === "https://cdn.example.com/download?x=1") return cdnResponse({ body: cipher });
      if (url.includes("/ilink/bot/getuploadurl")) return cdnResponse({ body: JSON.stringify({ upload_full_url: "https://cdn.example.com/upload?sig=2" }) });
      if (url === "https://cdn.example.com/upload?sig=2") { uploads.push(Buffer.from(init?.body as Uint8Array)); return cdnResponse({ headers: { "x-encrypted-param": "param-2" } }); }
      if (url.includes("/ilink/bot/sendmessage")) { sent.push(JSON.parse(String(init?.body)) as Record<string, any>); return cdnResponse({ body: "{}" }); }
      return cdnResponse({ body: "{}" });
    });

    const account = makeAccount({
      kind: "weixin", appId: "bot-1", appSecret: "token",
      baseUrl: "https://ilink.example.com", dm: { mode: "open", allow: [] },
    });
    const messages: ChannelInbound[] = [];
    const adapter = await createWeixinAdapter(
      account,
      { onMessage: (message) => { messages.push(message); }, onState: () => undefined },
      { state: { get: async () => undefined, set: async () => undefined, clear: async () => undefined } },
    );

    await vi.waitFor(() => expect(messages.length).toBe(1));
    const inbound = messages[0]!;
    expect(inbound.text).toBe("");
    expect(inbound.files).toEqual([expect.objectContaining({ name: "报价.txt", size: 15 })]);
    expect((await inbound.files![0]!.load!()).toString()).toBe("报价单内容");

    // 出站：Agent 产出的文件先加密上传，再发一条文件消息。
    const file = path.join(tmpDir(), "报表.csv");
    writeFileSync(file, "a,b\n1,2\n");
    await inbound.sendFiles!([{ path: file, name: "报表.csv", mime: "text/csv", size: 8 }]);
    await adapter.stop();

    const item = sent.at(-1)!.msg.item_list[0];
    expect(item.type).toBe(4);
    expect(item.file_item).toMatchObject({ file_name: "报表.csv", len: "8" });
    expect(item.file_item.media.encrypt_query_param).toBe("param-2");
    const aesKeyHex = Buffer.from(item.file_item.media.aes_key, "base64").toString("ascii");
    expect(decryptAesEcb(uploads.at(-1)!, Buffer.from(aesKeyHex, "hex")).toString()).toBe("a,b\n1,2\n");
  });

  it("没有 context_token 时明确报错，不假装发出去了", async () => {
    const file = path.join(tmpDir(), "a.txt");
    writeFileSync(file, "x");
    vi.stubGlobal("fetch", async (input: unknown) => {
      if (!String(input).includes("/ilink/bot/getupdates")) return cdnResponse({ body: "{}" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      return cdnResponse({ body: JSON.stringify({ msgs: [{ message_id: "m9", from_user_id: "wx-user", msg_type: 1, item_list: [{ type: 1, text_item: { text: "在吗" } }] }] }) });
    });

    const account = makeAccount({ kind: "weixin", appId: "bot-1", appSecret: "token", baseUrl: "https://ilink.example.com", dm: { mode: "open", allow: [] } });
    const messages: ChannelInbound[] = [];
    const adapter = await createWeixinAdapter(
      account,
      { onMessage: (message) => { messages.push(message); }, onState: () => undefined },
      { state: { get: async () => undefined, set: async () => undefined, clear: async () => undefined } },
    );
    await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0));
    await adapter.stop();

    // 这条消息没带 context_token，微信不允许主动发起会话。
    await expect(messages[0]!.sendFiles!([{ path: file, name: "a.txt", mime: "text/plain", size: 1 }])).rejects.toThrow("还没发过消息");
  });
});

// ─── 飞书：图片与文件 ─────────────────────────────────────────────────
// SDK 是动态 import 的，mock 整个模块就能在不起真实飞书的情况下走完「事件 → 渠道消息 → 发送」。
const lark = vi.hoisted(() => ({
  messages: [] as Array<Record<string, any>>,
  images: [] as string[],
  files: [] as Array<Record<string, any>>,
  resources: [] as Array<Record<string, any>>,
  imageBytes: [] as Buffer[],
  fileBytes: [] as Buffer[],
  resourceBytes: Buffer.alloc(0),
  /** 非空时让资源下载接口抛错，用于验证失败原因是否被讲清楚。 */
  resourceError: undefined as Error | undefined,
  /** 适配器注册的事件处理器：由测试直接喂事件。 */
  inbound: undefined as undefined | ((data: unknown) => void),
}));

vi.mock("@larksuiteoapi/node-sdk", () => {
  /** 把上传流传成 Buffer：否则流没被读取，临时目录删掉后会在后台抛 ENOENT。 */
  async function drain(stream: unknown): Promise<Buffer> {
    const chunks: Buffer[] = [];
    const readable = stream as AsyncIterable<Buffer> | undefined;
    if (!readable || typeof readable[Symbol.asyncIterator] !== "function") return Buffer.alloc(0);
    for await (const chunk of readable) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  class Client {
    im = {
      message: { create: async (payload: Record<string, any>) => { lark.messages.push(payload); return { code: 0 }; } },
      image: { create: async (payload: Record<string, any>) => { lark.images.push(String(payload.data.image_type)); lark.imageBytes.push(await drain(payload.data.image)); return { image_key: "img_v2_mock" }; } },
      file: { create: async (payload: Record<string, any>) => { lark.files.push(payload.data); lark.fileBytes.push(await drain(payload.data.file)); return { file_key: "file_v2_mock" }; } },
      messageResource: {
        get: async (payload: Record<string, any>) => {
          lark.resources.push(payload);
          if (lark.resourceError) throw lark.resourceError;
          return { getReadableStream: () => (async function* () { yield lark.resourceBytes; })() };
        },
      },
    };
    async request() { return { bot: { open_id: "ou_bot" } }; }
  }
  class EventDispatcher {
    private handlers: Record<string, (data: unknown) => void> = {};
    register(handlers: Record<string, (data: unknown) => void>) { Object.assign(this.handlers, handlers); lark.inbound = handlers["im.message.receive_v1"]; }
  }
  class WSClient {
    async start() { return undefined; }
    close() { return undefined; }
  }
  return { Client, EventDispatcher, WSClient, Domain: { Feishu: 1, Lark: 2 }, LoggerLevel: { warn: "warn" } };
});

describe("飞书：图片与文件", () => {
  function resetLark(): void {
    lark.messages.length = 0;
    lark.images.length = 0;
    lark.files.length = 0;
    lark.resources.length = 0;
    lark.imageBytes.length = 0;
    lark.fileBytes.length = 0;
    lark.resourceBytes = Buffer.alloc(0);
    lark.resourceError = undefined;
    lark.inbound = undefined;
  }

  function eventOf(message: Record<string, unknown>, senderId = "ou_user"): Record<string, unknown> {
    return { event: { message: { chat_id: "oc_chat", chat_type: "p2p", ...message }, sender: { sender_id: { open_id: senderId } } } };
  }

  async function startAdapter(): Promise<{ messages: ChannelInbound[]; stop: () => Promise<void> }> {
    const messages: ChannelInbound[] = [];
    const adapter = await createFeishuAdapter(
      makeAccount({ kind: "feishu", appId: "cli_x", appSecret: "s", dm: { mode: "open", allow: [] } }),
      { onMessage: (message) => { messages.push(message); }, onState: () => undefined },
      { state: { get: async () => undefined, set: async () => undefined, clear: async () => undefined } },
    );
    return { messages, stop: () => adapter.stop() };
  }

  it("收图片：Magic 数定格式，名字与 MIME 都能对上", async () => {
    resetLark();
    lark.resourceBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const { messages, stop } = await startAdapter();

    lark.inbound!(eventOf({ message_id: "om_1", message_type: "image", content: JSON.stringify({ image_key: "img_v2_a" }) }));
    await vi.waitFor(() => expect(messages.length).toBe(1));
    const inbound = messages[0]!;
    expect(inbound.text).toBe("");
    const file = inbound.files![0]!;
    expect(file.name).toBe("图片-1");

    const data = await file.load!();
    expect(data.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
    // 下载后回填：Manager 是先下载再取名，所以这里能被用上。
    expect(file.mime).toBe("image/png");
    expect(file.name).toBe("图片-1.png");
    expect(lark.resources[0]).toMatchObject({ params: { type: "image" }, path: { message_id: "om_1", file_key: "img_v2_a" } });
    await stop();
  });

  it("收文件：文件名与体积原样带过来，能单独触发一轮", async () => {
    resetLark();
    lark.resourceBytes = Buffer.from("col_a,col_b\n1,2\n");
    const { messages, stop } = await startAdapter();

    lark.inbound!(eventOf({ message_id: "om_2", message_type: "file", content: JSON.stringify({ file_key: "file_v2_b", file_name: "报表.csv" }) }));
    await vi.waitFor(() => expect(messages.length).toBe(1));
    const file = messages[0]!.files![0]!;
    expect(file).toMatchObject({ name: "报表.csv", mime: "text/csv" });
    expect((await file.load!()).toString()).toContain("col_a");
    expect(lark.resources[0]).toMatchObject({ params: { type: "file" }, path: { file_key: "file_v2_b" } });
    await stop();
  });

  it("消息缺 id 时明确说没取到，而不是静默丢掉", async () => {
    resetLark();
    const { messages, stop } = await startAdapter();

    lark.inbound!(eventOf({ message_type: "image", content: JSON.stringify({ image_key: "img_v2_c" }) }));
    await vi.waitFor(() => expect(lark.messages.length).toBe(1));
    expect(messages).toEqual([]);
    expect(JSON.stringify(lark.messages[0])).toContain("没取到");
    expect(lark.resources).toEqual([]);
    await stop();
  });

  it("下载失败时错误里说清可能原因（权限/过期），不只丢一个 SDK 错误码", async () => {
    resetLark();
    lark.resourceError = new Error("code: 234003, msg: no permission");
    const { messages, stop } = await startAdapter();

    lark.inbound!(eventOf({ message_id: "om_6", message_type: "file", content: JSON.stringify({ file_key: "k", file_name: "a.txt" }) }));
    await vi.waitFor(() => expect(messages.length).toBe(1));
    await expect(messages[0]!.files![0]!.load!()).rejects.toThrow(/飞书取不回这个文件（可能是应用没开图片\/文件权限，或消息已过期）：code: 234003/);
    await stop();
  });

  it("看不懂的消息类型如实告知，而不是静默丢掉", async () => {
    resetLark();
    const { messages, stop } = await startAdapter();

    lark.inbound!(eventOf({ message_id: "om_3", message_type: "audio", content: JSON.stringify({ file_key: "x" }) }));
    await vi.waitFor(() => expect(lark.messages.length).toBe(1));
    expect(messages).toEqual([]);
    expect(JSON.stringify(lark.messages[0])).toContain("图片和文件");
    await stop();
  });

  it("发图片走 image、发文档走 file，各自上传后发对应消息类型", async () => {
    resetLark();
    const { messages, stop } = await startAdapter();
    lark.inbound!(eventOf({ message_id: "om_4", message_type: "text", content: JSON.stringify({ text: "在吗" }) }));
    await vi.waitFor(() => expect(messages.length).toBe(1));
    lark.messages.length = 0;

    const dir = tmpDir();
    const image = path.join(dir, "图.png");
    writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const doc = path.join(dir, "说明.pdf");
    writeFileSync(doc, "%PDF-1.4");

    await messages[0]!.sendFiles!([
      { path: image, name: "图.png", mime: "image/png", size: 4 },
      { path: doc, name: "说明.pdf", mime: "application/pdf", size: 8 },
    ]);
    await stop();

    expect(lark.images).toEqual(["message"]);
    expect(lark.imageBytes[0]!.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(lark.fileBytes[0]!.toString()).toBe("%PDF-1.4");
    expect(lark.files[0]).toMatchObject({ file_type: "pdf", file_name: "说明.pdf" });
    expect(lark.messages.map((message) => (message.data as Record<string, any>).msg_type)).toEqual(["image", "file"]);
    expect(lark.messages[0]!.data.content).toBe(JSON.stringify({ image_key: "img_v2_mock" }));
    expect(lark.messages[1]!.data.content).toBe(JSON.stringify({ file_key: "file_v2_mock" }));
  });

  it("超过飞书上限的文件本地就报错，不发出去", async () => {
    resetLark();
    const { messages, stop } = await startAdapter();
    lark.inbound!(eventOf({ message_id: "om_5", message_type: "text", content: JSON.stringify({ text: "在吗" }) }));
    await vi.waitFor(() => expect(messages.length).toBe(1));
    lark.messages.length = 0;

    const big = path.join(tmpDir(), "大文件.zip");
    writeFileSync(big, "x");
    await expect(messages[0]!.sendFiles!([{ path: big, name: "大文件.zip", mime: "application/zip", size: 40 * 1024 * 1024 }])).rejects.toThrow("30MB");
    expect(lark.messages).toEqual([]);
    await stop();
  });
});

describe("飞书媒体：消息体与类型判定", () => {
  it("消息体解析：图片/文件，其余返回 null", () => {
    expect(inboundMediaOf("image", JSON.stringify({ image_key: "img_1" }))).toEqual({ kind: "image", fileKey: "img_1", name: "图片-1" });
    expect(inboundMediaOf("file", JSON.stringify({ file_key: "f_1", file_name: "a.pdf" }), 2)).toEqual({ kind: "file", fileKey: "f_1", name: "a.pdf", mime: "application/pdf" });
    // 没有 file_name 时给个可读的占位名，并保留序号避免重名。
    expect(inboundMediaOf("file", JSON.stringify({ file_key: "f_2" }), 2)).toMatchObject({ name: "文件-3" });
    expect(inboundMediaOf("image", "{不是 JSON")).toBeNull();
    expect(inboundMediaOf("image", JSON.stringify({}))).toBeNull();
    expect(inboundMediaOf("audio", JSON.stringify({ file_key: "f" }))).toBeNull();
    expect(inboundMediaOf("text", JSON.stringify({ text: "hi" }))).toBeNull();
  });

  it("图片魔数识别", () => {
    expect(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(Buffer.from("GIF89a", "latin1"))).toBe("image/gif");
    expect(sniffImageMime(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))).toBe("image/webp");
    expect(sniffImageMime(Buffer.from([0x42, 0x4d, 0x00]))).toBe("image/bmp");
    expect(sniffImageMime(Buffer.from("不是图片"))).toBeUndefined();
    expect(imageExtensionForMime("image/png")).toBe(".png");
    expect(imageExtensionForMime("image/jpeg")).toBe(".jpg");
  });

  it("出站走哪种消息：图片 ≤10MB 走图片，其余按扩展名映射 file_type", () => {
    expect(outboundPlanFor({ mime: "image/png", name: "a.png", size: 1024 })).toEqual({ msgType: "image" });
    expect(outboundPlanFor({ mime: "application/pdf", name: "a.pdf", size: 1024 })).toEqual({ msgType: "file", fileType: "pdf" });
    expect(outboundPlanFor({ mime: "", name: "a.docx", size: 1 })).toEqual({ msgType: "file", fileType: "doc" });
    expect(outboundPlanFor({ mime: "", name: "a.xlsx", size: 1 })).toEqual({ msgType: "file", fileType: "xls" });
    expect(outboundPlanFor({ mime: "", name: "a.pptx", size: 1 })).toEqual({ msgType: "file", fileType: "ppt" });
    expect(outboundPlanFor({ mime: "video/mp4", name: "a.bin", size: 1 })).toEqual({ msgType: "file", fileType: "mp4" });
    expect(outboundPlanFor({ mime: "", name: "a.weird", size: 1 })).toEqual({ msgType: "file", fileType: "stream" });
    // 图片超过 10MB 就降级当文件发（飞书图片消息发不了这么大的）。
    expect(outboundPlanFor({ mime: "image/png", name: "big.png", size: 11 * 1024 * 1024 })).toEqual({ msgType: "file", fileType: "stream" });
    expect(() => outboundPlanFor({ mime: "application/zip", name: "big.zip", size: 31 * 1024 * 1024 })).toThrow("30MB");
  });
});

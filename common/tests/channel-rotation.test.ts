import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelManager } from "../engine/channel/manager.js";
import {
  DEFAULT_ROTATION,
  handoffText,
  idleExceeded,
  intentCandidates,
  judgePrompt,
  parseJudgeAnswer,
  ruleIntent,
  sizeExceeded,
} from "../engine/channel/rotation.js";
import { FileChannelSessionStore, FileChannelStore } from "../engine/channel/store.js";
import { validateAccount } from "../engine/channel/validate.js";
import type { ChannelAccount, ChannelAdapter, ChannelAdapterHooks, ChannelConversationRecord, ChannelInbound } from "../engine/channel/types.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";
import type { Session, SessionMessage } from "../engine/session/types.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

let counter = 0;
function tmpDir(): string {
  const dir = path.join(os.tmpdir(), `channel-rotation-${process.pid}-${++counter}`);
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
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

// ─── 意图规则 ────────────────────────────────────────────────────────

describe("ruleIntent", () => {
  it("明说要换会话就换", () => {
    for (const text of ["开个新会话", "换个话题吧", "重新开始", "清空上下文", "/new"]) {
      expect(ruleIntent({ text })).toBe("rotate");
    }
  });

  it("问句不换——「为什么要开新会话？」是在问，不是在命令", () => {
    expect(ruleIntent({ text: "为什么要开新会话？" })).toBeUndefined();
    expect(ruleIntent({ text: "开新会话会丢上下文吗" })).toBeUndefined();
  });

  it("否定不换", () => {
    expect(ruleIntent({ text: "别开新会话" })).toBeUndefined();
    expect(ruleIntent({ text: "先不要换话题" })).toBeUndefined();
  });

  it("派活不换——「请你在新会话里查一下 X」要的是干活", () => {
    expect(ruleIntent({ text: "请你在新会话里查一下这个报错" })).toBeUndefined();
    expect(ruleIntent({ text: "开个新会话帮我写个脚本" })).toBeUndefined();
  });

  it("反过来说「继续上一个」是回退，不是新开", () => {
    expect(ruleIntent({ text: "继续上一个" })).toBe("resume");
    expect(ruleIntent({ text: "回到刚才那段" })).toBe("resume");
  });

  it("只是在说感受，不算指令", () => {
    expect(ruleIntent({ text: "我们聊了好久了，感觉有点乱" })).toBeUndefined();
    expect(ruleIntent({ text: "从头讲一遍这个方案" })).toBeUndefined();
  });
});

describe("intentCandidates / judgePrompt / parseJudgeAnswer", () => {
  it("只有「短句 + 提到对话本身」才值得再问模型", () => {
    expect(intentCandidates({ text: "你帮我换个会话吧，之前那些不用管了" })).toBe(true);
    expect(intentCandidates({ text: "把发布目录改到 /srv/app 吧" })).toBe(false);
    expect(intentCandidates({ text: "会话".repeat(60) })).toBe(false);
  });

  it("判定指令把三个语义条件写死，并要求一行 JSON", () => {
    const prompt = judgePrompt({ text: "换个会话", previousText: "刚才那个报错" });
    expect(prompt).toContain("指令性");
    expect(prompt).toContain("指向对话本身");
    expect(prompt).toContain("断开延续");
    expect(prompt).toContain("{\"rotate\":true|false");
    expect(prompt).toContain("刚才那个报错");
  });

  it("解析只认明确的 true；含糊/报错内容一律当没判定出来", () => {
    expect(parseJudgeAnswer('{"rotate":true,"why":"换会话"}')).toBe("rotate");
    expect(parseJudgeAnswer('{"rotate":false,"resume":false}')).toBeUndefined();
    expect(parseJudgeAnswer('{"rotate":false,"resume":true}')).toBe("resume");
    expect(parseJudgeAnswer("我觉得用户想换个话题")).toBeUndefined();
    expect(parseJudgeAnswer("")).toBeUndefined();
  });
});

describe("idleExceeded / sizeExceeded", () => {
  const policy = DEFAULT_ROTATION;
  const now = new Date("2026-03-02T12:00:00.000Z");

  it("超过 idleHours 才算闲置；0 表示关掉这条", () => {
    // 默认 48h：36 小时前聊过还不算闲置，2.5 天前才算。
    const facts = { lastMessageAt: "2026-02-28T00:00:00.000Z", messageCount: 2, estimatedTokens: 100 };
    expect(idleExceeded(facts, policy, now)).toBe(true);
    expect(idleExceeded(facts, { ...policy, idleHours: 0 }, now)).toBe(false);
    expect(idleExceeded({ ...facts, lastMessageAt: "2026-03-01T06:00:00.000Z" }, policy, now)).toBe(false);
    expect(idleExceeded({ messageCount: 2, estimatedTokens: 1 }, policy, now)).toBe(false);
  });

  it("条数与 token 任一到限就算超", () => {
    expect(sizeExceeded({ messageCount: 81, estimatedTokens: 1 }, policy)).toBe(true);
    expect(sizeExceeded({ messageCount: 1, estimatedTokens: 60_001 }, policy)).toBe(true);
    expect(sizeExceeded({ messageCount: 80, estimatedTokens: 60_000 }, policy)).toBe(false);
    expect(sizeExceeded({ messageCount: 81, estimatedTokens: 1 }, { ...policy, enabled: false })).toBe(false);
  });
});

describe("handoffText", () => {
  it("带主题、只留最后若干条，并明确说这不是用户新说的话", () => {
    const lines = Array.from({ length: 30 }, (_value, index) => `用户：第 ${index} 条`);
    const text = handoffText({ theme: "发布目录", lines, limit: 5 });
    expect(text).toContain("不是用户新说的话");
    expect(text).toContain("主题：发布目录");
    expect(text).toContain("第 29 条");
    expect(text).not.toContain("第 10 条");
  });

  it("没有可用内容时如实说没有，不编造", () => {
    expect(handoffText({ lines: [] })).toContain("没有留下可用的对话内容");
  });
});

// ─── 校验与存储 ──────────────────────────────────────────────────────

describe("validateAccount · rotation", () => {
  it("不传就补默认值（开启、48h、80 条、60k、规则+AI）", () => {
    const result = validateAccount(makeAccount());
    expect(result.ok && result.account.rotation).toEqual(DEFAULT_ROTATION);
  });

  it("传了就逐字段保留，不被静默丢掉", () => {
    const result = validateAccount(makeAccount({ rotation: { enabled: false, idleHours: 0, maxMessages: 120, maxTokens: 90_000, intentJudge: "rule", archivePrevious: false } }));
    expect(result.ok && result.account.rotation).toEqual({ enabled: false, idleHours: 0, maxMessages: 120, maxTokens: 90_000, intentJudge: "rule", archivePrevious: false });
  });

  it("坏值给可读原因", () => {
    expect(validateAccount(makeAccount({ rotation: { enabled: true, idleHours: -1, maxMessages: 80, maxTokens: 1, intentJudge: "rule", archivePrevious: true } })).ok).toBe(false);
    const badJudge = validateAccount(makeAccount({ rotation: { enabled: true, idleHours: 24, maxMessages: 80, maxTokens: 1, intentJudge: "magic" as never, archivePrevious: true } }));
    expect(badJudge.ok).toBe(false);
  });
});

describe("FileChannelSessionStore · 记录", () => {
  it("旧格式（裸字符串）照样读得出来：回滚旧版本不能把映射读丢", async () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "channel-sessions.json"), JSON.stringify({ conversations: { "bot-1": { "c2c:u1": "s-old" } } }));
    const store = new FileChannelSessionStore(dir);

    expect(await store.get("bot-1", "c2c:u1")).toBe("s-old");
    expect(await store.entries("bot-1")).toEqual({ "c2c:u1": "s-old" });
    const record = await store.getRecord("bot-1", "c2c:u1");
    expect(record).toMatchObject({ sessionId: "s-old", generation: 1, previous: [] });
  });

  it("写回记录后仍是对象格式，且 entries 保持旧形状", async () => {
    const dir = tmpDir();
    const store = new FileChannelSessionStore(dir);
    const record: ChannelConversationRecord = { sessionId: "s2", generation: 2, previous: ["s1"], createdAt: "2026-03-01T00:00:00.000Z", rotatedAt: "2026-03-02T00:00:00.000Z", rotationReason: "idle", handoff: "done" };
    await store.setRecord("bot-1", "c2c:u1", record);

    expect(await store.getRecord("bot-1", "c2c:u1")).toEqual(record);
    expect(await store.entries("bot-1")).toEqual({ "c2c:u1": "s2" });
    const raw = JSON.parse(readFileSync(path.join(dir, "channel-sessions.json"), "utf8")) as { conversations: Record<string, Record<string, unknown>> };
    expect(typeof raw.conversations["bot-1"]!["c2c:u1"]).toBe("object");
  });

  it("两个会话同时写不会互相覆盖（整文件读改写必须串行）", async () => {
    const dir = tmpDir();
    const store = new FileChannelSessionStore(dir);
    await Promise.all([
      store.setRecord("bot-1", "c2c:u1", { sessionId: "a", generation: 2, previous: [], createdAt: "x" }),
      store.setRecord("bot-1", "c2c:u2", { sessionId: "b", generation: 3, previous: [], createdAt: "x" }),
      store.setRecord("bot-2", "c2c:u1", { sessionId: "c", generation: 1, previous: [], createdAt: "x" }),
    ]);

    expect(await store.entries("bot-1")).toEqual({ "c2c:u1": "a", "c2c:u2": "b" });
    expect(await store.entries("bot-2")).toEqual({ "c2c:u1": "c" });
  });
});

// ─── 管理器行为 ──────────────────────────────────────────────────────

class FakeSessions {
  readonly sessions = new Map<string, Session>();
  readonly archived: string[] = [];
  readonly notices: { id: string; text: string }[] = [];
  readonly runtimeChanges: { id: string; runtime: string; model?: string }[] = [];
  readonly sent: { id: string; text: string }[] = [];
  answer = "回答";
  private seq = 0;

  private make(options: { agent: string; agentRoot: string; runtime: string; model?: string; title?: string }): Session {
    const now = new Date().toISOString();
    return { id: `s${++this.seq}`, agent: options.agent, agentRoot: options.agentRoot, agentRevision: "rev-1", runtime: options.runtime, ...(options.model ? { model: options.model } : {}), ...(options.title ? { title: options.title } : {}), permissions: { preset: "workspace-write", approval: "never" }, thinkingEffort: "medium", status: "active", executionStatus: "idle", messages: [], createdAt: now, updatedAt: now } as Session;
  }

  create = vi.fn(async (options: Parameters<SessionService["create"]>[0]) => {
    const session = this.make(options);
    this.sessions.set(session.id, session);
    return session;
  });

  get = vi.fn(async (id: string) => {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    return session;
  });

  postNotice = vi.fn(async (id: string, text: string) => {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    this.notices.push({ id, text });
    session.messages.push({ id: `m${++this.seq}`, role: "user", text, createdAt: new Date().toISOString() } as SessionMessage);
    return session;
  });

  setArchived = vi.fn(async (id: string, archived: boolean) => {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    this.archived.push(`${id}:${archived}`);
    session.archived = archived;
    return session;
  });

  setRuntime = vi.fn(async (id: string, runtime: string, model?: string) => {
    this.runtimeChanges.push({ id, runtime, model });
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    session.runtime = runtime;
    if (model !== undefined) session.model = model;
    return session;
  });

  startSendAndWait = vi.fn(async (id: string, text: string) => {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    this.sent.push({ id, text });
    const now = new Date().toISOString();
    session.messages.push({ id: `m${++this.seq}`, role: "user", text, createdAt: now } as SessionMessage);
    session.messages.push({ id: `m${++this.seq}`, role: "assistant", text: this.answer, createdAt: now } as SessionMessage);
    return { kind: "completed", content: this.answer };
  });

  /** 直接造一段旧会话（带若干条消息），给"已经聊了一段"的用例用。 */
  seed(id: string, options: { runtime?: string; model?: string; messages?: number; lastMessageAt?: string } = {}): Session {
    const session = this.make({ agent: "demo", agentRoot: "/agents/demo", runtime: options.runtime ?? "pi", model: options.model ?? "test-model", title: "QQ · 旧会话" });
    const fixed = this.make({ agent: "demo", agentRoot: "/agents/demo", runtime: options.runtime ?? "pi", model: options.model ?? "test-model" });
    session.id = id;
    session.createdAt = fixed.createdAt;
    for (let index = 0; index < (options.messages ?? 0); index += 1) {
      session.messages.push({ id: `seed-${id}-${index}`, role: index % 2 === 0 ? "user" : "assistant", text: `旧消息 ${index}`, createdAt: options.lastMessageAt ?? new Date().toISOString() } as SessionMessage);
    }
    this.sessions.set(id, session);
    return session;
  }
}

interface Recorder { hooks?: ChannelAdapterHooks }

function setup(dir: string, overrides: { sessions?: FakeSessions; decideGate?: (sessionId: string, text: string) => Promise<boolean>; busy?: (sessionId: string) => Promise<string | undefined>; judge?: (input: { sessionId: string; text: string; previousText?: string }) => Promise<"rotate" | "resume" | undefined> } = {}) {
  const store = new FileChannelStore(dir);
  const sessionStore = new FileChannelSessionStore(dir);
  const sessions = overrides.sessions ?? new FakeSessions();
  const recorder: Recorder = {};
  const adapter = async (_account: ChannelAccount, hooks: ChannelAdapterHooks): Promise<ChannelAdapter> => {
    recorder.hooks = hooks;
    return { stop: async () => undefined };
  };
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "test-model", capabilities: { shell: true }, timeout_seconds: 3600 };
  const manager = new ChannelManager({
    store,
    sessionStore,
    sessions: sessions as unknown as SessionService,
    agents: { load: vi.fn().mockResolvedValue({ name: "demo", root: "/agents/demo", revision: "rev-1" }) } as unknown as AgentRepository,
    runtimes: { has: vi.fn().mockReturnValue(true), names: vi.fn().mockReturnValue(["pi"]) } as unknown as RuntimeRegistry,
    runtimeProfile,
    createAdapter: adapter,
    ...(overrides.decideGate ? { decideGate: overrides.decideGate } : {}),
  });
  if (overrides.busy) manager.setBusyProbe(overrides.busy);
  if (overrides.judge) manager.setIntentJudge(overrides.judge);
  return { manager, store, sessionStore, sessions, recorder };
}

function inbound(text: string): { message: ChannelInbound; replies: string[] } {
  const replies: string[] = [];
  return { replies, message: { conversationKey: "c2c:openid-1", senderId: "openid-1", text, sceneLabel: "私聊", reply: async (value: string) => { replies.push(value); } } };
}

async function boot(dir: string, options: Parameters<typeof setup>[1] = {}, account: Partial<ChannelAccount> = {}) {
  const env = setup(dir, options);
  await env.store.create(makeAccount(account));
  await env.manager.start();
  return env;
}

describe("ChannelManager · 换会话", () => {
  it("说「开个新会话」就换：不送 runtime、回一句新会话号、旧会话归档、交班写进新会话", async () => {
    const env = await boot(tmpDir());
    env.sessions.seed("s-old", { messages: 4 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("开个新会话");
    await env.recorder.hooks!.onMessage(message);

    expect(env.sessions.startSendAndWait).not.toHaveBeenCalled();
    expect(replies.join("")).toContain("已开启新会话 #2");
    expect(env.sessions.archived).toContain("s-old:true");
    const record = await env.sessionStore.getRecord("bot-1", "c2c:openid-1");
    expect(record).toMatchObject({ generation: 2, previous: ["s-old"], rotationReason: "explicit", handoff: "done" });
    expect(env.sessions.notices[0]?.id).toBe(record!.sessionId);
    expect(env.sessions.notices[0]?.text).toContain("主题：");
  });

  it("问「为什么要开新会话？」不换，照常回答", async () => {
    const env = await boot(tmpDir());
    env.sessions.seed("s-old", { messages: 2 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("为什么要开新会话？");
    await env.recorder.hooks!.onMessage(message);

    expect(env.sessions.sent).toEqual([{ id: "s-old", text: "为什么要开新会话？" }]);
    expect(replies).toEqual(["回答"]);
    expect(await env.sessionStore.getRecord("bot-1", "c2c:openid-1")).toMatchObject({ sessionId: "s-old", generation: 1 });
  });

  it("有 blocked 工作流时「批准」先被 Gate 吃掉，绝不先轮换——否则审批永久失联", async () => {
    const dir = tmpDir();
    const gate = vi.fn().mockResolvedValue(true);
    const env = await boot(dir, { decideGate: gate });
    env.sessions.seed("s-old", { messages: 2, lastMessageAt: "2020-01-01T00:00:00.000Z" });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("批准");
    await env.recorder.hooks!.onMessage(message);

    expect(gate).toHaveBeenCalledWith("s-old", "批准");
    expect(env.sessions.create).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it("有活没干完的会话：说换会话也不会换，而是说明原因", async () => {
    const env = await boot(tmpDir(), { busy: async () => "工作流「平台发布」在等你批准" });
    env.sessions.seed("s-old", { messages: 2 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("开个新会话");
    await env.recorder.hooks!.onMessage(message);

    expect(env.sessions.create).not.toHaveBeenCalled();
    expect(replies.join("")).toContain("先不换会话");
    expect(replies.join("")).toContain("在等你批准");
  });

  it("闲置过久自动换一段：这条消息进新会话，告知语和回答合成一条", async () => {
    const env = await boot(tmpDir());
    env.sessions.seed("s-old", { messages: 2, lastMessageAt: "2020-01-01T00:00:00.000Z" });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("继续上次那个问题");
    await env.recorder.hooks!.onMessage(message);

    const record = await env.sessionStore.getRecord("bot-1", "c2c:openid-1");
    expect(record).toMatchObject({ generation: 2, rotationReason: "idle" });
    expect(env.sessions.sent).toEqual([{ id: record!.sessionId, text: "继续上次那个问题" }]);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("已开启新会话 #2");
    expect(replies[0]).toContain("回答");
  });

  it("体积超限：这一轮答完才换，下一条才进新会话", async () => {
    const env = await boot(tmpDir(), {}, { rotation: { ...DEFAULT_ROTATION, maxMessages: 2 } });
    env.sessions.seed("s-old", { messages: 1 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("再记一条");
    await env.recorder.hooks!.onMessage(message);

    expect(env.sessions.sent).toEqual([{ id: "s-old", text: "再记一条" }]);
    const record = await env.sessionStore.getRecord("bot-1", "c2c:openid-1");
    expect(record).toMatchObject({ generation: 2, rotationReason: "size" });
    expect(replies[0]).toContain("下一条开始进新会话");
  });

  it("改了 Agent 的 runtime/model 时原地换，不换会话", async () => {
    const env = await boot(tmpDir());
    env.sessions.seed("s-old", { runtime: "claude", model: "old-model", messages: 2 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    await env.recorder.hooks!.onMessage(inbound("你好").message);

    expect(env.sessions.create).not.toHaveBeenCalled();
    expect(env.sessions.runtimeChanges).toEqual([{ id: "s-old", runtime: "pi", model: "test-model" }]);
    expect(env.sessions.sent).toEqual([{ id: "s-old", text: "你好" }]);
  });

  it("rotation.enabled=false 时完全退回旧行为：闲置再久也不换", async () => {
    const env = await boot(tmpDir(), {}, { rotation: { ...DEFAULT_ROTATION, enabled: false } });
    env.sessions.seed("s-old", { messages: 120, lastMessageAt: "2020-01-01T00:00:00.000Z" });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    await env.recorder.hooks!.onMessage(inbound("还是接着聊").message);

    expect(env.sessions.create).not.toHaveBeenCalled();
    expect(env.sessions.sent).toEqual([{ id: "s-old", text: "还是接着聊" }]);
  });

  it("规则弃权的边界句子交给模型兜底；模型判为换就换", async () => {
    const judge = vi.fn().mockResolvedValue("rotate");
    const env = await boot(tmpDir(), { judge });
    env.sessions.seed("s-old", { messages: 2 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("你帮我换个会话吧，之前那些不用管了");
    await env.recorder.hooks!.onMessage(message);

    expect(judge).toHaveBeenCalledTimes(1);
    expect(env.sessions.startSendAndWait).not.toHaveBeenCalled();
    expect(replies.join("")).toContain("已开启新会话 #2");
  });

  it("模型判定超时/失败按不换处理，消息照常回答", async () => {
    const judge = vi.fn().mockRejectedValue(new Error("judge 挂了"));
    const env = await boot(tmpDir(), { judge });
    env.sessions.seed("s-old", { messages: 2 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");

    const { message, replies } = inbound("你帮我换个会话吧，之前那些不用管了");
    await env.recorder.hooks!.onMessage(message);

    expect(env.sessions.sent).toEqual([{ id: "s-old", text: "你帮我换个会话吧，之前那些不用管了" }]);
    expect(replies).toEqual(["回答"]);
  });

  it("映射写失败就不切换：新会话归档，这一条照常回答，映射仍是旧会话", async () => {
    const dir = tmpDir();
    const env = setup(dir);
    await env.store.create(makeAccount());
    await env.manager.start();
    env.sessions.seed("s-old", { messages: 2 });
    await env.sessionStore.set("bot-1", "c2c:openid-1", "s-old");
    const spy = vi.spyOn(env.sessionStore, "setRecord").mockRejectedValue(new Error("disk full"));

    const { message, replies } = inbound("开个新会话");
    await env.recorder.hooks!.onMessage(message);
    spy.mockRestore();

    expect(await env.sessionStore.get("bot-1", "c2c:openid-1")).toBe("s-old");
    expect(env.sessions.archived).toHaveLength(1);
    expect(env.sessions.archived[0]).not.toBe("s-old:true");
    expect(env.sessions.startSendAndWait).not.toHaveBeenCalled();
    expect(replies.join("")).toContain("处理失败");
  });
});

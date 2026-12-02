import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSessionStore, SessionService, type SessionAgent } from "../engine/session/index.js";
import { consumeInbox, readInbox, readSaidKeys } from "../engine/session/inbox.js";
import { RuntimeRegistry } from "../engine/runtime/index.js";
import type { AgentEvent, AgentInput, RuntimeAdapter, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })));
});

/** 只会记录「有没有人让我开口」的运行时：`queueNotice` 的正确表现就是一次都不碰它。 */
function recordingRuntime() {
  const sends: string[] = [];
  const records = new Set<string>();
  const runtime: RuntimeAdapter = {
    name: "fake",
    capabilities: () => ({ sessionResume: false, cancel: true }),
    async createSession(context: RuntimeContext): Promise<RuntimeSession> {
      const id = "runtime-1";
      records.add(id);
      return { id, runtime: "fake", agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString() };
    },
    async resumeSession(id: string): Promise<RuntimeSession> {
      return { id, runtime: "fake", agentPath: "", agentRevision: "", createdAt: new Date().toISOString() };
    },
    async send(_session: RuntimeSession, input: AgentInput): Promise<void> {
      sends.push(input.text);
    },
    subscribe(_session: RuntimeSession, _listener: (event: AgentEvent) => void): () => void {
      return () => undefined;
    },
    async abort(): Promise<void> {
      /* 这里不该被调用 */
    },
  };
  return { runtime, sends };
}

function storeFor(root: string, agents: string[]): FileSessionStore {
  return new FileSessionStore({
    list: async () => {
      const list: SessionAgent[] = [];
      for (const name of agents) {
        await mkdir(path.join(root, name), { recursive: true });
        list.push({ name, root: path.join(root, name) });
      }
      return list;
    },
  });
}

/** 补发延迟拉到一分钟：这一组用例断言的是「盘上有什么」，不该让后台计时器把回合开起来。 */
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "notice-test-"));
  roots.push(root);
  const { runtime, sends } = recordingRuntime();
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const service = new SessionService({
    store: storeFor(root, ["demo"]),
    runtimes: registry,
    modelConnections: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn(), listForRuntime: vi.fn().mockResolvedValue([]) } as never,
    inboxDrainDelayMs: 60_000,
  });
  const session = await service.create({ agent: "demo", agentRoot: path.join(root, "demo"), agentRevision: "r1", runtime: "fake" });
  const inbox = () => readInbox(session.agentRoot, session.id);
  return { service, session, sends, inbox };
}

describe("queueNotice（不唤醒的事实）", () => {
  it("只落盘，不开回合、不排补发", async () => {
    const { service, session, sends, inbox } = await setup();
    await service.queueNotice(session.id, "这台 Agent 的模型连接换成了 deepseek");
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]!.quiet).toBe(true);
    expect(items[0]!.instruction).toContain("deepseek");
    // 关键判据：没有一轮在跑，也没有任何东西被送进运行时。
    expect((await service.get(session.id)).executionStatus).not.toBe("running");
    expect(sends).toEqual([]);
    // 空事实不是错误，也不该在盘上占一条。
    expect(await service.queueNotice(session.id, "   ")).toBeNull();
    expect(await inbox()).toHaveLength(1);
  });

  it("同一个快照键在说出口之前被新值覆盖", async () => {
    const { service, session, inbox } = await setup();
    const first = await service.queueNotice(session.id, "当前模型连接：A", { key: "model-connection" });
    const second = await service.queueNotice(session.id, "当前模型连接：B", { key: "model-connection" });
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]!.instruction).toBe("当前模型连接：B");
    // 就地替换而不是换一条：拿着 id 的地方（本轮交付记录）不会指向一条已经消失的项。
    expect(items[0]!.id).toBe(first!.id);
    expect(second!.id).toBe(first!.id);
  });

  it("说出口之后再变，就是新的一条（变了必须再说一遍）", async () => {
    const { service, session, inbox } = await setup();
    const first = await service.queueNotice(session.id, "当前模型连接：A", { key: "model-connection" });
    // 模拟「这一轮把它读到了」：收件箱结清 + 幂等键进已说账本。
    await consumeInbox(session.agentRoot, session.id, [first!.id]);
    expect(await readSaidKeys(session.agentRoot, session.id)).toContain("model-connection");
    const second = await service.queueNotice(session.id, "当前模型连接：B", { key: "model-connection" });
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe(second!.id);
    expect(items[0]!.instruction).toBe("当前模型连接：B");
    expect(items[0]!.id).not.toBe(first!.id);
  });

  it("同一句话不重复记两份", async () => {
    const { service, session, inbox } = await setup();
    await service.queueNotice(session.id, "知识库已更新");
    await service.queueNotice(session.id, "知识库已更新");
    expect(await inbox()).toHaveLength(1);
  });

  it("已说账本挡住重复的汇报键（job 回调重试那条路）", async () => {
    const { service, session, sends, inbox } = await setup();
    // 等待器重试与重启后的第二次叫醒都会带着同一个键走到这里。
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "任务已结束", deferIdle: true, deliveryKey: "job:job-1:exit" });
    await service.startSystemTurn(session.id, "汇报后台任务结果", { notice: "任务已结束", deferIdle: true, deliveryKey: "job:job-1:exit" });
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]!.key).toBe("job:job-1:exit");
    expect(sends).toEqual([]);
  });
});

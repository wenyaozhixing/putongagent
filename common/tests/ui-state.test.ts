import { describe, expect, it } from "vitest";
import { markRunning, readWorkspace, writeWorkspace, type MemoryStore } from "../ui/src/ui-state.js";

function store(initial?: string, options: { failWrite?: boolean } = {}): MemoryStore & { value: string | null } {
  const box = {
    value: initial ?? null,
    getItem(): string | null { return box.value; },
    setItem(_key: string, value: string): void {
      if (options.failWrite) throw new Error("QuotaExceededError");
      box.value = value;
    },
  };
  return box;
}

/**
 * 工作区记忆是"发布/刷新后回到原处"的补丁：它**只**负责"还开着哪些 tab"。
 * 因为是个补丁，坏数据必须被安静丢弃 —— 否则一个可用性优化会变成新的崩溃点。
 */
describe("workspace memory", () => {
  it("往返：写入什么读回什么", () => {
    const box = store();
    writeWorkspace(box, [{ name: "demo", view: "chat", sessionId: "s-1" }, { name: "other", view: "overview", sessionId: null }]);
    expect(readWorkspace(box)).toEqual([{ name: "demo", view: "chat", sessionId: "s-1" }, { name: "other", view: "overview", sessionId: null }]);
  });

  it("没有存储 / 没有内容 → 空数组", () => {
    expect(readWorkspace(undefined)).toEqual([]);
    expect(readWorkspace(store())).toEqual([]);
  });

  it("坏 JSON / 非数组 / 结构不对的条目一律丢弃，不抛", () => {
    expect(readWorkspace(store("{not json"))).toEqual([]);
    expect(readWorkspace(store('{"name":"demo"}'))).toEqual([]);
    expect(readWorkspace(store('[{"name":"demo","view":"chat","sessionId":"s"},{"name":42},{"name":"x","view":"bogus","sessionId":null},{"view":"chat","sessionId":null}]')))
      .toEqual([{ name: "demo", view: "chat", sessionId: "s" }]);
  });

  it("写失败（隐私模式 / 配额）不上抛", () => {
    expect(() => writeWorkspace(store(undefined, { failWrite: true }), [{ name: "demo", view: "chat", sessionId: null }])).not.toThrow();
  });
});

/**
 * 平台自重启后会自动续跑一个「复检部署」的回合，其 running 迁移发生在客户端断连期间：SSE 只在
 * 连上那一刻发一次 snapshot（在跑的会话清单），而 status 事件只覆盖连接之后的迁移。若客户端不把
 * snapshot 落到会话状态上，被续跑的会话看起来就是空闲的——用户一发消息就被服务端以
 * `Session is busy: <id>` 拒绝，而且客户端自认空闲、不会轮询，错误状态永不消失。
 */
describe("markRunning", () => {
  it("把 snapshot 里在跑的会话标成运行中", () => {
    expect(markRunning({ id: "s1", executionStatus: "succeeded" }, new Set(["s1"]))).toEqual({ id: "s1", executionStatus: "running" });
  });

  it("不在快照里的会话原样返回（同一个对象引用）", () => {
    const idle = { id: "s2", executionStatus: "succeeded" };
    expect(markRunning(idle, new Set(["s1"]))).toBe(idle);
  });

  it("本来就在跑的会话不重复造对象（同一个引用），避免无谓重渲染", () => {
    const already = { id: "s1", executionStatus: "running" };
    expect(markRunning(already, new Set(["s1"]))).toBe(already);
  });

  it("不改动其他字段", () => {
    const session = { id: "s1", executionStatus: "idle", title: "t", updatedAt: "2026-01-01T00:00:00.000Z" };
    expect(markRunning(session, new Set(["s1"]))).toEqual({ ...session, executionStatus: "running" });
  });
});

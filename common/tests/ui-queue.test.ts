import { describe, expect, it } from "vitest";
import { canFlushQueue } from "../ui/src/queue.js";
import { loadStoredQueues, parseQueue, queueStorageKey, storeQueue } from "../ui/src/sendQueue.js";

/**
 * 排队消息的发送门。这层判断是事故换来的：用户在会话 A 排了一句话，切到会话 B 的那一帧
 * 「队列还是 A 的、会话已是 B」，于是 A 的话当场发给了 B。
 */
describe("canFlushQueue", () => {
  const ready = { owner: "a", sessionId: "a", running: false, length: 1, flushing: false };

  it("sends the queue of the session that is on screen", () => {
    expect(canFlushQueue(ready)).toBe(true);
  });

  it("never sends another session's queue after switching away", () => {
    // 刚切到 b：队列内容仍是 a 的（读回来之前的同一帧）
    expect(canFlushQueue({ ...ready, owner: "a", sessionId: "b" })).toBe(false);
  });

  it("waits while the queue owner is still unknown", () => {
    expect(canFlushQueue({ ...ready, owner: null })).toBe(false);
  });

  it("waits for the running turn, and does not double-send", () => {
    expect(canFlushQueue({ ...ready, running: true })).toBe(false);
    expect(canFlushQueue({ ...ready, flushing: true })).toBe(false);
  });

  it("sends right away while the platform is speaking for a background job", () => {
    // 平台自己起的那一轮会给用户让位（后台结果跟着他这句话一起说），所以不必等它说完——
    // 输入框上写的是「回车立即发送」，这里就必须真的立即发。
    expect(canFlushQueue({ ...ready, running: true, systemTurn: true })).toBe(true);
  });

  it("does nothing without a session or without anything queued", () => {
    expect(canFlushQueue({ ...ready, sessionId: null })).toBe(false);
    expect(canFlushQueue({ ...ready, length: 0 })).toBe(false);
  });
});

function fakeStorage(entries: Record<string, string>) {
  return {
    get length() { return Object.keys(entries).length; },
    key: (index: number) => Object.keys(entries)[index] ?? null,
    getItem: (key: string) => entries[key] ?? null,
    setItem: (key: string, value: string) => { entries[key] = value; },
    removeItem: (key: string) => { delete entries[key]; },
  };
}

describe("sendQueue persistence", () => {
  it("parses a valid queue and drops malformed entries instead of throwing", () => {
    expect(parseQueue(JSON.stringify([{ id: "q1", text: "hello", attachments: [] }]))).toEqual([{ id: "q1", text: "hello", attachments: [] }]);
    expect(parseQueue("not json")).toEqual([]);
    expect(parseQueue(JSON.stringify({ id: "q1" }))).toEqual([]);
    expect(parseQueue(JSON.stringify([{ id: "q1", text: "x", attachments: [{ id: "a" }] }]))).toEqual([]);
    expect(parseQueue(null)).toEqual([]);
  });

  it("loads only queue keys, keyed by session id", () => {
    const storage = fakeStorage({
      [queueStorageKey("s1")]: JSON.stringify([{ id: "q1", text: "one", attachments: [] }]),
      "proto-agent:draft:s1": "draft",
      [queueStorageKey("s2")]: "broken",
    });
    expect(loadStoredQueues(storage)).toEqual({ s1: [{ id: "q1", text: "one", attachments: [] }] });
  });

  it("writes and removes a session's queue", () => {
    const entries: Record<string, string> = {};
    const storage = fakeStorage(entries);
    storeQueue(storage, "s1", [{ id: "q1", text: "one", attachments: [] }]);
    expect(entries[queueStorageKey("s1")]).toContain("one");
    storeQueue(storage, "s1", []);
    expect(entries[queueStorageKey("s1")]).toBeUndefined();
  });
});

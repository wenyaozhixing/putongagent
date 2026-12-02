import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileJobStateStore, FileJobStore } from "../engine/job/index.js";
import type { JobDefinition } from "../engine/job/index.js";

/**
 * 并发写不丢：`jobs.json` / `job-state.json` 都是「读全量 → 改一条 → 整体写」，
 * 没有串行化时两个并发写会互相覆盖（评审 agent2 实测：3 个并发 `create` 10/10 轮丢 2 条定义，
 * 2 个并发 `set` 每轮丢 1 条状态）。
 *
 * 丢的后果不是「少一条记录」那么简单：丢定义的那条命令跑完后 `signaled` 会被对账当孤儿抹掉，
 * **永远不叫醒**——功能的核心承诺就是它。
 */

async function root(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "job-store-lock-"));
}

function definition(id: string, createdAt: string): JobDefinition {
  return {
    id,
    agent: "a1",
    sessionId: "s1",
    title: `job ${id}`,
    wait: { hook: true },
    expiresAt: new Date(Date.parse(createdAt) + 30 * 60 * 1000).toISOString(),
    enabled: true,
    origin: "agent",
    createdAt,
  };
}

describe("FileJobStore · 并发 create", () => {
  it("同一时刻登记的 3 条任务全部留下（不互相覆盖）", async () => {
    const dir = await root();
    for (let round = 0; round < 5; round += 1) {
      const store = new FileJobStore(dir);
      const now = new Date(2026, 10, 6, 10, round).toISOString();
      await Promise.all([0, 1, 2].map((index) => store.create(definition(`r${round}-${index}`, now))));
      const saved = await store.list();
      const ids = saved.map((job) => job.id);
      expect(ids).toEqual(expect.arrayContaining([`r${round}-0`, `r${round}-1`, `r${round}-2`]));
    }
  });

  it("并发 remove/update 也不会把别的任务写丢", async () => {
    const dir = await root();
    const store = new FileJobStore(dir);
    const now = new Date(2026, 10, 6, 11).toISOString();
    await Promise.all([0, 1, 2].map((index) => store.create(definition(`k${index}`, now))));
    const first = await store.get("k0");
    await Promise.all([store.remove("k1"), store.update({ ...(first ?? definition("k0", now)), title: "renamed" }), store.create(definition("k3", now))]);
    const ids = (await store.list()).map((job) => job.id).sort();
    expect(ids).toEqual(["k0", "k2", "k3"]);
    expect((await store.get("k0"))?.title).toBe("renamed");
  });
});

describe("FileJobStateStore · 并发 ensure", () => {
  it("两条任务同时登记，两条都留得住（丢 signaled 就等于不叫醒）", async () => {
    const dir = await root();
    for (let round = 0; round < 5; round += 1) {
      const store = new FileJobStateStore(dir);
      await Promise.all([
        store.ensure(`a${round}`, { phase: "pending", signaled: true, detail: "命令已结束" }),
        store.ensure(`b${round}`, { phase: "pending", signaled: true, detail: "命令已结束" }),
      ]);
      const state = await store.all();
      expect(state[`a${round}`]?.signaled).toBe(true);
      expect(state[`b${round}`]?.signaled).toBe(true);
    }
  });
});

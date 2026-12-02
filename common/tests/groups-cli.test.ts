import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AgentUiStore } from "../engine/agent/ui-store.js";
import { runGroupsCli } from "../server/cli/groups.js";

/**
 * 分组是平台 UI 的元数据，Agent 自己翻工作区永远查不到——这个 CLI 就是它唯一的自查入口。
 * 这里锁两件事：**能读回自己在哪些组、组里有谁**，以及**读错东西时必须报错而不是假装成功**。
 */
const tempRoots: string[] = [];
afterAll(async () => { await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function storeWithFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "groups-cli-"));
  tempRoots.push(root);
  const store = new AgentUiStore(root);
  const dev = await store.createGroup("研发");
  const camp = await store.createGroup("训练营");
  await store.addMembership("自开发agent", dev.id);
  await store.addMembership("元智能体", dev.id);
  await store.addMembership("自开发agent", camp.id);
  await store.addMembership("Agent学院", camp.id);
  return { store, dev, camp };
}

describe("groups CLI", () => {
  it("默认读自己：列出所属的每个组和组内成员", async () => {
    const { store } = await storeWithFixture();
    const text = await runGroupsCli([], { ui: store }, "自开发agent");
    expect(text).toContain("自开发agent 在 2 个组：研发、训练营");
    expect(text).toContain("- 研发（g_");
    // 成员顺序按 locale 排，不假设谁在前；只要求「该出现的都出现了」。
    for (const member of ["自开发agent", "元智能体", "Agent学院"]) expect(text).toContain(member);
  });

  it("--agent 指定别的 Agent；未分组时说清是未分组", async () => {
    const { store } = await storeWithFixture();
    expect(await runGroupsCli(["--agent", "元智能体"], { ui: store }, "x")).toContain("元智能体 在 1 个组：研发");
    expect(await runGroupsCli(["--agent", "路人甲"], { ui: store }, "x")).toContain("路人甲 未分组");
  });

  it("--group 按组名或 id 查成员；不存在的组报 error 而不是空列表", async () => {
    const { store, dev } = await storeWithFixture();
    expect(await runGroupsCli(["--group", "训练营"], { ui: store }, "x")).toContain("训练营（g_");
    const byId = await runGroupsCli(["--group", dev.id], { ui: store }, "x");
    expect(byId).toContain("有 2 个成员");
    for (const member of ["自开发agent", "元智能体"]) expect(byId).toContain(member);
    expect(await runGroupsCli(["--group", "不存在的组"], { ui: store }, "x")).toMatch(/^error: no such group/);
    // 笔误的旗标不能静默忽略（否则照样打印成功的样子）。
    expect(await runGroupsCli(["--grup", "研发"], { ui: store }, "x")).toMatch(/^error: unknown flag/);
  });

  it("--json 给机器读", async () => {
    const { store } = await storeWithFixture();
    const parsed = JSON.parse(await runGroupsCli(["--agent", "自开发agent", "--json"], { ui: store }, "x")) as { agent: string; groups: { name: string; members: string[] }[] };
    expect(parsed.agent).toBe("自开发agent");
    expect(parsed.groups.map((group) => group.name)).toEqual(["研发", "训练营"]);
    expect([...(parsed.groups[1]?.members ?? [])].sort()).toEqual(["Agent学院", "自开发agent"].sort());
  });

  it("隐藏的组仍读得出来，并标成已隐藏（否则「明明存在却看不见」会被当成没生效）", async () => {
    const { store, camp } = await storeWithFixture();
    await store.setGroupHidden(camp.id, true);
    const text = await runGroupsCli([], { ui: store }, "自开发agent");
    expect(text).toContain("训练营");
    expect(text).toContain("已隐藏 ·");
    const byGroup = await runGroupsCli(["--group", "训练营"], { ui: store }, "x");
    expect(byGroup).toContain("已隐藏，有 2 个成员");
    const parsed = JSON.parse(await runGroupsCli(["--group", "训练营", "--json"], { ui: store }, "x")) as { group: { hidden?: boolean; members: string[] } };
    expect(parsed.group.hidden).toBe(true);
    expect(parsed.group.members.length).toBe(2);
  });
});

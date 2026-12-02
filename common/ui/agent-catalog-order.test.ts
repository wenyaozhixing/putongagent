import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentCatalog } from "./src/agents/AgentCatalog";
import type { Agent, AgentUiData } from "./src/types";

/**
 * 元智能体固定第一：换排序方式（最近/最新/名称）都不该让它挪窝。
 *
 * 背景：它是这层目录的来源（建 / 升 / 进化其他 agent），按"最近用过"排常常掉到中间，
 * 于是每次想找它都得先扫一遍列表。
 */
const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
};

const noop = () => undefined;
// 显示名跟着 Agent 本身走（`manifest.display_name`，服务端 `GET /api/agents` 一并返回）：
// 平台侧 `ui.agents[x].displayName` 已不再被界面读取——两个来源就是两个真相。
const agent = (name: string, displayName: string): Agent => ({ name, displayName, revision: "abc1234", root: `/tmp/agents/${name}`, description: "" }) as unknown as Agent;

// 元智能体：活动时间与创建时间都最旧、名字排序也不占先（"aaa" 会排在它前面）
const agents = [agent("meta-agent", "元智能体"), agent("aaa-agent", "AAA 智能体")];
const ui: AgentUiData = {
  groups: [{ id: "g_dev", name: "开发", order: 0 }],
  membership: { "aaa-agent": ["g_dev"] },
  agents: {},
  activity: { "meta-agent": 1, "aaa-agent": 999 },
  createdAt: { "meta-agent": 1, "aaa-agent": 999 },
} as unknown as AgentUiData;

const render = () => renderToStaticMarkup(createElement(AgentCatalog, {
  agents, runningAgents: new Set<string>(), ui, upgradeCount: 0,
  onOpen: noop, onDelete: noop, onExport: noop, onManagePassword: noop, onEditInfo: noop, onUpgrade: noop, onUiChanged: noop,
}));

describe("智能体目录排序", () => {
  for (const mode of ["recent", "newest", "name"]) {
    it(`「${mode}」排序下元智能体仍在第一位`, () => {
      storage.set("catalog.sort", mode);
      const html = render();
      expect(html).toContain("元智能体");
      expect(html).toContain("AAA 智能体");
      expect(html.indexOf("元智能体")).toBeLessThan(html.indexOf("AAA 智能体"));
    });
  }

  it("搜索是过滤器：不匹配就不显示，不强行置顶", () => {
    storage.set("catalog.sort", "recent");
    storage.set("catalog.query", "AAA");
    const html = render();
    expect(html).toContain("AAA 智能体");
    expect(html).not.toContain("元智能体");
    storage.delete("catalog.query");
  });

  it("分组页签是过滤器：选中某组只显示该组成员", () => {
    storage.set("catalog.group", "g_dev");
    const html = render();
    expect(html).toContain("AAA 智能体"); // aaa-agent 在「开发」组里
    expect(html).not.toContain("元智能体"); // meta-agent 未分组
    storage.delete("catalog.group");
  });

  it("选中已不存在的分组时回退「全部」（不白屏、不丢列表）", () => {
    storage.set("catalog.group", "g_gone");
    const html = render();
    expect(html).toContain("元智能体");
    expect(html).toContain("AAA 智能体");
    storage.delete("catalog.group");
  });
});

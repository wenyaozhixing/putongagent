import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 闸门：分组页签要能用右键改名/删除。
 *
 * 为什么值得一条测试：入口是「右键」——没有可见按钮，断了也不会有人立刻发现，
 * 只有用户照旧找不到改名入口（这个需求本来就是这么来的）。
 * 三处必须同时成立，少一处就退回「只能靠选中分组后的铅笔按钮」：
 * 1. 分组页签真的绑了 `onContextMenu`（不是只在文档里写着）；
 * 2. 菜单项接到既有弹窗（rename / delete），而不是另开一条改名路径；
 * 3. 菜单是 fixed 且压在卡片层（`.tile.menu-open` = 30）之上，否则会被网格盖住。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.join(HERE, "src/agents/AgentCatalog.css"), "utf8");
const CATALOG = readFileSync(path.join(HERE, "src/agents/AgentCatalog.tsx"), "utf8");

describe("分组页签的右键菜单", () => {
  it("分组页签绑定了右键打开菜单", () => {
    expect(CATALOG).toMatch(/onContextMenu=\{\(event\) => openTabMenu\(event, group\)\}/);
    expect(CATALOG).toMatch(/event\.preventDefault\(\)/); // 不拦浏览器的原生菜单，自绘菜单会和它一起弹出
  });

  it("菜单项走既有的重命名/删除弹窗", () => {
    const menu = CATALOG.slice(CATALOG.indexOf("catalog-tab-menu"));
    expect(menu).toMatch(/mode: "rename", group: tabMenu\.group/);
    expect(menu).toMatch(/mode: "delete", group\b/);
  });

  it("菜单里有隐藏项，且隐藏的组有可见的找回入口", () => {
    const menu = CATALOG.slice(CATALOG.indexOf("catalog-tab-menu"));
    // 隐藏（往回收）与显示（放回来）都必须在菜单里：否则「暂时藏起来」就成了找不回来。
    expect(menu).toMatch(/setGroupHidden\(group, true\)/);
    expect(menu).toMatch(/setGroupHidden\(group, false\)/);
    expect(menu).toMatch(/"catalog\.group\.hide"/);
    // 隐藏组不进页签条本身，只出现「已隐藏 N」入口里。
    expect(CATALOG).toMatch(/shownGroups\.map\(\(group\)/);
    expect(CATALOG).toMatch(/hiddenGroups\.length > 0/);
  });

  it("记住的页签被隐藏后回退「全部」，不留隐形选中", () => {
    // 场景：在 A 端隐藏了当前选中的组，或刷新后 localStorage 还指着它。页签条上没有它，
    // 若还当成选中状态，就会出现「内容是该组的、却没有一个页签高亮」的诡异画面。
    expect(CATALOG).toMatch(/!selectedGroup\.hidden \? activeGroup : ALL/);
  });

  it("菜单是 fixed 且盖过卡片层", () => {
    const rule = CSS.match(/\.menu-panel\.catalog-tab-menu\s*\{([^}]*)\}/);
    expect(rule, "缺少 .menu-panel.catalog-tab-menu 规则：菜单会退回贴着父元素右下角").not.toBeNull();
    expect(rule![1]).toMatch(/position:\s*fixed/);
    const zIndex = rule![1].match(/z-index:\s*(\d+)/);
    expect(zIndex, "菜单需要自己的 z-index").not.toBeNull();
    expect(Number(zIndex![1])).toBeGreaterThan(30); // 30 = .tile.menu-open，卡片打开菜单时的高度
  });
});

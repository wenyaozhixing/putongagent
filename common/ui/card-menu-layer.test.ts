import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 闸门：Agent 卡片的「…」菜单必须能盖住下一行的卡片。
 *
 * 为什么值得一条测试：`menu-panel` 早就写了 `z-index: 5`，看起来够了，实际却被下一张卡裁掉半截——
 * 卡片悬停时有 `transform: translateY(-2px)`，transform 让卡片自己成为层叠上下文，
 * 菜单的 z-index 只在这个上下文内部生效，DOM 里更靠后的兄弟卡片照样盖上来。
 * 修法是菜单打开时把**卡片**抬起来（`.tile.menu-open`），而不是继续给菜单加 z-index。
 * 这两处一起才是完整的：CSS 抬层 + 组件真的挂上那个类名。少任何一处都退回「菜单被挡住」。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.join(HERE, "src/agents/AgentCatalog.css"), "utf8");
const CARD = readFileSync(path.join(HERE, "src/agents/AgentCard.tsx"), "utf8");

describe("卡片菜单的层叠", () => {
  it("菜单打开时把卡片本身抬到兄弟卡片之上", () => {
    const rule = CSS.match(/\.tile\.menu-open\s*\{([^}]*)\}/);
    expect(rule, "缺少 .tile.menu-open 规则：菜单会退回被下一张卡盖住").not.toBeNull();
    const zIndex = rule![1].match(/z-index:\s*(\d+)/);
    expect(zIndex, ".tile.menu-open 必须有 z-index").not.toBeNull();
    expect(Number(zIndex![1])).toBeGreaterThan(5); // 5 是面板自身原来的 z-index，抬到卡片层要更大
  });

  it("卡片真的挂上 menu-open 类名", () => {
    expect(CARD).toMatch(/menuOpen\s*\?\s*"\s*menu-open\s*"/);
  });
});

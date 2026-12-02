import type { ComponentType } from "react";

/**
 * 形象（mascot）的**契约**：一个 key + 一个画得出来的组件，别的一概不管。
 *
 * 为什么要把契约单独抽一层：图标只是形象的**第一种落点**。以后要支持「卡片背景是形象」
 * 「皮肤决定形象画法」，需要变的是「画在哪」，不是「画什么」——所以画法（`classic.tsx`
 * 这种图标集）与落点（`AgentGlyph` / `AgentCard`）必须互不知道对方存在。
 */
export type MascotProps = {
  size?: number;
  strokeWidth?: number;
  className?: string;
};

export type MascotComponent = ComponentType<MascotProps>;

/** 一套形象（一个"图标集"）：同一批 key，同一种画风。皮肤以后可以按 set 换一套画法。 */
export interface MascotSet {
  /** 集合 id，落进 `agent-ui.json` 时要过服务端的 key 校验，所以只用小写字母/数字/连字符。 */
  id: string;
  /** 这个集合里的全部形象，顺序即界面里的排列顺序。 */
  items: ReadonlyArray<{ key: string; Mascot: MascotComponent }>;
  /** 这套里"没挑过"时用哪一个。 */
  fallback: MascotComponent;
}

/**
 * 落点：形象能画在 Agent 的哪个部位。
 *
 * - `icon`：卡片 / 侧栏 / 头部那块身份方块里的图形（当前唯一实现）。
 * - `card`：整张卡片当画布（以后要把形象当卡片背景，就加这个落点，选择器与数据格式都不用改）。
 *
 * 落点是**界面知识**，存进 `agent-ui.json` 的是 `placement` 这个 key 本身，所以只允许小写 key。
 */
export type MascotPlacement = "icon" | "card";

export interface MascotPlacementSpec {
  id: MascotPlacement;
  /** 这个落点的形象盒子边长（px）：选择器里的预览、以及默认渲染都按它来。 */
  box: number;
}

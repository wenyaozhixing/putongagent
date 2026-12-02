/**
 * 卡片左上角外观预设：**形象 + 颜色**两件事，都是「怎么看这个 Agent」，属平台展示元数据。
 *
 * 只放预设、不许自由输入（颜色、形象都不给任意值）：目录页是扫视型界面，一屏十几个方块，
 * 谁都能挑任意颜色的话很快就会变成调色板噪声，反而更难分辨。预设里的深浅差都在 4.5:1 以上。
 *
 * key 会落进 `agent-ui.json`，**改名等于丢用户设置**；要加新值只追加、不删不改。
 * 形象本身（画法/落点/回退）不在本文件里，见 `shape.tsx`——这里只管颜色与对外导出。
 */
import { mascotItems, mascotSet, resolveMascot, type MascotChoice, type ResolvedMascot } from "./shape";
import type { MascotComponent } from "./mascots/types";

export interface AgentTint {
  key: string;
  /** 同族深色：图标、描边、悬停反白用。 */
  ink: string;
  /** 同族淡底：图标底、族标签底。 */
  tint: string;
}

/** 配色取自设计稿 01 谱（docs/详细设计/界面设计稿-智能体墙）。 */
export const AGENT_TINTS: AgentTint[] = [
  { key: "orange", ink: "#a4460d", tint: "#fbeee3" },
  { key: "green", ink: "#2b6544", tint: "#e8f2ec" },
  { key: "slate", ink: "#38445a", tint: "#edf0f6" },
  { key: "wine", ink: "#7a2f4e", tint: "#f8ecf0" },
  { key: "indigo", ink: "#1f4a7a", tint: "#eaf1f8" },
  { key: "ochre", ink: "#6b4a12", tint: "#f6efdf" },
  { key: "olive", ink: "#3f4a1f", tint: "#eef1e4" },
  { key: "violet", ink: "#5b3a7a", tint: "#f2ecf8" },
];

/** 形象库（静态快照）：要按当前皮肤取画法，直接用 `mascotItems()`；这里保留给不想传皮肤的调用点。 */
export function agentIcons(): ReadonlyArray<{ key: string; Icon: MascotComponent }> {
  return mascotItems().map((item) => ({ key: item.key, Icon: item.Mascot }));
}

export const DEFAULT_AGENT_ICON: MascotComponent = mascotSet().fallback;

/** 对外统一的名字：`AGENT_ICONS` 是本文件的旧名字，新代码用 `agentIcons()` / `resolveMascot()`。 */
export { mascotItems, resolveMascot, type MascotChoice, type ResolvedMascot };
export type AgentIconComponent = MascotComponent;

/** 按形象 key 取画法（老调用点用）：未知 key 返回 null，由调用方决定回退。 */
export function iconByKey(key: string | null | undefined): MascotComponent | null {
  if (!key) return null;
  const hit = resolveMascot({ mascot: key });
  return hit.key ? hit.Mascot : null;
}

export function tintByKey(key: string | null | undefined): AgentTint | null {
  if (!key) return null;
  return AGENT_TINTS.find((item) => item.key === key) ?? null;
}

/**
 * 没设过颜色的 Agent 有一个稳定的族色：名称哈希 → 同一组预设色。
 * 落到预设上而不是随机生成，是为了「挑过的颜色」和「系统给的颜色」看起来是同一套东西。
 */
export function tintForName(name: string): AgentTint {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return AGENT_TINTS[hash % AGENT_TINTS.length];
}

/** CSS 变量：描边 / 淡色带的透明度直接拼进 hex（#RRGGBBAA），省掉 color-mix —— 老一点的 Chromium 也认。 */
export function tintVars(tint: AgentTint): { background: string; accent: string; ink: string; ring: string; glow: string; glowDeep: string; tintBand: string; tintBandDeep: string } {
  // `glow`/`glowDeep` 是整张卡的对角淡色带（左上最重 → 右下消失），1/3 处留一个过渡站，
  // 直接淡到 0 会在卡片中段出现一条硬边。`tintBand`/`tintBandDeep` 同一方向用在小图标上（同调更轻）。
  return {
    background: tint.tint, accent: tint.tint, ink: tint.ink, ring: `${tint.ink}2e`,
    glow: `${tint.ink}29`, glowDeep: `${tint.ink}12`,
    tintBand: `${tint.ink}1a`, tintBandDeep: `${tint.ink}0a`,
  };
}

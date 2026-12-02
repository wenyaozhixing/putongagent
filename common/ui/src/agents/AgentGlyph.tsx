import type { CSSProperties, ReactNode } from "react";
import { tintByKey, tintForName } from "./appearance";
import { resolveMascot, type MascotChoice, type ResolvedMascot } from "./shape";

export interface AgentGlyphProps {
  /** 画哪一只形象（key）；空 = 平台默认那一只。 */
  mascot?: string | null;
  /** Agent 名：没设颜色时按名称哈希取族色，跟卡片上的颜色保证一致。 */
  name: string;
  color?: string | null;
  /** 方块边长（px）；内部图形按比例缩，调用方只管给位置。 */
  size?: number;
  /** 高亮态：族色实底 + 反白图标——就是卡片悬停时的那个样子，进到 Agent 里也沿用同一个身份。 */
  highlight?: boolean;
  className?: string;
  /** 图标（不是方块）额外的 class：运行中传 `mascot-busy` 让图标自己动，`agent-glyph` 不动。 */
  iconClassName?: string;
  title?: string;
}

/** 取族色：给外面画卡片、标签用，避免每处都重算一遍哈希。 */
export function agentTintOf(name: string, color?: string | null) {
  return tintByKey(color ?? null) ?? tintForName(name);
}

/**
 * Agent 的身份方块：族色底 + 形象，卡片、侧栏、工作区头部共用。
 *
 * **不看落点**：方块里永远有形象。落点（`card`）改的是卡片那张画布，不是身份方块——
 * 侧栏、页头没有整张卡可用，那里露一个空色块只会像没加载完。
 */
export function AgentGlyph({ name, mascot, color, size = 36, highlight = false, className = "", iconClassName = "", title }: AgentGlyphProps) {
  const shape = resolveMascot({ mascot });
  const tint = agentTintOf(name, color);
  const style: CSSProperties = {
    width: size,
    height: size,
    borderRadius: Math.round(size * 0.29),
    borderColor: highlight ? tint.ink : `${tint.ink}2e`,
    background: highlight ? tint.ink : tint.tint,
    color: highlight ? tint.tint : tint.ink,
  };
  return (
    <div className={`agent-glyph ${className}`.trim()} style={style} title={title} aria-hidden="true">
      <MascotArt shape={shape} size={Math.round(size * 0.66)} className={iconClassName} />
    </div>
  );
}

/**
 * 形象的落点无关渲染器：给定 `resolveMascot()` 的结果就画出那只小动物。
 *
 * 为什么要单独一个：落点（方块里 / 整张卡）以后还会多，但「怎么把一只形象画出来」
 * 只有这一份——新落点包一层容器即可，不要再各写一遍 `<Glyph size=… />`。
 */
export function MascotArt({ shape, size, className = "", extra }: { shape: ResolvedMascot; size: number; className?: string; extra?: ReactNode }) {
  const Mascot = shape.Mascot;
  return (
    <>
      <Mascot size={size} className={className} />
      {extra}
    </>
  );
}

/**
 * 落点 `card`：把形象当卡片的画布（现在是"淡色大水印"，以后可以换成真正的人物图/插画）。
 *
 * 不放进 `AgentGlyph`：那是个 36px 的方块，它的尺寸契约不该被卡片撑开。
 * 卡片调用它时传的是同一份 `mascot`/`placement`，因此两种落点永远画的是同一个形象。
 */
export function AgentMascotLayer({ name, mascot, placement, color, className = "", busy = false }: AgentGlyphProps & { placement?: string | null; busy?: boolean }) {
  const shape = resolveMascot({ mascot, placement: placement ?? "icon" });
  if (shape.placement !== "card") return null;
  const tint = agentTintOf(name, color);
  const Mascot = shape.Mascot;
  return (
    <div className={`tile-mascot ${className}`.trim()} style={{ color: tint.ink }} aria-hidden="true">
      <Mascot size={160} strokeWidth={0.9} className={busy ? "mascot-busy" : ""} />
    </div>
  );
}

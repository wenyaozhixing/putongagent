import type { ComponentType } from "react";
import { BookOpen, Bot, Code, Compass, Palette, PenLine, Sparkles, Wrench } from "lucide-react";
import { CLASSIC_MASCOTS } from "./mascots/classic";
import type { MascotComponent, MascotPlacement, MascotSet } from "./mascots/types";

/**
 * 形象（mascot）的解析层：**界面里唯一知道「有哪些画法」「放在哪」的地方**。
 *
 * 三层拆开，是为了以后换画法、换落点都不用改数据格式：
 *   1. 画法 = `MascotSet`（`mascots/classic.tsx` 这套自绘萌宠）。再要一套画风就在 `mascots/` 下加一个文件、
 *      在 `MASCOT_SETS` 登记，卡片与弹窗不用动。
 *   2. 落点 = `MascotPlacement`（`icon` = 身份方块里的图形，`card` = 整张卡当画布）。
 *      数据里存的只是这个 key，所以要加「形象当卡片背景」，只补渲染，不动存储。
 *   3. 选择 = `agent-ui.json` 里的 `mascot`（形象 key）与 `placement`（落点 key）。
 *      两者都过服务端 `APPEARANCE_KEY` 校验，只会是小写字母/数字/连字符。
 *
 * 兼容：老数据只有 `icon` 字段（值就是形象 key），读取时当 `mascot` 用，落点缺省 `icon`——
 * 升级不需要迁移任何文件。
 */

/** 已登记的画法。皮肤要按皮肤换画法时，只改 `mascotSet()` 一处。 */
export const MASCOT_SETS: ReadonlyArray<MascotSet> = [CLASSIC_MASCOTS];

/** 当前生效的画法。签名先留好：以后按皮肤取（例如暗色皮肤用另一套线条）。 */
export function mascotSet(_skin?: string | null): MascotSet {
  return MASCOT_SETS[0];
}

/** 当前画法里可选的形象，按界面排列顺序。 */
export function mascotItems(skin?: string | null): ReadonlyArray<{ key: string; Mascot: MascotComponent }> {
  return mascotSet(skin).items;
}

/** 落点清单：选择器与卡片共用。加一种落点只改这里。 */
export const MASCOT_PLACEMENTS: ReadonlyArray<{ id: MascotPlacement; labelKey: string }> = [
  { id: "icon", labelKey: "agentEdit.placement.icon" },
  { id: "card", labelKey: "agentEdit.placement.card" },
];

/** 默认落点：老数据没有这个字段，按它解释。 */
export const DEFAULT_MASCOT_PLACEMENT: MascotPlacement = "icon";

export function isMascotPlacement(value: unknown): value is MascotPlacement {
  return typeof value === "string" && MASCOT_PLACEMENTS.some((item) => item.id === value);
}

/** 外观里与形象有关的两项；都可能是 `null`（= 没设过）。读取一律走 `resolveMascot()`。 */
export interface MascotChoice {
  /** 形象 key；空 = 用画法的默认那个。 */
  mascot?: string | null;
  /** 落点 key；空 = `icon`。 */
  placement?: string | null;
}

export interface ResolvedMascot {
  Mascot: MascotComponent;
  /** 生效的形象 key（回退后）；空 = 正在用默认那个。选择器据此判断选中项。 */
  key: string;
  placement: MascotPlacement;
}

/** 把「存下来的值」解析成「画什么、放哪」。未知 key 一律回退，绝不画成空白方块。 */
export function resolveMascot(choice: MascotChoice, skin?: string | null): ResolvedMascot {
  const set = mascotSet(skin);
  const key = typeof choice.mascot === "string" ? choice.mascot : "";
  const Mascot = findMascot(set, key);
  return {
    Mascot: Mascot ?? set.fallback,
    key: Mascot ? key : "",
    placement: isMascotPlacement(choice.placement) ? choice.placement : DEFAULT_MASCOT_PLACEMENT,
  };
}

/**
 * 按 key 找形象：先在本画法里找，再退到全部画法（换画法时用户的选择不该"消失"），
 * 最后才查旧键位。
 */
function findMascot(set: MascotSet, key: string): MascotComponent | null {
  if (!key) return null;
  const own = set.items.find((item) => item.key === key)?.Mascot;
  if (own) return own;
  for (const other of MASCOT_SETS) {
    const hit = other.items.find((item) => item.key === key)?.Mascot;
    if (hit) return hit;
  }
  return LEGACY_ICONS[key] ?? null;
}

/**
 * 旧版线框图标的键位：`agent-ui.json` 里已经存下的值不能变成空白方块。
 * 这些键**不再出现在选择器里**，只做兼容读取；新用户按不到，老设置也不会丢。
 */
const LEGACY_ICONS: Record<string, MascotComponent> = {
  bot: wrap(Bot), sparkles: wrap(Sparkles), code: wrap(Code), pen: wrap(PenLine),
  book: wrap(BookOpen), wrench: wrap(Wrench), palette: wrap(Palette), compass: wrap(Compass),
};

/** 把 lucide 图标包成形象组件：它当年就是这个样子，用户改回默认之前看到的仍是原符号。 */
function wrap(Icon: ComponentType<{ size?: number; className?: string; strokeWidth?: number }>): MascotComponent {
  return ({ size = 24, className, strokeWidth }) => <Icon size={size} className={className} strokeWidth={strokeWidth} />;
}

import type { MascotComponent, MascotSet } from "./types";

/**
 * 「经典」形象集：自绘的机器人与萌宠，不是通用图标库里的线框符号。
 *
 * 为什么自己画：卡片左上角是 36px 的方块，一屏十几个，用 `code` / `wrench` 这类抽象符号
 * 既分不出「谁是谁」，也谈不上讨喜；机器人和小动物有脸、有表情，扫一眼就能记住。
 *
 * 画法约束（不要破坏）：
 * - 只用 `currentColor` 描边 + 少量 `currentColor` 填充，**不写死颜色**——
 *   放在族色淡底上是深色线稿，反白/高亮时自动变成浅色线稿，一套图两用。
 * - 统一 24×24 视野、圆头圆角，重心压在视觉中线；缩小到 16px 仍要认得出。
 * - 会动的部位必须用 `part()` 标出来（见下），动画只认类名，不认具体是哪只动物。
 */
/**
 * 旧名字：这套画法最初只服务"图标"。留一个别名，避免每个调用点都为了一次改名重写导入；
 * 新代码请直接用 `MascotComponent`（见 `./types`）。
 */
export type AgentIconComponent = MascotComponent;

/**
 * 可动部位：**每只形象都要把"会动的那几笔"包进对应的 `<g>`**。
 *
 * 为什么要标出来：整只图标一起摇摆看着像在晃相框，真正像"活着"的是眼睛眨一下、耳朵抖一下、
 * 嘴张一下。CSS 只认 `mascot-part-*` 这四个类名（见 `styles.css` 的「形象动效」段），
 * 所以以后加新形象、换画风，只要照这个约定包部位，动效自动就有了：
 * - `eye`  → 眨眼（竖向压扁）
 * - `ear`  → 耳朵/天线/犄角抖动（绕耳根转）
 * - `mouth`→ 嘴/喙/鼻子开合（横向拉宽、竖向压扁）
 * - `limb` → 尾巴/鳍/触手/翅膀摆动（绕根部转，比耳朵慢）
 *
 * 眼部必须包：眼睛是唯一能一眼看出"它在动"的部位，缺了它整只就是静止的线稿。
 */
const part = (name: "eye" | "ear" | "mouth" | "limb") => `mascot-part mascot-part-${name}`;

function frame(size: number, strokeWidth: number, className?: string) {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className,
    "aria-hidden": true,
  };
}

/** 机器人：天线 + 圆角方脑袋 + 侧耳，最像「智能体」的那一个（也是默认图标）。 */
export const RobotMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <circle cx="12" cy="3.2" r="1.05" fill="currentColor" stroke="none" />
      <path d="M12 4.4v2.1" />
    </g>
    <circle cx="3.9" cy="13.4" r="1.2" />
    <circle cx="20.1" cy="13.4" r="1.2" />
    <rect x="5.1" y="6.5" width="13.8" height="12.4" rx="4.2" />
    <g className={part("eye")}>
      <circle cx="9.7" cy="12" r="1.05" fill="currentColor" stroke="none" />
      <circle cx="14.3" cy="12" r="1.05" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M10.2 15.1c.6 1 3 1 3.6 0" />
    </g>
  </svg>
);

/** 猫：尖耳 + 胡须 + 小三角鼻，表情最松弛。 */
export const CatMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <path d="M6.6 9.4 5.9 4.9 10 6.6" />
    </g>
    <g className={part("ear")}>
      <path d="M17.4 9.4 18.1 4.9 14 6.6" />
    </g>
    <circle cx="12" cy="13.2" r="6.9" />
    <g className={part("eye")}>
      <circle cx="9.7" cy="12.4" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.3" cy="12.4" r="1" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M11.1 15.1h1.8l-.9.85z" fill="currentColor" stroke="none" />
    </g>
    <path d="M5.7 14.1 2.9 13.5" />
    <path d="M5.7 16.1 2.9 16.5" />
    <path d="M18.3 14.1 21.1 13.5" />
    <path d="M18.3 16.1 21.1 16.5" />
  </svg>
);

/** 小狗：垂耳 + 大鼻头 + 一撇笑，憨。 */
export const DogMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <path d="M6.8 8.3C4.7 8.2 3.6 10.2 4 12.4c.3 1.8 1.5 2.8 2.6 2.6" />
    </g>
    <g className={part("ear")}>
      <path d="M17.2 8.3c2.1-.1 3.2 1.9 2.8 4.1-.3 1.8-1.5 2.8-2.6 2.6" />
    </g>
    <circle cx="12" cy="13" r="6.6" />
    <g className={part("eye")}>
      <circle cx="9.8" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.2" cy="12" r="1" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <circle cx="12" cy="14.6" r="1.15" fill="currentColor" stroke="none" />
      <path d="M12 15.75v.85" />
      <path d="M9.9 17c.7.8 1.5.8 2.1 0" />
      <path d="M12 17c.6.8 1.4.8 2.1 0" />
    </g>
  </svg>
);

/** 兔子：长耳 + 圆脸，最容易在缩小后认出来。 */
export const RabbitMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <ellipse cx="9.3" cy="5.6" rx="1.55" ry="3.5" />
    </g>
    <g className={part("ear")}>
      <ellipse cx="14.7" cy="5.6" rx="1.55" ry="3.5" />
    </g>
    <circle cx="12" cy="14" r="6.2" />
    <g className={part("eye")}>
      <circle cx="9.7" cy="13.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.3" cy="13.2" r="1" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M11.15 15.6h1.7l-.85.8z" fill="currentColor" stroke="none" />
      <path d="M10.6 17.4c.9.8 1.9.8 2.8 0" />
    </g>
  </svg>
);

/** 熊猫：黑眼圈是它唯一的辨识点，别改成普通眼睛。
 *  眼圈用「粗描边环」而不是淡填充：淡填充在深色族色下几乎看不见，24px 缩下去就跟小狗撞脸了。 */
export const PandaMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <circle cx="7.1" cy="7.2" r="2.2" />
    </g>
    <g className={part("ear")}>
      <circle cx="16.9" cy="7.2" r="2.2" />
    </g>
    <circle cx="12" cy="13.8" r="6.2" />
    <g className={part("eye")}>
      <circle cx="9.3" cy="13" r="1.75" strokeWidth={2.4} />
      <circle cx="14.7" cy="13" r="1.75" strokeWidth={2.4} />
      <circle cx="9.3" cy="13" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="14.7" cy="13" r="0.55" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <circle cx="12" cy="16" r="0.8" fill="currentColor" stroke="none" />
      <path d="M10.9 17.4c.7.6 1.5.6 2.2 0" />
    </g>
  </svg>
);

/** 狐狸：尖耳 + **尖下巴**，属于「聪明」那一挂。
 *  下巴必须真的收成一个 V（小狗、小熊都是圆脸），否则 24px 下跟小猫分不开。 */
export const FoxMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <path d="M6.4 8.9 5.2 4.4l4 1.9" />
    </g>
    <g className={part("ear")}>
      <path d="M17.6 8.9 18.8 4.4l-4 1.9" />
    </g>
    <path d="M5.6 12.6c0-3.2 2.9-6.1 6.4-6.1s6.4 2.9 6.4 6.1c0 2.4-1.4 4.2-3.1 5.5L12 20.6l-3.3-2.5c-1.7-1.3-3.1-3.1-3.1-5.5z" />
    <g className={part("eye")}>
      <circle cx="9.4" cy="12.2" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="14.6" cy="12.2" r="0.95" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M11.2 15.4h1.6L12 16.6z" fill="currentColor" stroke="none" />
    </g>
  </svg>
);

/** 章鱼：圆脑袋 + 五条腿，用来配「多线程」的活。 */
export const OctopusMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <path d="M5.2 14.2a6.8 6.8 0 0 1 13.6 0" />
    <g className={part("limb")}>
      <path d="M5.2 14.2v1.6c0 1.9 1.6 3.2 3.4 2.7" />
      <path d="M18.8 14.2v1.6c0 1.9-1.6 3.2-3.4 2.7" />
      <path d="M9.6 14.2v2.9" />
      <path d="M12 14.2v3.6" />
      <path d="M14.4 14.2v2.9" />
    </g>
    <g className={part("eye")}>
      <circle cx="9.6" cy="11.6" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.4" cy="11.6" r="1" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M10.9 12.9c.7.7 1.5.7 2.2 0" />
    </g>
  </svg>
);

/** 小怪兽：两只角 + 锯齿嘴，给「探索型」的活留一个不那么正经的选项。 */
export const MonsterMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <path d="M8.2 7.4 7.2 4.2l3 1.3" />
    </g>
    <g className={part("ear")}>
      <path d="M15.8 7.4 16.8 4.2l-3 1.3" />
    </g>
    <path d="M4.9 16.2c0-4.9 3.2-8.6 7.1-8.6s7.1 3.7 7.1 8.6c0 1.9-1.5 2.8-3.3 2.8H8.2c-1.8 0-3.3-.9-3.3-2.8z" />
    <g className={part("eye")}>
      <circle cx="9.7" cy="13.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.3" cy="13.5" r="1" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="m9.4 16.5 1.3 1 1.3-1 1.3 1 1.3-1" />
    </g>
  </svg>
);

/** 小鸟：圆身 + 实心三角喙 + 尾羽，飞行类里最好认的那一个。 */
export const BirdMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <circle cx="11.6" cy="12.9" r="5.4" />
    <g className={part("mouth")}>
      <path d="M16.5 12 20.2 13.2 16.5 14.3z" fill="currentColor" stroke="none" />
    </g>
    <g className={part("eye")}>
      <circle cx="13.4" cy="10.9" r="0.95" fill="currentColor" stroke="none" />
    </g>
    <g className={part("limb")}>
      <path d="M7.1 11.1 3.5 9.4" />
      <path d="M6.8 14.6 3.5 16.2" />
    </g>
    <path d="M10.4 18.3v1.7" />
    <path d="M13 18.3v1.7" />
  </svg>
);

/** 猫头鹰：耳羽 + 两只大圆眼 + 小尖喙，夜间值班的那一挂。 */
export const OwlMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <path d="M7.5 5.9 6.5 3.4l2.2 1" />
    </g>
    <g className={part("ear")}>
      <path d="M16.5 5.9 17.5 3.4l-2.2 1" />
    </g>
    <path d="M5.9 12.2c0-3.9 2.7-7 6.1-7s6.1 3.1 6.1 7v2.9c0 2.9-2.7 5.1-6.1 5.1s-6.1-2.2-6.1-5.1z" />
    <g className={part("eye")}>
      <circle cx="9.4" cy="11.2" r="2.3" />
      <circle cx="14.6" cy="11.2" r="2.3" />
      <circle cx="9.4" cy="11.2" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="14.6" cy="11.2" r="0.85" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M11.2 13.9h1.6l-.8 1.5z" fill="currentColor" stroke="none" />
    </g>
    <path d="M9.9 20.2v1.5" />
    <path d="M14.1 20.2v1.5" />
  </svg>
);

/** 小熊：**实心**圆耳 + 大圆鼻 + 圆脸。
 *  实心耳是它跟小狗（垂耳）、熊猫（黑眼圈）分开的那一笔；三张圆脸靠这一个差异认人。 */
export const BearMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <circle cx="7.4" cy="7.3" r="2.3" fill="currentColor" />
    </g>
    <g className={part("ear")}>
      <circle cx="16.6" cy="7.3" r="2.3" fill="currentColor" />
    </g>
    <circle cx="12" cy="13.2" r="6.2" />
    <g className={part("eye")}>
      <circle cx="9.6" cy="11.4" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="14.4" cy="11.4" r="0.95" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <circle cx="12" cy="14.8" r="1.5" fill="currentColor" stroke="none" />
      <path d="M12 16.3v0.7" />
      <path d="M10.7 17c.7.8 1.9.8 2.6 0" />
    </g>
  </svg>
);

/** 企鹅：直立的蛋形 + 白肚子的内线 + 小尖喙，全身就靠这块肚子认出是企鹅。 */
export const PenguinMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <path d="M12 4c3.5 0 5.6 3.3 5.6 7.4 0 4.6-2.1 8.1-5.6 8.1s-5.6-3.5-5.6-8.1C6.4 7.3 8.5 4 12 4z" />
    <path d="M12 12.9c1.8 0 3 1.4 3 3.2 0 2.2-1.3 3.7-3 3.7s-3-1.5-3-3.7c0-1.8 1.2-3.2 3-3.2z" />
    <g className={part("eye")}>
      <circle cx="10.4" cy="9.3" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="13.6" cy="9.3" r="0.9" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M10.8 11.1h2.4L12 12.4z" fill="currentColor" stroke="none" />
    </g>
    <g className={part("limb")}>
      <path d="M6.6 11.9c-.8 1.5-.9 3.1-.4 4.5" />
      <path d="M17.4 11.9c.8 1.5.9 3.1.4 4.5" />
    </g>
    <path d="M9.9 19.6l-1.5 1.2" />
    <path d="M14.1 19.6l1.5 1.2" />
  </svg>
);

/** 青蛙：眼睛长在头顶那两个包上，一张大宽嘴——这两点就够认了。 */
export const FrogMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("eye")}>
      <circle cx="8.4" cy="7.9" r="2.1" />
      <circle cx="15.6" cy="7.9" r="2.1" />
      <circle cx="8.4" cy="7.9" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="15.6" cy="7.9" r="0.95" fill="currentColor" stroke="none" />
    </g>
    <path d="M4.4 15.2c0-3.4 3.4-6 7.6-6s7.6 2.6 7.6 6c0 2.5-3.4 4.5-7.6 4.5s-7.6-2-7.6-4.5z" />
    <g className={part("mouth")}>
      <path d="M9.1 14.9c1.8 1.9 4 1.9 5.8 0" />
    </g>
    <g className={part("limb")}>
      <path d="M5.6 19.7l-1.5 1.3" />
      <path d="M18.4 19.7l1.5 1.3" />
    </g>
  </svg>
);

/** 小鱼：横椭圆 + 分叉尾鳍 + 背鳍，水里那一挂。 */
export const FishMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <ellipse cx="13" cy="12" rx="6.4" ry="4.4" />
    <g className={part("limb")}>
      <path d="M6.9 12 3.5 8.6" />
      <path d="M6.9 12 3.5 15.4" />
      <path d="M3.5 8.6v6.8" />
      <path d="M12.6 8c.4-1.2 1.3-2 2.4-2.2" />
    </g>
    <path d="M10.2 9c-.9 1-.9 5 0 6" />
    <g className={part("eye")}>
      <circle cx="16.4" cy="10.8" r="0.9" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M18.8 12.6c.3.4.3 1-.1 1.3" />
    </g>
  </svg>
);

/** 小猪：圆鼻子两个孔 + 两只招风耳，鼻子是它唯一的辨识点。 */
export const PigMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <path d="M8.5 7.9 6.7 4.4l3.2 1.1" />
    </g>
    <g className={part("ear")}>
      <path d="M15.5 7.9 17.3 4.4l-3.2 1.1" />
    </g>
    <circle cx="12" cy="13.1" r="6.1" />
    <g className={part("eye")}>
      <circle cx="9.3" cy="10.6" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="14.7" cy="10.6" r="0.95" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <ellipse cx="12" cy="14.8" rx="2.9" ry="2.1" />
      <circle cx="11" cy="14.8" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="13" cy="14.8" r="0.55" fill="currentColor" stroke="none" />
    </g>
  </svg>
);

/** 老虎：额头三道短纹 + 两颊纹，靠这几笔跟小猫分开。 */
export const TigerMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <g className={part("ear")}>
      <circle cx="6.9" cy="7.6" r="1.9" />
    </g>
    <g className={part("ear")}>
      <circle cx="17.1" cy="7.6" r="1.9" />
    </g>
    <circle cx="12" cy="13" r="6.2" />
    <g className={part("eye")}>
      <circle cx="9.6" cy="12.4" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="14.4" cy="12.4" r="0.95" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M10.9 16.4h2.2L12 17.6z" fill="currentColor" stroke="none" />
    </g>
    <path d="M12 7.4v1.8" />
    <path d="M9.9 7.8l-.5 1.6" />
    <path d="M14.1 7.8l.5 1.6" />
    <path d="M6.9 12.2h1.5" />
    <path d="M7.6 14.6l1.4-.5" />
    <path d="M17.1 12.2h-1.5" />
    <path d="M16.4 14.6l-1.4-.5" />
  </svg>
);

/** 幽灵：下摆四个波浪 + 两颗圆眼，给「说不清是什么」的活留个位子。 */
export const GhostMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <path d="M12 3.9c3.9 0 7.1 3.2 7.1 7.2v8.5l-2.4-1.8-2.4 1.8-2.3-1.8-2.3 1.8-2.4-1.8-2.4 1.8V11.1c0-4 3.2-7.2 7.1-7.2z" />
    <g className={part("eye")}>
      <circle cx="9.6" cy="10.8" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.4" cy="10.8" r="1" fill="currentColor" stroke="none" />
    </g>
    <g className={part("mouth")}>
      <path d="M10.7 14.4c.8.9 1.8.9 2.6 0" />
    </g>
  </svg>
);

/** 外星人：竖长椭圆头 + 两只斜向大眼，最好认的「非地球生物」。 */
export const AlienMascot: AgentIconComponent = ({ size = 24, strokeWidth = 1.7, className }) => (
  <svg {...frame(size, strokeWidth, className)}>
    <ellipse cx="12" cy="11.2" rx="6.4" ry="7.2" />
    <g className={part("eye")}>
      <ellipse cx="9.5" cy="11" rx="1.7" ry="2.5" fill="currentColor" stroke="none" transform="rotate(-12 9.5 11)" />
      <ellipse cx="14.5" cy="11" rx="1.7" ry="2.5" fill="currentColor" stroke="none" transform="rotate(12 14.5 11)" />
    </g>
    <g className={part("mouth")}>
      <path d="M11.2 16.4h1.6" />
    </g>
  </svg>
);

/** 形象清单：顺序＝选择器里的排列，界面按列数排成矩阵。 */
const ITEMS: ReadonlyArray<{ key: string; Mascot: MascotComponent }> = [
  { key: "robot", Mascot: RobotMascot },
  { key: "cat", Mascot: CatMascot },
  { key: "dog", Mascot: DogMascot },
  { key: "rabbit", Mascot: RabbitMascot },
  { key: "panda", Mascot: PandaMascot },
  { key: "fox", Mascot: FoxMascot },
  { key: "octopus", Mascot: OctopusMascot },
  { key: "monster", Mascot: MonsterMascot },
  { key: "bird", Mascot: BirdMascot },
  { key: "owl", Mascot: OwlMascot },
  { key: "bear", Mascot: BearMascot },
  { key: "penguin", Mascot: PenguinMascot },
  { key: "frog", Mascot: FrogMascot },
  { key: "fish", Mascot: FishMascot },
  { key: "pig", Mascot: PigMascot },
  { key: "tiger", Mascot: TigerMascot },
  { key: "ghost", Mascot: GhostMascot },
  { key: "alien", Mascot: AlienMascot },
];

/**
 * 「经典」形象集（顺序＝界面里的排列）：
 * 前 8 个是机器人与常见宠物，后 10 个把物种拉开（飞/水/两栖/异类），
 * 挑不出来往往不是「数量不够」而是「都是一张脸」——所以宁可物种杂，也不堆同类。
 */
export const CLASSIC_MASCOTS: MascotSet = {
  id: "classic",
  items: ITEMS,
  fallback: RobotMascot,
};

/** 兼容旧导入：老代码按「一个扁平清单」用它，形状仍是 `{ key, Icon }`。 */
export const MASCOTS = ITEMS.map((item) => ({ key: item.key, Icon: item.Mascot }));

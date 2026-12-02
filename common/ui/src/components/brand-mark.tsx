/**
 * 品牌标志：水滴 + 心跳 + 落水涟漪（主图 `brand/icon.svg` 的唯一内联副本）。
 *
 * 「水滴」是产品名「扑通」的那一声落水，「心跳」是它的第一下起搏，「涟漪」是这件事还在扩散。
 * 图样必须与 `brand/icon.svg` 逐参数一致——桌面图标 / favicon / og 图都由那张图派生
 * （`node common/scripts/brand-icons.mjs`）。改这里而不改主图，就是两套 logo。
 *
 * 心跳是挖空出来的负形（mask），露出来的是背景色而不是白色，水滴才还是一整块。
 * 背景是纯珊瑚橙 #F97316(16px 下偏浅,已知取舍)（不用渐变：纯色在 16px 与深浅底色下都更稳、更像一个符号）。
 * mask 的 id 每个实例唯一（同页多处出现时，共用 id 会让后一个引用前一个的 defs）。
 */
import { useId } from "react";
import { productName } from "../product-meta";

const DROP = "M48 11C48 11 70 36 70 51A22 22 0 1 1 26 51C26 36 48 11 48 11Z";
const PULSE = "M17 52H31L35 43L40 63L47 29L54 60L58 49L62 52H79";

export function BrandMark({ size = 30 }: { size?: number }) {
  const uid = `bm${useId().replace(/:/g, "")}`;
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" role="img" aria-label={productName()} focusable="false">
      <defs>
        <mask id={`${uid}m`}>
          <rect width="96" height="96" fill="#000" />
          <path d={DROP} fill="#fff" />
          <path d={PULSE} fill="none" stroke="#000" strokeWidth={7} strokeLinecap="round" strokeLinejoin="round" />
        </mask>
      </defs>
      <rect width="96" height="96" rx="22.5" fill="#F97316" />
      <rect width="96" height="96" rx="22.5" fill="#fff" mask={`url(#${uid}m)`} />
      <path d="M24 80.5A24 3.4 0 0 0 72 80.5" fill="none" stroke="#fff" strokeOpacity={.5} strokeWidth={3.2} strokeLinecap="round" />
      <path d="M35 86.6A13 2 0 0 0 61 86.6" fill="none" stroke="#fff" strokeOpacity={.3} strokeWidth={2.4} strokeLinecap="round" />
    </svg>
  );
}

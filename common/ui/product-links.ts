/**
 * 产品对外链接的**唯一解析处**（站点基址 + 远程反馈端点）。
 *
 * 为什么单独一层，而不是全写在 `src/product-meta.ts` 里：这套规则有两个消费者，一个跑在浏览器、
 * 一个跑在 Node：
 *
 *   1. **界面运行时** —— `src/product-meta.ts` 用它算出 `PUBLIC_BASE_URL` / `FEEDBACK_REMOTE_URL`；
 *   2. **构建插件** —— `vite.config.ts` 用同一份规则把结果写进产物里的 `product-meta.json`，
 *      服务端（`common/server/static.ts`）据此把 CSP 的 `connect-src` 放行到**这一包界面真会访问的
 *      远程端点**。服务端不猜、也不抄默认值：它读的就是这包界面自己用的那份。
 *
 * 两条路必须同源。反例是真事（2026-10-29）：CSP 写死 `connect-src 'self'`，界面里的远程反馈
 * 请求**根本没发出去**，浏览器连请求都没建，网络面板里只剩本机兜底那条 201——curl 测不出来。
 * 所以默认值和推导规则只在这里写一次；`src/` 里不许再出现第二份域名。
 */

/** 站点默认基址：`putongagent.com` 仍在 clientHold，今天能用的是这个域。 */
export const DEFAULT_PUBLIC_BASE_URL = "https://venyao.cn";

/** 远程反馈接收端在站点上的路径（契约冻结于 2026-10-22，见 `docs/feedback-design.md`）。 */
export const FEEDBACK_PATH = "/api/feedback";

export interface ProductLinks {
  /** 对外站点基址（无尾斜杠）。 */
  publicBaseUrl: string;
  /** 远程反馈接收端的完整 URL；应用内 `feedback.ts` 直奔它，服务端 CSP 也放行它的 origin。 */
  feedbackRemoteUrl: string;
}

/** 构建期可见的 `VITE_*` 变量——`import.meta.env` 和 Vite 的 `loadEnv()` 都长得像这个。 */
export type ProductEnv = Record<string, string | boolean | undefined>;

function text(value: string | boolean | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 解析当前构建的对外链接。
 *
 * - `VITE_PRODUCT_BASE_URL` 覆盖站点基址（域名切换那天只改环境变量或这里的默认值）；
 * - `VITE_FEEDBACK_URL` 单独覆盖远程反馈端点（灰度/自建接收端时用）；两端点必须一起走，
 *   否则「界面发到 A、CSP 只放行 B」这种只在真界面才暴露的坑会再来一次。
 */
export function resolveProductLinks(env: ProductEnv): ProductLinks {
  const publicBaseUrl = (text(env.VITE_PRODUCT_BASE_URL) || DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, "");
  const feedbackRemoteUrl = text(env.VITE_FEEDBACK_URL) || `${publicBaseUrl}${FEEDBACK_PATH}`;
  return { publicBaseUrl, feedbackRemoteUrl };
}

import type { MarketClient } from "../../engine/market/client.js";
import type { GlobalSettingsStore } from "../../engine/settings/global.js";

/**
 * 市场开关与基址同步——**市场层与支付层共用**的两个纯函数。
 *
 * 为什么单独一份：支付路由（`routes/market-pay.ts`）与市场路由（`routes/market.ts`）是两件可以分开
 * 剥离的事，但「关掉市场 = 平台不再出去网」这条承诺必须对两者是**同一个判据**。以前这两个判断写在
 * `createMarketRoutes` 的闭包里，支付代码要复用就只能反向依赖市场路由文件——那就剥不掉了。
 */

/** 市场开着没有。缺省（没配过）= 开着：首启就该能浏览，而不是先让人去设置里点开关。 */
export function marketEnabled(settings?: GlobalSettingsStore): boolean {
  return settings?.read().market?.enabled !== false;
}

/**
 * 把设置页里的市场地址同步到客户端，返回当前生效的基址（07#1）。
 *
 * 改完**下一个请求**就生效，不用重启；不合法就记在 `market.baseUrlError` 上，请求会报
 * `market_bad_base_url`（说清楚是地址写错，而不是「连不上」）。
 */
export function syncMarketBaseUrl(market: MarketClient, settings?: GlobalSettingsStore): string {
  const wanted = settings?.read().market?.baseUrl?.trim();
  if (wanted) {
    const normalized = wanted.replace(/\/+$/, "");
    if (normalized !== market.baseUrl || market.baseUrlError) market.setBaseUrl(wanted);
  }
  return market.baseUrl;
}

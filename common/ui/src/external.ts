import { desktop } from "./desktop";

/**
 * 在**系统浏览器**里打开一个外部地址（http(s) / mailto）。
 *
 * 为什么需要它，而不是直接 `<a target="_blank">`：桌面壳（Electron）里 `window.open` 默认会开一个
 * 新的 Electron 窗口——一个没有地址栏、没有后退、关不掉的怪窗口。壳里必须走 `openExternal`，
 * 交给系统浏览器；浏览器里打开时本来就没有这层桥，退回 `window.open`。
 */
export function openExternal(url: string): void {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  const bridge = desktop();
  if (bridge) { void bridge.openExternal(url); return; }
  if (url.startsWith("mailto:")) window.location.href = url;
  else window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * 「这个网址能不能放进抽屉的 iframe 里」——服务端探测，唯一判定点。
 *
 * 为什么要探测：被对方拒框（`X-Frame-Options: DENY/SAMEORIGIN`、CSP `frame-ancestors`）时，**浏览器
 * 不给我们任何信号**——`iframe.onload` 照样立刻触发，内容是一张跨源空白页，`contentDocument` 也读不到。
 * 2026-11-29 实测：嵌本平台自己（`frame-ancestors 'none'`）时 `load` 36ms 就来了，界面只能干等 6 秒
 * 再猜"可能被拒了"（`PreviewDrawer` 的 `slow`）。所以判定必须发生在**发请求这一侧**：看一眼响应头。
 *
 * 判定只看响应头，不读正文（流在这里就取消掉）：大文件、视频流都只是一次 HEAD 级别的成本。
 * 拿不准时**一律判可嵌**——误判成"不能嵌"会把本来能看的页面推到新标签，比多等一次空白更糟。
 */

/** 探测超时：这是用户点了链接之后的同步等待，宁可判可嵌也不能让抽屉卡住。 */
const PROBE_TIMEOUT_MS = 4000;

export interface EmbedCheck {
  /** `true` = 可以进抽屉；`false` = 有明确证据说明它拒绝被嵌。 */
  embeddable: boolean;
  /** 判定依据，进日志与测试断言用（不给界面）。 */
  reason: string;
}

/** `X-Frame-Options` → 是否拒框。`ALLOW-FROM` 已被主流浏览器废弃，当"没说"处理。 */
export function xfoRefuses(value: string | null | undefined): boolean {
  if (!value) return false;
  const token = value.split(",")[0]!.trim().toLowerCase();
  return token === "deny" || token === "sameorigin";
}

/** CSP 的 `frame-ancestors` → 是否拒框。`'self'` / 具体来源都算拒（我们不是它的来源）。 */
export function frameAncestorsRefuses(csp: string | null | undefined): boolean {
  if (!csp) return false;
  for (const raw of csp.split(";")) {
    const parts = raw.trim().split(/\s+/);
    if (parts[0]?.toLowerCase() !== "frame-ancestors") continue;
    const sources = parts.slice(1);
    // 空来源 = `frame-ancestors;`，按规范等价于 'none'。
    if (sources.length === 0) return true;
    return !sources.some((source) => source === "*" || /^https?:$/.test(source.toLowerCase()));
  }
  return false;
}

/** 纯函数部分：从响应头判可嵌性。探测不到（异常、超时、无头响应）时返回 `null` 让调用方保守处理。 */
export function embedVerdict(headers: { get(name: string): string | null }): EmbedCheck | null {
  const xfo = headers.get("x-frame-options");
  if (xfoRefuses(xfo)) return { embeddable: false, reason: `x-frame-options: ${xfo}` };
  const csp = headers.get("content-security-policy");
  if (frameAncestorsRefuses(csp)) return { embeddable: false, reason: "csp frame-ancestors" };
  if (xfo === null && csp === null) return null;
  return { embeddable: true, reason: "headers allow framing" };
}

/**
 * 探一次远端响应头。只接受 http(s)；任何失败都返回 `embeddable: true`（见文件头的保守原则）。
 */
export async function checkEmbeddable(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<EmbedCheck> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { embeddable: true, reason: "not a url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { embeddable: true, reason: "not http(s)" };
  try {
    const response = await fetch(parsed, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": "proto-agent/embed-probe", accept: "text/html,*/*;q=0.5" },
    });
    // 正文不要：判定只看头。取消流，别为一个探测把整页下载下来。
    await response.body?.cancel().catch(() => undefined);
    return embedVerdict(response.headers) ?? { embeddable: true, reason: `no framing headers (${response.status})` };
  } catch (error) {
    return { embeddable: true, reason: `probe failed: ${(error as Error).name}` };
  }
}

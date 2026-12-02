import { FEEDBACK_REMOTE_URL } from "./product-meta";
import { currentLocale, translate, type MsgKey } from "./i18n";

/**
 * 反馈提交：**远程优先，本地兜底**。
 *
 * - 远程 = 产品方的正式接收端（契约冻结于 2026-10-22，见 `docs/feedback-design.md`）：用户联网时
 *   反馈直达产品侧，才真的有人看得到。
 * - 本地 = 平台自己的 `POST /api/feedback`：远程不可用（断网、502、域名未就绪）时落本机数据目录，
 *   并保留编号；界面明确告诉用户「已保存在本机」，不假装已送达。
 *
 * 远程响应不统一（`201 {id}`、蜜罐 `200 {ok}`、413 可能是 Nginx 的 HTML），所以这里**只按状态码
 * 判定**，错误文案由调用方给，不假设响应体是 JSON。
 */

export interface FeedbackReceipt {
  /** 远程兜底被静默丢弃（蜜罐/过快）时为 null。 */
  id: string | null;
  /** true = 已发送到产品方服务器；false = 只保存在本机。 */
  remote: boolean;
}

export class FeedbackError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "FeedbackError";
  }
}

const TIMEOUT_MS = 120_000;

/** 单次提交的幂等键：同一次点击的重试复用同一个，新提交重新生成。 */
export function newClientRequestId(): string {
  const uuid = (globalThis.crypto as Crypto | undefined)?.randomUUID?.();
  return uuid ?? `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function errorText(status: number): string {
  const key: MsgKey = status === 400 || status === 403 || status === 413 || status === 429 || status === 507 || status === 502 || status === 503
    ? `feedback.error.${status}`
    : "feedback.error.default";
  return translate(currentLocale(), key);
}

async function post(url: string, form: FormData): Promise<{ id: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { method: "POST", body: form, signal: controller.signal });
    if (!response.ok) throw new FeedbackError(errorText(response.status), response.status);
    const payload = (await response.json().catch(() => null)) as { id?: string; data?: { id?: string } } | null;
    return { id: payload?.id ?? payload?.data?.id ?? null };
  } finally {
    clearTimeout(timer);
  }
}

/** 提交一次反馈。先远程，失败再落本机；两条都失败才抛。 */
export async function submitFeedback(form: FormData): Promise<FeedbackReceipt> {
  try {
    return { id: (await post(FEEDBACK_REMOTE_URL, form)).id, remote: true };
  } catch (remoteError) {
    // 远程的任何失败都值得再试本地：能落本机就不算把用户的话丢了。
    try {
      return { id: (await post("/api/feedback", form)).id, remote: false };
    } catch (localError) {
      // 远程是 4xx（内容本身不合格）时，本地几乎必然同样拒绝；报远程那句更有意义。
      const remoteStatus = remoteError instanceof FeedbackError ? remoteError.status : 0;
      if (remoteStatus >= 400 && remoteStatus < 500) throw remoteError;
      void localError;
      throw new FeedbackError(translate(currentLocale(), "feedback.error.network"), 0);
    }
  }
}

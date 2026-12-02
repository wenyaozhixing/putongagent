/**
 * 微信「扫码绑定」——用微信扫一下，把 bot_id 与 token 拿到手，不用手抄密钥。
 *
 * 协议（同一个 ilink 网关，无需鉴权，因为是"还没登录"的状态）：
 *
 *   GET /ilink/bot/get_bot_qrcode?bot_type=3     → { qrcode, qrcode_img_content }
 *   GET /ilink/bot/get_qrcode_status?qrcode=…    → { status: wait|scaned|confirmed|expired,
 *                                                    bot_token, ilink_bot_id, baseurl, ilink_user_id }
 *
 * 扫码成功后 `ilink_user_id` 就是扫码人自己 —— 顺手写进私聊白名单，正好解开
 * "空白名单 = 谁都进不来 = 永远拿不到 openid" 的死结（与 QQ 扫码同一个套路）。
 *
 * 和 QQ 的扫码一样：会话只在内存里，密钥只往服务端流，`view()` 里没有它。
 */
import { randomBytes } from "node:crypto";
import type { QrBindService, QrCredentials, QrSessionView, QrState } from "./types.js";
import { WEIXIN_DEFAULT_BASE_URL } from "./weixin.js";

const POLL_INTERVAL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * 查状态是个长轮询：微信会把请求挂住，直到"扫码状态变了"或者它自己超时。
 * 所以这里不能按短请求超时（15s）算——超了就白重发一次，白重发又得重排。
 */
const STATUS_TIMEOUT_MS = 35_000;
/** 一张码最长等 10 分钟；过期就换一张，最多换 3 次。 */
const SESSION_TTL_MS = 10 * 60_000;
const MAX_REFRESH = 3;

interface Session {
  id: string;
  qrcode: string;
  url: string;
  state: QrState;
  refreshes: number;
  credentials?: QrCredentials;
  error?: string;
  controller: AbortController;
  timer?: NodeJS.Timeout;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 一次扫码会话表。只在内存里：扫码是一次性交互，重启后重扫即可。 */
export class WeixinQrLoginService implements QrBindService {
  private readonly sessions = new Map<string, Session>();

  /** `intervalMs` 只给测试用：生产就是 2s，快慢不影响协议正确性。 */
  constructor(private readonly intervalMs: number = POLL_INTERVAL_MS, private readonly baseUrl: string = WEIXIN_DEFAULT_BASE_URL) {}

  private async get<T>(path: string, signal?: AbortSignal, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<T> {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    const response = await fetch(`${this.baseUrl.replace(/\/+$/, "")}${path}`, { method: "GET", signal: AbortSignal.any(signals) });
    if (!response.ok) throw new Error(`微信网关 HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  async start(): Promise<QrSessionView> {
    let code: { qrcode?: string; qrcode_img_content?: string };
    try {
      code = await this.get<{ qrcode?: string; qrcode_img_content?: string }>("/ilink/bot/get_bot_qrcode?bot_type=3");
    } catch (error) {
      throw new Error(`获取二维码失败：${describe(error)}`);
    }
    if (!code.qrcode || !code.qrcode_img_content) throw new Error("微信网关没有返回二维码");

    const id = randomBytes(12).toString("hex");
    const session: Session = {
      id,
      qrcode: code.qrcode,
      url: code.qrcode_img_content,
      state: "pending",
      refreshes: 0,
      controller: new AbortController(),
    };
    // 定时器 unref：一个没人管的扫码会话不该拖着进程不退出。
    session.timer = setTimeout(() => this.#fail(session, "二维码已超时，请重新扫码"), SESSION_TTL_MS);
    session.timer.unref?.();
    this.sessions.set(id, session);
    void this.#poll(session);
    return this.#view(session);
  }

  view(id: string): QrSessionView | undefined {
    const session = this.sessions.get(id);
    return session ? this.#view(session) : undefined;
  }

  credentials(id: string): QrCredentials | undefined {
    return this.sessions.get(id)?.credentials;
  }

  cancel(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.controller.abort();
    if (session.timer) clearTimeout(session.timer);
    this.sessions.delete(id);
  }

  close(): void {
    for (const id of [...this.sessions.keys()]) this.cancel(id);
  }

  // ──────────────────────────── 内部 ──────────────────────────── //

  #view(session: Session): QrSessionView {
    return {
      id: session.id,
      state: session.state,
      ...(session.state === "pending" ? { url: session.url } : {}),
      ...(session.credentials ? { appId: session.credentials.appId } : {}),
      ...(session.credentials?.userOpenid ? { userOpenid: session.credentials.userOpenid } : {}),
      ...(session.error ? { error: session.error } : {}),
    };
  }

  #fail(session: Session, reason: string): void {
    session.state = "failed";
    session.error = reason;
    session.controller.abort();
    if (session.timer) clearTimeout(session.timer);
  }

  async #poll(session: Session): Promise<void> {
    const signal = session.controller.signal;
    for (;;) {
      if (signal.aborted) return;

      let response: { status?: string; bot_token?: string; ilink_bot_id?: string; baseurl?: string; ilink_user_id?: string };
      try {
        response = await this.get(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.qrcode)}`, signal, STATUS_TIMEOUT_MS);
      } catch (error) {
        if (signal.aborted) return;
        // 单次网络抖动不算失败：睡一觉再来。
        if (!(await this.#sleep(signal))) return;
        continue;
      }

      if (response.status === "confirmed") {
        if (!response.bot_token || !response.ilink_bot_id) {
          this.#fail(session, "扫码结果里缺少 bot token 或 bot id");
          return;
        }
        session.credentials = {
          appId: response.ilink_bot_id,
          appSecret: response.bot_token,
          ...(response.ilink_user_id ? { userOpenid: response.ilink_user_id } : {}),
          ...(response.baseurl ? { baseUrl: response.baseurl } : {}),
        };
        session.state = "ready";
        if (session.timer) clearTimeout(session.timer);
        return;
      }

      if (response.status === "expired") {
        // 码过期不是失败：换一张新码继续等（新 url 会在下一次 view() 里给 UI 重渲染）。
        if (session.refreshes >= MAX_REFRESH) {
          this.#fail(session, "二维码多次过期，请重新扫码");
          return;
        }
        try {
          const code = await this.get<{ qrcode?: string; qrcode_img_content?: string }>("/ilink/bot/get_bot_qrcode?bot_type=3", signal);
          if (!code.qrcode || !code.qrcode_img_content) throw new Error("没有返回二维码");
          session.qrcode = code.qrcode;
          session.url = code.qrcode_img_content;
          session.refreshes += 1;
        } catch (error) {
          if (!signal.aborted) this.#fail(session, `刷新二维码失败：${describe(error)}`);
          return;
        }
      }

      if (!(await this.#sleep(signal))) return;
    }
  }

  /** 可被取消的 sleep；被取消返回 false。 */
  async #sleep(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(true); }, this.intervalMs);
      const onAbort = (): void => { clearTimeout(timer); resolve(false); };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * QQ 机器人「扫码绑定」——用手机 QQ 扫一下就拿到 AppID/AppSecret，不用手抄密钥。
 *
 * 协议是腾讯官方的三步（`@tencent-connect/qqbot-connector` 里就是这三步，这里自己实现，
 * 免得为 60 行代码引一个 UNLICENSED 的包进发行版）：
 *
 *   1. POST https://q.qq.com/lite/create_bind_task  { key }        → { task_id }
 *      `key` 是本次会话的 AES-256-GCM 密钥（base64，32 字节），**只存在内存里**：
 *      腾讯用它把 AppSecret 加密回传，密钥本身从不上网。
 *   2. 手机 QQ 扫 https://q.qq.com/qqbot/openclaw/connect.html?task_id=… 确认绑定。
 *   3. POST https://q.qq.com/lite/poll_bind_result  { task_id }
 *      → { status: 1 待扫 / 2 完成 / 3 过期, bot_appid, bot_encrypt_secret, user_openid }
 *
 * 扫码成功后拿到的 `userOpenid` 就是**扫码人在这台机器人下的私聊 openid** —— 顺手写进私聊
 * 白名单，正好解开"空白名单 = 谁都进不来 = 永远拿不到 openid"的死结。
 *
 * AppSecret 只活在服务端内存里：`view()` 给 UI 看的字段里没有它，创建渠道时由服务端自己取。
 */
import { createDecipheriv, randomBytes } from "node:crypto";
import type { QrBindService, QrCredentials, QrSessionView, QrState } from "./types.js";

const BIND_HOST = "q.qq.com";
const CONNECT_PAGE = "/qqbot/openclaw/connect.html";
/** 轮询间隔与单请求超时：照抄腾讯 SDK 的 2s；超时短一点，卡住也只是这一轮重试。 */
const POLL_INTERVAL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** 一张二维码最长等 10 分钟，之后会话作废（内存不留垃圾）。 */
const SESSION_TTL_MS = 10 * 60_000;

/** QQ 侧 poll 状态：0 无 / 1 待扫 / 2 已完成 / 3 已过期。 */
const BindStatus = { NONE: 0, PENDING: 1, COMPLETED: 2, EXPIRED: 3 } as const;

/**
 * 扫码页上的"接入方"标识。留空 = 显示为「第三方机器人」；
 * 要显示自家平台名需要走腾讯商务（见 connector README），所以默认不动它。
 */
const QR_SOURCE = "";

export type { QrCredentials, QrSessionView, QrState };

interface PollResult {
  status: number;
  botAppId: string;
  botEncryptSecret: string;
  userOpenid?: string;
}

interface Session {
  id: string;
  /** 本次会话的 AES 密钥（base64），腾讯拿它加密回传 AppSecret。 */
  key: string;
  taskId: string;
  url: string;
  state: QrState;
  credentials?: QrCredentials;
  error?: string;
  controller: AbortController;
  timer?: NodeJS.Timeout;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 解腾讯回传的 AppSecret。
 *
 * 密文布局：`iv(12) || ciphertext || tag(16)`，算法 aes-256-gcm，密钥是建任务时我们自己生成的 `key`。
 * 解不开就是解不开——不要把密文当密钥用，那只会得到一个连不上的渠道。
 */
export function decryptSecret(sealed: string, key: string): string {
  const keyBytes = Buffer.from(key, "base64");
  const payload = Buffer.from(sealed, "base64");
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(payload.length - 16);
  const body = payload.subarray(12, payload.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", keyBytes, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

/** 手机 QQ 要扫的那个地址。 */
export function buildConnectUrl(taskId: string, source = QR_SOURCE): string {
  return `https://${BIND_HOST}${CONNECT_PAGE}?task_id=${encodeURIComponent(taskId)}&source=${encodeURIComponent(source)}&_wv=2`;
}

async function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
  if (signal) signals.push(signal);
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any(signals),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return (await response.json()) as Record<string, unknown>;
}

/** 建一个绑定任务。`key` 由调用方生成并留在内存里（解密 AppSecret 要用）。 */
export async function createBindTask(key: string, signal?: AbortSignal): Promise<string> {
  const response = await postJson(`https://${BIND_HOST}/lite/create_bind_task`, { key }, signal);
  if (response.retcode !== 0) throw new Error(String(response.msg ?? "create_bind_task 失败"));
  const taskId = (response.data as Record<string, unknown> | undefined)?.task_id;
  if (typeof taskId !== "string" || !taskId) throw new Error("create_bind_task 没有返回 task_id");
  return taskId;
}

/** 查一次绑定结果。 */
export async function pollBindResult(taskId: string, signal?: AbortSignal): Promise<PollResult> {
  const response = await postJson(`https://${BIND_HOST}/lite/poll_bind_result`, { task_id: taskId }, signal);
  if (response.retcode !== 0) throw new Error(String(response.msg ?? "poll_bind_result 失败"));
  const data = (response.data ?? {}) as Record<string, unknown>;
  return {
    status: Number(data.status ?? BindStatus.NONE),
    botAppId: String(data.bot_appid ?? ""),
    botEncryptSecret: String(data.bot_encrypt_secret ?? ""),
    ...(typeof data.user_openid === "string" && data.user_openid ? { userOpenid: data.user_openid } : {}),
  };
}

/**
 * 扫码会话表。**只在内存里**：扫码是一次性的交互过程，重启后重扫即可，没有落盘的意义。
 *
 * 生命周期：`start()` 建会话并起一个后台轮询（2s 一次，直到扫成/过期/取消/超时）。
 * UI 轮询 `view()` 看进度，扫码成功后拿 `credentials()` 里的凭据去建渠道，然后 `cancel()`。
 */
export class QrLoginService implements QrBindService {
  private readonly sessions = new Map<string, Session>();

  /** `intervalMs` 只给测试用：生产就是 2s，快慢不影响协议正确性。 */
  constructor(private readonly intervalMs: number = POLL_INTERVAL_MS) {}

  /** 开始一次扫码。返回二维码；网络不通就抛错（让用户看到真实原因，别显示一张永远扫不动的码）。 */
  async start(): Promise<QrSessionView> {
    const key = randomBytes(32).toString("base64");
    let taskId: string;
    try {
      taskId = await createBindTask(key);
    } catch (error) {
      throw new Error(`获取绑定任务失败：${describe(error)}`);
    }
    const id = randomBytes(12).toString("hex");
    const session: Session = {
      id,
      key,
      taskId,
      url: buildConnectUrl(taskId),
      state: "pending",
      controller: new AbortController(),
    };
    // 定时器 unref：一个没人管的扫码会话不该拖着进程不退出。
    session.timer = setTimeout(() => this.#expire(session), SESSION_TTL_MS);
    session.timer.unref?.();
    this.sessions.set(id, session);
    void this.#poll(session);
    return this.#view(session);
  }

  /** 当前进度。未知 id 返回 undefined。 */
  view(id: string): QrSessionView | undefined {
    const session = this.sessions.get(id);
    return session ? this.#view(session) : undefined;
  }

  /** 扫码成功后的凭据（含 appSecret）。**只给服务端自己用**，不要放进任何 API 响应。 */
  credentials(id: string): QrCredentials | undefined {
    return this.sessions.get(id)?.credentials;
  }

  /** 结束并忘掉一个会话（建完渠道、用户取消、关页面都走这里）。 */
  cancel(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.controller.abort();
    if (session.timer) clearTimeout(session.timer);
    this.sessions.delete(id);
  }

  /** 停掉全部会话（服务关闭/测试收尾）。 */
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

  #expire(session: Session): void {
    if (session.state === "pending") this.#fail(session, "二维码已超时，请重新扫码");
  }

  async #poll(session: Session): Promise<void> {
    const signal = session.controller.signal;
    for (;;) {
      if (signal.aborted) return;

      let result: PollResult;
      try {
        result = await pollBindResult(session.taskId, signal);
      } catch (error) {
        if (signal.aborted) return;
        // 单次网络抖动不算失败：睡一觉再来（腾讯 SDK 也是这个口径）。
        if (!(await this.#sleep(signal))) return;
        continue;
      }

      if (result.status === BindStatus.COMPLETED) {
        const appId = appIdFrom(result);
        try {
          if (!appId) throw new Error("绑定结果里没有 AppID");
          session.credentials = {
            appId,
            appSecret: decryptSecret(result.botEncryptSecret, session.key),
            ...(result.userOpenid ? { userOpenid: result.userOpenid } : {}),
          };
          session.state = "ready";
        } catch (error) {
          this.#fail(session, `读取扫码结果失败：${describe(error)}`);
          return;
        }
        if (session.timer) clearTimeout(session.timer);
        return;
      }

      if (result.status === BindStatus.EXPIRED) {
        // 码过期不是失败：换一张新码继续等（新 url 会在下一次 view() 里给 UI 重新渲染）。
        try {
          const key = session.key;
          session.taskId = await createBindTask(key, signal);
          session.url = buildConnectUrl(session.taskId);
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

/** 绑定结果里的 AppID。腾讯给的是字符串数字，空串表示没拿到。 */
function appIdFrom(result: PollResult): string {
  return result.botAppId && result.botAppId !== "0" ? result.botAppId : "";
}

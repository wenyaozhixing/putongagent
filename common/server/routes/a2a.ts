import { ApiError, readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";
import { A2aError, resolveA2aAgent, sendA2aMessage, type A2aSendInput } from "../../engine/a2a/client.js";

/**
 * A2A **出站**接口：让平台（UI / Agent / 脚本）发现并调用**外部** A2A Agent。
 *
 * 只做出站——不注册任何入站端点、不暴露本平台 Agent，所以没有对外监听面。入站（把某个 Agent
 * 暴露成 A2A 端点）是后续独立阶段，需要单独的鉴权与白名单设计，不在这里开。
 *
 * 两条路由都要求一个 `url`（外部 Agent 的站点根或卡片地址）：
 *  - `POST /api/a2a/card`  只做发现，回显解析出的 endpoint 与 Agent Card（给 UI 预览用）。
 *  - `POST /api/a2a/send`  发一条文本消息，返回终态、文本与 artifacts。
 *
 * `deps` 目前用不到，保留参数以和其它路由工厂签名一致，方便日后接入配置。
 */
export function createA2aRoutes(_deps?: ApiDependencies): Route[] {
  return [
    {
      method: "POST",
      path: "/api/a2a/card",
      handler: async ({ request }) => {
        const body = await readJson(request);
        const url = requireUrl(body.url);
        return await toApiError(async () => {
          const resolved = await resolveA2aAgent(url, readOptions(body, "card"));
          return { endpoint: resolved.endpoint, card: resolved.card };
        });
      },
    },
    {
      method: "POST",
      path: "/api/a2a/send",
      handler: async ({ request }) => {
        const body = await readJson(request);
        const url = requireUrl(body.url);
        if (typeof body.text !== "string" || !body.text.trim()) throw new ApiError(400, "text 不能为空");
        return await toApiError(async () => {
          const resolved = await resolveA2aAgent(url, readOptions(body, "send"));
          const input: A2aSendInput = { text: body.text as string, ...readOptions(body, "send") };
          if (typeof body.contextId === "string" && body.contextId) input.contextId = body.contextId;
          if (typeof body.messageId === "string" && body.messageId) input.messageId = body.messageId;
          const result = await sendA2aMessage(resolved.endpoint, input);
          return { ...result, agentName: resolved.card.name ?? null };
        });
      },
    },
  ];
}

function requireUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new ApiError(400, "url 不能为空");
  return value.trim();
}

function readOptions(body: Record<string, unknown>, phase: "card" | "send") {
  const options: { timeoutMs?: number; totalTimeoutMs?: number; pollIntervalMs?: number; token?: string } = {};
  for (const key of ["timeoutMs", "totalTimeoutMs", "pollIntervalMs"] as const) {
    if (body[key] === undefined) continue;
    const value = Number(body[key]);
    if (!Number.isFinite(value) || value <= 0) throw new ApiError(400, `${key} 必须是正数`);
    options[key] = value;
  }
  if (typeof body.token === "string" && body.token) options.token = body.token;
  // 卡片发现与消息发送共用超时；轮询相关只对 send 有意义。
  if (phase === "card") return { timeoutMs: options.timeoutMs };
  return options;
}

/** A2A 协议层的失败是**上游**问题，按 502 回，别让调用方以为是本平台 500。 */
async function toApiError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof A2aError) throw new ApiError(502, error.message);
    throw error;
  }
}

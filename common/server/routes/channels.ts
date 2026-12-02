import { randomUUID } from "node:crypto";
import { ApiError, readJson } from "../http.js";
import type { Route } from "../router.js";
import type { AgentRepository } from "../../engine/agent/repository.js";
import type { ChannelManager } from "../../engine/channel/manager.js";
import type { Channel, ChannelKind, ChannelScopePolicy, ChannelStore, QrBindService, QrCredentials } from "../../engine/channel/types.js";
import { validateAccount } from "../../engine/channel/validate.js";
import { ChannelQrRegistry } from "../../engine/channel/qr-registry.js";
import { QrLoginService } from "../../engine/channel/qr.js";
import { WeixinQrLoginService } from "../../engine/channel/weixin-qr.js";

export interface ChannelRouteDeps {
  channelManager: ChannelManager;
  channelStore: ChannelStore;
  agents: AgentRepository;
  /** 扫码会话表。缺省自建一个——测试不必为了跑通接口去连腾讯/微信。 */
  qrLogin?: QrBindService;
}

/**
 * 把扫码人本人加进私聊白名单。
 *
 * 扫码的人就是这台机器人的主人，而**只有他能帮我们拿到自己的 openid**：空白名单下一条消息都进不来，
 * 白名单又等着 openid——扫码是唯一能一次解开这个死结的地方。open 模式不用管，它本来就放行。
 */
function withOwner(policy: ChannelScopePolicy, openid: string): ChannelScopePolicy {
  if (policy.mode !== "allowlist" || policy.allow.includes(openid)) return policy;
  return { ...policy, allow: [...policy.allow, openid] };
}

/**
 * 对外形状：**不带 appSecret**，只报"有没有"。密钥进了平台就该只出不进——UI 不需要读回它，
 * 读回来也只会多一份泄漏面。要换密钥就整体重填。
 */
type ChannelView = Omit<Channel, "appSecret"> & { hasSecret: boolean };

function view(channel: Channel): ChannelView {
  const { appSecret, ...rest } = channel;
  return { ...rest, hasSecret: Boolean(appSecret) };
}

/** 字符串字段：有就给 trim 后的值，没有就给 undefined（PATCH 里表示"不改"）。 */
function text(data: Record<string, unknown>, key: string): string | undefined {
  return typeof data[key] === "string" ? (data[key] as string).trim() : undefined;
}

/** 渠道类型：不传就是 qqbot（老 UI 不带这个字段，别把它的请求打成 400）。 */
function parseKind(raw: unknown): ChannelKind {
  const kind = raw === undefined || raw === null || raw === "" ? "qqbot" : raw;
  if (kind !== "qqbot" && kind !== "feishu" && kind !== "weixin") throw new ApiError(400, `不支持的渠道类型：${String(raw)}`);
  return kind;
}

/**
 * 渠道 API。
 *
 * 与定时任务同构：API 仍是 UI 的入口，但**不再是唯一写入口**——定义写进 `channels.json` 后由
 * `channelManager.reconcile()` 生效，所以任何写者（本 API、手改文件、Agent）走的是同一条路。
 */
export function createChannelRoutes(deps: ChannelRouteDeps): Route[] {
  const qrLogin = deps.qrLogin ?? new ChannelQrRegistry({ qqbot: new QrLoginService(), weixin: new WeixinQrLoginService() });

  /** 从扫码会话里取凭据。还没扫完就当场报清楚，不要存下一个连不上的渠道。 */
  const fromQr = (id: string): QrCredentials => {
    const credentials = qrLogin.credentials(id);
    if (credentials) return credentials;
    const session = qrLogin.view(id);
    if (!session) throw new ApiError(400, "扫码会话不存在或已失效，请重新扫码");
    throw new ApiError(400, session.state === "pending" ? "还没扫码完成：请用扫码的 App 扫完二维码再保存" : session.error ?? "扫码失败，请重新扫码");
  };

  const requireAgent = async (name: string): Promise<void> => {
    // 未知 Agent 必须当场报错：存下一个永远找不到 Agent 的渠道，等于给用户一个"看起来配好了但没人回话"的黑洞。
    await deps.agents.load(name);
  };

  const findView = async (id: string): Promise<ChannelView> => {
    const channel = (await deps.channelManager.views()).find((entry) => entry.id === id);
    if (!channel) throw new ApiError(404, `Channel not found: ${id}`);
    return view(channel);
  };

  return [
    // GET /api/channels — 定义 + 运行状态
    {
      method: "GET",
      path: "/api/channels",
      handler: async () => (await deps.channelManager.views()).map(view),
    },

    // POST /api/channels/qr — 开始一次扫码绑定，返回要显示给用户扫的二维码
    {
      method: "POST",
      path: "/api/channels/qr",
      handler: async ({ request }) => {
        const data = await readJson(request);
        return qrLogin.start(parseKind(data.kind));
      },
    },

    // GET /api/channels/qr/:id — 扫码进度（轮询）。**不含 appSecret**。
    {
      method: "GET",
      path: "/api/channels/qr/:id",
      handler: async ({ params }) => {
        const session = qrLogin.view(params.id!);
        if (!session) throw new ApiError(404, "扫码会话不存在或已失效");
        return session;
      },
    },

    // DELETE /api/channels/qr/:id — 取消扫码（关掉二维码弹层时调）
    {
      method: "DELETE",
      path: "/api/channels/qr/:id",
      handler: async ({ params }) => {
        qrLogin.cancel(params.id!);
        return { cancelled: params.id! };
      },
    },

    // POST /api/channels — 新建一个渠道账号
    {
      method: "POST",
      path: "/api/channels",
      status: 201,
      handler: async ({ request }) => {
        const data = await readJson(request);
        const agent = text(data, "agent");
        if (agent) await requireAgent(agent);
        // 扫码拿到的凭据由服务端填入：UI 只带 qrId，密钥不进浏览器、也不出现在任何响应里。
        const qrId = text(data, "qrId");
        const scanned = qrId ? fromQr(qrId) : undefined;
        const result = validateAccount({
          ...data,
          ...(scanned ? { appId: scanned.appId, appSecret: scanned.appSecret, ...(scanned.baseUrl ? { baseUrl: scanned.baseUrl } : {}) } : {}),
          id: text(data, "id") ?? randomUUID(),
          kind: parseKind(data.kind),
        });
        if (!result.ok) throw new ApiError(400, result.reason);
        if (!result.account.appSecret) throw new ApiError(400, result.account.kind === "feishu" ? "appSecret 必填" : "密钥必填（也可以点「扫码」让手机扫一下自动获取）");
        const account = scanned?.userOpenid
          ? { ...result.account, dm: withOwner(result.account.dm, scanned.userOpenid) }
          : result.account;
        await deps.channelStore.create(account);
        if (qrId) qrLogin.cancel(qrId);
        await deps.channelManager.reconcile();
        return findView(account.id);
      },
    },

    // PATCH /api/channels/:id — 只改传进来的字段；appSecret 缺省表示"保持原样"
    {
      method: "PATCH",
      path: "/api/channels/:id",
      handler: async ({ request, params }) => {
        const id = params.id!;
        const existing = await deps.channelStore.get(id);
        if (!existing) throw new ApiError(404, `Channel not found: ${id}`);

        const data = await readJson(request);
        const merged: Record<string, unknown> = { ...existing };
        for (const key of ["name", "appId", "appSecret", "agent"] as const) {
          const value = text(data, key);
          if (value !== undefined) merged[key] = value;
        }
        if (data.enabled !== undefined) {
          if (typeof data.enabled !== "boolean") throw new ApiError(400, "enabled 必须是布尔值");
          merged.enabled = data.enabled;
        }
        if (data.requireMentionInGroup !== undefined) {
          if (typeof data.requireMentionInGroup !== "boolean") throw new ApiError(400, "requireMentionInGroup 必须是布尔值");
          merged.requireMentionInGroup = data.requireMentionInGroup;
        }
        if (data.rateLimitPerMinute !== undefined) merged.rateLimitPerMinute = data.rateLimitPerMinute;
        // 轮换策略整体替换（不逐字段合并）：UI 每次都会把完整的一份发上来，
        // 逐字段合并会让"关掉某条触发"变成"改不掉"。校验器负责补默认值与拒绝坏值。
        if (data.rotation !== undefined) merged.rotation = data.rotation;
        if (data.dm !== undefined) merged.dm = data.dm;
        if (data.group !== undefined) merged.group = data.group;

        // 扫码换绑：用新扫到的 AppID/AppSecret 覆盖旧的那对（这就是"换个机器人接上"）。
        const qrId = text(data, "qrId");
        const scanned = qrId ? fromQr(qrId) : undefined;
        if (scanned) {
          merged.appId = scanned.appId;
          merged.appSecret = scanned.appSecret;
          if (scanned.baseUrl) merged.baseUrl = scanned.baseUrl;
        }

        const result = validateAccount(merged);
        if (!result.ok) throw new ApiError(400, result.reason);
        if (typeof merged.agent === "string") await requireAgent(result.account.agent);
        const account = scanned?.userOpenid
          ? { ...result.account, dm: withOwner(result.account.dm, scanned.userOpenid) }
          : result.account;
        await deps.channelStore.update(account);
        if (qrId) qrLogin.cancel(qrId);
        await deps.channelManager.reconcile();
        return findView(id);
      },
    },

    // DELETE /api/channels/:id — 删除渠道，并丢掉它的会话映射与适配器状态
    {
      method: "DELETE",
      path: "/api/channels/:id",
      handler: async ({ params }) => {
        const id = params.id!;
        await deps.channelManager.stopAccount(id);
        await deps.channelManager.forget(id);
        await deps.channelManager.forgetState(id);
        await deps.channelStore.remove(id);
        return { deleted: id };
      },
    },

    // POST /api/channels/:id/start | stop — 立即启停（不依赖 enabled）
    {
      method: "POST",
      path: "/api/channels/:id/start",
      handler: async ({ params }) => {
        await deps.channelManager.startAccount(params.id!);
        return findView(params.id!);
      },
    },
    {
      method: "POST",
      path: "/api/channels/:id/stop",
      handler: async ({ params }) => {
        await deps.channelManager.stopAccount(params.id!);
        return findView(params.id!);
      },
    },

    // GET /api/channels/:id/conversations — 会话键 → sessionId
    {
      method: "GET",
      path: "/api/channels/:id/conversations",
      handler: async ({ params }) => deps.channelManager.conversations(params.id!),
    },

    // DELETE /api/channels/:id/conversations[?key=...] — 忘掉一个（或全部）会话映射
    {
      method: "DELETE",
      path: "/api/channels/:id/conversations",
      handler: async ({ params, url }) => {
        const key = url.searchParams.get("key") ?? undefined;
        await deps.channelManager.forget(params.id!, key);
        return { conversations: await deps.channelManager.conversations(params.id!) };
      },
    },
  ];
}

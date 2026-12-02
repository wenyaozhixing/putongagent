import type { ChannelAccount, ChannelKind, ChannelRotationPolicy, ChannelScopePolicy } from "./types.js";

export type ChannelValidation = { ok: true; account: ChannelAccount } | { ok: false; reason: string };

const SCOPE_MODES = new Set(["open", "allowlist", "disabled"]);

/** 支持的渠道种类。写死在这里：未知 kind 必须在写入时就被拒，而不是等到启动适配器才报错。 */
const KINDS = new Set<ChannelKind>(["qqbot", "feishu", "weixin"]);

/** id 只允许 ASCII 安全字符：它会出现在文件名与 URL 里（会话映射按账号分片）。 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function normalizeScope(raw: unknown, fallback: ChannelScopePolicy, label: string): ChannelScopePolicy | string {
  if (raw === undefined || raw === null) return { ...fallback };
  if (typeof raw !== "object") return `${label} 必须是 { mode, allow } 对象`;
  const value = raw as { mode?: unknown; allow?: unknown };
  const mode = value.mode === undefined ? fallback.mode : value.mode;
  if (typeof mode !== "string" || !SCOPE_MODES.has(mode)) return `${label}.mode 只能是 open / allowlist / disabled`;
  let allow: string[] = [];
  if (value.allow !== undefined) {
    if (!Array.isArray(value.allow)) return `${label}.allow 必须是字符串数组`;
    allow = value.allow.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim());
  }
  return { mode: mode as ChannelScopePolicy["mode"], allow };
}

const DEFAULT_ROTATION_VALUES: ChannelRotationPolicy = { enabled: true, idleHours: 48, maxMessages: 80, maxTokens: 60_000, intentJudge: "rule+ai", archivePrevious: true };

/**
 * 轮换策略归一。**必须在这里收回所有字段**：`validateAccount` 只回填它认识的字段，漏一个就等于
 * 每次保存都静默丢掉用户改过的轮换配置。
 */
function normalizeRotation(raw: unknown): ChannelRotationPolicy | string {
  if (raw === undefined || raw === null) return { ...DEFAULT_ROTATION_VALUES };
  if (typeof raw !== "object") return "rotation 必须是对象";
  const value = raw as Record<string, unknown>;
  const number = (key: keyof ChannelRotationPolicy, fallback: number, max: number): number | string => {
    const input = value[key];
    if (input === undefined) return fallback;
    const parsed = Number(input);
    if (!Number.isFinite(parsed) || parsed < 0) return `rotation.${String(key)} 必须是 >= 0 的数字`;
    return Math.min(Math.trunc(parsed), max);
  };
  const idleHours = number("idleHours", DEFAULT_ROTATION_VALUES.idleHours, 24 * 365);
  if (typeof idleHours === "string") return idleHours;
  const maxMessages = number("maxMessages", DEFAULT_ROTATION_VALUES.maxMessages, 100_000);
  if (typeof maxMessages === "string") return maxMessages;
  const maxTokens = number("maxTokens", DEFAULT_ROTATION_VALUES.maxTokens, 10_000_000);
  if (typeof maxTokens === "string") return maxTokens;
  const judge = value.intentJudge === undefined ? DEFAULT_ROTATION_VALUES.intentJudge : value.intentJudge;
  if (judge !== "rule" && judge !== "rule+ai") return "rotation.intentJudge 只能是 rule / rule+ai";
  return {
    enabled: value.enabled !== false,
    idleHours,
    maxMessages,
    maxTokens,
    intentJudge: judge,
    archivePrevious: value.archivePrevious !== false,
  };
}

/**
 * 校验并规范化一个渠道账号。**宽容读取、严格写入**：读盘时只丢坏记录，API 写入时给出可读原因。
 *
 * 默认值刻意收口——私聊走空白名单、群聊 disabled：新建一个渠道不等于把 Agent 交给所有人。
 */
export function validateAccount(raw: unknown): ChannelValidation {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "渠道账号必须是对象" };
  const value = raw as Record<string, unknown>;

  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!ID_PATTERN.test(id)) return { ok: false, reason: "id 只能包含字母数字与 . _ -，且不超过 64 字符" };
  // 缺省 qqbot：老记录里没有 kind 字段，那是 QQ 时代的写法，不能因此把用户已有的渠道读丢。
  const kind = value.kind === undefined ? "qqbot" : value.kind;
  if (typeof kind !== "string" || !KINDS.has(kind as ChannelKind)) return { ok: false, reason: `不支持的渠道类型：${String(value.kind)}` };

  const baseUrl = typeof value.baseUrl === "string" ? value.baseUrl.trim() : "";

  const agent = typeof value.agent === "string" ? value.agent.trim() : "";
  if (!agent) return { ok: false, reason: "agent 必填：需要指定收到消息后由哪个 Agent 处理" };

  const appId = typeof value.appId === "string" ? value.appId.trim() : "";
  if (!appId) return { ok: false, reason: "appId 必填" };

  const appSecret = typeof value.appSecret === "string" ? value.appSecret : "";

  const dm = normalizeScope(value.dm, { mode: "allowlist", allow: [] }, "dm");
  if (typeof dm === "string") return { ok: false, reason: dm };
  const group = normalizeScope(value.group, { mode: "disabled", allow: [] }, "group");
  if (typeof group === "string") return { ok: false, reason: group };

  const rate = value.rateLimitPerMinute === undefined ? 6 : Number(value.rateLimitPerMinute);
  if (!Number.isFinite(rate) || rate < 0) return { ok: false, reason: "rateLimitPerMinute 必须是 >= 0 的数字" };

  const rotation = normalizeRotation(value.rotation);
  if (typeof rotation === "string") return { ok: false, reason: rotation };

  return {
    ok: true,
    account: {
      id,
      kind: kind as ChannelKind,
      name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : id,
      enabled: value.enabled !== false,
      appId,
      appSecret,
      agent,
      dm,
      group,
      ...(baseUrl ? { baseUrl } : {}),
      requireMentionInGroup: value.requireMentionInGroup !== false,
      rateLimitPerMinute: Math.min(Math.trunc(rate), 600),
      rotation,
      createdAt: typeof value.createdAt === "string" && value.createdAt ? value.createdAt : new Date().toISOString(),
    },
  };
}

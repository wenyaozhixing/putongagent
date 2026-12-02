/**
 * 渠道准入判定——"这条消息该不该进平台"。
 *
 * QQ 把这套逻辑交给官方 SDK 的 `accessPolicy` / `mentionGate` 中间件；飞书、微信没有这样的中间件，
 * 所以判定得由适配器自己做。与其每个适配器各写一遍（然后各漏一处），不如把规则放这里，适配器只负责
 * 把平台侧的身份从事件里抠出来（{@link ScopeProbe}）。
 *
 * 判定的默认方向是**收口**：私聊走白名单，群聊默认关着；白名单为空就是谁都进不来。
 */
import type { ChannelAccount, ChannelScopePolicy } from "./types.js";

/** 一条消息的准入信息。适配器解析事件后交给 {@link allowInbound}。 */
export interface ScopeProbe {
  scope: "dm" | "group";
  /** 平台侧身份：私聊是发送者 openid，群聊是群 openid。 */
  id: string;
  /** 群聊里这条消息是否 @ 了机器人。私聊忽略；`undefined` 表示适配器不判断（视为已 @）。 */
  mentionedBot?: boolean;
}

/** 单条策略的放行判定。`*` 在白名单里表示不限。 */
export function scopeAllows(policy: ChannelScopePolicy, id: string): boolean {
  if (policy.mode === "disabled") return false;
  if (policy.mode === "open") return true;
  return policy.allow.includes("*") || policy.allow.includes(id);
}

/**
 * 默认收口：群聊要过群白名单，且（开启时）必须 @ 机器人；私聊只过私聊白名单。
 *
 * 没有 `id` 的消息一律不放行："拿不到是谁发的"不等于"谁都可以"。
 */
export function allowInbound(account: ChannelAccount, probe: ScopeProbe): boolean {
  if (!probe.id) return false;
  if (probe.scope === "group") {
    if (account.requireMentionInGroup && probe.mentionedBot === false) return false;
    return scopeAllows(account.group, probe.id);
  }
  return scopeAllows(account.dm, probe.id);
}

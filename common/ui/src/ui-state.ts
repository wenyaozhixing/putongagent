/**
 * 工作区记忆：URL 说得清「现在在哪」，说不清「还开着哪些 tab」。
 *
 * 这两件事必须分开，否则就是两个真相源：
 *   - **现在在哪** → URL（`route.ts`），刷新 / 后退 / 深链天然一致；
 *   - **开着哪些 tab、每个 tab 停在哪个会话** → 这份记忆，只用于「切回去时回到原处」。
 *
 * 存 sessionStorage 而不是 localStorage：它是 **per-tab** 的，两个平台窗口各记各的，
 * 不会互相覆盖（用 localStorage 才会串台）。读的时候一律容错 + 带版本号，
 * 免得旧结构或坏数据把一个可用性补丁变成新的崩溃点。
 *
 * 这里只做纯逻辑，不碰 `sessionStorage` 本身 —— 存储实现由调用方注入（也方便测）。
 */

import { isView } from "./route.js";
import type { View } from "./route.js";

/** 只需要这两个方法，不要 DOM 的 Storage 类型（这个模块会被 node 侧的 typecheck 一起看）。 */
export interface MemoryStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "proto-agent:workspace:v1";
/**
 * 置顶排最前，其余保持原顺序。顺序只影响渲染，不动服务端排序（仍按 updatedAt），
 * 所以 `pinnedFirst` 的输入可能已被「搜索 / 最多 8 条」过滤，输出仍是稳定的相对顺序。
 */
export function pinnedFirst<T extends { pinned?: boolean }>(items: T[]): T[] {
  return [...items.filter((item) => !!item.pinned), ...items.filter((item) => !item.pinned)];
}

export interface SavedTab { name: string; view: View; sessionId: string | null }

function isSavedTab(value: unknown): value is SavedTab {
  if (!value || typeof value !== "object") return false;
  const item = value as { name?: unknown; view?: unknown; sessionId?: unknown };
  return typeof item.name === "string" && item.name.length > 0
    && isView(item.view)
    && (item.sessionId === null || typeof item.sessionId === "string");
}

/**
 * 把服务端「谁正在跑」的快照落到一个会话上（tab 详情或列表摘要皆可）。
 *
 * 为什么客户端非做这一步不可：平台自重启后会在原会话里自动续跑一个「复检部署」的回合，而这个
 * running 迁移发生在客户端断连期间。SSE 只在**连上那一刻**发一次 snapshot（在跑的会话清单），之后
 * 的 status 事件只覆盖连接之后的迁移。客户端若只拿 snapshot 更新 tab 栏的运行徽标、不落到会话本身，
 * 被续跑的会话看起来就是空闲的：用户一发消息就被服务端以 `Session is busy: <id>` 顶回来，而且因为
 * 客户端自认空闲、不会去轮询，这个错误状态永远不会自愈。
 *
 * 只做「空闲 → 运行中」这一个方向。反方向（运行中 → 终态）由 status 事件负责；若客户端把在跑的会话
 * 误记为空闲，那一轮还在跑时每 1s 的轮询会把它纠正回来，所以这里不需要也不该去猜终态。
 * 没有变化时返回**原对象**，调用方据此判断要不要 setState。
 */
export function markRunning<T extends { id: string; executionStatus?: string }>(session: T, runningIds: ReadonlySet<string>): T {
  if (!runningIds.has(session.id) || session.executionStatus === "running") return session;
  return { ...session, executionStatus: "running" } as T;
}

/**
 * 把 `dragged` 挪到 `target` 前面（`after=false`）或后面（`after=true`），返回新数组。
 * tab 栏拖动排序用；两个名字有一个不在 `keys` 里（或拖到自己身上）就原样返回。
 */
export function reorder(keys: string[], dragged: string, target: string, after: boolean): string[] {
  if (dragged === target || !keys.includes(dragged) || !keys.includes(target)) return keys;
  const next = keys.filter((key) => key !== dragged);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, dragged);
  return next;
}

/**
 * 把服务端返回的会话快照合并到界面上已有的那份，**消息只增不减**。
 *
 * 服务端的消息是追加式的，但一次请求可能带着**更早**的快照回来：停止请求在发送消息落盘前读到了
 * 旧文件，或轮询响应比另一个响应晚到。直接用它替换 `session` 会把用户刚发的那条消息从界面上抹掉
 * ——用户看到的就是「我刚才发的消息不见了」。所以按 id 合并：同 id 以服务端为准（状态迁移要生效），
 * 服务端没带上的本地消息保留，再按 `createdAt` 恢复时间顺序。
 *
 * 只对同一个会话生效；不同会话（切 tab）直接采用新快照。
 */
export interface MergeableMessage { id: string; createdAt: string }
export function mergeSession<T extends { id: string; messages: MergeableMessage[] }>(current: T | undefined, incoming: T): T {
  if (!current || current.id !== incoming.id || !current.messages.length) return incoming;
  const byId = new Map(current.messages.map((message) => [message.id, message]));
  for (const message of incoming.messages) byId.set(message.id, message);
  if (byId.size === incoming.messages.length) return incoming;
  const messages = [...byId.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return { ...incoming, messages };
}

/** 读回上次的工作区；任何异常/坏数据都当作「没有记忆」，绝不抛。 */
export function readWorkspace(store: MemoryStore | undefined): SavedTab[] {
  if (!store) return [];
  try {
    const raw = store.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isSavedTab) : [];
  } catch { return []; }
}

/** 记下当前工作区；隐私模式 / 配额满都不该影响主流程，所以吞掉写入异常。 */
export function writeWorkspace(store: MemoryStore | undefined, tabs: SavedTab[]): void {
  if (!store) return;
  try { store.setItem(KEY, JSON.stringify(tabs)); } catch { /* 忽略 */ }
}

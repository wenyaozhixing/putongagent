/**
 * 本地发送队列的持久化与纯解析。
 *
 * 队列从 Chat 提升到了 App：用户排了一句话后切到概览/定时任务、甚至切到别的智能体，这一轮结束时
 * 仍然要自动发出去。队列按会话存在 `sessionStorage`（同标签页刷新不丢），App 级 effect 负责在会话
 * 空闲时逐条发送；Chat 只负责显示与入队。
 *
 * `parseQueue` 是纯函数：坏数据（手改、旧版本、隐私模式下被清）一律当空，绝不让一条坏记录炸掉
 * 整个界面。
 */
export interface QueuedSend {
  id: string;
  text: string;
  attachments: Array<{ id: string; name: string }>;
}

const PREFIX = "proto-agent:queue:";

export const queueStorageKey = (sessionId: string): string => `${PREFIX}${sessionId}`;

export function newQueueId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function parseQueue(raw: string | null): QueuedSend[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is QueuedSend => {
      if (!item || typeof item !== "object") return false;
      const record = item as Partial<QueuedSend>;
      return typeof record.id === "string"
        && typeof record.text === "string"
        && Array.isArray(record.attachments)
        && record.attachments.every((file) => Boolean(file) && typeof file.id === "string" && typeof file.name === "string");
    });
  } catch {
    return [];
  }
}

type ReadableStorage = Pick<Storage, "length" | "key" | "getItem">;

/** 读出当前标签页里所有会话的排队消息（按会话 id 分组）。存储不可用时返回空。 */
export function loadStoredQueues(storage: ReadableStorage | undefined): Record<string, QueuedSend[]> {
  const queues: Record<string, QueuedSend[]> = {};
  if (!storage) return queues;
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(PREFIX)) continue;
      const items = parseQueue(storage.getItem(key));
      if (items.length) queues[key.slice(PREFIX.length)] = items;
    }
  } catch { /* 隐私模式 / 存储被禁用：当没有排队消息 */ }
  return queues;
}

type WritableStorage = Pick<Storage, "setItem" | "removeItem">;

/** 写回某个会话的队列；空队列删除键。存储不可用时静默忽略。 */
export function storeQueue(storage: WritableStorage | undefined, sessionId: string, items: QueuedSend[]): void {
  if (!storage) return;
  try {
    if (items.length) storage.setItem(queueStorageKey(sessionId), JSON.stringify(items));
    else storage.removeItem(queueStorageKey(sessionId));
  } catch { /* 忽略 */ }
}

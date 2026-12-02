/**
 * 「后台任务变了」的进程内广播。
 *
 * 为什么需要它：界面的「后台 N 条」以前只靠前端轮询（5s，空闲 20s）才更新，所以 Agent 明明
 * 前一秒就登记了任务，用户要盯五六秒才看见徽标。等待器、HTTP 路由、`jobs.json` 的文件监听
 * 是三个不同的写入口，它们只知道「我改了」，不知道「谁在看」；这里就是那条唯一的广播线，
 * `/api/events` 的 SSE 订阅它，前端收到就重拉一次列表。
 *
 * 只播「变了」这个事实，不带任何任务内容：
 * - 任务详情仍然只有 `GET /api/jobs?agent=` 一个出口，权限口径不必在这里重复实现一遍；
 * - 锁定的 Agent 也不会因为这条广播泄漏任何东西（它只说「有变化」，不说是什么）。
 *
 * 订阅者抛错就地摘掉：一条坏掉的 SSE 连接不该让任务登记失败。
 */

type JobChangeListener = () => void;

const listeners = new Set<JobChangeListener>();

/** 订阅后台任务变化。返回值取消订阅。 */
export function subscribeJobChanges(listener: JobChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 广播一次「后台任务变了」。没有订阅者时是空操作。 */
export function notifyJobsChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      listeners.delete(listener);
    }
  }
}

/**
 * 「刚建好一个 Agent，把前端带到它的会话去」的进程内广播。
 *
 * 为什么需要这条线：Agent 之间的创建（`create-agent` Skill 在计划被认可后调 `POST /api/agents`）是
 * 一个**后台 HTTP 调用方**发起的，不是浏览器——它的返回值到不了页面，于是旧行为是「工作区建好了，
 * 用户还得自己回首页翻到新 Agent 点进去」。`/api/events` 的 SSE 订阅这条广播，推 `agent-focus`，
 * 界面据此打开那个会话（2026-11-09 用户要求）。
 *
 * 只带「该打开谁」：可见性（锁定的 Agent 不进全局流）仍由 `/api/events` 那条流统一判定。
 */
export interface AgentFocus {
  agent: string;
  sessionId: string;
}

export type AgentFocusListener = (focus: AgentFocus) => void;

const listeners = new Set<AgentFocusListener>();

export function subscribeAgentFocus(listener: AgentFocusListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishAgentFocus(focus: AgentFocus): void {
  // 复制一份再遍历：订阅者在回调里退订（页面关闭）不能打断这一轮广播。
  for (const listener of [...listeners]) {
    try {
      listener(focus);
    } catch {
      // 一个坏订阅者（已断开的响应流）不该让其它窗口收不到。
    }
  }
}

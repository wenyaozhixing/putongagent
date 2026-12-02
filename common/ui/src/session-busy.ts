import { ApiError } from "./api";

/**
 * 服务端说的「这个会话这一轮还没收尾」= 排队，不是失败。
 *
 * 为什么抽成一个函数（2026-11-29）：同一条判据以前在 App 的 `send` 和队列发送器里各写一遍
 * 正则 `busy|running execution|in progress`，匹配的是**服务端错误文案**。文案一改，排队就会被当成
 * 真失败弹红字；而反过来，任何含 "busy" 的 500 都会被静默吞进队列。
 *
 * 现在服务端把这一种状态包成 409 + `code: SESSION_BUSY`（`routes/sessions.ts`），首选看 code；
 * 正则留着兜住还没升级的服务端（它回的是 500 + 一句 `Session is busy: …`）。
 */
export function isSessionBusy(error: unknown): boolean {
  if (error instanceof ApiError && error.code === "SESSION_BUSY") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /busy|running execution|in progress/i.test(message);
}

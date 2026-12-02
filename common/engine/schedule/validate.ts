import { Cron } from "croner";
import type { ScheduleDefinition } from "./types.js";

export type ValidationResult =
  | { ok: true; task: ScheduleDefinition }
  | { ok: false; reason: string };

/**
 * Validate one raw definition (from a file or the CLI). Shared by the store's tolerant
 * load and the CLI, so "what counts as valid" has exactly one answer.
 * Never throws — a bad entry is a skipped entry, not a crash.
 */
export function validateDefinition(input: unknown): ValidationResult {
  if (typeof input !== "object" || input === null) return { ok: false, reason: "task is not an object" };
  const t = input as Record<string, unknown>;
  const id = typeof t.id === "string" ? t.id.trim() : "";
  const agent = typeof t.agent === "string" ? t.agent.trim() : "";
  const schedule = typeof t.schedule === "string" ? t.schedule.trim() : "";
  const prompt = typeof t.prompt === "string" ? t.prompt.trim() : "";
  if (!id) return { ok: false, reason: "id is required" };
  if (!agent) return { ok: false, reason: "agent is required" };
  if (!prompt) return { ok: false, reason: "prompt is required" };
  if (!schedule) return { ok: false, reason: "schedule is required" };
  // `enabled` 只认 JSON 布尔。以前写的是 `t.enabled !== false`，于是任何非 false 的值（CLI 的字符串
  // `"false"`、手改的 `0`、`null`）都被静默读成「启用」——作者以为自己关掉了，任务照样会跑。
  // 说不清的取值一律拒绝：坏条目被跳过（= 不跑）比「按反的意思跑」安全得多。
  if (t.enabled !== undefined && typeof t.enabled !== "boolean") {
    return { ok: false, reason: `invalid enabled: ${JSON.stringify(t.enabled)} (expected true or false)` };
  }
  const timezone = typeof t.timezone === "string" && t.timezone.trim() ? t.timezone.trim() : undefined;
  const runtime = typeof t.runtime === "string" && t.runtime.trim() ? t.runtime.trim() : undefined;
  const model = typeof t.model === "string" && t.model.trim() ? t.model.trim() : undefined;
  // 缺省（或空串）= "new"（每次触发新建一条会话）；非法值显式报错，别静默退回默认。
  const sessionModeRaw = typeof t.sessionMode === "string" ? t.sessionMode.trim() : t.sessionMode;
  if (sessionModeRaw !== undefined && sessionModeRaw !== null && sessionModeRaw !== "" && sessionModeRaw !== "new" && sessionModeRaw !== "reuse") {
    return { ok: false, reason: `invalid sessionMode: ${JSON.stringify(t.sessionMode)} (expected "new" or "reuse")` };
  }
  const sessionMode: "new" | "reuse" = sessionModeRaw === "reuse" ? "reuse" : "new";
  // 总次数上限：缺省 / 空 / 0 = 不限制（不落盘）；只接受非负整数。
  let maxRuns: number | undefined;
  const maxRunsRaw = t.maxRuns;
  if (maxRunsRaw !== undefined && maxRunsRaw !== null && maxRunsRaw !== "") {
    const parsed = typeof maxRunsRaw === "number" ? maxRunsRaw : Number(String(maxRunsRaw).trim());
    if (!Number.isInteger(parsed) || parsed < 0) return { ok: false, reason: `invalid maxRuns: ${JSON.stringify(maxRunsRaw)} (expected a non-negative integer, 0 = unlimited)` };
    if (parsed > 0) maxRuns = parsed;
  }
  try {
    new Cron(schedule, timezone ? { timezone } : {}).stop();
  } catch {
    return { ok: false, reason: `invalid cron expression: ${schedule}` };
  }
  return { ok: true, task: { id, agent, schedule, prompt, enabled: t.enabled !== false, sessionMode, ...(timezone ? { timezone } : {}), ...(runtime ? { runtime } : {}), ...(model ? { model } : {}), ...(maxRuns !== undefined ? { maxRuns } : {}) } };
}

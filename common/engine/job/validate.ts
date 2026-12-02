import type { JobCommand, JobDefinition, JobOrigin, JobWait } from "./types.js";

export type JobValidationResult = { ok: true; job: JobDefinition } | { ok: false; reason: string };

/** 没有显式期限时的兜底：30 分钟后一定叫醒一次（哪怕条件没等到）。 */
export const DEFAULT_EXPIRES_MS = 30 * 60 * 1000;

const DURATION_UNITS: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };

/**
 * Parse `"30s"` / `"5m"` / `"2h"` / `"1d"` / `"90"`(=90 秒). Returns milliseconds, or null.
 * One unit only — `"1h30m"` is deliberately rejected rather than guessed at.
 */
export function parseDuration(input: string): number | null {
  const text = input.trim().toLowerCase();
  if (!text) return null;
  const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2] ? DURATION_UNITS[match[2]]! : 1000;
  return Math.round(value * unit);
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text : undefined;
}

function validateWait(input: unknown): { ok: true; wait: JobWait } | { ok: false; reason: string } {
  if (input === undefined || input === null) return { ok: true, wait: {} };
  if (typeof input !== "object") return { ok: false, reason: "wait must be an object" };
  const raw = input as Record<string, unknown>;
  const wait: JobWait = {};

  // 事件回调：任务自己打饱。这是主路径，轮询只是兵。
  if (raw.hook === true) wait.hook = true;

  const file = optionalText(raw.file);
  if (file !== undefined) wait.file = file;

  if (raw.pid !== undefined && raw.pid !== null && raw.pid !== "") {
    const pid = typeof raw.pid === "number" ? raw.pid : Number(String(raw.pid).trim());
    if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: `invalid wait.pid: ${JSON.stringify(raw.pid)}` };
    wait.pid = pid;
  }

  const after = optionalText(raw.after);
  if (after !== undefined) {
    if (parseDuration(after) === null) return { ok: false, reason: `invalid wait.after: ${JSON.stringify(raw.after)} (expected e.g. "30s", "5m", "2h")` };
    wait.after = after;
  }

  return { ok: true, wait };
}

function validateCommand(input: unknown): { ok: true; command?: JobCommand } | { ok: false; reason: string } {
  if (input === undefined || input === null || input === "") return { ok: true };
  // 允许直接给字符串：`"npm run build"` 是最省事的写法。
  if (typeof input === "string") {
    const run = input.trim();
    return run ? { ok: true, command: { run } } : { ok: false, reason: "command must not be blank" };
  }
  if (typeof input !== "object") return { ok: false, reason: "command must be a string or object" };
  const raw = input as Record<string, unknown>;
  const run = optionalText(raw.run);
  if (!run) return { ok: false, reason: "command.run is required" };
  const command: JobCommand = { run };
  const cwd = optionalText(raw.cwd);
  if (cwd) command.cwd = cwd;
  if (raw.env !== undefined && raw.env !== null) {
    if (typeof raw.env !== "object") return { ok: false, reason: "command.env must be an object" };
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof value === "string") env[key] = value;
    }
    if (Object.keys(env).length) command.env = env;
  }
  return { ok: true, command };
}

/**
 * Validate one raw definition (file, CLI or API). Shared by the store's tolerant load and the writers,
 * so "what counts as valid" has exactly one answer. Never throws — a bad entry is a skipped entry.
 *
 * `now` is injectable so tests can pin the clock that `expiresIn` / `createdAt` resolve against.
 */
export function validateJob(input: unknown, now: Date = new Date()): JobValidationResult {
  if (typeof input !== "object" || input === null) return { ok: false, reason: "job is not an object" };
  const raw = input as Record<string, unknown>;

  const id = optionalText(raw.id);
  const agent = optionalText(raw.agent);
  const sessionId = optionalText(raw.sessionId);
  if (!id) return { ok: false, reason: "id is required" };
  if (!agent) return { ok: false, reason: "agent is required" };
  if (!sessionId) return { ok: false, reason: "sessionId is required (回调目标就是它)" };

  const wait = validateWait(raw.wait);
  if (!wait.ok) return wait;

  const command = validateCommand(raw.command);
  if (!command.ok) return command;

  // 条件一个都没有也能登记：那就是一条纯粹的定时叫醒（30 分钟后回来看看）。
  const title = optionalText(raw.title) ?? (command.command ? command.command.run : describeWait(wait.wait));
  const instruction = optionalText(raw.instruction);

  const createdAt = optionalText(raw.createdAt) ?? now.toISOString();
  // createdAt 也要能解析：后面拿它算 expiresAt，非法值会以 RangeError 的形式炸掉整份列表，
  // 而本函数的契约是「Never throws — a bad entry is a skipped entry」。
  const createdAtMs = Date.parse(createdAt);
  if (Number.isNaN(createdAtMs)) return { ok: false, reason: `invalid createdAt: ${JSON.stringify(createdAt)}` };
  let expiresAt: string;
  const expiresAtRaw = optionalText(raw.expiresAt);
  const expiresInRaw = optionalText(raw.expiresIn);
  if (expiresAtRaw) {
    const parsed = Date.parse(expiresAtRaw);
    if (Number.isNaN(parsed)) return { ok: false, reason: `invalid expiresAt: ${JSON.stringify(expiresAtRaw)}` };
    expiresAt = new Date(parsed).toISOString();
  } else if (expiresInRaw) {
    const ms = parseDuration(expiresInRaw);
    if (ms === null) return { ok: false, reason: `invalid expiresIn: ${JSON.stringify(expiresInRaw)}` };
    expiresAt = new Date(createdAtMs + ms).toISOString();
  } else {
    expiresAt = new Date(createdAtMs + DEFAULT_EXPIRES_MS).toISOString();
  }

  const originRaw = optionalText(raw.origin);
  const origin: JobOrigin = originRaw === "api" || originRaw === "fallback" ? originRaw : "agent";
  // 派活标记：原样透传，不解释。缺了它们批次再也找不回自己的任务。
  const batchId = optionalText(raw.batchId);
  const taskId = optionalText(raw.taskId);

  return {
    ok: true,
    job: {
      id,
      agent,
      sessionId,
      title,
      wait: wait.wait,
      ...(command.command ? { command: command.command } : {}),
      ...(raw.attached === true ? { attached: true } : {}),
      ...(instruction ? { instruction } : {}),
      ...(batchId ? { batchId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(raw.silent === true ? { silent: true } : {}),
      ...(raw.subagent === true ? { subagent: true } : {}),
      expiresAt,
      enabled: raw.enabled !== false,
      createdAt,
      origin,
    },
  };
}

/** 没人给 title 时，用条件本身当说明——比"未命名任务"有用得多。 */
export function describeWait(wait: JobWait): string {
  const parts: string[] = [];
  if (wait.hook) parts.push("等任务自己回报");
  if (wait.file) parts.push(`等待 ${wait.file}`);
  if (wait.pid !== undefined) parts.push(`等待进程 ${wait.pid} 结束`);
  if (wait.after) parts.push(`${wait.after} 后`);
  return parts.length ? parts.join(" / ") : "定时叫醒";
}

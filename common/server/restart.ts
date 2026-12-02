import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionService } from "../engine/session/service.js";
import { platform } from "../../platforms/index.js";
import { RELAUNCH_EXIT_CODE } from "./watchdog.js";

/**
 * Restart continuity.
 *
 * The old way — the Agent SIGTERM'd the process hosting its own turn — always left a red
 * "interrupted by server restart" behind, because the next boot found a half-finished execution.
 *
 * The new way has two halves:
 *   1. the Agent REQUESTS a restart (`POST /api/sessions/:id/restart`); the platform records an
 *      intent and performs the restart only **after the current turn has settled** — so the Agent's
 *      "正在重启…" reply is already persisted and no execution is left running;
 *   2. on the next boot the intent is consumed and the same conversation is resumed with a verify
 *      instruction, so the Agent comes back and reports "重启成功" — the two halves read as one story.
 */

export const RESTART_INTENT_FILE = "restart-intent.json";

/** Default instruction handed to the resumed turn; overridable per request. */
export const DEFAULT_VERIFY_INSTRUCTION =
  "平台已重启完成。请检测本次部署：GET /api/health 与 /api/platform，核对 version、buildId、port；然后用一段话向用户汇报「重启成功」并列出关键字段。若与预期不符，说明差异与可能原因。不要重复部署。";

export interface RestartIntent {
  id: string;
  createdAt: string;
  /** armed=已挂待重启；consumed=已消费并续跑；failed=已消费但续跑失败（需人工看一眼） */
  phase: "armed" | "consumed" | "failed";
  sessionId: string;
  agent: string;
  reason?: string;
  expect?: { version?: string; port?: number };
  verify: { instruction: string };
}

const intentPath = (runtimeRoot: string): string => path.join(runtimeRoot, RESTART_INTENT_FILE);

/** Atomically write the intent (tmp + rename), so a crash never leaves a half-written file. */
export async function writeRestartIntent(runtimeRoot: string, intent: RestartIntent): Promise<void> {
  const file = intentPath(runtimeRoot);
  const tmp = `${file}.${intent.id}.tmp`;
  await writeFile(tmp, `${JSON.stringify(intent, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}

export async function readRestartIntent(runtimeRoot: string): Promise<RestartIntent | null> {
  try {
    const parsed = JSON.parse(await readFile(intentPath(runtimeRoot), "utf8")) as RestartIntent;
    return parsed && typeof parsed.sessionId === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Read an ARMED intent and immediately mark it consumed before returning.
 *
 * Consumed-before-execute is the whole safety of the resume: if the process crashes while resuming,
 * the next boot sees `phase: "consumed"` and does nothing — no restart loop.
 */
export async function takeRestartIntent(runtimeRoot: string): Promise<RestartIntent | null> {
  const intent = await readRestartIntent(runtimeRoot);
  if (!intent || intent.phase !== "armed") return null;
  const consumed: RestartIntent = { ...intent, phase: "consumed" };
  await writeRestartIntent(runtimeRoot, consumed).catch(() => undefined);
  return consumed;
}

export interface RestartControllerOptions {
  runtimeRoot: string;
  sessions: Pick<SessionService, "get">;
  /** Notify SSE clients that the platform is going down (keeps the reconnect UI honest). */
  onRestarting: () => void;
  /** Spawns the replacement process and exits the current one. Injectable for tests. */
  relaunch?: () => void;
  /** How often to check whether the turn has settled, and how long to keep waiting before giving up. */
  pollMs?: number;
  timeoutMs?: number;
}

export class RestartController {
  private pending = false;
  constructor(private readonly options: RestartControllerOptions) {}

  /** Record intent, then restart once the given session's current turn has settled. */
  async request(sessionId: string, options: { reason?: string; expectVersion?: string; instruction?: string } = {}): Promise<RestartIntent> {
    const session = await this.options.sessions.get(sessionId);
    const intent: RestartIntent = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      phase: "armed",
      sessionId,
      agent: session.agent,
      ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
      ...(options.expectVersion?.trim() ? { expect: { version: options.expectVersion.trim() } } : {}),
      verify: { instruction: options.instruction?.trim() || DEFAULT_VERIFY_INSTRUCTION },
    };
    await writeRestartIntent(this.options.runtimeRoot, intent);
    this.scheduleAfterTurn(sessionId);
    return intent;
  }

  /**
   * Wait until the turn is no longer running, then relaunch. Polling (rather than a hook into the
   * turn's completion) keeps this decoupled and is cheap: it is one `get()` every 250 ms, only
   * while a restart is queued.
   */
  private scheduleAfterTurn(sessionId: string): void {
    if (this.pending) return;
    this.pending = true;
    const pollMs = this.options.pollMs ?? 250;
    const deadline = Date.now() + (this.options.timeoutMs ?? 30 * 60 * 1000);
    const tick = (): void => {
      void this.options.sessions.get(sessionId).then((session) => {
        if (session.executionStatus !== "running") {
          this.options.onRestarting();
          (this.options.relaunch ?? (() => defaultRelaunch(this.options.runtimeRoot)))();
          return;
        }
        if (Date.now() > deadline) {
          this.pending = false;
          // 静默放弃是最坏的结果：部署脚本已报「已挂重启」，而平台永远不会重启。
          // 这里必须留痕（api.log），intent 保持 armed —— 下次任何一次重启都会把它续跑掉。
          console.warn(
            `[restart] 回合超过 ${Math.round((this.options.timeoutMs ?? 30 * 60 * 1000) / 60000)} 分钟仍未收尾，本次放弃重启；` +
              `restart-intent 仍为 armed，将在下次平台重启时续跑。session=${sessionId}`,
          );
          return;
        }
        setTimeout(tick, pollMs);
      }).catch((error) => {
        this.pending = false;
        console.warn(
          `[restart] 查询会话状态失败，本次放弃重启；restart-intent 仍为 armed。session=${sessionId} err=${error instanceof Error ? error.message : String(error)}`,
        );
      });
    };
    setTimeout(tick, pollMs);
  }
}

/** Spawn `server.mjs restart` detached from this process group, then exit. */
export function defaultRelaunch(runtimeRoot: string): void {
  // 有人监督我（server.mjs 的看门狗 / 桌面壳的 sidecar 监督）：**退出本身就是重启**——
  // 监督者看到我死了会把我拉起来，这里再自行 `server.mjs restart` 反而会和它抢。
  // 退出码必须是 RELAUNCH_EXIT_CODE（不是 0）：0 的语义是「正常停止」，看门狗会照办、不再拉起。
  if (process.env.PROTO_AGENT_SUPERVISED?.trim()) {
    setTimeout(() => process.exit(RELAUNCH_EXIT_CODE), 500).unref?.();
    return;
  }
  const here = path.dirname(fileURLToPath(import.meta.url)); // <root>/dist/common/server
  const root = path.resolve(here, "..", "..", "..");
  const serverScript = path.join(root, "common", "scripts", "server.mjs");
  const serverMjs = process.env.PROTO_AGENT_SERVER_MJS?.trim() || serverScript;
  let log: number | "ignore" = "ignore";
  try {
    mkdirSync(runtimeRoot, { recursive: true });
    log = openSync(path.join(runtimeRoot, "restart.log"), "a");
  } catch { /* 日志不是必需品 */ }
  // 存活选项问平台层：POSIX = detached，Windows = windowsHide。
  // 不自己写 `detached: true`：Windows 上它是 `DETACHED_PROCESS`，会抵消 `windowsHide`，
  // 重启瞬间弹一个黑窗口（2026-11-10）。
  const child = spawn(process.execPath, [serverMjs, "restart"], { ...platform.childSpawnOptions(), stdio: ["ignore", log, log], env: process.env });
  child.unref();
  // Give the SSE `restarting` frame and the intent file a moment to flush before we go.
  setTimeout(() => process.exit(0), 500).unref?.();
}

/**
 * Consume an armed intent and resume the conversation with its verify instruction.
 * Returns the intent when one was resumed, null when there was nothing to do.
 */
export async function resumeRestartIntent(
  runtimeRoot: string,
  sessions: Pick<SessionService, "startSystemTurn"> & Partial<Pick<SessionService, "get" | "postNotice" | "isSystemTurn" | "lastEventAt">>,
  options: { progressTimeoutMs?: number; /** 本进程正在运行的版本；用来兑现意图里的 `expect.version`。 */ currentVersion?: string } = {},
): Promise<RestartIntent | null> {
  const intent = await takeRestartIntent(runtimeRoot);
  if (!intent) return null;
  // `expect.version` 以前只写进意图、没人读：调用方以为「版本不对会被拦下」，实际全靠模型自己看提示词。
  // 续跑发生在**新进程里**，所以这里能直接拿本进程的版本与期望比对——比让模型去 GET /api/health 更硬。
  const expected = intent.expect?.version?.trim();
  const actual = options.currentVersion?.trim();
  const mismatched = Boolean(expected && actual && expected !== actual);
  const instruction = mismatched
    ? `平台已重启，但**版本不符**：期望 \`${expected}\`，当前运行的却是 \`${actual}\` —— 说明这一版没有生效（装机/部署没成功，或重启的是另一个实例）。先用一段话把这件事告诉用户，再 GET /api/health 与 /api/platform 核对 version、buildId、port 并列出关键字段。不要重复部署。`
    : intent.verify.instruction;
  if (mismatched) console.warn(`[restart] 版本不符：期望 ${expected}，实际 ${actual}（session=${intent.sessionId}）`);
  try {
    const started = await sessions.startSystemTurn(intent.sessionId, instruction);
    watchResumeProgress(intent.sessionId, sessions, started.messages?.length ?? 0, options.progressTimeoutMs);
  } catch (error) {
    // 先消费再执行，所以这里失败不会重试（避免崩溃循环）——那就必须留痕，否则用户看到的是
    //「Agent 说正在重启，然后没有下文」：既没有日志，也没有任何状态可查。
    console.error(`[restart] 重启后续跑失败（session=${intent.sessionId}）：${error instanceof Error ? error.message : error}`);
    await writeRestartIntent(runtimeRoot, { ...intent, phase: "failed" }).catch(() => undefined);
  }
  return intent;
}

/**
 * 续跑得有个交代：intent 消费了、turn 也开了，但如果 90 秒里一个字都没产出（运行时起不来、模型
 * 调用卡住、进程被抢），用户看到的就是「Agent 说正在重启，然后没有下文」——什么都没发生，也没人
 * 说为什么。真事 2026-10-25：续跑那轮静默 3 分 41 秒，直到进程被第二个 SIGTERM 重启才补上汇报。
 *
 * 这里只做「没进度就留一句话」：不重试（重试会和用户抢回合），不猜原因（把可能的两条路写清楚）。
 */
export function watchResumeProgress(
  sessionId: string,
  sessions: Partial<Pick<SessionService, "get" | "postNotice" | "isSystemTurn" | "lastEventAt">>,
  baseline: number,
  timeoutMs = 90_000,
): void {
  const get = sessions.get?.bind(sessions);
  const postNotice = sessions.postNotice?.bind(sessions);
  if (!get || !postNotice) return;
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const session = await get(sessionId);
        if ((session.messages?.length ?? 0) > baseline) return; // 已经在说话了，别插嘴
        // 平台轮不写 user 消息、助手消息只在完成时落盘；只看 messages.length 会把一条正常跑工具/
        // 推理的续跑轮说成「没产出」。正在跑时：用户轮在跑说明核验轮还在排队；平台轮有近期事件
        // 说明它活着——都不是卡住。
        if (session.executionStatus === "running") {
          const systemTurn = sessions.isSystemTurn?.(sessionId) ?? false;
          if (!systemTurn) return; // 核验轮排在用户那一轮后面
          const last = sessions.lastEventAt?.(sessionId);
          if (last !== undefined && Date.now() - last < Math.max(timeoutMs, 1_000)) return;
        }
        const seconds = Math.max(1, Math.round(timeoutMs / 1000));
        console.warn(`[restart] 续跑 ${seconds}s 无产出（session=${sessionId}），补一条说明`);
        await postNotice(
          sessionId,
          `平台已经重启完成，但这次续跑 ${seconds} 秒内没产出任何内容——大概率卡在运行时启动或模型调用上。` +
            `这个会话可以继续用；想重试，直接说一句就行。`,
        );
      } catch (error) {
        console.warn(`[restart] 续跑进度检查失败（session=${sessionId}）：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  }, Math.max(0, timeoutMs));
  timer.unref?.();
}

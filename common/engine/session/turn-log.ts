import { appendFile, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "../runtime/index.js";
import { archiveTurnLog, type TraceRequest } from "./trace.js";

/**
 * The in-flight turn's write-ahead log.
 *
 * A turn's assistant output lives only in memory until the turn settles and the transcript is
 * rewritten — so a restart (or a crash, or `kill -9`) mid-turn used to erase the reply entirely and
 * leave nothing but "interrupted by server restart" on the next boot. The WAL is the draft sheet:
 * every event of the running turn is APPENDED (never rewritten) to `sessions/<id>.<exec>.ndjson`
 * while the turn runs, and the file is deleted the moment the turn settles normally. If the process
 * dies, the leftover draft survives on disk — a `write()` that returned is owned by the kernel, so the
 * process's death cannot take it back (only power loss can) — and the next boot folds it into a
 * visible "interrupted" reply instead of dropping it.
 *
 * Appending one line is O(1); rewriting the whole session file is O(size). That is the point: the
 * cost is per *delta*, not per *transcript*.
 *
 * 草稿不再"用完即删"：正常 settle 时它被**折叠归档**成 `sessions/traces/<id>.<exec>.jsonl`
 *（见 `trace.ts`），因为它是这一轮"到底跑了哪些工具、哪个失败了"的唯一原始记录——最终回复里
 * 不会出现这些。数据本来就已经在盘上了，归档只是换了处置方式，没有新增写路径。
 */
const FLUSH_INTERVAL_MS = 250;
const FLUSH_BYTES = 8 * 1024;

/** `<agentRoot>/sessions/<sessionId>.<executionId>.ndjson`. `.ndjson` is deliberately NOT `.json`, so the session store's directory scans (list / summaries / counts) never mistake it for a session. */
export function turnLogFile(agentRoot: string, sessionId: string, executionId: string): string {
  return path.join(agentRoot, "sessions", `${sessionId}.${executionId}.ndjson`);
}

export class TurnLog {
  private buffer: string[] = [];
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Serializes flushes so two appended chunks can never interleave on disk. */
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  /** 这一轮开始的时刻；trace 的总耗时靠它算，不依赖事件里的时间戳。 */
  readonly startedAt = new Date().toISOString();

  constructor(private readonly file: string) {}

  /** Buffer one event; flush on the size threshold or the periodic timer, whichever comes first. */
  append(event: AgentEvent): void {
    if (this.closed) return;
    let line: string;
    // `ts` 只写进草稿，不改变事件本身的形状（广播给 UI 的还是原事件）。没有它，折叠出的 trace
    // 只能说"调用了什么"，说不出"哪个工具慢"——而慢，正是最值得反思的信号之一。
    try { line = `${JSON.stringify({ ...event, ts: Date.now() })}\n`; } catch { return; }
    this.buffer.push(line);
    this.bytes += line.length;
    if (this.bytes >= FLUSH_BYTES) { void this.flush(); return; }
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, FLUSH_INTERVAL_MS);
      this.timer.unref?.();
    }
  }

  /** Write whatever is buffered. Safe to call concurrently; writes are chained. */
  flush(): Promise<void> {
    if (!this.buffer.length) return this.chain;
    const chunk = this.buffer.join("");
    this.buffer = [];
    this.bytes = 0;
    this.chain = this.chain.then(() => appendFile(this.file, chunk).catch(() => undefined));
    return this.chain;
  }

  /**
   * Turn settled: flush any remainder, then drop the draft.
   *
   * `keepDraft` is for the one case where the draft is still the only copy of the reply: the transcript
   * write failed, so the session file on disk never received this turn. Deleting it then would destroy
   * the last copy — keep it, and startup recovery (`settleStaleExecution`) folds it back on the next boot.
   *
   * `trace` 是正常路径：折叠成证据文件后草稿才被删。归档失败（磁盘满、权限、任何一个异常）都只
   * 会退回删除草稿，绝不把"归档没成功"变成"这轮出错"。
   */
  async close(options: { keepDraft?: boolean; trace?: TraceRequest } = {}): Promise<void> {
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    await this.flush();
    if (options.keepDraft) return;
    if (options.trace && await archiveTurnLog(this.file, { ...options.trace, startedAt: this.startedAt })) return;
    await rm(this.file, { force: true }).catch(() => undefined);
  }
}

/**
 * Fold a leftover draft into the text the turn had produced. Prefers the terminal event's full
 * content when the draft saw it (the turn finished but the process died before the transcript was
 * rewritten); otherwise it joins the streamed deltas. A torn last line (crash mid-append) is skipped.
 *
 * A turn killed before it produced any reply folds nothing, and this returns "". 那一轮的过程（思考、
 * 工具调用）**不上屏**：用户点「停止」或者平台重启时，屏幕上不该冒出一段合成出来的「中断前最后思考 /
 * 已执行的工具」自述——它不是 Agent 说过的话，讲的又是用户刚决定不要的那件事，还把真正的回答挤得更远。
 * 过程照旧留在执行轨迹里（`sessions/traces/<sessionId>.<executionId>.jsonl`），要复盘去那里取。
 */
export async function readTurnLogText(agentRoot: string, sessionId: string, executionId: string): Promise<string> {
  let raw: string;
  try { raw = await readFile(turnLogFile(agentRoot, sessionId, executionId), "utf8"); } catch { return ""; }
  let streamed = "";
  let terminal: string | undefined;
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let event: AgentEvent;
    try { event = JSON.parse(line) as AgentEvent; } catch { continue; }
    if (event.type === "message_delta") streamed += event.text;
    else if (event.type === "agent_completed") terminal = event.content || streamed;
  }
  return terminal ?? streamed;
}

/**
 * Delete every draft belonging to one session. A settled turn removes its own draft, but a turn
 * killed mid-flight leaves one behind — and deleting the session must not leave that file orphaned.
 */
export async function removeSessionTurnLogs(agentRoot: string, sessionId: string): Promise<void> {
  await removeTurnLogsWhere(agentRoot, (name) => name.startsWith(`${sessionId}.`));
}

/** Delete one draft (recovery consumes it, or a settled turn discards it). */
export async function removeTurnLog(agentRoot: string, sessionId: string, executionId: string): Promise<void> {
  await rm(turnLogFile(agentRoot, sessionId, executionId), { force: true }).catch(() => undefined);
}

/**
 * Remove every draft under an Agent's sessions directory. Called once at boot, after recovery has
 * consumed the drafts belonging to interrupted turns — anything left over is an orphan (the turn
 * settled but the process died before `close()`).
 *
 * 删除之前先试着归档：孤儿草稿也是那一轮执行轨迹的唯一拷贝（崩溃现场正是最值得复盘的样本），
 * 直接删掉等于把证据扔掉。解析不出 `<sessionId>.<executionId>` 的（历史遗留、手工文件）照旧删。
 */
export async function sweepTurnLogs(agentRoot: string): Promise<void> {
  const dir = path.join(agentRoot, "sessions");
  let names: string[];
  try { names = await readdir(dir); } catch { return; }
  await Promise.all(names.filter((name) => name.endsWith(".ndjson")).map((name) => archiveOrDrop(agentRoot, name)));
}

/** 把一份孤儿草稿归档（成功即已被删除），否则直接删掉。 */
async function archiveOrDrop(agentRoot: string, name: string): Promise<void> {
  const file = path.join(agentRoot, "sessions", name);
  const base = name.slice(0, -"ndjson".length - 1);
  const cut = base.lastIndexOf(".");
  if (cut > 0) {
    const info = await stat(file).catch(() => undefined);
    const archived = await archiveTurnLog(file, {
      agentRoot,
      sessionId: base.slice(0, cut),
      executionId: base.slice(cut + 1),
      agent: path.basename(agentRoot),
      outcome: "interrupted",
      error: "进程在回合结束前退出（启动时发现的孤儿草稿）",
      startedAt: (info?.mtime ?? new Date()).toISOString(),
    });
    if (archived) return;
  }
  await rm(file, { force: true }).catch(() => undefined);
}

/** Remove the drafts under an Agent's sessions directory whose name matches. */
async function removeTurnLogsWhere(agentRoot: string, match: (name: string) => boolean): Promise<void> {
  const dir = path.join(agentRoot, "sessions");
  let names: string[];
  try { names = await readdir(dir); } catch { return; }
  await Promise.all(names.filter(match).map((name) => rm(path.join(dir, name), { force: true }).catch(() => undefined)));
}

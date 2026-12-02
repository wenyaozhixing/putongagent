import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "../runtime/index.js";

/**
 * 一轮对话的**执行证据**（trace）：这轮到底跑了哪些工具、哪个失败了、失败前后发生了什么。
 *
 * 为什么不塞进会话文件：会话文件是**用户资产**（永久、随导出/迁移走、每轮整份重写、每轮拼进
 * 模型上下文）；trace 是**给反思读的证据**（会过期、会淘汰、绝不能回灌模型）。两者的生命周期
 * 与可见性完全不同，混在一个文件里就没法只删其中一个，也会让 `store.list()` 的 JSON.parse 把
 * 所有工具输出重新读一遍。所以它是 `sessions/traces/` 下的独立文件，`.jsonl` 后缀天然不会被
 * 会话目录扫描（`endsWith(".json")`）当成一条会话。
 *
 * 存什么、不存什么（依据见 `experience/` 的分析，2026-10-19）：
 * - **存**：工具名 / 入参摘要 / 是否报错 / 输出摘要 / 耗时 / `run_retry` / 结束原因 / 总耗时；
 *   这些是"我到底干了什么"的唯一硬证据，最终回复里不会出现。
 * - **不存**：思考（reasoning）正文。它是模型的自述，事后合理化比真实因果好看，而且各 Runtime
 *   的可得性不均（codex 只在终态给全量、部分 claude 模型根本不给思考）——拿它做跨 Runtime 对比
 *   是假指标。`reasoningChars` 只作为一种弱信号统计。需要时 `includeReasoning` 打开（失败轮）。
 *
 * 三条硬约束：
 * 1. **绝不进 prompt**：trace 只给外部反思器（self-review / evolve-*）读，回灌会让模型读自己的
 *    思考再思考，自激。
 * 2. **写失败不影响本轮**：归档是 best-effort，任何异常都吞掉并退回"删草稿"，与本类所在的
 *    `service.execute` 现有哲学一致（存盘失败不能毁掉回复）。
 * 3. **脱敏**：工具输出里天然会带 `channels.json`、`.env`、`gh` token，落盘前必须先过 `redact`。
 */

/** 单个字段（入参 / 输出）保留的字符上限：够定位问题，又不让一条 `ls -R` 把文件撑爆。 */
export const TRACE_FIELD_MAX = 2000;
/** 用户提问只留一段预览，作为"这轮在干什么"的上下文；正文已经在会话文件里。 */
const TRACE_PROMPT_MAX = 200;
/** 默认保留 14 天。证据的价值随时间衰减，而磁盘不会自己变大。 */
const DEFAULT_RETENTION_DAYS = 14;
/** 每个 Agent 的 trace 总量上限 50MB；超了按最旧淘汰——宁可留下最近的证据，也不要某天写不进去。 */
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

export type TraceOutcome = "completed" | "failed" | "cancelled" | "interrupted" | "unknown";

/** 归档一次落盘需要的全部元信息；`startedAt` 由 `TurnLog` 提供，不在这里。 */
export interface TraceRequest {
  agentRoot: string;
  sessionId: string;
  executionId: string;
  agent: string;
  outcome: TraceOutcome;
  /** 结束原因（失败时的错误文本）。已脱敏、已截断。 */
  error?: string;
  /** 本轮用户提问（system 回合为空）。 */
  prompt?: string;
  /**
   * 思考正文存不存（`runtime/settings.json` 的 `trace.reasoning`，由调用方每轮现读）。
   *
   * 缺省（undefined）= 回落启动期环境变量 `PROTO_AGENT_TRACE_REASONING`，再缺就是只在失败/中断轮存。
   * 走配置而非只认环境变量：这一项是「看完再决定要不要留」的调试旋钮，环境变量改一次要重启一次。
   */
  reasoningMode?: TraceReasoningMode;
}

export interface TraceHeaderRecord {
  type: "turn";
  version: 1;
  sessionId: string;
  executionId: string;
  agent: string;
  outcome: TraceOutcome;
  error?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  promptPreview?: string;
  /** 本轮流出的正文长度（字符）。用来区分"跑了很多工具但没说话"和"正常回答"。 */
  replyChars: number;
  /** 思考总长度（字符）——只统计，不存正文。 */
  reasoningChars: number;
  toolCount: number;
  toolErrorCount: number;
  retryCount: number;
  /**
   * 本轮真实发出的模型请求数（每个模型往返一次）。缺失 = 该 Runtime 不报 `model_call`，**不是 0**：
   * 写 0 会让「没量」看起来像「量了，一次都没发」。
   */
  modelRequests?: number;
}

export interface TraceToolRecord {
  type: "tool";
  seq: number;
  tool: string;
  callId?: string;
  /** 这次调用开始的时刻（事件流的 `ts`）。旧 trace 没有这个字段。 */
  startedAt?: string;
  input?: string;
  /** 入参原始长度；大于 `input` 的长度说明被截断了。 */
  inputChars?: number;
  output?: string;
  outputChars?: number;
  isError: boolean;
  durationMs?: number;
}

/** Runtime 自己重试过（pi 的 `auto_retry_start`）：失败前唯一能看见真实原因的线索。 */
export interface TraceRetryRecord { type: "retry"; attempt: number; maxAttempts: number; message: string; }

/** 仅 `includeReasoning` 时出现：失败轮的思考，用来回答"当时在想什么"。 */
export interface TraceReasoningRecord { type: "reasoning"; chars: number; text: string; }

export type TraceRecord = TraceHeaderRecord | TraceToolRecord | TraceRetryRecord | TraceReasoningRecord;

/**
 * 脱敏规则。故意只覆盖**高置信度**的凭据形态：宁可漏掉一个冷门格式，也不要把正常输出改得
 * 面目全非（错误的脱敏会让证据失去价值，而漏掉的概率需要真正的密钥格式才会命中）。
 */
const REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[已脱敏]"],
  [/\b(?:sk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AKIA)[-_A-Za-z0-9]{8,}/g, "[已脱敏]"],
  [/((?:token|secret|password|passwd|pwd|api[-_]?key|appsecret|authorization)\b["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi, "$1[已脱敏]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTION_RULES) out = out.replace(pattern, replacement);
  return out;
}

/**
 * 总开关。`PROTO_AGENT_TRACE=off` 时整条链路退化成原来的行为（settle 即删草稿），
 * 便于对比与排障，也让"证据落盘"这件事永远可以被一键关掉。
 */
export function tracesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.PROTO_AGENT_TRACE ?? "").trim().toLowerCase();
  return flag !== "off" && flag !== "0" && flag !== "false" && flag !== "disabled";
}

/**
 * 思考正文存不存：`off` 永不存，`all` 每轮都存，`failed`（与不写一样）只在失败/中断轮存。
 *
 * 缺省收窄是为了不留一堆“当时在想什么”的正文（既有体积也有隐私）；但“看一看看得对不对”只能靠
 * 正文，所以给一个可长期打开的开关，而不是每次改代码重发。
 */
export type TraceReasoningMode = "off" | "failed" | "all";

/** 把配置或环境变量里的原始写法收成一个模式；认不出就 `undefined`，交给上一层回退。 */
export function reasoningModeFrom(raw: unknown): TraceReasoningMode | undefined {
  const flag = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (flag === "all" || flag === "on" || flag === "1" || flag === "true") return "all";
  if (flag === "off" || flag === "0" || flag === "false" || flag === "disabled") return "off";
  if (flag === "failed" || flag === "fail" || flag === "default") return "failed";
  return undefined;
}

/** 启动期环境变量这一层的取值（没有配置时的兜底）。 */
export function reasoningMode(env: NodeJS.ProcessEnv = process.env): TraceReasoningMode {
  return reasoningModeFrom(env.PROTO_AGENT_TRACE_REASONING) ?? "failed";
}

/** 这一轮的思考正文要不要落盘（显式模式优先，否则读环境变量）。 */
export function shouldIncludeReasoning(outcome: TraceOutcome, mode?: TraceReasoningMode): boolean {
  const resolved = mode ?? reasoningMode();
  if (resolved === "all") return true;
  if (resolved === "off") return false;
  return outcome === "failed" || outcome === "interrupted";
}

/** `<agentRoot>/sessions/traces`：与会话文件同级但独立，删/备份/淘汰互不影响。 */
export function traceDir(agentRoot: string): string { return path.join(agentRoot, "sessions", "traces"); }

/** 一轮一个文件：崩溃只影响最后一段，淘汰可以按段删，也不用担心并发追加。 */
export function traceFile(agentRoot: string, sessionId: string, executionId: string): string {
  return path.join(traceDir(agentRoot), `${sessionId}.${executionId}.jsonl`);
}

interface FoldedTrace {
  tools: TraceToolRecord[];
  retries: TraceRetryRecord[];
  reasoning: string;
  replyChars: number;
  reasoningChars: number;
  modelRequests: number;
  error?: string;
}

interface OpenTool { record: TraceToolRecord; startedMs?: number; }

/**
 * 把一轮的写前日志（事件流）折成可读的证据。
 *
 * 事件流是**字符级 delta**（实测一轮 100KB 的原始 ndjson 折完只剩 50KB 可读文本），直接用既读不懂
 * 也没法 grep。这里按 `callId` 把 `tool_started` / `tool_completed` 配对成一条工具记录，
 * 其余事件只留统计量。`ts` 是 `TurnLog` 追加时打的时间戳；缺失（旧草稿、手工构造）就不算耗时。
 */
export function foldTrace(raw: string, options: { includeReasoning?: boolean } = {}): FoldedTrace {
  const tools: TraceToolRecord[] = [];
  const openByCall = new Map<string, OpenTool>();
  const openByTool = new Map<string, OpenTool[]>();
  const retries: TraceRetryRecord[] = [];
  let reasoning = "";
  let replyChars = 0;
  let terminalChars = 0;
  let reasoningChars = 0;
  let modelRequests = 0;
  let error: string | undefined;

  const open = (tool: string, callId: string | undefined, input: unknown, ts: number | undefined): OpenTool => {
    const record: TraceToolRecord = {
      type: "tool", seq: tools.length + 1, tool, isError: false,
      ...(callId ? { callId } : {}),
      // `startedAt` 是为了能算「轮」：一步工具往返 = 一次完整上下文 prefill，所以轮次是成本的代理指标。
      // 没有它，一回合里 10 次调用到底是 10 轮还是 3 轮（每轮并行几个）永远量不出来。
      ...(ts !== undefined ? { startedAt: new Date(ts).toISOString() } : {}),
    };
    if (input !== undefined) {
      const text = redact(stringifyInput(input));
      record.input = clip(text);
      if (text.length > TRACE_FIELD_MAX) record.inputChars = text.length;
    }
    tools.push(record);
    const entry: OpenTool = { record, ...(ts !== undefined ? { startedMs: ts } : {}) };
    if (callId) openByCall.set(callId, entry);
    else openByTool.set(tool, [...(openByTool.get(tool) ?? []), entry]);
    return entry;
  };

  /** 结束一条工具记录：优先按 callId 配对，没有 callId 就配同一工具最早那条未结束的。 */
  const take = (tool: string, callId: string | undefined): OpenTool | undefined => {
    if (callId) {
      const hit = openByCall.get(callId);
      if (hit) { openByCall.delete(callId); return hit; }
    }
    const queue = openByTool.get(tool);
    const head = queue?.shift();
    if (!queue?.length) openByTool.delete(tool);
    return head;
  };

  for (const line of raw.split("\n")) {
    if (!line) continue;
    let event: AgentEvent & { ts?: number };
    try { event = JSON.parse(line) as AgentEvent & { ts?: number }; } catch { continue; }
    const ts = typeof event.ts === "number" ? event.ts : undefined;
    switch (event.type) {
      case "message_delta": replyChars += event.text.length; break;
      case "agent_completed": terminalChars = Math.max(terminalChars, event.content.length); break;
      case "reasoning":
        reasoningChars += event.text.length;
        if (options.includeReasoning) reasoning += event.text;
        break;
      case "tool_started": open(event.tool, event.callId, event.input, ts); break;
      case "tool_completed": {
        const hit = take(event.tool, event.callId);
        const entry = hit ? hit : open(event.tool, event.callId, undefined, undefined);
        entry.record.isError = event.isError === true;
        if (event.output !== undefined) {
          const text = redact(event.output);
          entry.record.output = clip(text);
          if (text.length > TRACE_FIELD_MAX) entry.record.outputChars = text.length;
        }
        if (hit?.startedMs !== undefined && ts !== undefined) entry.record.durationMs = Math.max(0, ts - hit.startedMs);
        break;
      }
      case "model_call": modelRequests += 1; break;
      case "run_retry": retries.push({ type: "retry", attempt: event.attempt, maxAttempts: event.maxAttempts, message: clip(redact(event.message)) }); break;
      case "agent_error": error = clip(redact(event.message)); break;
      default: break;
    }
  }
  return { tools, retries, reasoning, replyChars: Math.max(replyChars, terminalChars), reasoningChars, modelRequests, error };
}

/**
 * 把一次工具调用当一轮的间隔上限。
 *
 * 模型一次往返实测均 8.2s，而工具执行几乎都在 20ms 量级（2026-11-04 trace 统计）；两个量级差 400 倍，
 * 所以「张开下一秒才发下一个调用」几乎只可能是新一轮的模型往返，而不是同批并行。
 */
export const TOOL_ROUND_GAP_MS = 2000;

/** 一轮（一次模型往返内发出的全部工具调用）。 */
export interface ToolRound {
  /** 本轮在 `tools` 里的下标（升序），`length` 即这轮的批大小。 */
  indexes: number[];
  startedAt: string;
  /** 首个到末个调用的跨度；单个调用为 0。 */
  spanMs: number;
}

/**
 * 按开始时刻把工具调用分组成「轮」。
 *
 * 这就是轮次尺子：轮次 R 与批大小 B 是成本的主变量（R × 整段上下文预填充），
 * 没有它就无法证明「并行 / 首轮规划」到底有没有效果。没有 `startedAt` 的旧记录不参与分组。
 */
export function groupToolRounds(tools: TraceToolRecord[], gapMs = TOOL_ROUND_GAP_MS): ToolRound[] {
  const rounds: ToolRound[] = [];
  let current: { indexes: number[]; firstMs: number; lastMs: number } | undefined;
  tools.forEach((tool, index) => {
    if (!tool.startedAt) return;
    const ts = Date.parse(tool.startedAt);
    if (!Number.isFinite(ts)) return;
    if (current && ts - current.lastMs <= gapMs) {
      current.indexes.push(index);
      current.lastMs = Math.max(current.lastMs, ts);
      return;
    }
    if (current) rounds.push({ indexes: current.indexes, startedAt: new Date(current.firstMs).toISOString(), spanMs: current.lastMs - current.firstMs });
    current = { indexes: [index], firstMs: ts, lastMs: ts };
  });
  if (current) rounds.push({ indexes: current.indexes, startedAt: new Date(current.firstMs).toISOString(), spanMs: current.lastMs - current.firstMs });
  return rounds;
}

/** 折叠一轮草稿并落盘，成功后**删掉草稿**：两者是同一份数据的两个阶段，不共存。 */
export async function archiveTurnLog(logFile: string, request: TraceRequest & { startedAt: string }): Promise<boolean> {
  if (!tracesEnabled()) return false;
  try {
    const folded = foldTrace(await readFile(logFile, "utf8"), { includeReasoning: shouldIncludeReasoning(request.outcome, request.reasoningMode) });
    const endedAt = new Date();
    const startedMs = Date.parse(request.startedAt);
    const header: TraceHeaderRecord = {
      type: "turn",
      version: 1,
      sessionId: request.sessionId,
      executionId: request.executionId,
      agent: request.agent,
      outcome: request.outcome,
      ...(request.error || folded.error ? { error: clip(redact(request.error ?? folded.error ?? "")) } : {}),
      startedAt: request.startedAt,
      endedAt: endedAt.toISOString(),
      durationMs: Number.isFinite(startedMs) ? Math.max(0, endedAt.getTime() - startedMs) : 0,
      ...(request.prompt ? { promptPreview: clip(redact(request.prompt), TRACE_PROMPT_MAX) } : {}),
      replyChars: folded.replyChars,
      reasoningChars: folded.reasoningChars,
      toolCount: folded.tools.length,
      toolErrorCount: folded.tools.filter((tool) => tool.isError).length,
      retryCount: folded.retries.length,
      ...(folded.modelRequests > 0 ? { modelRequests: folded.modelRequests } : {}),
    };
    const records: TraceRecord[] = [header, ...folded.tools, ...folded.retries];
    if (folded.reasoning.trim()) records.push({ type: "reasoning", chars: folded.reasoning.length, text: clip(folded.reasoning, TRACE_FIELD_MAX * 4) });
    const file = traceFile(request.agentRoot, request.sessionId, request.executionId);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, { mode: 0o600 });
    await rm(logFile, { force: true }).catch(() => undefined);
    return true;
  } catch {
    // 归档失败不能影响本轮：调用方会退回原来的"删草稿"。
    return false;
  }
}

/** 删除会话时一并清掉它的全部 trace——留在这里就成了没人会再读的孤儿。 */
export async function removeSessionTraces(agentRoot: string, sessionId: string): Promise<void> {
  const dir = traceDir(agentRoot);
  let names: string[];
  try { names = await readdir(dir); } catch { return; }
  await Promise.all(names.filter((name) => name.startsWith(`${sessionId}.`)).map((name) => rm(path.join(dir, name), { force: true }).catch(() => undefined)));
}

/** 读取一轮的 trace（反思器取证用）：返回全部记录，文件不在就是空数组。 */
export async function readTrace(agentRoot: string, sessionId: string, executionId: string): Promise<TraceRecord[]> {
  let raw: string;
  try { raw = await readFile(traceFile(agentRoot, sessionId, executionId), "utf8"); } catch { return []; }
  const records: TraceRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try { records.push(JSON.parse(line) as TraceRecord); } catch { /* 撕裂的最后一行：跳过 */ }
  }
  return records;
}

/**
 * 淘汰：先按年龄删（默认 14 天），再按总量删（默认 50MB/Agent，最旧先走）。
 *
 * 没有 GC 的证据目录会长成第二个 `attachments/`（那个目录已经堆到 177MB 且没有任何清理机制），
 * 所以淘汰和归档必须同时落地。
 */
export async function sweepTraces(agentRoot: string, options: { retentionDays?: number; maxBytes?: number; now?: number } = {}): Promise<number> {
  const retentionDays = options.retentionDays ?? envNumber("PROTO_AGENT_TRACE_RETENTION_DAYS", DEFAULT_RETENTION_DAYS);
  const maxBytes = options.maxBytes ?? envNumber("PROTO_AGENT_TRACE_MAX_MB", DEFAULT_MAX_BYTES / (1024 * 1024)) * 1024 * 1024;
  const now = options.now ?? Date.now();
  const dir = traceDir(agentRoot);
  let names: string[];
  try { names = await readdir(dir); } catch { return 0; }
  const kept: Array<{ file: string; mtimeMs: number; size: number }> = [];
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    let info;
    try { info = await stat(file); } catch { continue; }
    if (now - info.mtimeMs > retentionDays * 86_400_000) {
      await rm(file, { force: true }).catch(() => undefined);
      removed += 1;
      continue;
    }
    kept.push({ file, mtimeMs: info.mtimeMs, size: info.size });
  }
  let total = kept.reduce((sum, entry) => sum + entry.size, 0);
  if (total <= maxBytes) return removed;
  for (const entry of kept.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= maxBytes) break;
    await rm(entry.file, { force: true }).catch(() => undefined);
    total -= entry.size;
    removed += 1;
  }
  return removed;
}

function envNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function clip(value: string, max = TRACE_FIELD_MAX): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 入参可能是任意 JSON（工具签名由 Runtime 定）；序列化失败也要留下点东西，绝不整条丢弃。 */
function stringifyInput(input: unknown): string {
  try { return typeof input === "string" ? input : JSON.stringify(input) ?? String(input); } catch { return String(input); }
}

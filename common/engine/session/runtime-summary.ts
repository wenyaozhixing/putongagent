import type { RuntimeAdapter, RuntimeSession, AgentEvent } from "../runtime/index.js";
import type { ModelConnection } from "../model-connections/types.js";
import { renderMessageText, renderMessagesText, type AttachmentScope } from "./context.js";
import type { SessionMessage } from "./types.js";

export interface RuntimeSummaryContext { runtime: RuntimeAdapter; agentPath: string; sessionId: string; agentRevision: string; model?: string; maxInputTokens?: number; signal?: AbortSignal; connections: ModelConnection[]; }
/** Attachments are named by absolute path, so summarising needs the same location the transcript used. */
function scopeOf(ctx: RuntimeSummaryContext): AttachmentScope { return { agentRoot: ctx.agentPath, sessionId: ctx.sessionId }; }
const CHARS_PER_TOKEN = 3; const INPUT_FRACTION = 0.5; const MERGE_FRACTION = 0.75; const PROMPT_OVERHEAD = 1200; const MAX_CHUNKS = 32; const MAX_MERGE_DEPTH = 6;
const LOCAL_SUMMARY_PROMPT = `你是一个 Agent 会话摘要助手。你需要从下面的对话片段中提取“Agent 恢复工作必须知道的关键信息”，生成结构化的局部摘要。

要求：
1. 只根据下面这一片段总结，不要臆造片段中不存在的信息。
2. 突出：用户目标、已完成的关键动作、当前状态、遇到的问题与解决方案、下一步建议。
3. 如果某个类别没有内容，请明确写“无”或省略该小标题，但“当前状态”和“用户目标”尽量保留。
4. 不假设领域，既适用于 Coding/编程任务，也适用于通用业务或研究任务。

请严格按此 Markdown 输出，不要多余开场白：

## 用户目标
...

## 已完成的关键动作
- ...

## 当前状态
...

## 遇到的问题与解决方案
- ...

## 下一步建议
- ...

对话片段：
`;
const MERGE_SUMMARY_PROMPT = `你是一个 Agent 长会话摘要合并助手。下面是对同一任务不同片段的多个局部摘要，请将它们合并成一份统一、无重复、完整保留关键状态的最终摘要。

要求：
1. 合并后按固定 Markdown 结构输出。
2. 不能遗漏任何局部摘要中的关键动作、当前状态、未解决问题。
3. 如果不同片段有冲突信息，保留更接近“当前状态”的描述并注明。
4. 最终摘要应能直接注入新的 Runtime，让 Agent 知道当前已经做到哪一步，不限定具体领域。

输出结构：

## 用户目标
...

## 已完成的关键动作
- ...

## 当前状态
...

## 遇到的问题与解决方案
- ...

## 下一步建议
- ...

需要合并的局部摘要：
`;

/**
 * 一次性纯文本调用：建一个临时 runtime session、发一句 prompt、收完整内容、然后 dispose。
 *
 * 给"不需要工具、不落消息"的场合用（会话摘要、渠道的换会话意图判定）。**调用方负责超时**：
 * 这个函数只保证成功/失败都收干净（abort + dispose），不替调用方决定等多久。
 */
export async function runOneShotPrompt(ctx: RuntimeSummaryContext, prompt: string): Promise<string> {
  const session: RuntimeSession = await ctx.runtime.createSession({ agentPath: ctx.agentPath, agentRevision: ctx.agentRevision, model: ctx.model, connections: ctx.connections });
  try {
    return await new Promise<string>((resolve, reject) => {
      let settled = false; let content = ""; let unsubscribe: () => void = () => undefined;
      const finish = (err?: Error, result?: string) => { if (settled) return; settled = true; ctx.signal?.removeEventListener("abort", onAbort); unsubscribe(); if (err) reject(err); else resolve(result ?? ""); };
      const onAbort = () => finish(new Error("Summary aborted by caller"));
      const listener = (event: AgentEvent) => { if (event.type === "message_delta") { content += event.text; return; } if (event.type === "agent_completed") { finish(undefined, event.content || content); return; } if (event.type === "agent_error") { finish(new Error(event.message || "Runtime summary agent_error")); return; } if (event.type === "run_cancelled") finish(new Error("Runtime summary run cancelled")); };
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      try { unsubscribe = ctx.runtime.subscribe(session, listener); } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); return; }
      ctx.runtime.send(session, { type: "text", text: prompt }).catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
    });
  } catch (error) { try { await ctx.runtime.abort(session); } catch {} throw error; }
  finally { try { await ctx.runtime.disposeSession?.(session.id); } catch { /* one-shot session: reaping is best-effort */ } }
}
function chunkMessages(messages: SessionMessage[], budget: number, scope: AttachmentScope): SessionMessage[][] { const chunks: SessionMessage[][] = []; let current: SessionMessage[] = []; let currentLen = 0; for (const message of messages) { const text = renderMessageText(message, scope); if (!text) continue; const len = text.length + 4; if (current.length > 0 && currentLen + len > budget) { chunks.push(current); current = []; currentLen = 0; } current.push(message); currentLen += len; } if (current.length) chunks.push(current); return chunks; }
function singleChunkBudget(maxInputTokens?: number): number { const tokens = maxInputTokens ?? 40_000; return Math.max(2000, Math.floor(tokens * CHARS_PER_TOKEN * INPUT_FRACTION) - PROMPT_OVERHEAD); }
function mergeBudget(maxInputTokens?: number): number { const tokens = maxInputTokens ?? 40_000; return Math.max(3000, Math.floor(tokens * CHARS_PER_TOKEN * MERGE_FRACTION) - PROMPT_OVERHEAD); }
function totalTextLength(list: string[]): number { return list.reduce((sum, text) => sum + text.length + 2, 0); }
function chunkSummaries(summaries: string[], maxChars: number): string[][] { const groups: string[][] = []; let current: string[] = []; let currentLen = 0; for (const summary of summaries) { const len = summary.length + 2; if (current.length && currentLen + len > maxChars) { groups.push(current); current = []; currentLen = 0; } current.push(summary); currentLen += len; } if (current.length) groups.push(current); return groups; }
async function summarizeOnce(ctx: RuntimeSummaryContext, messages: SessionMessage[]): Promise<string> { return runOneShotPrompt(ctx, LOCAL_SUMMARY_PROMPT + renderMessagesText(messages, scopeOf(ctx))); }
async function mergeOnce(ctx: RuntimeSummaryContext, summaries: string[]): Promise<string> { return runOneShotPrompt(ctx, MERGE_SUMMARY_PROMPT + summaries.map((s, i) => `----- 局部摘要 ${i + 1} -----\n${s}`).join("\n\n")); }
async function mergeSummaries(ctx: RuntimeSummaryContext, summaries: string[], depth = 0): Promise<string> { if (summaries.length <= 1) return summaries[0] ?? ""; if (depth >= MAX_MERGE_DEPTH) return summaries.join("\n").slice(0, mergeBudget(ctx.maxInputTokens)); const budget = mergeBudget(ctx.maxInputTokens); if (totalTextLength(summaries) <= budget) return mergeOnce(ctx, summaries); const merged: string[] = []; for (const group of chunkSummaries(summaries, budget)) merged.push(group.length === 1 ? group[0]! : await mergeOnce(ctx, group)); return mergeSummaries(ctx, merged, depth + 1); }
export async function summarizeMessagesWithRuntime(ctx: RuntimeSummaryContext, messages: SessionMessage[]): Promise<string | undefined> { try { const scope = scopeOf(ctx); const meaningful = messages.filter((m) => renderMessageText(m, scope).trim()); if (!meaningful.length) return ""; const budget = singleChunkBudget(ctx.maxInputTokens); if (renderMessagesText(meaningful, scope).length <= budget) return await summarizeOnce(ctx, meaningful); const chunks = chunkMessages(meaningful, budget, scope); if (chunks.length > MAX_CHUNKS) return undefined; const partial: string[] = []; for (const chunk of chunks) partial.push(await summarizeOnce(ctx, chunk)); return await mergeSummaries(ctx, partial); } catch (error) { console.error(`Runtime summary failed: ${error instanceof Error ? error.message : String(error)}`); return undefined; } }

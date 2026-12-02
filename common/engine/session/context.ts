import { attachmentPath, attachmentTextPath } from "./attachments.js";
import type { Session, SessionMessage } from "./types.js";

/**
 * ContextBuilder — decides what part of the platform transcript this turn sends
 * to the runtime.
 *
 * Core principle: the platform Session keeps the FULL transcript forever; Context
 * is only a projection of it, sized for the current model's context window.
 *
 * Modes:
 *   - fit    : transcript fits the budget → send everything.
 *   - trim   : transcript exceeds the budget → keep the most recent turns verbatim,
 *              and use an externally-provided LLM summary (`headSummary`) for older
 *              history. When no headSummary is available, fall back to a local
 *              digest so the projection still works offline. The tail is filled
 *              newest-first, so the current user message is never trimmed away.
 *   - rebuild: a fresh runtime session is created (runtime/model switch or a dead
 *              runtime session); we inject the projected context so the new session
 *              can continue without the runtime's own history files.
 */

/** Rough token↔char budget. Exact limits differ per model; this is the safety ceiling. */
export const DEFAULT_CHAR_BUDGET = 220_000; // ≈55k tokens at 4 chars/token, tuned down from 1M ctx
export const HEAD_BUDGET = 12_000; // how much "older history" head to keep in trim mode
export const RECENT_TAIL = 24; // how many most-recent messages stay verbatim in trim mode

/** Rough chars/token estimate; conservative enough for both Chinese and English. */
const CHARS_PER_TOKEN = 3;

export interface ContextOptions {
  /** Optional system preamble (e.g. agent.md content). Counted against the budget. */
  system?: string;
  /** Character ceiling for the whole prompt. Defaults to DEFAULT_CHAR_BUDGET. */
  charBudget?: number;
  /** Maximum input tokens for the model. If provided, charBudget will be calculated from this. */
  maxInputTokens?: number;
  /**
   * Optional pre-generated LLM summary of the older history.
   * In production this is produced by SessionService using the current runtime,
   * not by ContextBuilder itself.
   */
  headSummary?: string;
}

export interface BuiltContext {
  prompt: string;
  mode: "fit" | "trim";
}

export interface SplitTranscript {
  older: SessionMessage[];
  recent: SessionMessage[];
}

/** Where a session's attachment files live, so a transcript can name them by absolute path. */
export interface AttachmentScope {
  agentRoot: string;
  sessionId: string;
}

/**
 * Serialize one message into transcript text.
 *
 * Attachments are named by absolute path so the Agent can `read` them directly. This is the single
 * place that renders them: the first send and a rebuilt session share it, so neither can drift into
 * a different form (an earlier version handed one a url and the other a path).
 */
export function renderMessageText(message: SessionMessage, scope: AttachmentScope): string {
  const lines: string[] = [];
  const attachments = message.attachments ?? [];
  if (attachments.length) {
    lines.push("附件（用 read 工具查看）：");
    for (const attachment of attachments) {
      lines.push(`- ${attachmentPath(scope.agentRoot, scope.sessionId, attachment.id)}`);
      if (attachment.hasText) {
        lines.push(`  纯文本副本（建议先读，省 token）：${attachmentTextPath(scope.agentRoot, scope.sessionId, attachment.id)}`);
      }
    }
  }
  if (message.text) lines.push(message.text);
  return lines.join("\n");
}

/** Serialize a list of messages into the same role-prefixed transcript text used for prompt injection. */
export function renderMessagesText(messages: SessionMessage[], scope: AttachmentScope): string {
  const blocks: string[] = [];
  for (const message of messages) {
    const role = message.role === "user" ? "用户" : "助手";
    const text = renderMessageText(message, scope);
    if (!text) continue;
    blocks.push(`${role}：\n${text}`);
  }
  return blocks.join("\n\n");
}

/** Split transcript into older and recent tail, matching ContextBuilder trim semantics. */
export function splitForTrim(messages: SessionMessage[], recentTail: number = RECENT_TAIL): SplitTranscript {
  const recent = messages.slice(-recentTail);
  const older = messages.slice(0, Math.max(0, messages.length - recentTail));
  return { older, recent };
}

/** Convert maxInputTokens to a conservative character budget. */
export function charBudgetFromTokens(maxInputTokens: number | undefined): number {
  if (maxInputTokens) return Math.max(1000, Math.floor(maxInputTokens * CHARS_PER_TOKEN));
  return DEFAULT_CHAR_BUDGET;
}

const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, n));

/**
 * Local digest used only as an offline fallback when no LLM summary was produced.
 * It is intentionally less smart than the runtime summary, but avoids losing the
 * whole older history when the runtime is unavailable for summary generation.
 */
function localDigest(messages: Session["messages"], maxChars: number, scope: AttachmentScope): string {
  const parts: string[] = [];
  let used = 0;
  for (const message of messages) {
    const role = message.role === "user" ? "用户" : "助手";
    const text = renderMessageText(message, scope).trim().replace(/\s+/g, " ");
    if (!text) continue;
    const line = `${role}：${text.length > 160 ? `${text.slice(0, 160)}…` : text}`;
    if (used + line.length + 1 > maxChars) break;
    parts.push(line);
    used += line.length + 1;
  }
  return parts.join("\n");
}

/**
 * Build the projected context for one turn. Pure projection: no I/O and no model calls.
 * If you want an LLM summary of old history, generate it beforehand and pass it in as
 * `options.headSummary`.
 */
export function buildContext(session: Session, options: ContextOptions = {}): BuiltContext {
  const budget = options.charBudget ?? charBudgetFromTokens(options.maxInputTokens);
  const system = options.system?.trim() ?? "";
  const systemLen = system ? system.length + 2 : 0;
  const remaining = Math.max(1, budget - systemLen);
  const scope: AttachmentScope = { agentRoot: session.agentRoot, sessionId: session.id };

  // ---- try to fit everything -------------------------------------------
  let body = "";
  for (const message of session.messages) {
    const role = message.role === "user" ? "用户" : "助手";
    const text = renderMessageText(message, scope);
    if (!text) continue;
    const block = `${role}：\n${text}\n\n`;
    if (body.length + block.length > remaining) { body = ""; break; } // will fall through to trim
    body += block;
  }
  if (body) {
    const prompt = system ? `${system}\n\n${body.trim()}` : body.trim();
    return { prompt, mode: "fit" };
  }

  // ---- transcript too long: keep recent verbatim, condense older ---------
  const { older, recent } = splitForTrim(session.messages);
  const olderText = renderMessagesText(older, scope);
  const headBudget = clamp(HEAD_BUDGET, 1000, Math.floor(remaining * 0.4));

  // If the older part is already small, keep it complete instead of summarizing it.
  let head: string;
  if (olderText.length <= headBudget) {
    head = olderText;
  } else {
    head = options.headSummary?.trim() || localDigest(older, headBudget, scope);
  }

  // Fill the tail from the NEWEST message backwards. Filling oldest→newest and stopping at the
  // budget silently dropped the end of the tail — i.e. the latest turns, including the user's
  // current question — leaving the model a prompt with no task at all (A3). The newest user
  // message (and everything after it) is therefore mandatory, even if it alone exceeds the
  // sub-budget; older turns are backfilled only while they fit.
  const tailBudget = Math.max(1, Math.floor(remaining * 0.9));
  let lastUser = -1;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    if (recent[i]!.role === "user") { lastUser = i; break; }
  }
  const tailBlocks: string[] = [];
  let tailLen = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const message = recent[i]!;
    const role = message.role === "user" ? "用户" : "助手";
    const text = renderMessageText(message, scope);
    if (!text) continue;
    const block = `${role}：\n${text}\n\n`;
    const mandatory = (lastUser >= 0 && i >= lastUser) || tailBlocks.length === 0;
    if (!mandatory && tailLen + block.length > tailBudget) break; // never let the tail exceed the window
    tailBlocks.unshift(block);
    tailLen += block.length;
  }
  const tail = tailBlocks.join("");

  const parts: string[] = [];
  if (system) parts.push(system);
  if (head) parts.push(`## 此前的对话（较早期，简略）\n${head}`);
  if (tail) parts.push(`## 最近的对话\n${tail.trim()}`);
  return { prompt: parts.join("\n\n"), mode: "trim" };
}

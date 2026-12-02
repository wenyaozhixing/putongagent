import type { RuntimePermissionConfig, ThinkingEffort } from "../runtime/types.js";
export type SessionStatus = "active" | "completed" | "aborted";
export type ExecutionStatus = "idle" | "running" | "succeeded" | "failed" | "cancelled";
export type MessageStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export interface SessionMessage { id: string; role: "user" | "assistant"; text: string; attachments?: SessionAttachment[]; createdAt: string; status?: MessageStatus; executionId?: string; }

/**
 * A file on a message, in either direction: something the user attached, or something the Agent
 * produced. Images are not a separate kind — only the chat renders them differently.
 *
 * `id` is the stored file name inside the session's attachment directory; the absolute path and
 * the URL are derived from it (see `attachments.ts`), never stored.
 */
export interface SessionAttachment {
  id: string;
  /** Display name, as the user or the Agent named it. */
  name: string;
  mime: string;
  size: number;
  direction: "in" | "out";
  /** Whether a plain-text extraction of this file exists beside it. */
  hasText?: boolean;
}
export interface Session {
  id: string; runtimeSessionId?: string; agent: string; agentRoot: string; agentRevision: string; runtime: string; model?: string;
  /**
   * Content hash of the injected assets (`agent.md`, `skills/`) the current runtime session
   * was built from. When it drifts, the runtime session is rebuilt so an Evolution commit
   * takes effect in this conversation instead of the next one.
   */
  assetsFingerprint?: string;
  /** Runtime permission preset for this conversation. */
  permissions?: RuntimePermissionConfig;
  /** Thinking effort for this conversation; unset leaves the Runtime/model default in place. */
  thinkingEffort?: ThinkingEffort;
  /** User-level visibility flag — archived sessions are hidden from the default list. */
  archived?: boolean;
  /**
   * 用户手动置顶：列表里排在未置顶会话之前。纯 UI 元数据，不进入 Runtime 上下文；
   * 与会话记录同一个文件，删除会话即随之消失，因此不存在需要清理的孤儿记录。
   */
  pinned?: boolean;
  /**
   * User-set display name for the conversation. Absent means the list derives a label from the
   * opening message; this is UI metadata only and is never sent to the Runtime.
   */
  title?: string;
  status: SessionStatus; executionStatus: ExecutionStatus; activeExecutionId?: string; lastError?: string; messages: SessionMessage[];
  createdAt: string; updatedAt: string;
}
/**
 * The list view of a session: everything the sidebar needs, and nothing from the transcript.
 *
 * A conversation's `messages` dominate its file (measured at ~99% of the JSON), so `list()` used to
 * ship every message of every session just to render eight labels. `preview` is the one transcript
 * field the list actually needs — it derives the default title — and it is truncated at write time.
 * Full messages stay behind `get(id)`.
 */
export interface SessionSummary {
  id: string;
  agent: string;
  archived: boolean;
  pinned: boolean;
  /** User-set display name; absent means the list derives one from `preview`. */
  title?: string;
  executionStatus: ExecutionStatus;
  status: SessionStatus;
  /** Opening message text, truncated — enough to derive a label, never a wall of pasted content. */
  preview: string;
  messageCount: number;
  updatedAt: string;
}

export interface SessionStore {
  create(session: Session): Promise<void>;
  get(id: string): Promise<Session | null>;
  update(session: Session): Promise<void>;
  list(agent?: string, archived?: boolean): Promise<Session[]>;
  /** Projection of `list()` without any `messages`: what an always-on list/poll should use. */
  listSummaries(agent?: string, archived?: boolean): Promise<SessionSummary[]>;
  /** Session count per Agent, read from the directory — no file contents are parsed. */
  countByAgent(): Promise<Map<string, number>>;
  /** 每个 Agent 最近一次会话写入时间（ms）。仅 `stat` 目录，不解析文件内容。`owners` 由调用方传入以免重复列 Agent。 */
  lastActivityByAgent(owners?: readonly { name: string; root: string }[]): Promise<Map<string, number>>;
  delete(id: string): Promise<void>;
}
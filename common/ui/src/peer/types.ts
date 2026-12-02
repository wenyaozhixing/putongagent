/**
 * 面板看到的形状 —— 与 `common/engine/peer/derive.ts` 的**事实**一一对应，但不 import 引擎。
 *
 * 界面的边界在 `catalog.ts:20` 那条约定上：UI 不 import 引擎。所以这里手抄一份字段，
 * 服务端多给字段不会崩，少给字段就是编译期错误——比 `any` 强，也比把引擎拖进浏览器包便宜。
 */

export type PeerRowStatus =
  | "queued"
  | "pending"
  | "running"
  | "review"
  | "done"
  | "rejected"
  | "failed"
  | "expired"
  | "noOutput"
  | "stuck"
  | "cancelled"
  | "sessionGone"
  | "stale";

export type PeerAction = "open" | "cancel" | "accept" | "reject" | "rework" | "retry" | "abandon" | "extend";

export interface PeerArtifactView {
  id: string;
  kind: "file" | "text" | "link";
  path?: string;
  messageId?: string;
  url?: string;
  verified: boolean;
  verifyNote: string;
  auto?: boolean;
}

export interface PeerRowView {
  taskId: string;
  title: string;
  agent: string;
  peerSessionId: string;
  status: PeerRowStatus;
  blockedBy?: { taskId: string; title: string };
  rework: number;
  attempts: number;
  elapsedMs?: number;
  exitCode?: number;
  failureDetail?: string;
  artifact?: PeerArtifactView;
  rejectNote?: string;
  actions: PeerAction[];
}

export interface PeerBatchView {
  id: string;
  title: string;
  specVersion: number;
  createdAt: string;
  rows: PeerRowView[];
  doneCount: number;
  total: number;
  failedCount: number;
  /** 用户已关掉这一批（服务端落盘）：界面不再画横条。 */
  dismissed: boolean;
}

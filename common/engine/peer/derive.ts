/**
 * 把「落盘的任务」+「job 的运行状态」+「会话现状」推到界面要的那一行——**只输出事实，不输出文案**。
 *
 * 为什么文案不在这里：界面（`ui/src/peer/peerModel.ts`）不 import 引擎（见 `ui/src/catalog.ts`），
 * 一层有一层的形状。引擎给状态码与数字，界面负责翻译成中文/英文并决定颜色，避免同一句话两处写。
 *
 * 一条原则贯穿全篇：**推不出来就说不出来**。没有 `verified` 产物就没有「做好了」；拿不到退出码就
 * 不编一个；会话已经没了就明说会话没了，不拿「在跑」冒充。
 */

import { verifiedArtifact, type PeerArtifact, type PeerBatch, type PeerTask } from "./model.js";

/** job 侧的事实（`JobStatus` 的子集；这里不 import 它，避免引擎两个子系统互相依赖）。 */
export interface PeerJobFact {
  phase: string;
  reason?: string;
  exitCode?: number;
  detail?: string;
  startedAt?: string;
  /** 这一轮结束的时间（job 的 `firedAt`）。用于算耗时；拿不到就不显示耗时，不编。 */
  finishedAt?: string;
}

/** 会话侧的事实。`lastAssistant` 只在「需要自动认领产物」时才读。 */
export interface PeerSessionFact {
  executionStatus: string;
  activeExecutionId?: string;
  /** `createdAt`：没有执行 id 时，只能靠「这条回复晚于本次开跑」判断它属不属于这一轮。 */
  lastAssistant?: { id: string; executionId?: string; createdAt?: string };
}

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
  /** 做完了，但是按旧版共享要求做的（`specVersion` 落后）：要人看一眼，不该当「完成」计数。 */
  | "stale";

export type PeerAction = "open" | "cancel" | "accept" | "reject" | "rework" | "retry" | "abandon" | "extend";

export interface PeerRow {
  taskId: string;
  title: string;
  agent: string;
  peerSessionId: string;
  status: PeerRowStatus;
  /** 排队原因（等哪个任务 / 等会话空出来）。 */
  blockedBy?: { taskId: string; title: string };
  rework: number;
  attempts: number;
  /**
   * 这一轮的耗时（毫秒）：`running` 是「至今跑了多久」，其它状态是「从头到尾用了多久」。
   * 拿不到开始/结束时间就不给——不拿两个猜测的数字减一下。
   */
  elapsedMs?: number;
  exitCode?: number;
  /** 最近一次失败原因的原文（job 的 detail / 退出码说明）。 */
  failureDetail?: string;
  /** 当前被认可的产物；没有就是没有。 */
  artifact?: PeerArtifact;
  /** 用户打回时写的那句话。 */
  rejectNote?: string;
  actions: PeerAction[];
}

export interface PeerBatchView {
  id: string;
  title: string;
  specVersion: number;
  createdAt: string;
  rows: PeerRow[];
  /** 已通过的任务数 / 总数（总数不含被放弃的）。 */
  doneCount: number;
  total: number;
  /** 没成功、又不会自己变好的条数（失败 / 到期 / 没留产物 / 返工过多 / 会话已不在）。 */
  failedCount: number;
  /** 用户已经关掉这一批（落盘在批次文件里，见 `PeerBatch.dismissedAt`）。 */
  dismissed: boolean;
}

/**
 * 还没落地的行状态：在跑、排队、等人工拍板。
 *
 * 界面自己抄了一份（`ui/src/peer/peerModel.ts` 的 `isBatchFinished`）：UI 不 import 引擎，
 * 两处的判据必须一致——这边管「服务端让不让关」，那边管「按钮画不画」。
 */
const UNFINISHED_STATUSES = new Set<PeerRowStatus>(["running", "queued", "pending", "review"]);

/** 这批活是不是全部落地了（可以关掉）。空批次不算：没人有理由去关一件还没拆开的活。 */
export function batchFinished(view: PeerBatchView): boolean {
  return view.rows.length > 0 && view.rows.every((row) => !UNFINISHED_STATUSES.has(row.status));
}

const ACTIVE_PHASES = new Set(["pending", "running", "firing"]);

/** 算得出耗时的状态。排队/待派还没有真正的一轮，不报耗时。 */
const TIMED_STATUSES = new Set<PeerRowStatus>(["running", "done", "failed", "expired", "noOutput", "cancelled", "rejected"]);

/** 不会自己变好、需要人看一眼的状态。 */
const FAILED_STATUSES = new Set<PeerRowStatus>(["failed", "expired", "noOutput", "stuck", "sessionGone", "stale"]);

/** `dispatch.mjs` 超时的独占退出码（与「真失败」的 1 分开）；契约见该脚本文档头。 */
export const DISPATCH_TIMEOUT_EXIT = 3;

function lastJobFact(task: PeerTask, jobFact: (id: string) => PeerJobFact | undefined): { id: string; fact: PeerJobFact } | null {
  for (let i = task.jobIds.length - 1; i >= 0; i -= 1) {
    const id = task.jobIds[i];
    const fact = id ? jobFact(id) : undefined;
    if (id && fact) return { id, fact };
  }
  return null;
}

function actionsFor(status: PeerRowStatus, task: PeerTask, verified: boolean): PeerAction[] {
  if (task.abandoned) return [];
  switch (status) {
    case "done":
    case "cancelled":
      return [];
    case "review":
      return ["accept", "reject", "open"];
    case "running":
      return ["cancel", "open"];
    case "stuck":
      // 以前这里是 `redispatch`：路由与 `peer.mjs` 都没有这个动作，照着行的动作清单去执行会拿到
      // 「未知命令」，而真正能救 stuck 的是 `retry`（它会对 stuck 清返工计数后重派）。
      return ["retry", "abandon", "open"];
    case "failed":
    case "noOutput":
    case "rejected":
    case "pending":
      return ["retry", "open"];
    case "expired":
      return ["extend", "retry", "open"];
    case "sessionGone":
      return ["retry"];
    case "stale":
      // 旧版产物不是废品，但也不能拿来交差：要么重做这一步，要么就让它留着并明确标出来。
      return ["rework", "open"];
    case "queued":
      return verified ? [] : [];
    default:
      return [];
  }
}

/**
 * 这条回复是不是「我们派的这一轮」写的。
 *
 * 先看执行 id（最强证据）；拿不到执行 id 时才退到时间：回复必须晚于本次开跑，留 2 秒时钟宽容。
 * 两个都拿不到就判否——宁可说「没留产物」，也不能拿上一轮的结论冒充当轮交付。
 */
function fromThisRun(candidate: { executionId?: string; createdAt?: string }, task: PeerTask): boolean {
  if (task.executionId) return candidate.executionId === task.executionId;
  const started = Date.parse(task.startedAt ?? "");
  const at = Date.parse(candidate.createdAt ?? "");
  return Number.isFinite(started) && Number.isFinite(at) && at + 2000 >= started;
}

/**
 * 一条任务 → 一行事实。
 *
 * 判定顺序是有讲究的：先看人已经做过什么（`done`/`cancelled`/`abandoned`），再看依赖，最后才看 job。
 * 反过来会被「job 早就结束了但用户还没验收」这种正常状态带偏。
 */
function deriveRow(task: PeerTask, batch: PeerBatch, jobFact: (id: string) => PeerJobFact | undefined, sessionFact: (id: string) => PeerSessionFact | undefined): PeerRow {
  const session = sessionFact(task.peerSessionId);
  const artifact = verifiedArtifact(task);
  const job = lastJobFact(task, jobFact);
  const base = {
    taskId: task.id,
    title: task.title,
    agent: task.agent,
    peerSessionId: task.peerSessionId,
    rework: task.rework,
    attempts: task.attempts,
    ...(artifact ? { artifact } : {}),
    ...(task.rejectNote ? { rejectNote: task.rejectNote } : {}),
  };

  const finish = (status: PeerRowStatus, extra: Partial<PeerRow> = {}): PeerRow => {
    const startedMs = Date.parse(job?.fact.startedAt ?? task.startedAt ?? "");
    const endedMs = Date.parse(job?.fact.finishedAt ?? task.endedAt ?? "");
    const elapsedMs =
      TIMED_STATUSES.has(status) && Number.isFinite(startedMs)
        ? Math.max(0, (Number.isFinite(endedMs) ? endedMs : Date.now()) - startedMs)
        : undefined;
    return {
      ...base,
      status,
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
      actions: actionsFor(status, task, Boolean(artifact)),
      ...extra,
    };
  };

  // 共享要求在它做完之后升过版：产物是按旧要求做的，不能当「完成」计数（用户改一次规格，
  // 下游还拿着上一版成果交差是这套机制最容易出的假完成）。
  const staleSpec = typeof task.specVersion === "number" && task.specVersion < batch.specVersion;
  const doneStatus: PeerRowStatus = staleSpec ? "stale" : "done";

  if (task.abandoned) return finish("cancelled");
  if (task.state === "cancelled") return finish("cancelled");
  if (task.state === "done") {
    // 记过产物的步骤，产物一旦失效（被覆盖/删掉）就不再有「完成」这个资格。
    if (task.artifacts.length && !artifact) {
      const broken = task.artifacts[task.artifacts.length - 1];
      return finish("noOutput", { failureDetail: `产物失效：${broken?.verifyNote || "校验不再通过"}` });
    }
    return finish(doneStatus);
  }
  if (task.state === "stuck") return finish("stuck", { ...(task.lastError ? { failureDetail: task.lastError } : {}) });
  if (!session) return finish("sessionGone");

  // 依赖没做完就不许显示「在跑」——否则界面会替一个还没开始的活报进度。
  const blocked = task.deps
    .map((id) => batch.tasks.find((item) => item.id === id))
    .find((dep) => dep && dep.state !== "done");
  if (blocked) return finish("queued", { blockedBy: { taskId: blocked.id, title: blocked.title } });

  if (!job) {
    // job 记录丢了但会话还在跑：报「运行中」而不是「待派发」，否则结算会再派一条进来，
    // 两条 job 抢一条会话，后一条必然撞 `Session is busy`（自造的失败）。
    if (session.executionStatus === "running") return finish("running");
    return finish(task.state === "rejected" ? "rejected" : "pending");
  }

  const fact = job.fact;
  if (ACTIVE_PHASES.has(fact.phase)) {
    return finish("running");
  }

  if (fact.phase === "fired") {
    // 到期不是「跑完了」：平台只终止了派发，目标会话可能还在跑（见设计 §四）。
    if (fact.reason === "expires") return finish("expired");
    // 有产物就算完成：**没有人再点「通过」**（2026-11-02 用户要求去掉验收按钮）。
    // 「完成」的依据依旧是产物校验，不是模型自报。
    if (artifact) return finish(doneStatus);
    // 没登记产物时，用**这一轮**最后一条 assistant 回复当文本产物（避免「写了报告却说没留产物」）。
    // 必须证明它属于本轮：返工重置会清掉 `executionId`，按旧逻辑「没有执行 id 就放行」会把
    // 上一轮的回复当成这一版的交付（评审 01/02 都实测到了）。
    const candidate = session.lastAssistant;
    if (candidate && candidate.id && fromThisRun(candidate, task)) {
      return finish("done", {
        artifact: {
          id: `auto-${task.id}`,
          taskId: task.id,
          kind: "text",
          messageId: candidate.id,
          ...(candidate.executionId ? { executionId: candidate.executionId } : {}),
          verified: true,
          verifyNote: "auto",
          checkedAt: new Date().toISOString(),
          auto: true,
        },
      });
    }
    return finish("noOutput", {
      ...(fact.reason === "lost" ? { failureDetail: "平台重启或崩溃让它没留下结局（不是跑失败）" } : {}),
    });
  }

  if (fact.phase === "failed") {
    // `dispatch.mjs` 的超时用独占退出码（`DISPATCH_TIMEOUT_EXIT`）：那件事叫「到时间上限」，
    // 不叫「跑失败」——用户看到的按钮也不同（延长预算 vs 重试）。
    if (fact.exitCode === DISPATCH_TIMEOUT_EXIT) return finish("expired");
    return finish("failed", {
      ...(typeof fact.exitCode === "number" ? { exitCode: fact.exitCode } : {}),
      ...(fact.detail ? { failureDetail: fact.detail } : {}),
    });
  }
  if (fact.phase === "cancelled") return finish("cancelled");
  return finish("pending");
}

/** 一个批次 → 面板要的全部事实。纯函数：同样的输入永远同样的输出（时间除外）。 */
export function deriveBatch(
  batch: PeerBatch,
  jobFact: (id: string) => PeerJobFact | undefined,
  sessionFact: (id: string) => PeerSessionFact | undefined,
): PeerBatchView {
  const rows = batch.tasks.map((task) => deriveRow(task, batch, jobFact, sessionFact));
  const visible = rows.filter((row) => row.status !== "cancelled");
  const doneCount = visible.filter((row) => row.status === "done").length;
  const failedCount = rows.filter((row) => FAILED_STATUSES.has(row.status)).length;
  return {
    id: batch.id,
    title: batch.title,
    specVersion: batch.specVersion,
    createdAt: batch.createdAt,
    rows,
    doneCount,
    total: visible.length,
    failedCount,
    dismissed: Boolean(batch.dismissedAt),
  };
}

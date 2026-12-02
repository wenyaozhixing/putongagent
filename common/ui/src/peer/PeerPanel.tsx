/**
 * 派活进展面板：收起时一行字，点开是输入框上方的一块。
 *
 * 硬约束（都来自评审与用户反馈）：
 * 1. **没派活时什么都不渲染**——聊天页的 DOM 一处都不多（`batches.length === 0` 直接 null）。
 * 2. **不抢输入框的注意力**：收起行比输入框轻，只有出问题时才上色。
 * 3. **和输入框同宽、同一条竖线**：展开后是输入框上方的一块，不是盖在对话上的浮层
 *    （2026-11-02 用户按截图否掉了浮层版）。
 * 4. **每行只有「真能改状态」的动作**：默认收起时仍然只是一个通往那个 agent 对话的入口
 *    （2026-11-02 用户要求「简化人的操作逻辑」，去掉了「通过/打回/打开」三颗常驻按钮）；
 *    展开后，行尾给出引擎算好的合法动作（`row.actions`）。它以前完全没人读：叫停 / 重试 /
 *    放弃 / 延长在界面上不可达，用户只能对 Agent 说「把它停掉」，再由 Agent 去跑脚本
 *    （2026-11-07 review P2）。这里只渲染服务端已经认的动作，不自己发明。
 * 5. **展开/收起要有动画**：面板常驻在 DOM 里，用 `grid-template-rows: 0fr → 1fr` 过渡，
 *    两个方向都动；收起时 `inert` 掉里面的按钮，键盘 Tab 不会跳进看不见的面板。
 * 6. **干完了才有关闭**：这批活全部落地（无在跑、无排队、无待验收）之前，面板头上根本
 *    不渲染「关闭」（2026-11-07 用户：没完就别显示那个按钮，完了才显示）。出现后按它不是
 *    收起，而是把整条横条一起收掉，而且**记在服务端**（批次文件的 `dismissedAt`）——
 *    刷新、换标签页、换机器都不回来。新进展（重新派活）时服务端清掉这个标记，横条重新出现。
 *    收起面板只走横条本身（再按一下 ▾）与 Esc。
 *    以前的错法：记忆只写在这个浏览器的 localStorage 里，换个入口/清一次缓存就“又出现了”。
 *
 * Esc 的坑：聊天页已经把 Esc 绑成「停止这一轮」（`views/chat.tsx`），而 document 上的监听在冒泡末端，
 * 会两个一起触发。所以这里用 **capture 阶段 + stopPropagation**，展开时 Esc 只收起面板。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { sameJson } from "../data-equality";
import { currentLocale, translate } from "../i18n";
import type { MsgKey } from "../i18n/dict.zh";
import { artifactLine, conciseTitle, durationText, isBatchFinished, noteLine, shouldShowBatch, statusBadge, stripLine } from "./peerModel";
import type { PeerAction, PeerBatchView, PeerRowView } from "./types";
import "./peer.css";

function t(key: MsgKey, vars?: Record<string, string | number>): string {
  return translate(currentLocale(), key, vars);
}

const POLL_MS = 6000;

/** 服务端认的 7 个动作的按钮文案。表里没有的一律不渲染（`open` 由整行点击承担）。 */
const ACTION_LABEL: Record<PeerAction, MsgKey> = {
  open: "peer.action.open",
  accept: "peer.action.accept",
  reject: "peer.action.reject",
  rework: "peer.action.rework",
  retry: "peer.action.retry",
  abandon: "peer.action.abandon",
  extend: "peer.action.extend",
  cancel: "peer.action.cancel",
};

export function PeerPanel({ sessionId }: { sessionId: string }) {
  const [batches, setBatches] = useState<PeerBatchView[]>([]);
  const [open, setOpen] = useState(false);
  /** 正在提交的动作（`taskId:action`）：只禁用那一颗按钮，别让整行跟着闪。 */
  const [pending, setPending] = useState<string | null>(null);
  /** 刚点过「关闭」但服务端还没回话的那一批：立刻收起横条，不等下一轮轮询。 */
  const [closing, setClosing] = useState<string | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.peer.batches(sessionId);
      // 5 秒一次：内容没变就保住旧引用（否则整块面板每 5 秒无意义重渲染一次）。
      setBatches((previous) => (sameJson(previous, next) ? previous : next));
    } catch {
      /* 取不到就当没有：面板不是主功能，不该因为一次失败弹错误 */
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
    // 窗口在后台时不问：批次进度只对正在看的人有意义，切回来那次 `focus` 会补上。
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  // 只显示**最近一批**：用户的心智是「我现在派的这件活」，上一件做完的活挤在同一块里会
  // 让人以为新任务没开始（2026-11-02 用户按截图否掉了多个批次叠在一起，7 步混成一串）。
  // 旧批次不删，仍在批次数据与 plan.md 里，回看走计划文件。
  const latest = useMemo(() => {
    const withRows = batches.filter((batch) => batch.rows.length > 0);
    return withRows.reduce<PeerBatchView | null>(
      (best, batch) => (!best || batch.createdAt > best.createdAt ? batch : best),
      null,
    );
  }, [batches]);

  // 关掉的那批不再画：服务端已落盘（`batch.dismissed`），或我刚点过还没轮询回来。
  // 记忆放服务端而不是 localStorage：换标签页 / 换机器 / 清缓存都不该让它再冒出来（2026-11-07）。
  const visible = useMemo<PeerBatchView[]>(
    () => (latest && shouldShowBatch(latest, closing) ? [latest] : []),
    [latest, closing],
  );

  /** 只收起面板：横条本身与 Esc 走这条。
   *  不做焦点回位——见 JobsPanel 同处注释（2026-11-17：回位会让按钮凭空亮出焦点环）。 */
  const collapse = useCallback(() => {
    setOpen(false);
  }, []);

  /** 关掉整批：只在「已全部落地」时出现，所以不做条件反弹；服务端还会再拦一道。 */
  const dismiss = useCallback(() => {
    setOpen(false);
    if (!latest) return;
    const target = latest.id;
    setClosing(target);
    void api.peer
      .dismiss(target)
      .then(() => load())
      .catch(() => setClosing(null)); // 关不掉（还没完 / 网络断了）就让横条回来，不假装关掉了
  }, [latest, load]);

  // 收起时把面板里的东西从键盘路径里摘掉：动画期间它还在画面上，但不该能被点开。
  useEffect(() => {
    shellRef.current?.toggleAttribute("inert", !open);
  }, [open, visible.length]);

  // 展开后 Esc 只收起面板（capture 抢先，不让聊天页同时「停止这一轮」）。
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      collapse();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, collapse]);

  const act = async (batchId: string, row: PeerRowView, action: PeerAction) => {
    // 打回与返工必须说明「要改什么」，否则对方只能猜；其余动作没有附加参数。
    let note: string | undefined;
    if (action === "rework" || action === "reject") {
      const typed = window.prompt(t("peer.action.notePrompt"), "");
      if (!typed || !typed.trim()) return;
      note = typed.trim();
    }
    const key = `${row.taskId}:${action}`;
    setPending(key);
    try {
      await api.peer.act(batchId, row.taskId, action, note);
      await load();
    } catch {
      /* 一次失败不该把面板打散：下一轮轮询会把真实状态拉回来 */
    } finally {
      setPending(null);
    }
  };

  const openSession = (row: PeerRowView) => {
    window.location.hash = `#/a/${encodeURIComponent(row.agent)}/chat/s/${encodeURIComponent(row.peerSessionId)}`;
  };

  if (!visible.length) return null;

  // 汇总行只讲这一批：跨批相加会出现「5/7 步完成」这种谁也读不懂的数字。
  const current = visible[0]!;
  const failed = current.failedCount;
  const headline = stripLine(current);
  // 没完就别露「关闭」：这时它只能收起，而收起横条自己就能干（再按一下 ▾）。
  const canDismiss = isBatchFinished(current);

  return (
    <div className="peer-dock">
      <button
        type="button"
        className={`peer-strip${failed > 0 ? " has-attention" : ""}`}
        aria-expanded={open}
        aria-controls="peer-panel"
        title={current.title ? `${t("peer.strip.title")}\n${current.title}` : t("peer.strip.title")}
        onClick={() => (open ? collapse() : setOpen(true))}
      >
        <span className="peer-strip-dot" aria-hidden="true" />
        <span className="peer-strip-text">{headline}</span>
        <span className="peer-strip-caret" aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      <div className={`peer-panel-shell${open ? " open" : ""}`} ref={shellRef}>
        <div className="peer-panel-clip">
          <div className="peer-panel" id="peer-panel" aria-label={t("peer.panel.label")}>
            <div className="peer-panel-head">
              <span className="peer-panel-title">{t("peer.panel.title")}</span>
              {canDismiss && (
                <button type="button" className="peer-close" onClick={dismiss}>{t("peer.panel.close")}</button>
              )}
            </div>
            <div className="peer-batches">
              {visible.map((batch) => (
                <section className="peer-batch" key={batch.id}>
                  <div className="peer-batch-head">
                    <span className="peer-batch-title">{batch.title}</span>
                  </div>
                  {batch.rows.map((row) => {
                    const badge = statusBadge(row);
                    const duration = durationText(row.elapsedMs);
                    const artifact = artifactLine(row);
                    // 题面里已经带了文件名（「…/script.md」）就不再补一遍「· script.md」。
                    const showArtifact = artifact && !conciseTitle(row.title).includes(artifact) ? artifact : null;
                    const detail = noteLine(row);
                    // `open` 就是「点整行进对话」，不必再来一颗按钮；其余动作展开后才给。
                    const acts = row.actions.filter((action) => action !== "open");
                    return (
                      <div className="peer-task" key={row.taskId}>
                      <button
                        type="button"
                        className="peer-task-main"
                        onClick={() => openSession(row)}
                        title={`${t("peer.task.open", { agent: row.agent })}\n${row.title}`}
                      >
                        <span className="peer-task-top">
                          <span className={`peer-badge peer-badge-${badge.tone}`}>{badge.label}</span>
                          <span className="peer-task-agent">{row.agent}</span>
                          {duration ? <span className="peer-task-time">{duration}</span> : null}
                          <span className="peer-task-go" aria-hidden="true">›</span>
                        </span>
                        <span className="peer-task-title">
                          {conciseTitle(row.title)}
                          {showArtifact ? <span className="peer-task-artifact"> · {showArtifact}</span> : null}
                        </span>
                        {detail ? <span className="peer-task-note">{detail}</span> : null}
                      </button>
                      {open && acts.length > 0 && (
                        <span className="peer-task-actions">
                          {acts.map((action) => (
                            <button
                              key={action}
                              type="button"
                              className="peer-task-act"
                              disabled={pending !== null}
                              onClick={() => void act(batch.id, row, action)}
                            >
                              {t(ACTION_LABEL[action])}
                            </button>
                          ))}
                        </span>
                      )}
                      </div>
                    );
                  })}
                </section>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

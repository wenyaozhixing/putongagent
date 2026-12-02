/**
 * 后台任务清单：收起时一行字（角标 + 标题摘要），点开逐条列出来。
 *
 * 为什么和「派活进展」（`peer/PeerPanel`）长一个样：用户 2026-11-06 明确要求
 * 「这个也要像协作一样，点击会展开，显示每一条后台任务」——同一位置、同一交互，学一次就够了。
 *
 * 硬约束：
 * 1. **没有在跑的任务就什么都不渲染**（`total === 0` 直接 null），聊天页 DOM 一处都不多。
 * 2. **不给 job id、不给日志路径**：那是排障信息，不是用户要看的东西；行的标题就是它。
 * 3. **行不是按钮**：后台任务没有可跳转的目标，做成一排假按钮只会让人以为点了会有事发生。
 * 4. **展开/收起有动画**，收起时 `inert`，键盘 Tab 不会跳进看不见的面板。
 * 5. Esc 只收起面板：聊天页把 Esc 绑成「停止这一轮」，这里用 capture 阶段抢先。
 * 6. **子代理单独标一个「子代理」**：它是另一个会话在干，不是一条命令。两者机制相同、含义不同，
 *    不标出来用户只能看到「后台任务」，看不出这是它派的活（2026-11-16 用户按这个现象反馈）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { currentLocale, translate } from "../i18n";
import type { MsgKey } from "../i18n/dict.zh";
import type { JobCounts } from "../jobActivity";
import { durationText } from "../peer/peerModel";
import "./jobs.css";

function t(key: MsgKey, vars?: Record<string, string | number>): string {
  return translate(currentLocale(), key, vars);
}

/** 徽标语气：在跑 / 排队。终态不进来（`jobCounts` 已经把它们滤掉了）。 */
function stateBadge(phase: string): { label: string; tone: "run" | "idle" } {
  if (phase === "running") return { label: t("jobs.state.running"), tone: "run" };
  if (phase === "firing") return { label: t("jobs.state.firing"), tone: "run" };
  return { label: t("jobs.state.pending"), tone: "idle" };
}

export function JobsPanel({ counts }: { counts: JobCounts }) {
  const [open, setOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement | null>(null);

  // 收起只改状态，不把焦点抢回「后台任务」按钮：用户用鼠标点的，抢回去会让按钮
  // 凭空亮出一圈焦点环，看着像「莫名选中了某个元素」（2026-11-17）。Esc 只在展开时
  // 注册，那时焦点本就在这条按钮上，收起后自然还在原处，不需要显式回位。
  const close = useCallback(() => {
    setOpen(false);
  }, []);

  // 收起时把里面的东西从键盘路径里摘掉：动画期间它还在画面上，但不该能被 Tab 到。
  useEffect(() => {
    shellRef.current?.toggleAttribute("inert", !open);
  }, [open, counts.total]);

  // 展开后 Esc 只收起面板（capture 抢先，不让聊天页同时「停止这一轮」）。
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  if (counts.total === 0) return null;

  return (
    <div className="jobs-dock">
      <button
        type="button"
        className="jobs-strip"
        aria-expanded={open}
        aria-controls="jobs-panel"
        title={t("chat.jobs.title", { detail: counts.detail })}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span className="job-dot" aria-hidden="true" />
        <span className="jobs-strip-count">{t("chat.jobs.count", { n: counts.total })}</span>
        <span className="jobs-strip-detail">{counts.detail}</span>
        <span className="jobs-strip-caret" aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      <div className={`jobs-panel-shell${open ? " open" : ""}`} ref={shellRef}>
        <div className="jobs-panel-clip">
          <div className="jobs-panel" id="jobs-panel" aria-label={t("jobs.panel.label")}>
            <div className="jobs-panel-head">
              <span className="jobs-panel-title">{t("jobs.panel.title")}</span>
              <button type="button" className="jobs-close" onClick={close}>{t("jobs.panel.close")}</button>
            </div>
            <div className="jobs-rows">
              {counts.rows.map((row) => {
                const badge = stateBadge(row.phase);
                const elapsed = durationText(row.elapsedMs);
                return (
                  <div className="jobs-row" key={row.id}>
                    <div className="jobs-row-top">
                      {row.subagent ? <span className="jobs-badge jobs-badge-kind">{t("jobs.row.subagent")}</span> : null}
                      <span className={`jobs-badge jobs-badge-${badge.tone}`}>{badge.label}</span>
                      {elapsed ? <span className="jobs-row-time">{t("jobs.row.elapsed", { duration: elapsed })}</span> : null}
                    </div>
                    <div className="jobs-row-title">{row.title}</div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

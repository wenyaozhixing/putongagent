import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chat } from "./src/views/chat";
import { LocaleProvider } from "./src/i18n/locale";
import { endLiveTurn, startLiveTurn, applyLiveEventToTurn, emptyLiveTurns, type LiveTurns } from "./src/live";
import type { Session, SessionMessage } from "./src/types";

/**
 * 「发一句话，上一轮的思考块就整块消失」这条回归。
 *
 * 现象（用户 2026-11-12）：一轮跑完时思考/工具是展开着一行一行的，用户接着说一句话，那一轮的过程
 * 块就没了——屏幕上只剩一段没有脉络的正文，读起来像被「缩到一起」。
 *
 * 成因不是 CSS：底部的实时投影只画**正在跑的那一轮**，回复落盘后它的过程块才挂到消息行上，而历史行
 * 原来一律不带过程块（`earlierMessages` 没传 `leading`）。于是「下一轮一开始」= 上一轮的过程块消失，
 * 一直到一个新回复落盘为止——用户能看见的时间差正好是「我发完那句话」。
 *
 * 修法：过程投影本来就在内存里按执行分桶留最近 `LIVE_TURN_LIMIT` 轮，历史行按
 * `message.executionId` 把自己的过程块挂回去（折叠态仍是头部 + 最近三条动作摘要，状态和内容都不改）。
 * 投影不落盘，所以刷新后才只剩转录——那是另一个已知边界，不在这条回归里。
 */

const historyTurnId = "exec-1";
const liveTurnId = "exec-2";

/** 上一轮（`exec-1`）：一轮思考 + 一次工具调用，已经跑完、回复已落盘。`exec-2` 正在跑。 */
function turnsWithHistory(): LiveTurns {
  let turns = startLiveTurn(emptyLiveTurns(), historyTurnId);
  turns = applyLiveEventToTurn(turns, historyTurnId, { type: "reasoning", text: "先确认 dist 是否已更新\n第二句\n第三句" });
  turns = applyLiveEventToTurn(turns, historyTurnId, { type: "tool_started", tool: "bash", callId: "c1", input: { command: "npm run typecheck" } });
  turns = applyLiveEventToTurn(turns, historyTurnId, { type: "tool_completed", callId: "c1", output: "ok" });
  turns = endLiveTurn(turns, historyTurnId);
  turns = startLiveTurn(turns, liveTurnId);
  return applyLiveEventToTurn(turns, liveTurnId, { type: "reasoning", text: "这一轮刚起步" });
}

const messages = [
  { id: "m1", role: "user", text: "第一句话", executionId: "user-1", createdAt: "2026-11-12T10:00:00.000Z" },
  { id: "m2", role: "assistant", text: "第一轮的回答。", executionId: historyTurnId, createdAt: "2026-11-12T10:01:00.000Z" },
  { id: "m3", role: "user", text: "第二句话", executionId: "user-2", createdAt: "2026-11-12T10:02:00.000Z" },
] as unknown as SessionMessage[];

const render = (turns: LiveTurns | undefined, running = true): string => renderToStaticMarkup(createElement(
  LocaleProvider,
  { initial: "zh" },
  createElement(Chat, {
    session: {
      id: "s1", agent: "a", runtime: "pi-sdk", agentRevision: "r", status: "active",
      executionStatus: running ? "running" : "idle",
      ...(running ? { activeExecutionId: liveTurnId } : {}),
      messages, createdAt: "", updatedAt: "",
    } as unknown as Session,
    turns,
    running,
    permission: "danger-full-access",
    onPermissionChange: async () => undefined,
    thinkingEffort: "medium",
    onThinkingChange: async () => undefined,
    onSend: async () => true,
    onAbort: () => undefined,
    onNew: () => undefined,
  }),
));

describe("历史回复带着它自己的过程块", () => {
  it("上一轮的思考与工具还在：发下一句话不会把它抹掉", () => {
    const html = render(turnsWithHistory());
    // 上一轮的动作摘要（折叠态）与这一轮刚起步的思考同时在屏幕上。
    expect(html).toContain("npm run typecheck");
    expect(html).toContain("这一轮刚起步");
    // 一轮只画一份：上一轮的正文照旧由转录渲染，过程块里不再重复它。
    expect(html.match(/第一轮的回答。/g)?.length).toBe(1);
  });

  it("没有投影的旧会话照旧只有正文，不凭空造一个空过程块", () => {
    const html = render(undefined, false);
    expect(html).not.toContain("run-trace");
    expect(html).toContain("第一轮的回答。");
  });
});

/**
 * 同一轮在「刚跑完」和「用户发下一句话之后」必须分成**同样多的过程块**。
 *
 * 上一轮的过程块原先只在历史行里以 `text="none"` 渲染（段和落库文本对不上时才用的模式），
 * 而刚跑完时那条回复用的是 `text="transcript"`。两种模式的断块规则不同：`none` 不渲染过程中的
 * 插话，于是插话两侧的思考被并进一个块——块数变少、块的键（执行 id + 段下标）跟着变，用户展开的
 * 那块就整块缩回去。用户看到的就是「我输入一句话，思考块缩到一起了」。
 */
const interjection = "我先把这段看完。";
const finalAnswer = "结论是这样。";
const withInterjection: LiveSegment[] = [
  { kind: "thinking", text: "先看代码" },
  { kind: "text", text: interjection },
  { kind: "thinking", text: "再看测试" },
  { kind: "text", text: finalAnswer },
];

const asked = { id: "m1", role: "user", text: "第一句话", executionId: "user-1", createdAt: "2026-11-12T10:00:00.000Z" };
const answered = { id: "m2", role: "assistant", text: interjection + finalAnswer, executionId: historyTurnId, createdAt: "2026-11-12T10:01:00.000Z" };
const nextAsk = { id: "m3", role: "user", text: "第二句话", executionId: "user-2", createdAt: "2026-11-12T10:02:00.000Z" };

const withTurns = (msgs: unknown[], turns: LiveTurns, running: boolean): string => renderToStaticMarkup(createElement(
  LocaleProvider,
  { initial: "zh" },
  createElement(Chat, {
    session: {
      id: "s1", agent: "a", runtime: "pi-sdk", agentRevision: "r", status: "active",
      executionStatus: running ? "running" : "idle",
      ...(running ? { activeExecutionId: liveTurnId } : {}),
      messages: msgs, createdAt: "", updatedAt: "",
    } as unknown as Session,
    turns,
    running,
    permission: "danger-full-access",
    onPermissionChange: async () => undefined,
    thinkingEffort: "medium",
    onThinkingChange: async () => undefined,
    onSend: async () => true,
    onAbort: () => undefined,
    onNew: () => undefined,
  }),
));

const heads = (html: string): number => (html.match(/run-trace-head/g) ?? []).length;

describe("发下一句话不会让上一轮的过程块改形", () => {
  const done = (): LiveTurns => {
    let turns = startLiveTurn(emptyLiveTurns(), historyTurnId);
    turns = applyLiveEventToTurn(turns, historyTurnId, { type: "reasoning", text: "先看代码" });
    turns = applyLiveEventToTurn(turns, historyTurnId, { type: "message_delta", text: interjection });
    turns = applyLiveEventToTurn(turns, historyTurnId, { type: "reasoning", text: "再看测试" });
    turns = applyLiveEventToTurn(turns, historyTurnId, { type: "message_delta", text: finalAnswer });
    return endLiveTurn(turns, historyTurnId);
  };

  it("同一条回复在「最后一条」和「历史行」两个位置，块数一致", () => {
    // 刚跑完：这条回复是最后一条（过程块挂在它自己的行上）。
    expect(heads(withTurns([asked, answered], done(), false))).toBe(2);
    // 用户发出下一句话：它退成历史行，块数不能变（变一次，展开状态记的键就换了）。
    expect(heads(withTurns([asked, answered, nextAsk], done(), false))).toBe(2);
  });

  it("插话与答案各出现一次，正文不会被拼成一整块", () => {
    const html = withTurns([asked, answered, nextAsk], done(), false);
    expect(html.match(new RegExp(interjection, "g"))?.length).toBe(1);
    expect(html.match(new RegExp(finalAnswer, "g"))?.length).toBe(1);
    expect(html).not.toContain(interjection + finalAnswer);
  });
});

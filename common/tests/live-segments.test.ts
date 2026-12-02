import { describe, expect, it } from "vitest";
import { applyLiveEvent, applyLiveEventToTurn, awaitingReplyExecutionId, emptyLiveTurns, endLiveTurn, formatToolInput, liveTraceOwner, liveTurnSegments, resetLiveTurn, startLiveTurn, turnStartAt, type LiveAgentEvent, type LiveTurns } from "../ui/src/live.js";
import type { LiveSegment } from "../ui/src/types.js";

/** Fold a whole turn's events, the way the SSE handler does. */
const fold = (events: LiveAgentEvent[]): LiveSegment[] => events.reduce<LiveSegment[]>(applyLiveEvent, []);

describe("applyLiveEvent", () => {
  it("extends consecutive same-kind text and opens a new segment on a kind change", () => {
    const list = fold([
      { type: "reasoning", text: "think " },
      { type: "reasoning", text: "more" },
      { type: "message_delta", text: "hello " },
      { type: "message_delta", text: "world" },
    ]);
    expect(list).toEqual([
      { kind: "thinking", text: "think more" },
      { kind: "text", text: "hello world" },
    ]);
  });

  it("opens a tool segment on tool_started, keeping input and marking it not done", () => {
    const list = fold([{ type: "tool_started", tool: "bash", callId: "c1", input: { command: "ls -la" } }]);
    expect(list).toEqual([{ kind: "tool", callId: "c1", tool: "bash", input: { command: "ls -la" }, done: false }]);
  });

  it("fills the result into the matching segment by callId and marks it done", () => {
    const list = fold([
      { type: "tool_started", tool: "bash", callId: "c1", input: { command: "ls" } },
      { type: "tool_completed", callId: "c1", output: "total 20\n", isError: false },
    ]);
    expect(list).toEqual([{ kind: "tool", callId: "c1", tool: "bash", input: { command: "ls" }, output: "total 20\n", isError: false, done: true }]);
  });

  it("keeps the started tool name when completion reports a generic one", () => {
    // Claude and DSH both send tool:"tool" on completion; the real name is only on tool_started.
    const list = fold([
      { type: "tool_started", tool: "bash", callId: "c1" },
      { type: "tool_completed", tool: "tool", callId: "c1", output: "ok" },
    ]);
    expect(list[0]).toMatchObject({ kind: "tool", tool: "bash", output: "ok", done: true });
  });

  it("opens a completed segment when a completion has no matching start", () => {
    const list = fold([{ type: "tool_completed", tool: "tool", callId: "gone", output: "x", isError: true }]);
    expect(list).toEqual([{ kind: "tool", callId: "gone", tool: "tool", output: "x", isError: true, done: true }]);
  });

  it("keeps tools interleaved with text in emission order", () => {
    const list = fold([
      { type: "message_delta", text: "let me check" },
      { type: "tool_started", tool: "bash", callId: "c1" },
      { type: "tool_completed", callId: "c1", output: "done" },
      { type: "message_delta", text: "all good" },
    ]);
    expect(list.map((segment) => segment.kind)).toEqual(["text", "tool", "text"]);
  });

  it("pairs the right call when several tools share a turn", () => {
    const list = fold([
      { type: "tool_started", tool: "bash", callId: "a" },
      { type: "tool_started", tool: "read", callId: "b" },
      { type: "tool_completed", callId: "b", output: "B" },
      { type: "tool_completed", callId: "a", output: "A" },
    ]);
    expect(list).toMatchObject([
      { callId: "a", tool: "bash", output: "A", done: true },
      { callId: "b", tool: "read", output: "B", done: true },
    ]);
  });

  it("folds a provider retry into one notice line, replacing the previous attempt instead of stacking", () => {
    const list = fold([
      { type: "message_delta", text: "working" },
      { type: "run_retry", attempt: 1, maxAttempts: 3, message: "connect timeout" },
      { type: "run_retry", attempt: 2, maxAttempts: 3, message: "connect timeout" },
    ]);
    expect(list).toEqual([
      { kind: "text", text: "working" },
      { kind: "notice", text: "重试 2/3：connect timeout" },
    ]);
  });

  it("opens a new notice after the retry recovered and the run moved on", () => {
    const list = fold([
      { type: "run_retry", attempt: 1, maxAttempts: 3, message: "boom" },
      { type: "reasoning", text: "resuming" },
      { type: "run_retry", attempt: 2, maxAttempts: 3, message: "boom again" },
    ]);
    expect(list.map((segment) => segment.kind)).toEqual(["notice", "thinking", "notice"]);
  });

  it("reads a retry without a message and with a single attempt", () => {
    expect(fold([{ type: "run_retry" }])).toEqual([{ kind: "notice", text: "重试 1/1" }]);
  });

  it("returns the list unchanged for events the projection does not display", () => {
    const before = fold([{ type: "message_delta", text: "hi" }]);
    const after = applyLiveEvent(before, { type: "agent_started" });
    expect(after).toEqual(before);
  });
});

describe("按执行分桶的实时投影", () => {
  /**
   * 回归：这一刻的现场是「上一轮的正文 → 更早那轮的思考/工具 → 新回复」。
   *
   * 原因是投影按会话存、只在用户 send 时清空，而回调/续跑回合（system 回合）不走 send，于是它的
   * `message_delta` 会 `extendText` 到**上一轮**最后那段正文上，随后整段混合投影被当成新回复的
   * 前置过程画出来。分桶之后每轮只认自己的 executionId。
   */
  const foldTurn = (state: LiveTurns | undefined, executionId: string, events: LiveAgentEvent[]): LiveTurns =>
    events.reduce<LiveTurns | undefined>((acc, event) => applyLiveEventToTurn(acc, executionId, event), state) ?? emptyLiveTurns();

  it("第二轮的事件绝不落进第一轮：回调回合的正文不会续写在上一轮的正文后面", () => {
    let state = foldTurn(undefined, "exec-1", [
      { type: "reasoning", text: "先看代码" },
      { type: "tool_started", tool: "bash", callId: "c1", input: { command: "ls" } },
      { type: "message_delta", text: "改好了。" },
    ]);
    state = endLiveTurn(state, "exec-1");
    state = foldTurn(state, "exec-2", [{ type: "message_delta", text: "后台任务跑完了。" }]);

    expect(liveTurnSegments(state, "exec-1")).toEqual([
      { kind: "thinking", text: "先看代码" },
      { kind: "tool", callId: "c1", tool: "bash", input: { command: "ls" }, done: false },
      { kind: "text", text: "改好了。" },
    ]);
    expect(liveTurnSegments(state, "exec-2")).toEqual([{ kind: "text", text: "后台任务跑完了。" }]);
  });

  it("结束一轮只收起 running 指针，投影留着——它还要挂在那条回复上", () => {
    const running = applyLiveEventToTurn(undefined, "exec-1", { type: "message_delta", text: "hi" });
    expect(running.running).toBe("exec-1");
    const ended = endLiveTurn(running, "exec-1");
    expect(ended.running).toBeUndefined();
    expect(liveTurnSegments(ended, "exec-1")).toEqual([{ kind: "text", text: "hi" }]);
  });

  it("迟到的终态帧属于另一轮时，不会把新一轮标成结束", () => {
    const state = applyLiveEventToTurn(undefined, "exec-2", { type: "message_delta", text: "hi" });
    expect(endLiveTurn(state, "exec-1").running).toBe("exec-2");
    expect(endLiveTurn(state, "exec-2").running).toBeUndefined();
  });

  it("重连 replay：先清空该轮再重放，得到的结果与首次一次性折完一致（不翻倍）", () => {
    const events: LiveAgentEvent[] = [
      { type: "reasoning", text: "think " },
      { type: "message_delta", text: "hello" },
    ];
    const once = foldTurn(undefined, "exec-1", events);
    // 客户端已有半份（重连前收到的），服务端从头补发同一轮的全部事件。
    const partial = foldTurn(undefined, "exec-1", events.slice(0, 1));
    const tens = foldTurn(resetLiveTurn(partial, "exec-1"), "exec-1", events);
    expect(liveTurnSegments(tens, "exec-1")).toEqual(liveTurnSegments(once, "exec-1"));
  });

  it("同一轮里又来一次 running 状态（待汇报计数变化等）时，不清空已有过程", () => {
    // 现场：后台任务在用户这一轮进行中结束 → 平台入队并广播一次 status(running) → 以前在这里把桶
    // 重置成 []，于是这条回复的过程块只剩状态之后的几步，前面的思考与工具全消失。
    const state = foldTurn(undefined, "exec-1", [
      { type: "reasoning", text: "先看看日志" },
      { type: "tool_started", tool: "bash", callId: "c1", input: { command: "wc -l log" } },
      { type: "tool_completed", callId: "c1", output: "91" },
    ]);
    const again = startLiveTurn(state, "exec-1");
    expect(again).toBe(state);
    expect(liveTurnSegments(again, "exec-1")).toHaveLength(2);
  });

  it("换了新一轮才重开桶", () => {
    const state = foldTurn(undefined, "exec-1", [{ type: "reasoning", text: "旧的" }]);
    const next = startLiveTurn(state, "exec-2");
    expect(next.running).toBe("exec-2");
    expect(liveTurnSegments(next, "exec-2")).toEqual([]);
    // 旧轮的过程留着：它还要挂在自己那条回复上。
    expect(liveTurnSegments(next, "exec-1")).toEqual([{ kind: "thinking", text: "旧的" }]);
  });

  it("只保留最近几轮，且正在跑的那轮不会被裁掉", () => {
    let state: LiveTurns | undefined;
    for (const id of ["e1", "e2", "e3", "e4", "e5"]) {
      state = endLiveTurn(applyLiveEventToTurn(state, id, { type: "message_delta", text: id }), id);
    }
    state = applyLiveEventToTurn(state, "e6", { type: "message_delta", text: "running" }, 3);
    expect(state!.order).toEqual(["e4", "e5", "e6"]);
    expect(liveTurnSegments(state, "e1")).toBeUndefined();
    expect(liveTurnSegments(state, "e6")).toEqual([{ kind: "text", text: "running" }]);
    expect(state!.running).toBe("e6");
  });

  it("不展示的事件不改状态，避免每个无关事件都触发一次重渲染", () => {
    const state = applyLiveEventToTurn(undefined, "exec-1", { type: "message_delta", text: "hi" });
    expect(applyLiveEventToTurn(state, "exec-1", { type: "agent_started" })).toBe(state);
  });
});

describe("formatToolInput", () => {
  it("shows the command field, which is what a bash call carries", () => {
    expect(formatToolInput({ command: "ls -la" })).toBe("ls -la");
  });

  it("accepts cmd and a bare string too", () => {
    expect(formatToolInput({ cmd: "pwd" })).toBe("pwd");
    expect(formatToolInput("echo hi")).toBe("echo hi");
  });

  it("falls back to indented JSON for other shapes, and blank for nothing", () => {
    expect(formatToolInput({ path: "/tmp", limit: 5 })).toBe('{\n  "path": "/tmp",\n  "limit": 5\n}');
    expect(formatToolInput(undefined)).toBe("");
    expect(formatToolInput(null)).toBe("");
  });
});

describe("awaitingReplyExecutionId", () => {
  it("points at the turn the last user message belongs to, not just any turn still in memory", () => {
    // 被打断的那一轮（平台重启 / 用户点停止）永远不会有回复落盘，桶会一直留着；
    // 它绝不能因为「还没有落盘回复」而被当成底部正在跑的那一轮。
    expect(awaitingReplyExecutionId({ role: "user", executionId: "current" }, false)).toBe("current");
  });

  it("stays empty once the answer row exists or the last message is not the user's", () => {
    expect(awaitingReplyExecutionId({ role: "user", executionId: "current" }, true)).toBeUndefined();
    expect(awaitingReplyExecutionId({ role: "assistant", executionId: "current" }, false)).toBeUndefined();
    expect(awaitingReplyExecutionId(undefined, false)).toBeUndefined();
  });
});

describe("liveTraceOwner", () => {
  // 平台自己起的轮（后台汇报、重启续跑）没有 user 消息：最后一条消息是**上一轮**的回答。
  // 那时实时块必须自己占底部位置（`live`）——把它画在最后一条回答前面，新内容就长到了旧回答上方。
  it("hands a platform turn's live trace to the bottom even when the transcript ends with a reply", () => {
    expect(liveTraceOwner({ running: true, runningExecutionId: "current", answerExecutionId: "previous" })).toBe("live");
  });

  // 这一轮的回复已经落进转录（终态事件比刷新早到的那一下）：由那条消息带头渲染，
  // 底部再画一遍就是同一段正文出现两次。
  it("leaves it to the transcript row once the reply belongs to the running turn", () => {
    expect(liveTraceOwner({ running: true, runningExecutionId: "current", answerExecutionId: "current" })).toBe("transcript");
  });

  it("renders no live trace when nothing is running", () => {
    expect(liveTraceOwner({ running: false, runningExecutionId: "current", answerExecutionId: "previous" })).toBe("none");
    expect(liveTraceOwner({ running: false })).toBe("none");
  });
});

describe("turnStartAt", () => {
  // 平台自己起的轮（后台结果汇报、重启续跑）没有 user 消息，计时锚只能取「这一轮第一次被看到在跑」
  // 的时刻。以前是拿最后一条 user 消息的时间顶替：会话闲置两小时后后台汇报，屏幕上就是「思考 2h」。
  it("anchors a platform turn to the moment it was first seen running", async () => {
    const first = turnStartAt("turn-a");
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(turnStartAt("turn-a")).toBe(first);
  });

  it("keeps a separate anchor per turn, so consecutive platform turns each start from zero", async () => {
    const a = turnStartAt("turn-b");
    await new Promise((resolve) => setTimeout(resolve, 15));
    const b = turnStartAt("turn-c");
    expect(b).toBeGreaterThan(a);
  });

  it("falls back to now when there is no active execution", () => {
    expect(Math.abs(turnStartAt(undefined) - Date.now())).toBeLessThan(1000);
  });
});

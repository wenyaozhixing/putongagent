import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chat } from "./src/views/chat";
import { markOffline, markOnline } from "./src/connection";
import type { LiveTurns } from "./src/live";
import { SkillGrid } from "./src/views/overview";
import type { LiveSegment, Session, SkillSummary } from "./src/types";

/**
 * Renders the Chat view to static HTML so the tool block's markup can be asserted without a browser
 * or a DOM. Lives outside `src/` on purpose: `ui/tsconfig.json` only includes `src`, and this file
 * pulls in vitest and react-dom/server, which the UI build must not see.
 *
 * Each body is collapsed by default but still shows one line — the command for a shell call, a diff
 * for a file edit. These assert the header, that preview, and the collapse.
 */
const session = { id: "s1", agent: "a", runtime: "pi-sdk", agentRevision: "r", status: "active", executionStatus: "running", messages: [], createdAt: "", updatedAt: "" } as unknown as Session;

/**
 * 一轮的过程投影现在按执行分桶（`LiveTurns`）。测试里就一轮：整段段挂在 `EXEC` 名下，
 * 正在跑的也是它——等价于「用户发送后、答案还没落盘」的那一刻。
 */
const EXEC = "exec-1";
const turnsOf = (segments: LiveSegment[], running: string | undefined = EXEC): LiveTurns => ({ turns: { [EXEC]: segments }, order: [EXEC], ...(running === undefined ? {} : { running }) });

const render = (segments: LiveSegment[]): string => renderToStaticMarkup(createElement(Chat, {
  session,
  turns: turnsOf(segments),
  permission: "danger-full-access",
  onPermissionChange: async () => undefined,
  thinkingEffort: "medium",
  onThinkingChange: async () => undefined,
  onSend: async () => true,
  onAbort: () => undefined,
  onNew: () => undefined,
}));

describe("Chat before the session arrives", () => {
  // `session === null` is ambiguous: "no conversation yet" and "not read back yet" look the same to
  // the view. Opening an agent (or reloading after a restart) flashed the empty state — the card that
  // offers to start a new conversation — for the few hundred ms before the real session landed.
  const empty = (loading?: boolean): string => renderToStaticMarkup(createElement(Chat, {
    session: null,
    ...(loading === undefined ? {} : { loading }),
    permission: "danger-full-access",
    onPermissionChange: async () => undefined,
    thinkingEffort: "medium",
    onThinkingChange: async () => undefined,
    onSend: async () => true,
    onAbort: () => undefined,
    onNew: () => undefined,
  }));

  it("shows a skeleton, not the empty state, while the tab is still loading", () => {
    const html = empty(true);
    expect(html).toContain("chat-loading");
    expect(html).not.toContain("暂无可用会话");
    expect(html).not.toContain("开始一段新的对话");
    expect(html).not.toContain(">新对话<");
  });

  it("still offers the empty state once loading is over", () => {
    for (const html of [empty(false), empty(undefined)]) {
      expect(html).toContain("暂无可用会话");
      expect(html).not.toContain("chat-loading");
    }
  });
});

describe("Chat 在平台断连时", () => {
  // 2026-11-02 事故：后台进程没起来，聊天里的「思考 Ns」照走（状态事件的唯一来源 SSE 已经断了），
  // 一句提示都没有。断连就是这一轮**不会再有事件**——界面必须当场说出来。
  it("正在跑的那一轮里就地说明连接已断开、计时暂停", () => {
    markOffline();
    try {
      const html = render([{ kind: "thinking", text: "继续" }]);
      expect(html).toContain("平台连接已断开");
      expect(html).toContain("计时已暂停");
    } finally { markOnline(); }
  });

  it("连接正常时不出这条", () => {
    markOnline();
    expect(render([{ kind: "thinking", text: "继续" }])).not.toContain("平台连接已断开");
  });
});

describe("Chat process block", () => {
  const shell = (id: string, command: string, output = `${command} ok`): LiveSegment =>
    ({ kind: "tool", callId: id, tool: "bash", input: { command }, output, done: true });

  it("folds consecutive thinking and shell calls into one block, one summary line per action", () => {
    const html = render([
      { kind: "thinking", text: "第一步\n第二步\n第三步" },
      shell("c1", "echo hi", "hi"),
      shell("c2", "echo bye", "bye"),
    ]);
    expect(html).toContain("run-trace");
    expect(html).toContain("run-actions");
    expect(html).not.toContain("run-tool-block");
    expect(html).not.toContain("run-trace-body");
    // 三条动作各占一行：思考 + 两条命令。折叠态只给摘要，不给全文。
    expect(html).toContain("第一步");
    expect(html).toContain("echo hi");
    expect(html).toContain("echo bye");
    expect(html).not.toContain("第三步");
  });

  it("keeps only the newest three actions of a long run", () => {
    const html = render([
      { kind: "thinking", text: "最早的推理" },
      shell("c1", "echo one"),
      shell("c2", "echo two"),
      shell("c3", "echo three"),
      shell("c4", "echo four"),
    ]);
    expect(html).not.toContain("最早的推理");
    expect(html).not.toContain("echo one");
    expect(html).toContain("echo two");
    expect(html).toContain("echo three");
    expect(html).toContain("echo four");
  });

  it("carries the live stage in the head of the newest process block", () => {
    const html = render([shell("c1", "ls -la", "a b"), { kind: "tool", callId: "c2", tool: "bash", input: { command: "sleep 1" }, done: false }]);
    // 运行中：头部就是活动行（阶段 + 工具 + 时长），不再有屏幕底部单独的一行状态。
    expect(html).toContain("正在执行工具");
    expect(html).toContain("run-elapsed");
    expect(html).not.toContain("run-status");
  });

  it("still says it is alive before any segment arrives", () => {
    const html = render([]);
    expect(html).toContain("正在思考");
    expect(html).toContain("run-trace");
  });

  it("marks an errored tool call", () => {
    const failed = render([{ kind: "tool", callId: "c2", tool: "bash", output: "boom", isError: true, done: true }]);
    expect(failed).toContain("is-error");
    expect(failed).toContain("✗");
  });

  it("keeps the process block alongside the answer once the transcript holds it", () => {
    const answered = { ...session, executionStatus: "idle", messages: [{ id: "m1", role: "assistant", text: "all done", createdAt: "", executionId: EXEC }] } as unknown as Session;
    const html = renderToStaticMarkup(createElement(Chat, {
      session: answered,
      turns: turnsOf([{ kind: "tool", callId: "c1", tool: "bash", input: { command: "ls" }, output: "a b c", done: true }], undefined),
      permission: "danger-full-access", onPermissionChange: async () => undefined,
      thinkingEffort: "medium", onThinkingChange: async () => undefined,
      onSend: async () => true, onAbort: () => undefined, onNew: () => undefined,
    }));
    expect(html).toContain("run-trace");
    expect(html).toContain("过程");
    expect(html).toContain("all done");
  });
});

describe("SkillGrid", () => {
  const skills: SkillSummary[] = [
    { name: "deploy", description: "部署并验证。", version: "2.0.0", category: "meta" },
    { name: "notes" },
  ];

  it("renders a card per Skill with its version, description and category", () => {
    const html = renderToStaticMarkup(createElement(SkillGrid, { skills, onOpen: () => undefined }));
    expect(html).toContain("skill-grid");
    expect(html).toContain("deploy");
    expect(html).toContain("v2.0.0");
    expect(html).toContain("部署并验证。");
    expect(html).toContain("meta");
  });

  it("falls back to a placeholder when a Skill has no description", () => {
    const html = renderToStaticMarkup(createElement(SkillGrid, { skills: [{ name: "notes" }], onOpen: () => undefined }));
    expect(html).toContain("未提供描述");
    expect(html).not.toContain("skill-badge");
  });
});

/**
 * 文件编辑是唯一的例外：它不并入过程块，而是单独成块并露出前后各四行的 diff。
 */
describe("Chat file edit block", () => {
  const edit = (id: string, before: string, after: string): LiveSegment =>
    ({ kind: "tool", callId: id, tool: "edit", input: { path: "a.ts", edits: [{ oldText: before, newText: after }] }, done: true });

  it("shows the diff with four lines of context around the change", () => {
    const before = Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join("\n");
    const after = before.replace("L5", "newL5");
    const html = render([edit("e1", before, after)]);
    expect(html).toContain("run-diff");
    expect(html).toContain("run-diff-line ctx");
    expect(html).toContain("run-diff-line del");
    expect(html).toContain("run-diff-line add");
    expect(html).toContain("L1");     // 前四行上下文
    expect(html).toContain("L4");
    expect(html).toContain("L5");     // 删除的旧行
    expect(html).toContain("newL5");  // 新增的新行
    expect(html).toContain("L9");     // 后四行上下文
    expect(html).not.toContain("L10"); // 第十行被截断
    expect(html).not.toContain("run-tool-preview");
  });

  it("names the file and counts the changed lines in the header", () => {
    const html = render([edit("e1", "a\nb", "a\nc")]);
    expect(html).toContain("run-diff-path");
    expect(html).toContain("a.ts");
    expect(html).toContain("run-diff-stat");
    expect(html).toContain("+1");
    expect(html).toContain("−1");
  });

  it("keeps a file edit as its own block, splitting the process run", () => {
    const shell = (id: string): LiveSegment => ({ kind: "tool", callId: id, tool: "bash", input: { command: `echo ${id}` }, output: id, done: true });
    const html = render([shell("c1"), edit("e1", "a", "b"), shell("c2")]);
    expect(html.split("run-trace-head").length - 1).toBe(2);
    expect(html.split("run-tool-block").length - 1).toBe(1);
  });
});

describe("Chat process run with an aside in the middle", () => {
  // 一轮里的插话和最终答案在 Runtime 里是同一条助手消息（落库文本是拼起来的）。但插话在时间线上
  // 有确定的位置：把它并到最后，「过程 A → 说了什么 → 过程 B」就读成了「过程 A 过程 B → 说了什么」。
  const tool = (id: string, command: string): LiveSegment => ({ kind: "tool", callId: id, tool: "bash", input: { command }, output: id, done: true });
  const segments: LiveSegment[] = [
    { kind: "thinking", text: "先看仓库状态。" },
    tool("c1", "git status --porcelain"),
    { kind: "text", text: "工作树干净，直接 push：" },
    tool("c2", "git push origin main"),
    { kind: "text", text: "已 push。" },
  ];
  const landed = (text: string): string => renderToStaticMarkup(createElement(Chat, {
    session: { ...session, executionStatus: "completed", messages: [{ role: "assistant", text, id: "m1", status: "completed", executionId: EXEC }] } as unknown as Session,
    turns: turnsOf(segments, undefined),
    permission: "danger-full-access",
    onPermissionChange: async () => undefined,
    thinkingEffort: "medium",
    onThinkingChange: async () => undefined,
    onSend: async () => true,
    onAbort: () => undefined,
    onNew: () => undefined,
  }));

  it("puts the aside back between the two runs it separates", () => {
    const html = render(segments);
    const aside = html.indexOf("said-row");
    expect(aside).toBeGreaterThan(html.indexOf("run-trace-head"));
    expect(aside).toBeLessThan(html.lastIndexOf("run-trace-head"));
    expect(html).toContain("工作树干净，直接 push：");
    expect(html).toContain("已 push。");
    expect(html).toContain("stream-caret");
  });

  it("shows the aside and the answer once each after the transcript lands", () => {
    const html = landed("工作树干净，直接 push：已 push。");
    expect(html.split("run-trace-head").length - 1).toBe(2);
    expect(html.split("said-row").length - 1).toBe(1);
    // 插话和答案各只说一次：过程块里的那行就是转录里那一句，不重复。
    expect(html.split("工作树干净").length - 1).toBe(1);
    expect(html.split("已 push。").length - 1).toBe(1);
  });

  it("leaves the whole text to the transcript when the segments do not add up to it", () => {
    // 中途才打开这个会话：段是残缺的，这时不能在这里渲染一半、又在那里渲染一遍。
    const html = landed("工作树干净，直接 push：已 push。再加一句。");
    expect(html.split("run-trace-head").length - 1).toBe(1);
    expect(html).not.toContain("said-row");
    // 兜底也要一个字不少：整条文本都在转录那条气泡里。
    expect(html.split("再加一句。").length - 1).toBe(1);
    expect(html.split("工作树干净").length - 1).toBe(1);
  });

  it("still splits when the runtime trimmed the text it stored", () => {
    // claude / codex / dsh 落库前 `.trim()`：一个结尾换行不该把分隔判定推翻。
    const html = landed("工作树干净，直接 push：已 push。\n\n");
    expect(html.split("run-trace-head").length - 1).toBe(2);
    expect(html.split("said-row").length - 1).toBe(1);
    expect(html.split("已 push。").length - 1).toBe(1);
  });
});

describe("Chat puts each turn's process block on the turn it belongs to", () => {
  // 现场是这样变成 2→1→3 的：上一轮的回复退成历史行，回调/续跑回合的回复成了「最后一条」被提为答案区。
  // 旧实现的过程投影按会话存，回调的思考被折进**上一轮**那段投影里，随后整段被当成「新回复的前置过程」
  // 画到它上面，而上一轮退成不带过程块的历史行——屏幕上就是「上一轮的正文 → 更早那轮的思考/工具 → 新回复」。
  // 按执行分桶后，每段只回到它自己那一轮。
  const tree = (): string => renderToStaticMarkup(createElement(Chat, {
    session: {
      ...session,
      executionStatus: "completed",
      messages: [
        { role: "user", text: "第一问", id: "m0", status: "completed" },
        { role: "assistant", text: "上一轮的正文", id: "m1", status: "completed", executionId: "exec-1" },
        { role: "assistant", text: "回调的正文", id: "m2", status: "completed", executionId: "exec-2" },
      ],
    } as unknown as Session,
    turns: {
      turns: {
        "exec-1": [{ kind: "thinking", text: "上一轮的思考" }, { kind: "tool", callId: "c1", tool: "bash", input: { command: "ls" }, output: "a", done: true }],
        "exec-2": [{ kind: "thinking", text: "回调的思考" }],
      },
      order: ["exec-1", "exec-2"],
    },
    permission: "danger-full-access",
    onPermissionChange: async () => undefined,
    thinkingEffort: "medium",
    onThinkingChange: async () => undefined,
    onSend: async () => true,
    onAbort: () => undefined,
    onNew: () => undefined,
  }));

  it("gives the newest reply its own process block, above its text", () => {
    const markup = tree();
    const own = markup.indexOf("回调的思考");
    expect(own).toBeGreaterThan(-1);
    expect(own).toBeLessThan(markup.indexOf("回调的正文"));
    // 两轮各一段：历史行一段、答案行一段，每段只回到自己那一轮。
    expect(markup.split("run-trace-head").length - 1).toBe(2);
  });

  it("keeps the previous turn's process on its own reply, not on the newest one", () => {
    // 投影按执行分桶，且内存里留最近 `LIVE_TURN_LIMIT` 轮——所以更早那轮的过程块在它**自己**的
    // 回复行上（`MessageRow` 的 `leading`），不会跑到新回复头上，也不会因为用户发了下一句就消失。
    // 投影不落盘：刷新会话后历史行没有过程块，那是另一个已知边界。
    const markup = tree();
    const earlier = markup.indexOf("上一轮的思考");
    expect(earlier).toBeGreaterThan(-1);
    expect(earlier).toBeLessThan(markup.indexOf("上一轮的正文"));
    expect(earlier).toBeLessThan(markup.indexOf("回调的思考"));
  });
});

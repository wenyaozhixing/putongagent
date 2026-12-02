import { describe, expect, it } from "vitest";
import { ACTION_SUMMARY_CHARS, BACKGROUND_OUTPUT_MARK, editSummary, firstLine, isBackgroundedOutput, isEditTool, oneLine, toolActionText, toolDiff, toolLabel, traceActions } from "../ui/src/toolPreview.js";
import { splitTurnText } from "../ui/src/toolPreview.js";
import type { LiveSegment } from "../ui/src/types.js";

describe("firstLine", () => {
  it("skips leading blanks and trims", () => {
    expect(firstLine("\n\n  ls -la /tmp  \nsecond")).toBe("ls -la /tmp");
  });

  it("returns empty for blank text", () => {
    expect(firstLine("   \n\n")).toBe("");
  });
});

describe("oneLine", () => {
  it("keeps the first non-empty line and flattens the whitespace inside it", () => {
    expect(oneLine('\n\n  bash   -c "a  b"  \nx')).toBe('bash -c "a b"');
  });

  it("truncates only past the safety cap, not at a display width", () => {
    // 显示宽度交给 CSS 的 ellipsis；这里只挡住"一行一万个字符"的病态输入。
    expect(oneLine("x".repeat(1000))).toBe(`${"x".repeat(ACTION_SUMMARY_CHARS)}…`);
    expect(oneLine("x".repeat(120))).toBe("x".repeat(120));
  });
});

describe("toolActionText", () => {
  it("prefers the command, then a file path, then the raw arguments", () => {
    expect(toolActionText({ command: "npm test" })).toBe("npm test");
    expect(toolActionText({ path: "a.ts", oldText: "a", newText: "b" })).toBe("a.ts");
    expect(toolActionText({ pattern: "foo" })).toBe('{"pattern":"foo"}');
  });
});

describe("traceActions", () => {
  it("summarises one line per action, newest three only", () => {
    const segments: LiveSegment[] = [
      { kind: "thinking", text: "先确认 dist 是否已更新\n第二句" },
      { kind: "tool", callId: "c1", tool: "bash", input: { command: "echo hi" }, output: "hi", done: true },
      { kind: "tool", callId: "c2", tool: "npm test", input: { command: "npm test" }, output: "1 failed", isError: true, done: true },
      { kind: "notice", text: "重试 1/3：429" },
    ];
    expect(traceActions(segments)).toEqual([
      { kind: "tool", label: "运行命令", text: "echo hi" },
      { kind: "tool", label: "npm test", text: "npm test", error: true },
      { kind: "notice", label: "通知", text: "重试 1/3：429" },
    ]);
  });

  it("把「已转后台」标在动作行上：用户不用展开也能看见这条命令不在前台等", () => {
    const output = `${BACKGROUND_OUTPUT_MARK} 已转到后台：它跑了 10 秒还没结束，本回合不再等它。`;
    const segments: LiveSegment[] = [{ kind: "tool", callId: "c1", tool: "bash", input: { command: "npm run build" }, output, done: true }];
    expect(isBackgroundedOutput(output)).toBe(true);
    expect(isBackgroundedOutput("npm run build 的输出")).toBe(false);
    expect(isBackgroundedOutput(undefined)).toBe(false);
    expect(traceActions(segments)).toEqual([{ kind: "tool", label: "运行命令", text: "npm run build", background: true }]);
  });

  it("falls back to the output when a call carries no arguments", () => {
    const segments: LiveSegment[] = [{ kind: "tool", callId: "c1", tool: "bash", output: "\nboom", done: true }];
    expect(traceActions(segments)).toEqual([{ kind: "tool", label: "运行命令", text: "boom" }]);
  });
});

describe("toolLabel", () => {
  it("把运行时工具名翻译成人话", () => {
    // 头部印 `bash` / `read` / `edit` 是开发者视角：用户要的是"它对我的电脑做了什么"。
    expect(toolLabel("bash")).toBe("运行命令");
    expect(toolLabel("Read")).toBe("读文件");
    expect(toolLabel("edit")).toBe("改文件");
    expect(toolLabel("write")).toBe("改文件");
    expect(toolLabel("grep")).toBe("搜内容");
    // 平台自己的子代理工具走同一个词：用户看到的是「派子任务」，不是 `subagent`。
    expect(toolLabel("subagent")).toBe("派子任务");
  });

  it("认不出来的原样返回：猜一个中文名比露原名更糟", () => {
    expect(toolLabel("npm test")).toBe("npm test");
    expect(toolLabel("mcp__custom__thing")).toBe("mcp__custom__thing");
  });
});

describe("editSummary", () => {
  it("reports the file and the added/removed line counts", () => {
    expect(editSummary({ path: "a.ts", oldText: "x\ny\nz", newText: "x\nY\nz" })).toEqual({ path: "a.ts", added: 1, removed: 1 });
  });

  it("keeps the whole long path instead of truncating it", () => {
    const path = "/tmp/project/common/ui/src/views/TraceBlocks.tsx";
    expect(editSummary({ path, oldText: "a", newText: "b" })).toEqual({ path, added: 1, removed: 1 });
  });

  it("counts a whole-file write as additions", () => {
    expect(editSummary({ path: "c.md", content: "# title\nbody" })).toEqual({ path: "c.md", added: 2, removed: 0 });
  });

  it("is undefined for anything that is not an edit", () => {
    expect(editSummary({ command: "ls" })).toBeUndefined();
  });
});

describe("isEditTool", () => {
  it("recognises edits and rejects commands", () => {
    expect(isEditTool({ path: "a.ts", oldText: "a", newText: "b" })).toBe(true);
    expect(isEditTool({ path: "c.md", content: "x" })).toBe(true);
    expect(isEditTool({ command: "ls" })).toBe(false);
    expect(isEditTool(undefined)).toBe(false);
  });
});

describe("toolDiff", () => {
  it("renders a pi-style edits[] as del then add, keeping the shared lines as context", () => {
    const input = { path: "a.ts", edits: [{ oldText: "x\ny\nz", newText: "x\nY\nz" }] };
    expect(toolDiff(input)).toEqual([
      { type: "ctx", text: "x" },
      { type: "del", text: "y" },
      { type: "add", text: "Y" },
      { type: "ctx", text: "z" },
    ]);
  });

  it("keeps four lines of context before and after the change", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].join("\n");
    const after = before.replace("e", "E");
    expect(toolDiff({ path: "a.ts", oldText: before, newText: after })).toEqual([
      { type: "ctx", text: "a" }, { type: "ctx", text: "b" }, { type: "ctx", text: "c" }, { type: "ctx", text: "d" },
      { type: "del", text: "e" },
      { type: "add", text: "E" },
      { type: "ctx", text: "f" }, { type: "ctx", text: "g" }, { type: "ctx", text: "h" }, { type: "ctx", text: "i" },
    ]);
  });

  it("marks the context it drops with an ellipsis", () => {
    const before = Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join("\n");
    const after = before.replace("L5", "newL5");
    const diff = toolDiff({ path: "a.ts", oldText: before, newText: after }) ?? [];
    expect(diff.some((line) => line.type === "ctx" && line.text === "…")).toBe(true);
    expect(diff.some((line) => line.text === "L10")).toBe(false);
  });

  it("understands Claude's old_string/new_string", () => {
    const input = { file_path: "b.ts", old_string: "keep\nold", new_string: "keep\nnew" };
    expect(toolDiff(input)).toEqual([
      { type: "ctx", text: "keep" },
      { type: "del", text: "old" },
      { type: "add", text: "new" },
    ]);
  });

  it("treats a full-file write as all additions", () => {
    const input = { path: "c.md", content: "# title\nbody" };
    expect(toolDiff(input)).toEqual([{ type: "add", text: "# title" }, { type: "add", text: "body" }]);
  });

  it("does not mistake a bash command for an edit", () => {
    expect(toolDiff({ command: "ls -la" })).toBeUndefined();
    expect(toolDiff("ls -la")).toBeUndefined();
    expect(toolDiff(undefined)).toBeUndefined();
  });
});

describe("splitTurnText", () => {
  const tool = (id: string): LiveSegment => ({ kind: "tool", callId: id, tool: "bash", input: { command: id }, done: true });

  it("keeps the trailing text as the answer and the rest as asides", () => {
    const segments: LiveSegment[] = [tool("c1"), { kind: "text", text: "先 push：" }, tool("c2"), { kind: "text", text: "已 push。" }];
    expect(splitTurnText(segments)).toEqual({ inline: [{ index: 1, text: "先 push：" }], trailing: "已 push。" });
  });

  it("treats a run that ends on a tool call as all-asides", () => {
    expect(splitTurnText([{ kind: "text", text: "查一下。" }, tool("c1")])).toEqual({ inline: [{ index: 0, text: "查一下。" }], trailing: "" });
  });

  it("joins consecutive trailing texts into one answer", () => {
    const segments: LiveSegment[] = [tool("c1"), { kind: "text", text: "结论：" }, { kind: "text", text: "就这样。" }];
    expect(splitTurnText(segments).trailing).toBe("结论：就这样。");
  });

  it("has nothing to split before any text arrives", () => {
    expect(splitTurnText([tool("c1")])).toEqual({ inline: [], trailing: "" });
  });
});

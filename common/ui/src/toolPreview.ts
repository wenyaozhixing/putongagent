import type { LiveSegment } from "./types.js";
import { currentLocale, translate, type Locale, type MsgKey } from "./i18n/index.js";

/**
 * 折叠态下"能看见的那几条"。
 *
 * 一轮长回合里真正占版面的是「过程」：推理与命令一条接一条、来回穿插。整段折叠能保住版面，
 * 但折叠成一个纯标题就等于"什么都没发生"——所以折叠的过程块要露出**最近三条动作**。
 *
 * 注意是**动作**，不是"原始文本的最后三行"：一条命令后面那三行输出常常只是噪声（空行、
 * `Done`、半句话），而"思考 先确认 dist 是否已更新 / bash npm test / edit a.ts +3 −1"
 * 三行就是三个语义单元，同样的行数装的信息多得多。文件编辑是例外，单独成块并露出前后
 * 各四行的 diff。规则全在这里，纯函数、可单测；组件只负责画。
 */

/** 折叠的过程块露几条动作摘要：一行一条。 */
export const TRACE_ACTION_COUNT = 3;
/** 折叠的文件编辑 diff 前后各露几行上下文。 */
export const DIFF_CONTEXT_LINES = 4;
export const TOOL_PREVIEW_CHARS = 240;
/**
 * 一条动作摘要的**安全上限**，不是显示宽度。
 *
 * 按字数硬截是错的：同一条命令在宽屏上白白空掉半行、窄屏上照样被裁成两截。真正该按宽度截的是 CSS
 * （`.run-action-text` 的 `text-overflow: ellipsis`），这里只用来挡住"一整行塞进一万个字符"的病态输入。
 */
export const ACTION_SUMMARY_CHARS = 200;

/**
 * 工具名的人话：`bash` → 「运行命令」。
 *
 * 界面上印 `bash` / `read` / `edit` 是给开发者看的；用户要的是"它对我的电脑做了什么"。
 * 认不出来的（运行时的自定义工具）原样显示——猜一个中文名比露原名更糟。
 */
const TOOL_LABEL_KEYS: Record<string, MsgKey> = {
  bash: "tool.action.run", shell: "tool.action.run", sh: "tool.action.run", exec: "tool.action.run", execute: "tool.action.run",
  run_command: "tool.action.run", terminal: "tool.action.run", bashoutput: "tool.action.output", bash_output: "tool.action.output",
  read: "tool.action.read", read_file: "tool.action.read", readfile: "tool.action.read", view: "tool.action.read", cat: "tool.action.read",
  write: "tool.action.write", write_file: "tool.action.write", writefile: "tool.action.write", edit: "tool.action.write", edit_file: "tool.action.write",
  multiedit: "tool.action.write", multi_edit: "tool.action.write", apply_patch: "tool.action.write", applypatch: "tool.action.write",
  str_replace: "tool.action.write", str_replace_editor: "tool.action.write", create: "tool.action.write", notebookedit: "tool.action.write",
  ls: "tool.action.list", list: "tool.action.list", list_dir: "tool.action.list", glob: "tool.action.find", grep: "tool.action.search", search: "tool.action.search",
  rg: "tool.action.search", web_search: "tool.action.web", websearch: "tool.action.web", fetch: "tool.action.fetch", webfetch: "tool.action.fetch",
  web_fetch: "tool.action.fetch", todowrite: "tool.action.todo", todo_write: "tool.action.todo", task: "tool.action.task",
  // 平台自己的 `subagent`（见 `runtime/subagent.ts`）：与各家 CLI 的 `task` 同一件事——派一个子会话去干，
  // 收一条结论。用户看到的是「派子任务」，不该看到工具名。
  subagent: "tool.action.task",
};

/** 工具名 → 人话；认不出来就原样返回。 */
export function toolLabel(tool: string, locale: Locale = currentLocale()): string {
  const key = TOOL_LABEL_KEYS[tool.trim().toLowerCase()];
  return key ? translate(locale, key) : tool;
}

/** 第一条非空行：折叠的工具块拿它当预览（bash 就是那条命令）。 */
export function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((item) => item.trim().length > 0) ?? "";
  return line.trim().slice(0, TOOL_PREVIEW_CHARS);
}

/** 压成一行：第一条非空行、折叠内部空白、超长截断。摘要永远不换行，方块才是方的。 */
export function oneLine(text: string, limit: number = ACTION_SUMMARY_CHARS): string {
  const flat = firstLine(text).replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/** 一条工具调用"在做什么"：命令优先，其次文件路径，最后退回参数本身（grep 的 pattern、search 的 query…）。 */
export function toolActionText(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return oneLine(input);
  if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const command = record.command ?? record.cmd;
    if (typeof command === "string") return oneLine(command);
    const path = pick(record, PATH_KEYS);
    if (path) return oneLine(path);
  }
  // 认不出专门字段：紧凑 JSON 一行——展开态看得到完整参数，摘要里"{"却什么都没说。
  try { return oneLine(JSON.stringify(input)); } catch { return oneLine(String(input)); }
}

/**
 * 工具输出是不是「已转后台」的回执。
 *
 * 认引擎侧写入的稳定记号（`engine/runtime/tool-background.ts` 的 `BACKGROUND_MARK`，值是 `[background]`）。
 * 为什么靠文本靠得住：`tool_completed` 只把输出文本送给界面，工具结果里的 `details.backgrounded`
 * 到不了前端——所以那行记号是唯一的通道，两侧字符串必须一致。
 */
export const BACKGROUND_OUTPUT_MARK = "[background]";

export function isBackgroundedOutput(output: string | undefined): boolean {
  if (!output) return false;
  return output.trimStart().startsWith(BACKGROUND_OUTPUT_MARK);
}

/** 折叠态的一行：`label`（思考 / bash / edit…）+ 一句话说明「在做什么」，失败的打标记。 */
export interface TraceAction {
  kind: "thinking" | "tool" | "notice";
  label: string;
  text: string;
  error?: boolean;
  /** 这条命令已经被平台转到后台跑（要一直在界面上说得出来，不能只藏在展开的输出里）。 */
  background?: boolean;
}

/**
 * 过程块折叠时露出的最近 `count` 条动作，一条一行。
 *
 * 思考取首行（一句话的开头比中间那截有意义）、工具取命令/路径、通知取一行；最新一条永远在最后。
 */
export function traceActions(segments: LiveSegment[], count: number = TRACE_ACTION_COUNT, locale: Locale = currentLocale()): TraceAction[] {
  const actions: TraceAction[] = [];
  for (const segment of segments) {
    if (segment.kind === "thinking") {
      const text = oneLine(segment.text);
      if (text) actions.push({ kind: "thinking", label: translate(locale, "tool.action.thinking"), text });
    } else if (segment.kind === "notice") {
      const text = oneLine(segment.text);
      if (text) actions.push({ kind: "notice", label: translate(locale, "tool.action.notice"), text });
    } else if (segment.kind === "tool") {
      const text = toolActionText(segment.input) || oneLine(segment.output ?? "");
      actions.push({
        kind: "tool",
        label: toolLabel(segment.tool, locale),
        text,
        ...(segment.isError ? { error: true } : {}),
        ...(isBackgroundedOutput(segment.output) ? { background: true } : {}),
      });
    }
  }
  return actions.slice(-count);
}

/**
 * 把一轮的文本段按时间线切回原样：末尾**连续**的文本段是答案，其余是过程中的插话。
 *
 * 一轮里的插话和最终答案在 Runtime 里是同一条助手消息（按顺序拼接成一条），所以想按时间位置
 * 渲染就得先把它们分开。分开是**精确**的、不是猜：落库文本恒等于各文本段按序拼接，末尾那段后面
 * 再没有工具调用时，它就是这一轮的答案。
 */
export function splitTurnText(segments: LiveSegment[]): { inline: Array<{ index: number; text: string }>; trailing: string } {
  // 从末尾往回找连续文本段的起点：它之前的文本都是插话。
  let start = segments.length;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (segments[index].kind !== "text") break;
    start = index;
  }
  const inline: Array<{ index: number; text: string }> = [];
  let trailing = "";
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment.kind !== "text") continue;
    if (index < start) inline.push({ index, text: segment.text });
    else trailing += segment.text;
  }
  return { inline, trailing };
}

export type DiffLine = { type: "add" | "del" | "ctx"; text: string };

const OLD_KEYS = ["oldText", "old_text", "old_string", "old_str", "old"];
const NEW_KEYS = ["newText", "new_text", "new_string", "new_str", "new"];
const PATH_KEYS = ["path", "file_path", "filePath", "filename", "file"];

function pick(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) if (typeof record[key] === "string") return record[key] as string;
  return undefined;
}

/** 一条 `{旧文本, 新文本}` 编辑；两个键都没有则不是编辑。 */
function pairFrom(value: unknown): [string, string] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const before = pick(record, OLD_KEYS);
  const after = pick(record, NEW_KEYS);
  if (before === undefined && after === undefined) return undefined;
  return [before ?? "", after ?? ""];
}

/** 整文件写入（`write`：有路径 + content）：在 diff 里表现为"全是新增"。 */
function contentPair(record: Record<string, unknown>): Array<[string, string]> | undefined {
  const content = pick(record, ["content", "contents", "file_text"]);
  const path = pick(record, PATH_KEYS);
  return content !== undefined && path !== undefined ? [["", content]] : undefined;
}

/**
 * 从工具输入里认出"文件编辑"并取出编辑对；认不出（bash、read 之类）返回 undefined。
 * 只认形状，不认工具名——各运行时的命名不一致，形状更可靠。
 */
function editPairs(input: unknown): Array<[string, string]> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const list = Array.isArray(record.edits) ? record.edits : Array.isArray(record.changes) ? record.changes : undefined;
  if (list) {
    const pairs = list.map(pairFrom).filter((pair): pair is [string, string] => Boolean(pair));
    return pairs.length ? pairs : undefined;
  }
  const direct = pairFrom(record);
  if (direct) return [direct];
  return contentPair(record);
}

/** 是否是文件编辑：与 `toolDiff` 用的是同一套形状识别，过程块靠它把编辑单独拎出来。 */
export function isEditTool(input: unknown): boolean {
  return editPairs(input) !== undefined;
}

/**
 * 去掉公共前后缀，中间按"先删后增"列出，两端各留 `context` 行上下文。
 * 对逐块替换的编辑足够，且不需要 LCS。`context` 传 `Infinity` 即不截断（展开态看整段）。
 */
function lineDiff(before: string, after: string, context: number): DiffLine[] {
  const oldLines = before ? before.split(/\r?\n/) : [];
  const newLines = after ? after.split(/\r?\n/) : [];
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head += 1;
  let tail = 0;
  while (tail < oldLines.length - head && tail < newLines.length - head
    && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]) tail += 1;
  const headLines = oldLines.slice(0, head);
  const tailLines = tail ? oldLines.slice(oldLines.length - tail) : [];
  const limit = Number.isFinite(context) ? Math.max(0, Math.floor(context)) : Number.POSITIVE_INFINITY;
  const shownHead = limit >= headLines.length ? headLines : headLines.slice(headLines.length - limit);
  const shownTail = limit >= tailLines.length ? tailLines : tailLines.slice(0, limit);
  const lines: DiffLine[] = [];
  if (shownHead.length < headLines.length) lines.push({ type: "ctx", text: "…" });
  for (const text of shownHead) lines.push({ type: "ctx", text });
  for (const text of oldLines.slice(head, oldLines.length - tail)) lines.push({ type: "del", text });
  for (const text of newLines.slice(head, newLines.length - tail)) lines.push({ type: "add", text });
  for (const text of shownTail) lines.push({ type: "ctx", text });
  if (shownTail.length < tailLines.length) lines.push({ type: "ctx", text: "…" });
  return lines;
}

/**
 * 文件编辑的 diff 行；不是编辑、或编辑为空（无变化）都返回 undefined，让调用方退回"第一行"预览。
 * `context` 是两端各留的上下文行数，传 `Infinity` 即展开态看整段。
 */
export function toolDiff(input: unknown, context: number = DIFF_CONTEXT_LINES): DiffLine[] | undefined {
  const pairs = editPairs(input);
  if (!pairs) return undefined;
  const lines: DiffLine[] = [];
  for (const [before, after] of pairs) lines.push(...lineDiff(before, after, context));
  return lines.length ? lines : undefined;
}

/**
 * 编辑块的头部摘要：改了哪个文件、动了多少行（`a.ts +3 −1`）。
 *
 * 只写工具名（`edit`）等于什么都没说；路径和增删行数才是一眼可读的部分。计数在截断上下文之前
 * 就算好了——`lineDiff` 只裁掉两端**没变**的行，增删本身永远是全量。
 */
export function editSummary(input: unknown): { path: string; added: number; removed: number } | undefined {
  const diff = toolDiff(input, Number.POSITIVE_INFINITY);
  if (!diff) return undefined;
  const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  const rawPath = record ? pick(record, PATH_KEYS) ?? "" : "";
  return {
    // 路径必须完整可见：截成 `…/self-improve-age…` 就分不清改的是哪个文件。长度由 CSS 换行兜住。
    path: rawPath.replace(/\s+/g, " ").trim(),
    added: diff.filter((line) => line.type === "add").length,
    removed: diff.filter((line) => line.type === "del").length,
  };
}

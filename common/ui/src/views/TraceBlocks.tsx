import { useState, type ReactNode } from "react";
import { AlertTriangle, Bot, ChevronDown, ChevronUp, Wrench } from "lucide-react";
import type { LiveSegment } from "../types";
import type { RunActivity } from "../runActivity";
import { formatToolInput } from "../live";
import { Markdown } from "../components/Markdown";
import { CopyButton } from "../components/CopyButton";
import { DIFF_CONTEXT_LINES, editSummary, firstLine, isBackgroundedOutput, isEditTool, splitTurnText, toolDiff, toolLabel, traceActions } from "../toolPreview";
import { usePlatformInfo } from "../diagnostics";
import { prettyText } from "../path-display";
import type { Pretty } from "../path-display";
import { useT } from "../i18n/locale";

/**
 * 一轮运行的过程显示：思考、工具调用、以及尚未落库的答案文本。
 *
 * 一个回合在屏幕上应该只有一条"脊柱"。所以：
 * - 连续的思考 / 通知 / 非编辑工具调用合成一个过程块（`.run-trace`），左侧一条细线，不是卡片
 *   ——卡片是给内容的，过程是给脉络的；
 * - 折叠时露出**最近三条动作摘要**，一行一条、一条一个语义单元（`思考 先确认 dist 是否已更新` /
 *   `bash npm test`）。同样三行，比"原始文本的最后三行"信息密度高得多；每条摘要**占满一行宽度**
 *   再按真实宽度省略（截断是 CSS 的事，不是字数的事：固定字数会让宽屏白白空掉半行）；
 * - 「现在在做什么」由过程块的**头部**承担：运行中是 `⟳ 正在执行工具 bash · 12s`，结束后是
 *   `过程 · 8 步`。状态和它描述的过程必须在同一个元素里——分成两行时，
 *   一个会漂到屏幕最下面，另一个留在最上面，读起来就成了两件事；
 * - 有**两样**东西把一段过程切成两块：文件编辑（单独成块，头部给出 `edit · a.ts · +3 −1`，折叠态
 *   露出前后各四行 diff——改了什么必须看得见），和**过程中的插话**（`splitTurnText` 认出末尾那段
 *   答案以外的文本，就地渲染成一条助手气泡 `.said-row`）。切块不是毛病，**文本不见了**才是：插话是在那时
 *   说的，就该在时间线上那时出现；把它并到最后，「过程 A → 说了什么 → 过程 B」会读成
 *   「过程 A 过程 B → 说了什么」。两块中间隔着插话，读起来才是顺序；
 * - 展开后的「收起」贴在内容**末尾**：转录一直在往下滚，头部随时会滚出视野，收回的入口不能只在头部。
 */

type ToolSegment = Extract<LiveSegment, { kind: "tool" }>;

/** 展开后的「收起」：块很长时头部早已滚出视野，收回的按钮得贴在内容末尾。 */
function FoldButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <button type="button" className="run-fold" onClick={onClick}>
      <ChevronUp size={12} aria-hidden="true" />{t("trace.fold")}
    </button>
  );
}

/**
 * 用户对某一轮过程块展开 / 收起的**选择**，按「执行 + 段位置」记在模块里。
 *
 * 为什么不能只靠组件里的 `useState`：一轮结束后过程块要从底部（或答案行）搬去历史行，父元素一换
 * 就是一次重新挂载，本地状态回到默认的「收起」——用户刚展开读完那段「一行一行」的思考，发下一句
 * 话就整块缩回去、看着像思考消失了。这个 Map 活在整个页面会话里，重挂载也还记得。
 */
const openState = new Map<string, boolean>();
/** 上限只是别让长时间开着的页面无限涨；超了整表清空，代价只是老的几轮回到默认的收起。 */
const OPEN_STATE_MAX = 400;

/** 折叠态的一行动作摘要。 */
function ActionLine({ action, pretty }: { action: ReturnType<typeof traceActions>[number]; pretty: Pretty }) {
  const t = useT();
  const text = pretty(action.text);
  return (
    <div className={`run-action ${action.error ? "is-error" : ""}`}>
      <span className="run-action-kind">{action.label}</span>
      {action.background && <span className="run-action-bg" title={t("trace.backgroundHint")}>{t("trace.background")}</span>}
      {action.error && <span className="run-action-flag" title={t("trace.failed")}>✗</span>}
      <span className="run-action-text" title={text}>{text}</span>
    </div>
  );
}

/**
 * 过程块：一段**连续的**思考 / 通知 / 非编辑工具调用合成的一个可展开块。
 *
 * `activity` 只有**最新**那个过程块才拿得到（"现在"属于最靠近现在的那一段）：它有值时头部就是
 * 活动行，没值时头部是"这段过程做过什么"（几步）。折叠态永远要露出还在动的证据——推理可能跑上
 * 几分钟，一个光秃秃的标题和一个卡死的回合无法区分。
 */
function TraceGroup({ segments, activity, pretty, rememberKey }: { segments: LiveSegment[]; activity?: RunActivity; pretty: Pretty; /** 记住展开状态的键；不给就只在这次挂载里有效。 */ rememberKey?: string }) {
  const t = useT();
  const [open, setOpen] = useState(() => (rememberKey ? openState.get(rememberKey) ?? false : false));
  const toggle = (): void => {
    const next = !open;
    if (rememberKey) {
      if (openState.size >= OPEN_STATE_MAX) openState.clear();
      openState.set(rememberKey, next);
    }
    setOpen(next);
  };
  const actions = traceActions(segments);
  const failed = segments.some((segment) => segment.kind === "tool" && segment.isError);
  const steps = segments.filter((segment) => segment.kind === "tool").length;
  return (
    <div className={`run-trace ${failed ? "is-error" : ""}`}>
      <button type="button" className="run-trace-head" aria-expanded={open} onClick={toggle}>
        {activity ? <span className="run-spinner small" aria-hidden="true" /> : <Wrench size={12} aria-hidden="true" />}
        <span className="run-trace-title">{activity ? activity.stage : t("trace.process")}</span>
        {activity?.tool && <code className="run-tool">{toolLabel(activity.tool)}</code>}
        {activity
          ? <span className="run-elapsed">· {activity.elapsedLabel}</span>
          : steps > 0 && <span className="run-elapsed">{t("trace.steps", { steps })}</span>}
        <ChevronDown size={13} className={`run-tool-chevron ${open ? "open" : ""}`} aria-hidden="true" />
      </button>
      {open
        ? <>
            <div className="run-trace-body">{segments.map((segment, index) => <TraceNode key={index} segment={segment} running={Boolean(activity)} pretty={pretty} />)}</div>
            <FoldButton onClick={toggle} />
          </>
        : actions.length > 0 && <div className="run-actions">{actions.map((action, index) => <ActionLine key={index} action={action} pretty={pretty} />)}</div>}
    </div>
  );
}

/** 展开后的单段：思考全文 / 通知 / 一条工具调用。 */
function TraceNode({ segment, running, pretty }: { segment: LiveSegment; running: boolean; pretty: Pretty }) {
  if (segment.kind === "thinking") return <div className="run-trace-thinking">{segment.text}</div>;
  if (segment.kind === "notice") {
    return (
      <div className="run-notice">
        <AlertTriangle size={13} aria-hidden="true" />
        <span>{segment.text}</span>
      </div>
    );
  }
  if (segment.kind === "tool") return <ToolBlock segment={segment} live={running && !segment.done} pretty={pretty} />;
  return null;
}

/** 渲染时先分好段，再决定"现在"落在哪一块上。 */
type Item =
  | { kind: "group"; start: number; segments: LiveSegment[] }
  | { kind: "edit"; index: number; segment: ToolSegment }
  | { kind: "said"; index: number; text: string };

/**
 * Render a run's live projection.
 *
 * 过程（思考 / 通知 / 非编辑工具）按连续段折叠成过程块；文件编辑和**过程中的插话**各自单独成块
 * （前者露出 diff，后者露出那几句话）。`activity` 只挂在**最后一个**过程块上——`running` 时那一块
 * 的头就是"现在在做什么"。
 *
 * `text` 说的是**末尾那段答案**由谁渲染：`here` = 这一轮还没落库、由这里渲染（运行中）；
 * `transcript` = 转录里那条消息负责（落库后，这里只渲染插话）；`none` = 段和落库文本对不上
 * （中途才打开这个会话），文本整体交给转录，这里一个字都不渲染。
 *
 * `nested` = 这一个过程块被折进**答案那条消息的行内**（`MessageRow` 的 `leading`）。插话照样是
 * 气泡，只是这时不再重复一遍头像和"助手"——外面那行已经交代了是谁在说。
 *
 * `keyPrefix` = 这一轮的执行 id：过程块的展开状态按它记住（见 `openState`）。
 *
 * 一轮结束后过程块**不会消失**：它挂到那条回复上行（`MessageRow` 的 `leading`），头部与摘要跟
 * 运行中一模一样。之前只有「最后一条回复」带过程块，用户一发下一句话，之前那一轮的思考与工具就
 * 整块不见了——回复下方只剩一段没有脉络的正文，看起来是把过程「缩到一起」了。
 */
export function TraceBlocks({ segments, running, activity, text, nested = false, keyPrefix, root = null }: { segments: LiveSegment[]; running: boolean; activity?: RunActivity; text: "here" | "transcript" | "none"; nested?: boolean; keyPrefix?: string; /** 这个智能体的工作区：过程里出现的路径显示成相对它。 */ root?: string | null }): ReactNode {
  const t = useT();
  const home = usePlatformInfo()?.home ?? null;
  const pretty: Pretty = (value) => prettyText(value, root, home);
  const { inline, trailing } = splitTurnText(segments);
  const said = new Map(inline.map((item) => [item.index, item.text]));
  const items: Item[] = [];
  let run: LiveSegment[] = [];
  let runStart = 0;
  const flush = (): void => {
    if (!run.length) return;
    items.push({ kind: "group", start: runStart, segments: run });
    run = [];
  };
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    // 文件编辑：单独成块，露出前后各四行的 diff。
    if (segment.kind === "tool" && isEditTool(segment.input)) {
      flush();
      items.push({ kind: "edit", index, segment });
      continue;
    }
    if (segment.kind === "thinking" || segment.kind === "notice" || segment.kind === "tool") {
      if (!run.length) runStart = index;
      run.push(segment);
      continue;
    }
    // 过程中的插话：它在时间线上有确定的位置，就地渲染。末尾那段答案是答案、不在这里。
    const inlineText = text === "none" ? undefined : said.get(index);
    if (inlineText === undefined) continue;
    flush();
    items.push({ kind: "said", index, text: inlineText });
  }
  flush();
  // "现在"落在最后一个过程块上：它是最靠近现在的那一段。
  let liveGroup = -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].kind === "group") { liveGroup = index; break; }
  }
  // 一回合刚起步、一个事件都还没到时没有任何段：只给一行活动头，也要让人知道它活着。
  if (!items.length && !trailing.trim()) return activity ? <TraceGroup segments={[]} activity={activity} pretty={pretty} /> : null;
  // 光标挂在"答案还在流"的回合上：末尾那段文本就是正在生成的那一条。
  const streaming = text === "here" && segments[segments.length - 1]?.kind === "text";
  return (
    <>
      {items.map((item, index) => {
        if (item.kind === "group") return <TraceGroup key={`trace-${item.start}`} segments={item.segments} activity={index === liveGroup ? activity : undefined} pretty={pretty} rememberKey={keyPrefix ? `${keyPrefix}:${item.start}` : undefined} />;
        if (item.kind === "edit") return <ToolBlock key={`edit-${item.segment.callId}-${item.index}`} segment={item.segment} live={running && !item.segment.done} pretty={pretty} />;
        return <SaidBubble key={`said-${item.index}`} text={item.text} nested={nested} />;
      })}
      {text === "here" && trailing.trim() && (
        <div className="message-row assistant">
          <div className="message-avatar" aria-hidden="true"><Bot size={16} /></div>
          <div className="message-body">
            <div className="message-meta"><span className="message-name">{t("trace.assistant")}</span></div>
            <div className="message-bubble assistant-stream">
              <Markdown text={trailing} />
              {streaming && <span className="stream-caret" aria-hidden="true" />}
            </div>
            <div className="message-actions"><CopyButton text={trailing} /></div>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * 过程中的插话：它和末尾那段答案是**同一条消息、同一个说话人**，只是位置落在过程中间。所以它照样
 * 是一个气泡，不该被降级成过程脊上的灰色注解——那样读起来是"过程的一部分"，而不是"我说过的话"。
 * 位置仍然留在它被说出来的那一刻："过程 A → 说了什么 → 过程 B"才是顺序。
 */
function SaidBubble({ text, nested }: { text: string; nested: boolean }) {
  const t = useT();
  return (
    <div className={`message-row assistant said-row ${nested ? "is-nested" : ""}`}>
      <div className="message-avatar" aria-hidden="true"><Bot size={16} /></div>
      <div className="message-body">
        <div className="message-meta"><span className="message-name">{t("trace.assistant")}</span></div>
        <div className="message-bubble"><Markdown text={text} /></div>
        <div className="message-actions"><CopyButton text={text} /></div>
      </div>
    </div>
  );
}

/**
 * One file edit: what changed, and enough of the file around it to read the change in place.
 *
 * 头部是路径 + 增删行数（`edit · a.ts · +3 −1`）——"改了哪个文件、动了多少行"是一眼可读的部分，
 * 只有工具名等于什么都没说。折叠态露出前后各 `DIFF_CONTEXT_LINES` 行上下文，展开看整段。
 * 非编辑工具也被裁定单个块（展开的过程块里，如 read），那时退回"第一行"预览。
 */
function ToolBlock({ segment, live = false, pretty }: { segment: ToolSegment; live?: boolean; pretty: Pretty }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 头部给工具名的人话；命令/参数里的绝对路径换成工作区相对路径（完整原文在展开后的「参数」里，
  // 那份也走同一套脱敏——用户要的是"动了哪个文件"，不是这台机器的目录结构）。
  const input = pretty(formatToolInput(segment.input));
  const output = segment.output ?? "";
  // 展开时给整段 diff，折叠时给前后各四行；不是文件编辑则为 undefined，退回"第一行"预览。
  const diff = toolDiff(segment.input, open ? Number.POSITIVE_INFINITY : DIFF_CONTEXT_LINES);
  const summary = editSummary(segment.input);
  const preview = firstLine(input) || pretty(firstLine(output));
  return (
    <div className={`run-tool-block ${segment.isError ? "is-error" : ""}`}>
      <button type="button" className="run-tool-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {live ? <span className="run-spinner small" aria-hidden="true" /> : <Wrench size={12} aria-hidden="true" />}
        <code className="run-tool-name">{toolLabel(segment.tool)}</code>
        {summary?.path && <span className="run-diff-path" title={summary.path}>{pretty(summary.path)}</span>}
        {summary && <span className="run-diff-stat"><b>+{summary.added}</b><i>−{summary.removed}</i></span>}
        {isBackgroundedOutput(segment.output) && <span className="run-action-bg" title={t("trace.backgroundHint")}>{t("trace.background")}</span>}
        {segment.isError && <span className="run-action-flag" title={t("trace.failed")}>✗</span>}
        <ChevronDown size={13} className={`run-tool-chevron ${open ? "open" : ""}`} aria-hidden="true" />
      </button>
      {diff ? (
        <div className="run-diff">
          {diff.map((line, index) => (
            <div className={`run-diff-line ${line.type}`} key={`${index}-${line.type}`}>
              <span className="run-diff-sign" aria-hidden="true">{line.type === "add" ? "+" : line.type === "del" ? "-" : " "}</span>{line.text}
            </div>
          ))}
        </div>
      ) : (
        !open && preview && <div className="run-tool-preview"><code>{preview}</code></div>
      )}
      {open && (
        <div className="run-tool-body">
          {!diff && input && <pre className="run-tool-input">{input}</pre>}
          {output ? <pre className="run-tool-output">{output}</pre> : live && <div className="run-tool-pending">{t("trace.waiting")}</div>}
        </div>
      )}
      {open && <FoldButton onClick={() => setOpen(false)} />}
    </div>
  );
}

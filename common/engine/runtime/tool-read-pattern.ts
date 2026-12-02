import { readFileSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { createReadToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * `read` 的**按内容定位**版本：给同一个工具加一个可选 `pattern` 参数，命中就直接回命中行附近。
 *
 * 起因（2026-11-24 实测，会话 `930cca43` 的 30 轮 / 62 次工具调用）：
 * 「先 `rg` 拿行号、再 `read offset/limit` 取那一段」是这条链路里出现最多的两趟配对（十几次），
 * 每配对一次就多一次模型往返（该会话往返占总时长 97%、每趟约 7.4s）。而这两步本来就是一步能做完的事：
 * 都是「在这个文件里找这段」。
 *
 * 为什么不是「让模型少用 sed」：`sed` 那条路其实一次都没被 8KB 闸门截过，省的是敲字不是轮次；
 * 真正的浪费是「定位 + 取段」天然分两轮。这里把第二步合成第一步。
 *
 * 做法：**注册一个同名 `read` 覆盖内置**（pi 的注册表里扩展工具在后、覆盖内置），
 * 无 `pattern` 时原样委托给内置 `read`——所以这不是第二套读文件逻辑，只是给它多一个入口参数。
 *
 * 与 `tool-read-guard` 的关系：带 `pattern` 的调用**不参与**「重复读扩展成整读」与重复去重
 * （整读会把按内容定位的意义抹掉，去重会用一个不相干的「上文已读过」替换掉命中片段）。
 */

/** 关掉这个参数的开关：`0` / `off` / `false`。缺省开。 */
export const READ_PATTERN_ENV = "PROTO_AGENT_READ_PATTERN";

/** 每处命中回多少行上下文（命中行前后各这么多行）。 */
export const READ_PATTERN_DEFAULT_CONTEXT = 15;

/** 一条 `read pattern=…` 最多回多少处命中：再多就不是「看一眼这段」而是通读了。 */
export const READ_PATTERN_MAX_MATCHES = 8;

/**
 * 命中超过这么多处算「密集」：此时**不给上下文**，只回命中行本身。
 *
 * 起因（2026-11-24 实测会话 `bbb167af`）：`def |seller_id|app_id|verify|charset|gbk|total_amount`
 * 这种多分支正则在 64 行的文件里命中 57 处，相邻上下文全被合并成两段，等于把整篇读了回来
 * （单次 15.4KB / 11.0KB）。密集命中本来就是「列清单」，不是「看这段」。
 */
export const READ_PATTERN_DENSE_MATCHES = 20;

/**
 * 密集命中时最多回多少行。
 *
 * 跟 {@link READ_PATTERN_MAX_MATCHES} 分开：普通模式每段带 2×15 行上下文，8 段就顶到 8KB；
 * 密集模式每段只有 1 行，同样的额度能装下上百行——而「密集命中」本来就是要看清单，截到 8 行反而漏信息。
 * 真超过这个数就交给 8KB 闸门与提示去管。
 */
export const READ_PATTERN_DENSE_MAX_MATCHES = 120;

/**
 * 单段最多多少行：相邻命中合并成一段时不能无限延长。
 *
 * 同样是那次实测：两处相隔 60 行的命中、上下文各 15 行本不重叠，但合并逻辑只按 `start <= last.end + 1`
 * 判定，多分支正则一路把 85 行 27.7KB 合成了「一段整篇」。
 */
export const READ_PATTERN_MAX_SPAN_LINES = 200;

/**
 * 整条结果的上限：**与 bash 同口径 8KB**（`tool-output-budget` 的 `DEFAULT_TOOL_OUTPUT_MAX_BYTES`）。
 *
 * 原来是 32KB——`read` 本来就是唯一不截断的工具，`pattern` 再给自己开 4 倍额度，等于这条路上
 * 唯一的闸门被绕过：同一批会话里 read 只占 17% 的调用，却吃了 45% 的输出量（82.4KB/120.2KB）。
 */
export const READ_PATTERN_MAX_BYTES = 8 * 1024;

export function resolveReadPatternEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[READ_PATTERN_ENV]?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "off" && raw !== "false";
}

/**
 * 三层取值：**配置文件**（`runtime/settings.json` → `tools.readPattern`）> 启动期环境变量 > 缺省开。
 *
 * 优先级与 `tool-background.ts` 同口径：A/B 用配置文件切臂（改文件即下一轮生效），
 * 排障/装机用环境变量。
 */
export function resolveReadPatternEnabledOf(fromFile: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof fromFile === "boolean") return fromFile;
  return resolveReadPatternEnabled(env);
}

export interface PatternSpan {
  /** 1-indexed 起始行。 */
  start: number;
  /** 1-indexed 结束行（含）。 */
  end: number;
  /** 本段里第一处命中的行号，做提示用。 */
  firstHit: number;
}

/**
 * 把正则命中折成若干「行段」，相邻/重叠的合并成一段（中间只隔上下文的重叠区没必要读两遍）。
 *
 * 只用 `m` 语义、不做 `g` 状态位：逐行 test 比「整篇 exec 取 index 再换算行号」更直接，也不会被
 * 多行 pattern 的 `index` 落在行中间搞错。
 *
 * 三条护栏（都是实测撞出来的，别拆）：
 * 1. **命中密集时不给上下文**（{@link READ_PATTERN_DENSE_MATCHES}）——否则等于整篇读回来。
 * 2. **单段不超过 `maxSpanLines` 行**——合并不能无限延长，超了就另起一段（段数受 `maxMatches` 限）。
 * 3. 命中行必须落在自己的段里：`context` 给得再大也从命中行往回留，不能截到命中行之前。
 */
export function findPatternSpans(
  lines: string[],
  pattern: RegExp,
  contextLines: number,
  maxMatches = READ_PATTERN_MAX_MATCHES,
  maxSpanLines = READ_PATTERN_MAX_SPAN_LINES,
): { spans: PatternSpan[]; matches: number; truncated: boolean; dense: boolean; context: number } {
  // 每行新建正则（或重置 lastIndex）：带 `g` 的 pattern 在 test 之间会串状态。
  const hit = (line: string): boolean => {
    const re = pattern.global || pattern.sticky ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")) : pattern;
    return re.test(line);
  };
  // 第一遍只数命中：得先知道密不密集，才能决定给不给上下文。
  const hitLines: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (hit(lines[index] ?? "")) hitLines.push(index + 1);
  }
  const dense = hitLines.length > READ_PATTERN_DENSE_MATCHES;
  const ctx = dense ? 0 : Math.max(0, Math.floor(contextLines));
  const spanCap = Math.max(1, Math.floor(maxSpanLines));
  const matchCap = dense ? Math.max(maxMatches, READ_PATTERN_DENSE_MAX_MATCHES) : maxMatches;
  const spans: PatternSpan[] = [];
  for (const firstHit of hitLines) {
    const ctxUse = Math.min(ctx, spanCap - 1);
    const start = Math.max(1, firstHit - ctxUse);
    const end = Math.min(lines.length, Math.min(firstHit + ctxUse, start + spanCap - 1));
    const last = spans[spans.length - 1];
    if (last && start <= last.end + 1 && end <= last.start + spanCap - 1) {
      last.end = Math.max(last.end, end);
    } else if (spans.length < matchCap) {
      spans.push({ start, end, firstHit });
    }
  }
  // 真正「没给出来」的命中才算截断：合并进同一段里的命中都已经在正文里了。
  const covered = hitLines.filter((line) => spans.some((span) => line >= span.start && line <= span.end)).length;
  return { spans, matches: hitLines.length, truncated: covered < hitLines.length, dense, context: ctx };
}

/** 按字节从尾部切且不切在多字节字符中间（与 `tool-output-budget` 同一手法）。 */
function decodePrefix(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const end = Math.min(maxBytes, buf.length);
  for (let cut = 0; cut <= 3 && end - cut >= 0; cut += 1) {
    const slice = buf.subarray(0, end - cut).toString("utf8");
    if (!slice.endsWith("\uFFFD")) return slice;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * 去掉内层 `read` 拼进来的「还有 N 行 / 用 offset=X 继续」提示。
 *
 * 实测（会话 `ed13fbe3`）：`pattern` 只命中声明行时，结果尾部带着「还有 536 行，用 offset=24 继续」，
 * 模型真的又发了一次 `read offset=240`——本来就是为了不再多跑一轮，这句提示把那一轮又拉回来了。
 */
export function stripReadNotices(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\[?\d+ more lines in file\. Use offset=\d+ to continue\.\]?$/.test(line.trim()))
    .filter((line) => !/^\[Showing lines [\d-]+ of \d+/.test(line.trim()))
    .join("\n")
    .replace(/\n+$/, "");
}

/** 读出来的正文拼成一段可读的结果：每段前面标行号范围，段间用省略号隔开。 */
export function formatPatternResult(rawPath: string, pattern: string, parts: Array<{ text: string; span: PatternSpan }>, matches: number, trashed: boolean, dense = false): string {
  const denseNote = dense ? `，命中密集（>${READ_PATTERN_DENSE_MATCHES} 处）只回命中行、不带上下文` : "";
  const head = `[pattern ${JSON.stringify(pattern)} · ${rawPath} · 命中 ${matches} 处${trashed ? `，只回前 ${parts.length} 段` : ""}${denseNote}]`;
  const body = parts.map(({ text, span }) => `--- ${span.start}-${span.end} 行（首处命中 ${span.firstHit}）---\n${text}`).join("\n\n");
  const joined = `${head}\n${body}`;
  const clipped = decodePrefix(joined, READ_PATTERN_MAX_BYTES);
  if (clipped.length === joined.length) return joined;
  return `${clipped}\n\n[命中片段太大，已按 ${Math.round(READ_PATTERN_MAX_BYTES / 1024)}KB 截断：把 pattern 写更具体，或改用 offset/limit 取整段。]`;
}

/** 内置 `read` 的参数（`pattern` / `context` 之外的一切保持原样）。 */
const READ_PATTERN_PARAMS = Type.Object({
  path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
  offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed). Ignored when `pattern` is given." })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read. Ignored when `pattern` is given." })),
  pattern: Type.Optional(
    Type.String({
      description:
        "Regex to search for in the file. When given, returns the matched lines plus surrounding context instead of a line range — use this instead of running grep/sed and then reading the hit lines. Prefer a specific pattern (a field name, an error string).",
    }),
  ),
  context: Type.Optional(Type.Number({ description: `Lines of context around each match (default ${READ_PATTERN_DEFAULT_CONTEXT}). Only used with \`pattern\`.` })),
});

export function createToolReadPatternExtension(options: { cwd?: string; enabled?: boolean; context?: number } = {}): (pi: ExtensionAPI) => void {
  const enabled = options.enabled ?? resolveReadPatternEnabled();
  return (pi: ExtensionAPI): void => {
    if (!enabled) return;
    let base: ReturnType<typeof createReadToolDefinition> | undefined;
    const baseOf = (cwd: string): ReturnType<typeof createReadToolDefinition> => {
      base ??= createReadToolDefinition(cwd);
      return base;
    };
    pi.registerTool({
      name: "read",
      label: "read",
      description:
        `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. ` +
        `For text files, pass \`pattern\` (a regex) to get the matched lines with surrounding context — that replaces "grep for the line number, then read it". ` +
        `Without \`pattern\`, returns a line range via offset/limit (output truncated to 2000 lines or 50KB).`,
      promptSnippet: "Read file contents",
      promptGuidelines: ["Use read to examine files instead of cat or sed.", "To find a specific place in a file, pass `pattern` to read instead of grepping and then reading the hit range."],
      parameters: READ_PATTERN_PARAMS,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const cwd = ctx?.cwd ?? options.cwd ?? process.cwd();
        const tool = baseOf(cwd);
        const rawPattern = typeof params.pattern === "string" ? params.pattern : "";
        if (!rawPattern.trim()) {
          // 没给 pattern：与内置 read 完全一致（一行都不改，避免「加了参数反而读错」）。
          return tool.execute(toolCallId, { path: params.path, offset: params.offset, limit: params.limit }, signal, onUpdate, ctx);
        }
        const absolutePath = path.resolve(cwd, params.path);
        let text: string;
        try {
          text = readFileSync(absolutePath, "utf8");
        } catch (error) {
          return { content: [{ type: "text" as const, text: `读不到 ${params.path}：${error instanceof Error ? error.message : String(error)}` }], details: { isError: true } };
        }
        let pattern: RegExp;
        try {
          pattern = new RegExp(rawPattern, "m");
        } catch (error) {
          return { content: [{ type: "text" as const, text: `无效的正则 ${JSON.stringify(rawPattern)}：${error instanceof Error ? error.message : String(error)}` }], details: { isError: true } };
        }
        const lines = text.split("\n");
        const ctxLines = typeof params.context === "number" && params.context >= 0 ? params.context : (options.context ?? READ_PATTERN_DEFAULT_CONTEXT);
        const { spans, matches, truncated, dense } = findPatternSpans(lines, pattern, ctxLines);
        if (!spans.length) {
          return {
            content: [
              {
                type: "text" as const,
                text: `[pattern ${JSON.stringify(rawPattern)} · ${params.path} · 0 处命中]（没有匹配行。也许该换 pattern，或这个文件本来就没这段内容。）`,
              },
            ],
            details: { matches: 0, spans: [] },
          };
        }
        const parts: Array<{ text: string; span: PatternSpan }> = [];
        for (const span of spans) {
          const result = await tool.execute(`${toolCallId}/${span.start}`, { path: params.path, offset: span.start, limit: span.end - span.start + 1 }, signal, undefined, ctx);
          const body = result.content.find((block) => block.type === "text");
          parts.push({ text: stripReadNotices(body?.type === "text" ? body.text : ""), span });
        }
        return { content: [{ type: "text" as const, text: formatPatternResult(params.path, rawPattern, parts, matches, truncated, dense) }], details: { matches, spans, dense } };
      },
    });
  };
}

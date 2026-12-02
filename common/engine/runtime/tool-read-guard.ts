import { statSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { commandSegments } from "./tool-wait-guard.js";

/**
 * 平台给「读文件」加的闸门：**记账，只挡重复读；重复的内容不再二次进上下文。**
 *
 * 为什么不是「挡命令形状」：第一版按形状挡（`cat` / `sed -n` / `head`），2026-11-04 与
 * `自开发agent2`、`自开发agent3` 交叉实测后被否掉了——一条 `sed -n '1,2p' f; sleep 0` 就整条放行
 * （只要还有一个未归类的段），`sh -c` / `xargs` / `awk` / `grep ''` 同理；同时有 5 类真误拒
 * （`cat -A` 看不可见字符、`sudo cat /var/log/...` 提权、`cat $PWD/f` 变量路径、`cat f | wc -l` /
 * `| cut` 后处理），拒一次就是白跑一轮。补形状是军备竞赛，收益还都在误判上。
 *
 * 现在的判据与命令写法无关：**这个文件的这些行，本会话里读过没有。**
 * 1. `tool_result`（`read`）：把 `(path, offset, limit)` 记进会话级账本（{@link ReadLedger}）；
 *    同一行段第二次被读、且文件 mtime/size 没变 → 返回一行「上文已读过」的提示，不再重发正文。
 * 2. `tool_result`（`bash`）：首次用 bash 读**也记账**（不记账的话它就绕过了整套缓存）；
 *    只记输出完整到手的情形（未被任何一层截断），否则模型没看全的行会被误判成「已读」。
 * 3. `tool_call`（`bash`）：命令里解析出的读段**已被读过**才拒绝，理由直接给行段；
 *    首次用 bash 读、解析不出路径（`xargs` / `sh -c` / 变量 / 通配）→ 一律放行，误拒面接近零。
 * 3b. `tool_call`（`read`）：同一文件在本会话里**已经分段读过一次**、且文件 ≤ {@link EXPAND_READ_MAX_BYTES}
 *    （= pi `read` 一次能取完的上限）→ 把这次请求**原地扩成整读**（见 {@link planReadExpansion}）。
 *    依据：209 份 trace 里 532 次切片读，其中 68% 的目标文件 ≤50KB——模型每次切一段分 9 次读完同一个文件，
 *    而 `read` 一次就能取完；扩读省的不是 token，是**往返**（每往返固定 ~7.4s）。超过上限的不动内容。
 * 4. `session_compact`：压缩后原文已不在上下文里，「已读过」不成立 → 清空账本。
 * 5. 账本有上限（{@link MAX_LEDGER_ENTRIES}）：长会话读几千个文件也不会无限涨。
 *
 * 安全边界：账本只在 mtime/size 一致时才算「还是那段内容」；文件一变就照常返回全文。
 */

export const READ_GUARD_ENV = "PROTO_AGENT_READ_GUARD";

/**
 * 触发「扩成整读」的文件大小上限：pi `read` 单次最多取这么多字节（
 * `core/tools/truncate.js` 的 `DEFAULT_MAX_BYTES`），超过它整读也取不完，扩了等于没扩。
 * 注意这与 `tool_output_budget` 的 8KB 不是一回事：那个只截 `bash`/`grep` 这类无界输出，`read` 不受它管。
 */
export const EXPAND_READ_MAX_BYTES = 50 * 1024;

/** pi 的 shell 工具名（`powershell` 在 Windows 顶上同一个位置）。 */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** 建议 `read` 一次取多少行：和 pi 的 read 缺省上限一致，够一份实现文件。 */
export const READ_GUARD_DEFAULT_LIMIT = 2000;

export interface ReadSpan {
  /** 命令里写的路径（相对路径按命令的 cwd 解析）。 */
  path: string;
  offset: number;
  /** 行数；缺省 = 读到文件尾。 */
  limit?: number;
}

/** 词级切分，认引号：`sed -n '100,200p' f` 与 `sed -n 100,200p f` 切出来的结果一致。 */
export function splitWords(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index] as string;
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) words.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) words.push(current);
  return words;
}

/** 只关掉 stderr 的重定向（`2>/dev/null`、`2>&1`）：输出还是那份文件内容，不算「在写」。 */
const STDERR_ONLY_REDIRECT = /\s*2\s*>{1,2}\s*(?:&1|\/dev\/null)\b/g;

function stripStderrOnlyRedirect(segment: string): string {
  return segment.replace(STDERR_ONLY_REDIRECT, " ");
}

/** 有重定向就不是单纯的「取行」：`cat > f` 在写、`sed -n p f >> log` 在追加。 */
function hasRedirection(segment: string): boolean {
  const cleaned = stripStderrOnlyRedirect(segment);
  return /[<>]/.test(cleaned) || /\|\|?/.test(cleaned);
}

/** 参数里挑出「像文件的那一个」：不带 `-` 前缀、不是 `-`、不是 /dev/stdin。 */
function fileArgument(words: string[]): string | undefined {
  const files = words.filter((word) => !word.startsWith("-") && word !== "-" && word !== "/dev/stdin");
  return files.length === 1 ? files[0] : undefined;
}

/**
 * 路径能直接算成绝对路径吗？带变量 / 通配 / 命令替换的（`$PWD/f`、`~/x`、`*.ts`）算不出来——
 * 那种既不该拦，也不该拿去查账本（查了只会误判）。
 */
export function isResolvablePath(candidate: string): boolean {
  return Boolean(candidate) && !/[$~*?\[`{}]/.test(candidate);
}

/**
 * 提权改由 root 读写（`sudo cat /var/log/nginx/error.log`）：`read` 没有等价能力。
 * 命令里有提权就不记账、也不拦。
 */
const PRIVILEGE_WORDS = /\b(?:sudo|doas|pkexec)\b/;

/** `sed -n 'A,Bp'` / `sed -n 'Ap'` / `sed -n 'A,$p'` 里的行段。 */
function sedSpan(script: string): { offset: number; limit?: number } | undefined {
  const range = /^(\d+)(?:,(\d+|\$))?p$/.exec(script.trim());
  if (!range) return undefined;
  const offset = Number(range[1]);
  if (offset < 1) return undefined;
  const end = range[2];
  if (end === undefined || end === "$") return { offset };
  const last = Number(end);
  if (last < offset) return undefined;
  return { offset, limit: last - offset + 1 };
}

/** `head -n 40` / `head -40` / `head --lines=40` 的行数。 */
function headCount(words: string[]): number | undefined {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string;
    const separate = /^--?n$/.exec(word);
    if (separate) {
      const value = Number(words[index + 1]);
      if (Number.isInteger(value) && value > 0) return value;
      return undefined;
    }
    const attached = /^--lines=(\d+)$/.exec(word) ?? /^-(\d+)$/.exec(word) ?? /^-n(\d+)$/.exec(word);
    if (attached) {
      const value = Number(attached[1]);
      if (Number.isInteger(value) && value > 0) return value;
      return undefined;
    }
  }
  return undefined;
}

/**
 * 一段命令里「用 bash 取单个文件行段」的那部分；不是这种形状就返回 `undefined`。
 *
 * 只做**解析**，不再决定拦不拦——拦不拦看账本（{@link findRepeatBashReads}）。所以这里的取向是
 * 「宁可解析不出来」：`cat -A`（read 看不见不可见字符）、`tail`（read 说不出「最后 N 行」）、
 * 管道后处理、变量路径，一律返回 `undefined`。
 */
export function readSpanOf(segment: string): ReadSpan | undefined {
  if (hasRedirection(segment)) return undefined;
  const words = splitWords(stripStderrOnlyRedirect(segment));
  const program = (words[0] ?? "").slice((words[0] ?? "").lastIndexOf("/") + 1).toLowerCase();
  const args = words.slice(1);

  if (program === "cat") {
    // `cat -A` / `cat -n` / `cat -v` 看的是不可见字符，`read` 显示不出来——那是能力净损失，不是绕路。
    if (args.some((word) => word.startsWith("-"))) return undefined;
    const candidate = fileArgument(args);
    if (!candidate || !isResolvablePath(candidate)) return undefined;
    // 全文件读：read 缺省就取前 READ_GUARD_DEFAULT_LIMIT 行，不用猜行段。
    return { path: candidate, offset: 1, limit: READ_GUARD_DEFAULT_LIMIT };
  }

  if (program === "head") {
    const candidate = fileArgument(args.filter((word) => !/^\d+$/.test(word)));
    if (!candidate || !isResolvablePath(candidate)) return undefined;
    const count = headCount(args);
    return count ? { path: candidate, offset: 1, limit: count } : undefined;
  }

  if (program === "sed") {
    if (!args.some((word) => word === "-n" || word === "--quiet" || word === "--silent")) return undefined;
    const script = args.find((word) => !word.startsWith("-"));
    const candidate = fileArgument(args.filter((word) => word !== script));
    if (!script || !candidate || !isResolvablePath(candidate)) return undefined;
    const span = sedSpan(script);
    return span ? { path: candidate, ...span } : undefined;
  }

  return undefined;
}

/** 半开区间的行范围：`[start, end)`；`end` 为 `Infinity` 表示读到文件尾。 */
export type ReadRange = [number, number];

/** 会话级账本里的一条：这个文件哪些行段读过、读的是什么版本、第一次是哪次调用。 */
export interface ReadLedgerEntry {
  ranges: ReadRange[];
  mtimeMs: number;
  size: number;
  /** 第一次读它的 `toolCallId`（拒绝时指回去看哪一条）。 */
  firstCallId: string;
  readCount: number;
}

/** 一个会话一份（`pi-sdk.ts` 每次 `createSession` 都新建 resourceLoader，所以闭包即会话）。 */
export type ReadLedger = Map<string, ReadLedgerEntry>;

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

/** 文件当前版本；拿不到（不存在 / 无权限）返回 `undefined`——那种情况既不算「没变」也不拦。 */
export function readStamp(absolutePath: string): FileStamp | undefined {
  try {
    const stats = statSync(absolutePath);
    if (!stats.isFile()) return undefined;
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } catch {
    return undefined;
  }
}

/** `read(offset, limit)` 请求的行段。 */
export function spanRange(span: Pick<ReadSpan, "offset" | "limit">): ReadRange {
  const start = Math.max(1, Math.floor(span.offset));
  if (span.limit === undefined) return [start, Number.POSITIVE_INFINITY];
  return [start, start + Math.max(0, Math.floor(span.limit))];
}

/** 这个行段是否被账本里某一段**完全**覆盖（部分重叠不算：没读过的那半截还是新的）。 */
export function coversRange(entry: Pick<ReadLedgerEntry, "ranges">, start: number, end: number): boolean {
  return entry.ranges.some(([from, to]) => from <= start && end <= to);
}

/** 把新行段并进已有区间（相邻/重叠就合并），保持有序——账本不能无限长。 */
export function mergeRange(ranges: ReadRange[], start: number, end: number): ReadRange[] {
  const merged: ReadRange[] = [...ranges, [start, end] as ReadRange].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const result: ReadRange[] = [];
  for (const range of merged) {
    const last = result[result.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else result.push([range[0], range[1]]);
  }
  return result;
}

/**
 * 不影响「这条命令在不在读文件」的段：换目录、打横幅、设变量。
 * 只在判断「整条命令除了取行之外还有没有真活」时用：有真活就不再拦（`sed -n '1,9p' f && npm test`
 * 拦下来等于把那次 `npm test` 也吞了，代价比省下的那几行大得多）。
 */
const HARMLESS_PROGRAMS = new Set(["cd", "pushd", "popd", "echo", "printf", "true", ":", "export", "set", "unset"]);

/**
 * 只读、且本来就该由 bash 干的段：文件检索、目录勘察、以及接在管道后面的取行器
 * （`git log | head -5` 里的 `head` 没读文件，拦它没意义）。
 */
const SEARCH_PROGRAMS = new Set(["grep", "egrep", "rg", "ag", "find", "fd", "ls", "tree", "git", "pwd", "which", "stat", "file", "du", "df", "date", "wc", "sort", "uniq", "tr", "cut", "jq", "column", "nl", "basename", "dirname", "head", "tail", "sed", "awk", "cat"]);

/** 这条命令是不是「只有取行 + 无害/检索段」——是才值得拦。 */
export function isPureReadCommand(command: string): boolean {
  for (const segment of commandSegments(command)) {
    if (readSpanOf(segment)) continue;
    const words = splitWords(stripStderrOnlyRedirect(segment));
    const program = (words[0] ?? "").slice((words[0] ?? "").lastIndexOf("/") + 1).toLowerCase();
    if (HARMLESS_PROGRAMS.has(program) || SEARCH_PROGRAMS.has(program)) continue;
    return false;
  }
  return true;
}

/**
 * 这次 `read` 该不该被扩成整读。返回 `undefined` = 原样执行。
 *
 * 取向是「宁可少扩」：
 * - 已经是整读、或没写过 offset/limit 的（pi 缺省就取 2000 行）→ 不动；
 * - 本会话**第一次**碰这个文件 → 不动（可能只是扫一眼配置文件的一行，硬扩成整读是白给上下文）；
 * - 文件超过 {@link EXPAND_READ_MAX_BYTES} → 不动（整读也取不完）；
 * - 拿不到文件大小（路径错 / 无权限）→ 不动，让 pi 照常报错。
 */
export function planReadExpansion(options: {
  absolutePath: string;
  offset: number;
  limit: number;
  /** 账本里这个文件此前被读（`read` 或 bash）过几次，删掉本次的计数。 */
  priorTouches: number;
}): { offset: number; limit: number } | undefined {
  if (options.priorTouches < 1) return undefined;
  const stamp = readStamp(options.absolutePath);
  if (!stamp || stamp.size > EXPAND_READ_MAX_BYTES) return undefined;
  // 已经是「从头取满」的请求，改写没有意义（`limit` 是行数，2000 是 pi 的缺省上限）。
  if (options.offset <= 1 && options.limit >= READ_GUARD_DEFAULT_LIMIT) return undefined;
  return { offset: 1, limit: READ_GUARD_DEFAULT_LIMIT };
}

/** 账本上限：只影响去重命中率，不影响正确性（长会话读几千个文件不会无限涨）。 */
export const MAX_LEDGER_ENTRIES = 512;

/** 超过上限就淘汰最早记的那一个（`Map` 保插入顺序，重复命中时先删再插以刷新位置）。 */
export function evictOldest(ledger: ReadLedger): void {
  while (ledger.size > MAX_LEDGER_ENTRIES) {
    const oldest = ledger.keys().next();
    if (oldest.done) return;
    ledger.delete(oldest.value);
  }
}

/**
 * 记一次 `read` 的结果。返回 `duplicate: true` 表示**这段内容本会话已经给过模型、文件也没变**——
 * 调用方据此把正文换掉（{@link dedupeNote}）。
 */
export function recordRead(
  ledger: ReadLedger,
  absolutePath: string,
  start: number,
  end: number,
  stamp: FileStamp,
  callId: string,
): { duplicate: boolean; entry: ReadLedgerEntry } {
  const existing = ledger.get(absolutePath);
  if (existing && coversRange(existing, start, end) && existing.mtimeMs === stamp.mtimeMs && existing.size === stamp.size) {
    existing.readCount += 1;
    // 重新插入一次：Map 的插入顺序就是 LRU 顺序。
    ledger.delete(absolutePath);
    ledger.set(absolutePath, existing);
    return { duplicate: true, entry: existing };
  }
  const entry: ReadLedgerEntry = existing ?? { ranges: [], mtimeMs: stamp.mtimeMs, size: stamp.size, firstCallId: callId, readCount: 0 };
  entry.ranges = mergeRange(entry.ranges, start, end);
  entry.mtimeMs = stamp.mtimeMs;
  entry.size = stamp.size;
  entry.readCount += 1;
  ledger.set(absolutePath, entry);
  evictOldest(ledger);
  return { duplicate: false, entry };
}

/** 一条命令里「已经被本会话读过」的行段。 */
export interface RepeatReadHit {
  /** 命令里写的原始路径（回话时照用，别换成绝对路径）。 */
  path: string;
  start: number;
  end: number;
  readCount: number;
}

/** 命令的基准目录：认同一行里的 `cd X` 前缀（`cd /repo && sed -n …`）。 */
export function commandBaseDir(command: string, cwd: string): string {
  for (const segment of commandSegments(command)) {
    const match = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(segment.trim());
    if (!match) continue;
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    return isResolvablePath(raw) ? path.resolve(cwd, raw) : cwd;
  }
  return cwd;
}

/** 相对路径按基准目录算成绝对路径；算不出来（变量 / 通配）返回 `undefined`。 */
export function resolveTargetPath(candidate: string, baseDir: string): string | undefined {
  return isResolvablePath(candidate) ? path.resolve(baseDir, candidate) : undefined;
}

/**
 * 这条 bash 命令里解析得出的读段（带算好的绝对路径）。提权、变量路径、多文件、管道后处理都不在里面。
 */
export function bashReadTargets(command: string, cwd: string): Array<{ span: ReadSpan; absolutePath: string }> {
  if (!command.trim() || PRIVILEGE_WORDS.test(command)) return [];
  const baseDir = commandBaseDir(command, cwd);
  const targets: Array<{ span: ReadSpan; absolutePath: string }> = [];
  for (const segment of commandSegments(command)) {
    const span = readSpanOf(segment);
    if (!span) continue;
    const absolutePath = resolveTargetPath(span.path, baseDir);
    if (absolutePath) targets.push({ span, absolutePath });
  }
  return targets;
}

/**
 * 这条 bash 命令里有没有「本会话读过、且文件没变」的行段。**纯判断，不看命令形状**：
 * 同一段用 `sed -n`、`cat | head`、`awk` 写，只要解析得出来、账本里有，就是重复。
 */
export function findRepeatBashReads(ledger: ReadLedger, command: string, cwd: string = process.cwd()): RepeatReadHit[] {
  const hits: RepeatReadHit[] = [];
  const seen = new Set<string>();
  for (const { span, absolutePath } of bashReadTargets(command, cwd)) {
    const entry = ledger.get(absolutePath);
    if (!entry) continue;
    const [start, end] = spanRange(span);
    if (!coversRange(entry, start, end)) continue;
    const stamp = readStamp(absolutePath);
    if (!stamp || stamp.mtimeMs !== entry.mtimeMs || stamp.size !== entry.size) continue;
    const key = `${absolutePath}:${start}-${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ path: span.path, start, end, readCount: entry.readCount });
  }
  return hits;
}

/** `[12, 40)` → `12-39 行`：给模型看的行号是人类口径，不是半开区间。 */
export function describeRange(start: number, end: number): string {
  if (end === Number.POSITIVE_INFINITY) return `${start} 行起`;
  return end - start <= 1 ? `${start} 行` : `${start}-${end - 1} 行`;
}

/** 拒绝时的话：两行——「哪段读过」+「要么引用上文，要么换 offset」。 */
export function repeatReadReason(hits: RepeatReadHit[]): string {
  const what = hits.map((hit) => `${hit.path}:${describeRange(hit.start, hit.end)}`).join("、");
  return `${what} 本会话已读过，内容在上文。确认没变就 \`read\` 同一段（文件变了会返回全文），要别的段就改 offset；跨文件检索照旧用 bash。`;
}

/** 去重时替换正文的那一句话（越短越好：它本身也要吃 token）。 */
export function dedupeNote(rawPath: string, start: number, end: number, readCount = 1): string {
  return `↩ 已读 ${rawPath}:${describeRange(start, end)}（第 ${readCount} 次，文件未变），内容同上文；换段请改 offset。`;
}

/** 账本状态下，一条 `read` 结果要不要改写正文（只改写纯文本结果；图片与结构化结果原样放行）。 */
export function dedupeReadResult(
  event: Pick<ToolResultEvent, "content"> & { details?: unknown; structuredContent?: unknown },
  note: string,
): ToolResultEventResult | undefined {
  if (!event.content.length) return undefined;
  if (event.content.some((item) => item.type !== "text")) return undefined;
  return {
    content: [{ type: "text", text: note }],
    // 改 `content` 必须把这两样原样带回去，否则 codemode 脚本拿到的是空的（见 `tool-output-budget.ts`）。
    details: event.details,
    structuredContent: event.structuredContent as ToolResultEventResult["structuredContent"],
  };
}

/** 任何一层截断留下的痕迹：`tool-output-budget` 的「中间省略」与 pi 自己的省略。 */
const OUTPUT_OMITTED = /中间省略|省略 \d+ 字节|…\[/;

/** 超过这个长度的 bash 输出一律不记账（已经被预算闸门切过，模型没看全）。 */
export const BASH_OUTPUT_INTACT_MAX_CHARS = 7000;

/**
 * bash 的输出模型到底看全了没有。**看全了才记账**：否则被截掉的中间那截会被当成「已读」，
 * 后面真去 `read` 时又被去重成一行提示，模型就永远看不到那段内容——省 token 不能这么省。
 */
export function bashOutputIntact(event: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  details?: { truncation?: { truncated?: boolean } };
}): boolean {
  if (event.isError) return false;
  if (event.details?.truncation?.truncated) return false;
  const text = (event.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
  if (!text.trim()) return false;
  if (text.length > BASH_OUTPUT_INTACT_MAX_CHARS) return false;
  return !OUTPUT_OMITTED.test(text);
}

/** `0` = 关掉（回到提示词里的软规矩）；缺省开。非法值不静默生效。 */
export function resolveReadGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[READ_GUARD_ENV]?.trim();
  if (!raw) return true;
  return raw !== "0" && raw.toLowerCase() !== "off" && raw.toLowerCase() !== "false";
}

/**
 * 挂到 pi 会话上的那个扩展（`adapters/pi-sdk.ts` 的 `extensionFactories` 里用）。
 *
 * 与 `tool_output_budget` / `tool_wait_guard` 一样是**平台策略**而不是会话选项：从 `extensionFactories`
 * 进，agent 侧既装不到也关不掉——能关掉就等于没装。
 */
export function createToolReadGuardExtension(options: { enabled?: boolean; cwd?: string; ledger?: ReadLedger } = {}): (pi: ExtensionAPI) => void {
  const enabled = options.enabled ?? resolveReadGuardEnabled();
  const cwd = options.cwd ?? process.cwd();
  const ledger: ReadLedger = options.ledger ?? new Map<string, ReadLedgerEntry>();
  return (pi: ExtensionAPI): void => {
    if (!enabled) return;
    // 压缩之后原文已经被摘要掉了，「上文读过」这句话不再成立。
    pi.on("session_compact", () => {
      ledger.clear();
    });

    pi.on("tool_call", (event: ToolCallEvent): ToolCallEventResult | undefined => {
      if (event.toolName === "read") {
        const input = event.input as { path?: unknown; offset?: unknown; limit?: unknown; pattern?: unknown };
        if (typeof input.path !== "string") return undefined;
        // 按内容定位（`pattern`）的读是「只看命中片段」，把它扩成整读等于否决这次调用的目的，
        // 也不该进账本（记的行段不是它真正返回的那几段）。见 `tool-read-pattern.ts`。
        if (typeof input.pattern === "string" && input.pattern.trim()) return undefined;
        const absolutePath = resolveTargetPath(input.path, cwd);
        if (!absolutePath) return undefined;
        const offset = typeof input.offset === "number" && input.offset > 0 ? Math.floor(input.offset) : 1;
        const limit = typeof input.limit === "number" && input.limit > 0 ? Math.floor(input.limit) : READ_GUARD_DEFAULT_LIMIT;
        // 本次还没记录，所以账本里的 readCount 就是「此前的次数」。
        const priorTouches = ledger.get(absolutePath)?.readCount ?? 0;
        const plan = planReadExpansion({ absolutePath, offset, limit, priorTouches });
        if (!plan) return undefined;
        // pi 的钩子支持原地改 `event.input`（`core/extensions/types.d.ts` 的 `ToolCallEventResult` 注释），
        // 改的是同一份 `args`，`tool_result` 拿到的也是它——所以账本记的会是整读后的行段。
        input.offset = plan.offset;
        input.limit = plan.limit;
        console.log(`[read-guard] expanded read to whole file: ${absolutePath} (prior ${priorTouches})`);
        return undefined;
      }
      if (!SHELL_TOOLS.has(event.toolName)) return undefined;
      const input = event.input as { command?: unknown };
      if (typeof input.command !== "string" || !input.command.trim()) return undefined;
      // 命令里还夹着真活（`npm test` / `node x.js`）时不拦：拦下去等于把那份活也吞了。
      if (!isPureReadCommand(input.command)) return undefined;
      const hits = findRepeatBashReads(ledger, input.command, cwd);
      if (!hits.length) return undefined;
      // 拒绝是「平台做了一次判断」，得能在日志里看见；也供 `scripts/tool-mix.mjs` 统计服从率。
      console.log(`[read-guard] blocked repeat read: ${input.command.trim().slice(0, 120)}`);
      return { block: true, reason: repeatReadReason(hits) };
    });

    pi.on("tool_result", (event: ToolResultEvent): ToolResultEventResult | undefined => {
      // 首次用 bash 读也要记账：不记的话，「cat 一遍再 sed -n 一遍」就绕过了整套缓存。
      if (event.toolName === "bash" || event.toolName === "powershell") {
        const input = event.input as { command?: unknown };
        if (typeof input.command !== "string") return undefined;
        const details = (event as { details?: { truncation?: { truncated?: boolean } } }).details;
        if (!bashOutputIntact({ isError: event.isError, content: event.content, details })) return undefined;
        for (const { span, absolutePath } of bashReadTargets(input.command, cwd)) {
          const stamp = readStamp(absolutePath);
          if (!stamp) continue;
          const [start, end] = spanRange(span);
          recordRead(ledger, absolutePath, start, end, stamp, event.toolCallId);
        }
        return undefined;
      }
      if (event.toolName !== "read") return undefined;
      // 失败的读（路径错 / offset 越界）没给模型任何正文，记账只会让那段以后被误拦。
      if (event.isError) return undefined;
      // 图片读出来的不是行段，记账没有意义，还会让后面同路径的 bash 读被误判成重复。
      if (event.content.some((item) => item.type !== "text")) return undefined;
      // 按字节截断时，实际只给了前几十 KB，不能按请求的 limit 记（会把没看到的行算成已读）。
      const truncation = (event as { details?: { truncation?: { truncated?: boolean; truncatedBy?: string | null } } }).details?.truncation;
      if (truncation?.truncated && truncation.truncatedBy === "bytes") return undefined;
      const input = event.input as { path?: unknown; offset?: unknown; limit?: unknown; pattern?: unknown };
      if (typeof input.path !== "string") return undefined;
      if (typeof input.pattern === "string" && input.pattern.trim()) return undefined;
      const absolutePath = resolveTargetPath(input.path, cwd);
      if (!absolutePath) return undefined;
      const offset = typeof input.offset === "number" && input.offset > 0 ? Math.floor(input.offset) : 1;
      const limit = typeof input.limit === "number" && input.limit > 0 ? Math.floor(input.limit) : READ_GUARD_DEFAULT_LIMIT;
      const stamp = readStamp(absolutePath);
      if (!stamp) return undefined;
      const start = offset;
      const end = offset + limit;
      const recorded = recordRead(ledger, absolutePath, start, end, stamp, event.toolCallId);
      if (!recorded.duplicate) return undefined;
      const note = dedupeNote(input.path, start, end, recorded.entry.readCount);
      const rewritten = dedupeReadResult({ content: event.content, details: (event as { details?: unknown }).details, structuredContent: event.structuredContent }, note);
      if (!rewritten) return undefined;
      console.log(`[read-guard] deduped read: ${absolutePath}:${start}-${end}`);
      return rewritten;
    });
  };
}

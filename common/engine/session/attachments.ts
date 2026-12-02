import path from "node:path";
import { randomUUID } from "node:crypto";
import { open, readdir, rm, stat, mkdir, writeFile } from "node:fs/promises";
import { platform } from "../../../platforms/index.js";
import type { SessionAttachment } from "./types.js";

/**
 * Every path an attachment lives at is derived here, never stored. Storing them was what let the
 * old `images` field mean a url in one place and a filesystem path in another.
 *
 * Character work is done with explicit code points rather than regex escapes: this file has to
 * stay free of raw control bytes.
 */

/** Extracted plain-text sidecars live in a dot directory, so directory listings skip them. */
const TEXT_DIR = ".text";

/**
 * 会话级状态文件的名字：Agent 自己维护的「这一单做到哪了」。
 *
 * 以点开头是**必须的**：{@link isSafeAttachmentId} 排除点开头的名字，所以它不会被
 * {@link listAttachmentFiles} 列成一个附件、也不会作为「下一轮新出现的文件」出现在对话里。
 */
const STATE_FILE = ".state.md";
const FALLBACK_NAME = "unnamed";
const MAX_NAME_CHARS = 80;

const CODE_SLASH = 47;
const CODE_BACKSLASH = 92;
const CODE_NUL = 0;
const CODE_DOT = 46;
const CODE_SPACE = 32;
const CODE_DELETE = 127;

export function attachmentDir(agentRoot: string, sessionId: string): string {
  return path.join(agentRoot, "sessions", "attachments", sessionId);
}

export function attachmentPath(agentRoot: string, sessionId: string, id: string): string {
  return path.join(attachmentDir(agentRoot, sessionId), id);
}

/**
 * 会话级状态文件：`sessions/attachments/<会话 id>/.state.md`。
 *
 * 为什么不塞进会话 JSON：那是平台的账本，Append-only，Agent 不该去改；而这个文件是**Agent 自己**
 * 的东西——目标变了就改，确认了事实加一行，排除了路记一行。放在附件目录旁边的好处是它跟会话同生共死：
 * 会话删了，{@link removeAttachmentDir} 连它一起清掉，不会留下一堆孤儿状态。
 *
 * 路径**不存**在任何地方（与附件同一个规矩）：随时由 id 算出来，所以会话迁移、导出之后仍然指得对。
 */
export function sessionStatePath(agentRoot: string, sessionId: string): string {
  return path.join(attachmentDir(agentRoot, sessionId), STATE_FILE);
}

export function attachmentTextPath(agentRoot: string, sessionId: string, id: string): string {
  return path.join(attachmentDir(agentRoot, sessionId), TEXT_DIR, `${id}.txt`);
}

export function attachmentUrl(sessionId: string, id: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(id)}`;
}

/**
 * Drop everything a session ever stored.
 *
 * An attachment belongs to its session and has no owner once the session is gone — but the delete
 * only ever removed the transcript JSON, so a deleted conversation kept its directory (and every
 * document in it) forever. That is how attachments quietly grew to dominate the data root.
 */
export async function removeAttachmentDir(agentRoot: string, sessionId: string): Promise<void> {
  await rm(attachmentDir(agentRoot, sessionId), { recursive: true, force: true });
}

/**
 * Create a session's deliverable directory, so the "write here" path in the injected contract exists.
 *
 * Without it every new session is told to write into a path that is not there: `write`-style tools
 * create parent directories themselves, but `cp`, `python`, or a shell redirect do not, so the first
 * delivery attempt in a fresh session fails with ENOENT for no reason the Agent could see.
 *
 * Failures are swallowed on purpose: the directory is a convenience, not a precondition for the turn.
 * A read-only `agentRoot` should not break prompt injection — the writer's own error says more.
 */
export async function ensureAttachmentDir(agentRoot: string, sessionId: string): Promise<void> {
  await mkdir(attachmentDir(agentRoot, sessionId), { recursive: true }).catch(() => undefined);
}

/**
 * Delete attachment directories whose session no longer exists, returning how many were dropped.
 *
 * Fixing the delete path stops the leak from here on but does nothing for directories already stranded
 * by past deletes, so the boot sweeps them. A session's directory is only ever created after its
 * transcript file exists (uploads and the first injected turn both happen on a session that was
 * already created), so a missing `<id>.json` reliably means the session is gone rather than
 * momentarily absent.
 *
 * 「存在」看**文件在不在**，不看它能不能解析：一份坏掉的快照会被扫描跳过（见 `store.ts` 的
 * `parseSession`），如果这里只认解析成功的会话，那个会话的附件就会被当成孤儿删掉——坏文件本来
 * 就够糟了，不能再搭上用户的文件。
 */
export async function sweepOrphanAttachmentDirs(agentRoot: string, liveSessionIds: ReadonlySet<string>): Promise<number> {
  const parent = path.join(agentRoot, "sessions", "attachments");
  let entries: string[];
  try { entries = await readdir(parent); } catch { return 0; }
  let removed = 0;
  for (const name of entries) {
    if (!isSafeAttachmentId(name) || liveSessionIds.has(name)) continue;
    if (await stat(path.join(agentRoot, "sessions", `${name}.json`)).catch(() => null)) continue;
    await rm(path.join(parent, name), { recursive: true, force: true }).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

/** Whether a name contains anything that could address outside the attachment directory. */
function hasForbiddenChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === CODE_SLASH || code === CODE_BACKSLASH || code === CODE_NUL) return true;
  }
  return false;
}

/** Everything after the last path separator, in either flavour. */
function lastSegment(value: string): string {
  let cut = -1;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === CODE_SLASH || code === CODE_BACKSLASH) cut = i;
  }
  return value.slice(cut + 1);
}

function stripControlChars(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code > CODE_SPACE - 1 && code !== CODE_DELETE) out += char;
  }
  return out;
}

function stripLeadingDots(value: string): string {
  let i = 0;
  while (i < value.length && value.charCodeAt(i) === CODE_DOT) i += 1;
  return value.slice(i);
}

/**
 * Whether an id may be looked up on disk. Total by design: a route param can smuggle separators
 * through `%2F`, so anything that is not a bare filename has to be refused here.
 */
export function isSafeAttachmentId(id: string): boolean {
  return id.length > 0
    && id === path.basename(id)
    && !hasForbiddenChar(id)
    && id !== "."
    && id !== ".."
    && !id.startsWith(".");
}

/**
 * Reduce a client-supplied name to something safe to store. Always returns a name
 * `isSafeAttachmentId` accepts, so a stored attachment is always readable.
 *
 * The final step goes through `platform.fileNamePolicy`: POSIX only forbids `/` `\\` NUL, but Windows
 * also rejects `: * ? " < > |`, trailing dots/spaces and reserved names (`CON`, `NUL`, …). Without it a
 * file called `report:2024.pdf` or `CON.txt` uploads fine on Linux and fails to land on Windows.
 * The policy's own sanitizer also keeps the result a bare filename, so the round-trip stays true.
 */
export function sanitizeFileName(name: string): string {
  const cleaned = platform.fileNamePolicy.sanitize(stripLeadingDots(stripControlChars(lastSegment(name))).trim());
  if (!cleaned) return FALLBACK_NAME;
  if (cleaned.length <= MAX_NAME_CHARS) return cleaned;
  const ext = path.extname(cleaned);
  const stem = cleaned.slice(0, cleaned.length - ext.length);
  return stem.slice(0, Math.max(1, MAX_NAME_CHARS - ext.length)) + ext;
}

/** First free name in `dir`, appending `-2`, `-3`, … so one session never overwrites another file. */
export async function uniqueFileName(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n <= 999; n += 1) {
    const candidate = n === 1 ? name : `${stem}-${n}${ext}`;
    if (!(await exists(path.join(dir, candidate)))) return candidate;
  }
  return `${stem}-${randomUUID().slice(0, 8)}${ext}`;
}

async function exists(target: string): Promise<boolean> {
  try { await stat(target); return true; } catch { return false; }
}

/**
 * 把一段已经拿到手的字节落成一个会话附件（渠道下载、导入等非 HTTP 上传路径）。
 *
 * 只负责写文件；文本抽取属于 server 层（要调外部转换器），所以不在这里做。
 */
export async function storeAttachmentBytes(agentRoot: string, sessionId: string, rawName: string, data: Buffer): Promise<SessionAttachment> {
  const dir = attachmentDir(agentRoot, sessionId);
  await mkdir(dir, { recursive: true });
  const name = sanitizeFileName(rawName);
  const id = await uniqueFileName(dir, name);
  await writeFile(attachmentPath(agentRoot, sessionId, id), data);
  return { id, name, mime: mimeForSample(id, data.subarray(0, MIME_SNIFF_BYTES)), size: data.length, direction: "in" };
}

/**
 * 会话附件目录里的一个文件：名字 + **当前大小**。
 *
 * 为什么带大小：交付文件被原地改写（同名覆盖）时，光看名字会以为「这条消息已经有了」，聊天里就永远
 * 只挂着第一版。大小是判「这轮又改过」最便宜的信号——mtime 不行（导出再导入、整包拷贝都会把它刷成
 * 现在，历史附件会一次性全被重新挂一遍），hash 也不行（每个附件都得读一遍盘，附件里可能有几百 MB 的视频）。
 * 边界：等长度的改写会漏判，代价是那一版不出卡片；这比「整包搬一次家、历史附件全弹出来」好接受。
 */
export interface AttachmentFile { id: string; size: number }

/** Files currently stored for a session. Hidden entries are skipped, which is what keeps the `.text`
 *  sidecars out of both the model prompt and the chat. */
export async function listAttachmentFiles(agentRoot: string, sessionId: string): Promise<AttachmentFile[]> {
  let entries: string[];
  try { entries = await readdir(attachmentDir(agentRoot, sessionId)); } catch { return []; }
  const files: AttachmentFile[] = [];
  for (const name of entries) {
    if (!isSafeAttachmentId(name)) continue;
    const info = await stat(attachmentPath(agentRoot, sessionId, name)).catch(() => null);
    if (info?.isFile()) files.push({ id: name, size: info.size });
  }
  return files.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 只要名字的版本（同一份清单，顺序与 `listAttachmentFiles` 一致）。 */
export async function listAttachmentIds(agentRoot: string, sessionId: string): Promise<string[]> {
  return (await listAttachmentFiles(agentRoot, sessionId)).map((file) => file.id);
}

/**
 * Read one stored attachment back as metadata, or null when it is not a file in this session.
 * The server uses this to validate what a client claims it uploaded rather than trusting it.
 */
export async function describeAttachment(
  agentRoot: string,
  sessionId: string,
  id: string,
  options: { direction: "in" | "out"; name?: string },
): Promise<SessionAttachment | null> {
  if (!isSafeAttachmentId(id)) return null;
  const info = await stat(attachmentPath(agentRoot, sessionId, id)).catch(() => null);
  if (!info?.isFile()) return null;
  const attachment: SessionAttachment = {
    id,
    name: options.name?.trim() || id,
    mime: await mimeForPath(attachmentPath(agentRoot, sessionId, id), id),
    size: info.size,
    direction: options.direction,
  };
  // Only uploads get a text sidecar; nothing extracts what the Agent produces.
  if (options.direction === "in" && (await exists(attachmentTextPath(agentRoot, sessionId, id)))) attachment.hasText = true;
  return attachment;
}

/**
 * The one extension-to-MIME table. Upload and serving both read it, so they cannot drift apart
 * the way the old per-MIME and per-extension whitelists did.
 */
const MIME_BY_EXTENSION: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".ts": "text/typescript",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".sql": "text/plain",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mjs": "text/javascript",
  // 常见代码/配置/字幕后缀。这张表只负责「不用读盘就能确定」，认不出的仍由 `mimeForPath` 嗅探兜底——
  // 别指望把表补全，那是补不完的（2026-11-16 `.tsx` 就是这样落到「看不了」的）。
  ".tsx": "text/typescript",
  ".jsx": "text/javascript",
  ".cjs": "text/javascript",
  ".mts": "text/typescript",
  ".cts": "text/typescript",
  ".jsonc": "application/json",
  ".json5": "application/json",
  ".toml": "text/plain",
  ".ini": "text/plain",
  ".cfg": "text/plain",
  ".conf": "text/plain",
  ".env": "text/plain",
  ".properties": "text/plain",
  ".mdx": "text/markdown",
  ".rst": "text/plain",
  ".adoc": "text/plain",
  ".tex": "text/plain",
  ".diff": "text/plain",
  ".patch": "text/plain",
  ".srt": "text/plain",
  ".vtt": "text/vtt",
  ".vue": "text/plain",
  ".svelte": "text/plain",
  ".astro": "text/plain",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".java": "text/x-java",
  ".kt": "text/plain",
  ".swift": "text/plain",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".hpp": "text/x-c++",
  ".cc": "text/x-c++",
  ".cs": "text/plain",
  ".rb": "text/x-ruby",
  ".php": "text/x-php",
  ".lua": "text/x-lua",
  ".pl": "text/x-perl",
  ".r": "text/plain",
  ".scala": "text/plain",
  ".dart": "text/plain",
  ".gradle": "text/plain",
  ".cmake": "text/plain",
  ".mk": "text/plain",
  ".tf": "text/plain",
  ".hcl": "text/plain",
  ".proto": "text/plain",
  ".graphql": "text/plain",
  ".gql": "text/plain",
};

export function mimeForFile(fileName: string): string {
  return MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

/**
 * 嗅探窗口：认不出扩展名时读这么多字节判"是不是文本"。
 *
 * 为什么需要嗅探（2026-11-16 用户报「文本的都得能看」）：扩展名是一张有限的表，而人手上的文本文件
 * 有无数种后缀（`.tsx` `.vtt` `.tf` `.mdx` `.toml`…），每冒出一个就得改表。表里没有就一律当二进制，
 * 于是抽屉对着一个纯文本的 `.tsx` 说「浏览器里看不了」——这是表的问题，不是文件的问题。
 *
 * 判据跟扩展名无关：**前 8KB 里没有 NUL、没有控制字符、能按 UTF-8 解出来，就是文本。**
 * 这条只在扩展名认不出时才跑，常见类型仍是纯查表（`meta` 会被抽屉每 1.5s 轮一次，别为此读盘）。
 */
export const MIME_SNIFF_BYTES = 8 * 1024;

/** 只读文件前 `bytes` 个字节（文件可能有几个 GB，绝不整读）；读不了给 null。 */
async function readHead(file: string, bytes: number): Promise<Buffer | null> {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * 一段字节像不像文本。
 *
 * 三条：没有 NUL（唯一的强二进制信号）、没有 C0 控制字符（制表/换行/回车/换页/ESC 除外，日志里
 * 带 ESC 是真的）、能按 UTF-8 解出来。GBK 文件会被判成二进制——那是方向明确的取舍：宁可让人下载
 * 看一眼，也不要拿乱码冒充「能看」。
 */
function looksTextual(head: Buffer): boolean {
  for (const byte of head) {
    if (byte === 0) return false;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) return false;
  }
  // 窗口末尾可能切在一个多字节字符中间：最后 3 字节之内的替换符不算数（否则长中文文件会误判）。
  const tail = head.length >= MIME_SNIFF_BYTES ? 3 : 0;
  return !head.toString("utf8", 0, Math.max(0, head.length - tail)).includes("\uFFFD");
}

/** 已经拿到一段字节（上传、渠道下载）时用它：扩展名优先，认不出就嗅探这段。 */
export function mimeForSample(fileName: string, head: Buffer | null): string {
  const byExtension = MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()];
  if (byExtension) return byExtension;
  return head && head.length > 0 && looksTextual(head) ? "text/plain" : "application/octet-stream";
}

/**
 * 盘上一个文件的 MIME：查表，认不出就读前 {@link MIME_SNIFF_BYTES} 判文本。
 *
 * 所有"把文件送给浏览器"的通道都必须用它，而不是 {@link mimeForFile}——否则同一个文件在预览、
 * 下载、面板三条路上会得到不同结论。
 */
export async function mimeForPath(filePath: string, fileName: string = filePath): Promise<string> {
  const byExtension = MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()];
  if (byExtension) return byExtension;
  return mimeForSample(fileName, await readHead(filePath, MIME_SNIFF_BYTES));
}

/**
 * 文本类 MIME 补上 `charset=utf-8`，给浏览器的 `Content-Type` 用。
 *
 * 不写字符集时，浏览器对 `text/*` 会按**系统区域**的默认编码解码（中文 Windows 上是 GBK），
 * 于是对话里生成的 Markdown（真 UTF-8）在新标签页里整篇乱码——用户报的「md 打开方式是乱码」。
 * `x-content-type-options: nosniff` 只禁止「按内容猜**类型**」，不提供字符集，所以必须写清楚。
 */
export function contentTypeFor(mime: string): string {
  return /^text\/|^application\/(json|yaml|xml)$/.test(mime) ? `${mime}; charset=utf-8` : mime;
}

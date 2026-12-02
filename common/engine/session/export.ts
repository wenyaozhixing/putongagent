import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { attachmentPath, isSafeAttachmentId, sanitizeFileName } from "./attachments.js";
import { createZip, type ZipItem } from "../storage/zip.js";
import type { Session, SessionMessage } from "./types.js";

/**
 * 会话导出：把一条会话渲染成 Markdown / HTML / JSON，或把正文 + 附件原件打成一个 zip。
 *
 * 这里只有纯逻辑（过滤、渲染、文件名）与一次本地打包，不碰 HTTP：路由负责校验参数、
 * 写响应头和清理临时目录，因此本模块的每条规则都能被单测直接钉住。
 */

export type ExportFormat = "md" | "html" | "json";

/** 附件未压缩合计上限。不是内存护栏（打包是流式的），而是磁盘与下载时长的护栏。 */
export const MAX_EXPORT_BYTES = 200 * 1024 * 1024;

const EXTENSION: Record<ExportFormat, string> = { md: "md", html: "html", json: "json" };
const MIME: Record<ExportFormat, string> = {
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
};

export function isExportFormat(value: string | null | undefined): value is ExportFormat {
  return value === "md" || value === "html" || value === "json";
}

export function exportMime(format: ExportFormat): string { return MIME[format]; }
export function exportExtension(format: ExportFormat): string { return EXTENSION[format]; }

/**
 * 按 `createdAt` 闭区间裁剪消息。不传边界即不限；边界由调用方保证可解析（路由校验）。
 * 时间戳解析失败的消息在设了边界时被排除，避免 NaN 比较把它们全留下。
 */
export function filterMessages(messages: SessionMessage[], from?: string, to?: string): SessionMessage[] {
  if (!from && !to) return [...messages];
  const after = from ? Date.parse(from) : Number.NEGATIVE_INFINITY;
  const before = to ? Date.parse(to) : Number.POSITIVE_INFINITY;
  return messages.filter((message) => {
    const at = Date.parse(message.createdAt);
    return Number.isFinite(at) && at >= after && at <= before;
  });
}

/** 导出文件名用的标题：用户命名优先，其次首条用户消息首行，最后退化为会话 id。 */
export function sessionExportTitle(session: Pick<Session, "id" | "title" | "messages">): string {
  const explicit = session.title?.trim();
  if (explicit) return explicit;
  const opening = (session.messages ?? []).find((message) => message.role === "user" && message.text.trim());
  const line = opening?.text.trim().split(/\r?\n/, 1)[0]?.trim();
  return line || session.id.slice(0, 8) || "会话";
}

/**
 * 落盘文件名的安全化。`'()` 一并去掉：它们虽然不是路径分隔符，却不在 RFC 5987 的 attr-char
 * 里，留在 `filename*` 里会让整个响应头非法（浏览器于是丢弃文件名）。
 */
export function sanitizeExportTitle(title: string): string {
  return title
    .replace(/[/\\:*?"<>|'()]/g, "")
    // 控制字符（含换行）先折成空白再统一合并，否则 `\n` 会直接消失、词粘连在一起。
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, "_")
    .replace(/^[.\s_]+/, "")
    .slice(0, 60)
    .replace(/[.\s_]+$/, "");
}

function pad(value: number): string { return String(value).padStart(2, "0"); }

/** 本地时区的可读时间（导出文件是给人看的，UTC 反而要心算）。 */
function localStamp(value: string | Date): string {
  const at = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(at.getTime())) return typeof value === "string" ? value : "";
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** 文件名里的时间戳：本地时区，到分钟。 */
function fileStamp(at: Date): string {
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`;
}

function safeStem(title: string): string { return sanitizeExportTitle(title) || "会话"; }

export function exportFileName(title: string, format: ExportFormat, at: Date): string {
  return `${safeStem(title)}_${fileStamp(at)}.${EXTENSION[format]}`;
}

/** 含附件时的包名：与正文同名，只换扩展名。 */
export function exportArchiveName(title: string, at: Date): string {
  return `${safeStem(title)}_${fileStamp(at)}.zip`;
}

/** 只含 ASCII 的兜底名：`curl -OJ`、部分 Android WebView 只认 `filename=`。 */
export function exportFallbackName(format: ExportFormat | "zip", at: Date): string {
  const extension = format === "zip" ? "zip" : EXTENSION[format];
  return `export-${fileStamp(at)}.${extension}`;
}

/**
 * `content-disposition`：ASCII 兜底 + UTF-8 百分号编码两个名字并存。
 * `'()*` 必须手动编码——`encodeURIComponent` 不转义它们，而它们会破坏头部语法。
 */
export function contentDisposition(fileName: string, fallbackName: string): string {
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallbackName.replace(/["\\]/g, "")}"; filename*=UTF-8''${encoded}`;
}

function rangeLabel(from?: string, to?: string): string {
  if (!from && !to) return "全部";
  return `${from ? localStamp(from) : "最早"} ~ ${to ? localStamp(to) : "现在"}`;
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentLabel(attachment: NonNullable<SessionMessage["attachments"]>[number]): string {
  return `${attachment.name}（${attachment.mime}，${sizeText(attachment.size)}，${attachment.direction === "in" ? "上传" : "产出"}）`;
}

/**
 * Markdown 正文的结构防护：奇数个 ``` 围栏会吞掉后面所有消息；正文里一行 `## 助手 · …`
 * 会伪造出一段消息。这两种情况才整段包进围栏（围栏长度取正文最长反引号串 + 1），其余原样。
 */
function markdownBody(text: string): string {
  const body = text.replace(/[ \t]+$/gm, "").replace(/\s+$/, "");
  if (!body) return "";
  const fences = (body.match(/^```/gm) ?? []).length;
  const forgedHeading = /^## (用户|助手) · /m.test(body);
  if (fences % 2 === 0 && !forgedHeading) return body;
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body}\n${fence}`;
}

function renderMarkdown(options: RenderOptions): string {
  const { session, messages, exportedAt } = options;
  const lines = [
    `# ${sessionExportTitle(session)}`,
    "",
    `- 智能体：${session.agent}`,
    `- 会话：${session.id}`,
    `- 导出时间：${localStamp(exportedAt)}`,
    `- 时间范围：${rangeLabel(options.from, options.to)}`,
    `- 消息：${messages.length} 条（会话共 ${session.messages.length} 条）`,
    "",
    "---",
  ];
  if (!messages.length) {
    lines.push("", "> 所选时间范围内没有消息。");
    return `${lines.join("\n")}\n`;
  }
  for (const message of messages) {
    lines.push("", `## ${message.role === "user" ? "用户" : "助手"} · ${localStamp(message.createdAt)}`, "");
    const body = markdownBody(message.text);
    if (body) lines.push(body);
    const attachments = message.attachments ?? [];
    if (attachments.length) {
      if (body) lines.push("");
      for (const attachment of attachments) lines.push(`附件：${attachmentLabel(attachment)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const HTML_STYLE = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;padding:40px 20px;background:#f6f7f9;color:#1b1d21;font:15px/1.7 -apple-system,"Segoe UI","Noto Sans CJK SC","Microsoft YaHei",sans-serif}
main{max-width:900px;margin:0 auto}
header{margin-bottom:28px}
h1{margin:0 0 10px;font-size:24px;line-height:1.35}
dl{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;margin:0;color:#5b6169;font-size:13px}
dt{font-weight:600}
dd{margin:0}
article{margin:0 0 18px;padding:16px 18px;border:1px solid #e3e6ea;border-radius:12px;background:#fff;break-inside:avoid}
article.user{border-left:3px solid #2f6feb}
article.assistant{border-left:3px solid #34a853}
.meta{color:#6b7280;font-size:12px;font-weight:600;margin-bottom:8px}
.body{white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;font-size:13px;background:#f8f9fb;border-radius:8px;padding:12px}
ul.attachments{margin:10px 0 0;padding-left:18px;color:#4b5563;font-size:13px}
@media print{body{background:#fff;padding:0}article{box-shadow:none;break-inside:avoid}.body{background:#fff;border:1px solid #e3e6ea}}
`;

function renderHtml(options: RenderOptions): string {
  const { session, messages, exportedAt } = options;
  const title = sessionExportTitle(session);
  const meta: Array<[string, string]> = [
    ["智能体", session.agent],
    ["会话", session.id],
    ["导出时间", localStamp(exportedAt)],
    ["时间范围", rangeLabel(options.from, options.to)],
    ["消息", `${messages.length} 条（会话共 ${session.messages.length} 条）`],
  ];
  const articles = messages.map((message) => {
    const body = message.text.trim();
    const attachments = message.attachments ?? [];
    const list = attachments.length
      ? `<ul class="attachments">${attachments.map((attachment) => `<li>${escapeHtml(attachmentLabel(attachment))}</li>`).join("")}</ul>`
      : "";
    return `<article class="msg ${message.role}"><div class="meta">${message.role === "user" ? "用户" : "助手"} · ${escapeHtml(localStamp(message.createdAt))}</div>${body ? `<div class="body">${escapeHtml(body)}</div>` : ""}${list}</article>`;
  });
  const empty = messages.length ? "" : `<article class="msg"><div class="body">所选时间范围内没有消息。</div></article>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${HTML_STYLE}</style>
</head>
<body>
<main>
<header>
<h1>${escapeHtml(title)}</h1>
<dl>${meta.map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl>
</header>
${articles.join("\n")}
${empty}
</main>
</body>
</html>
`;
}

/**
 * JSON 走**逐字段白名单**，不是 `{...message}` 再删：会话里有本机路径（`agentRoot`）、
 * 运行时内部状态和磁盘文件名，它们都不该跟随一个可分享的文件流出去。
 */
function renderJson(options: RenderOptions): string {
  const { session, messages, exportedAt } = options;
  const payload = {
    schemaVersion: 1,
    exportedAt: exportedAt.toISOString(),
    range: { from: options.from ?? null, to: options.to ?? null },
    session: {
      id: session.id,
      agent: session.agent,
      title: sessionExportTitle(session),
      runtime: session.runtime,
      model: session.model ?? null,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      status: session.status,
      executionStatus: session.executionStatus,
      messageCount: session.messages.length,
    },
    messages: messages.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      createdAt: message.createdAt,
      ...(message.status ? { status: message.status } : {}),
      ...(message.attachments?.length
        ? {
            attachments: message.attachments.map((attachment) => ({
              name: attachment.name,
              mime: attachment.mime,
              size: attachment.size,
              direction: attachment.direction,
            })),
          }
        : {}),
    })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export interface RenderOptions {
  session: Session;
  /** 已按时间范围裁剪过的消息。 */
  messages: SessionMessage[];
  format: ExportFormat;
  from?: string;
  to?: string;
  exportedAt: Date;
}

export function renderExport(options: RenderOptions): string {
  if (options.format === "html") return renderHtml(options);
  if (options.format === "json") return renderJson(options);
  return renderMarkdown(options);
}

export interface ExportAttachment {
  entry: string;
  source: string;
  bytes: number;
}

/**
 * 被导出消息里真实存在的附件。名字走 `sanitizeFileName`，id 走 `isSafeAttachmentId`：
 * 会话 JSON 是明文可改的，`id` 写成 `../../x` 就等于把本机任意文件打进包（zip slip）。
 */
export async function collectExportAttachments(session: Session, messages: SessionMessage[]): Promise<{ items: ExportAttachment[]; bytes: number }> {
  const seen = new Set<string>();
  const used = new Set<string>();
  const items: ExportAttachment[] = [];
  let bytes = 0;
  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      const id = attachment.id;
      if (!id || seen.has(id) || !isSafeAttachmentId(id)) continue;
      seen.add(id);
      const source = attachmentPath(session.agentRoot, session.id, id);
      let info;
      try { info = await stat(source); } catch { continue; } // 记录里留着、磁盘上已清理：跳过
      if (!info.isFile()) continue;
      const wanted = sanitizeFileName(attachment.name || id);
      const entry = uniqueEntry(used, wanted);
      items.push({ entry: `attachments/${entry}`, source, bytes: info.size });
      bytes += info.size;
    }
  }
  return { items, bytes };
}

/** 同名冲突按仓库既有风格追加 `-2`、`-3`（与 `uniqueFileName` 一致），不新造 `(2)`。 */
function uniqueEntry(used: Set<string>, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n <= 999; n += 1) {
    const candidate = n === 1 ? name : `${stem}-${n}${ext}`;
    if (!used.has(candidate)) { used.add(candidate); return candidate; }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  used.add(fallback);
  return fallback;
}

export interface ArchiveOptions extends RenderOptions { attachments: ExportAttachment[] }

/**
 * 把正文 + 附件打成 zip，返回产物路径与体积；调用方负责在响应结束后调用
 * {@link removeExportArchive}。用 `createZip` 流式打包：附件可能有几百 MB，一次性读进内存会炸。
 */
export async function buildExportArchive(options: ArchiveOptions): Promise<{ file: string; bytes: number }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "session-export-"));
  try {
    const transcriptName = `transcript.${EXTENSION[options.format]}`;
    const transcript = path.join(dir, transcriptName);
    await writeFile(transcript, renderExport(options), "utf8");
    const items: ZipItem[] = [
      { from: transcript, as: transcriptName },
      ...options.attachments.map((attachment) => ({ from: attachment.source, as: attachment.entry })),
    ];
    const file = path.join(dir, exportFileName(sessionExportTitle(options.session), options.format, options.exportedAt));
    await createZip(file, items);
    return { file, bytes: (await stat(file)).size };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeExportArchive(file: string): Promise<void> {
  await rm(path.dirname(file), { recursive: true, force: true }).catch(() => undefined);
}

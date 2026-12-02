import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isNeverAssetSegment } from "./workspace.js";
import { isSafeAttachmentId } from "../session/attachments.js";
import { isUnderRoot } from "../safe-path.js";

/**
 * 面板（`panels/<id>/`）：Agent 写给用户**看**的第二块屏。
 *
 * 为什么是文件而不是接口：面板要能"实时改"——Agent 改一次 `index.html`，抽屉跟着变（沿用设计 31 的
 * `no-cache` + `ETag` + 轮询）。文件是 Agent 已经会用的东西（它有文件工具），平台只读，不新增任何
 * 写盘通道；这与「Skill 由 Agent 写自己目录」是同一口径，也就不存在「界面能改服务器」这条越权面。
 *
 * 这个模块只做三件事，全是纯函数 + 只读扫描，路由层负责 HTTP：
 * 1. 扫描与校验（`listPanels` / `readPanel` / `resolvePanelFile`）；
 * 2. 面板读工作区其它文件的白名单路径解析（`resolveWorkspaceAsset`）；
 * 3. 面板响应的 CSP（`panelCsp`）。
 *
 * 设计见 `docs/详细设计/32-抽屉交互面板设计.md`。
 */

/** 面板清单文件名。缺了它这个目录就不是面板（和 `SKILL.md` 之于 Skill 一样）。 */
export const PANEL_MANIFEST = "panel.json";
/** 面板目录相对工作区根的父目录名。 */
export const PANELS_DIR = "panels";
/** 缺省入口。 */
export const PANEL_DEFAULT_ENTRY = "index.html";

/** 单个面板的文件数上限：面板是"一屏东西"，不是站点。超了只提示，不拦查看。 */
export const PANEL_MAX_FILES = 40;
/** 单个面板合计体积（含 HTML/CSS/JS/JSON）上限，超了在详情里标出来。 */
export const PANEL_MAX_BYTES = 5 * 1024 * 1024;
/** 单个文件上限：这个硬拦（413），否则一次请求能把面板变成大文件下载器。 */
export const PANEL_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 每 Agent 面板数上限：超出的不进清单（列表被截断时带 `truncated: true`）。 */
export const PANEL_MAX_COUNT = 50;

/** 标题 / 说明的字数上限：`description` 会进每轮注入，所以它必须是"一句话"。 */
const MAX_TITLE = 40;
const MAX_DESCRIPTION = 120;

/**
 * 面板 id 能不能上盘。
 *
 * 口径与附件 id 相同（`isSafeAttachmentId`：单段裸文件名、不以 `.` 开头、不含分隔符与控制字符），
 * 再补一条长度上限——id 会出现在 URL 与注入清单里，太长没有意义。
 */
export function isSafePanelId(id: string): boolean {
  return id.length <= 64 && isSafeAttachmentId(id);
}

export interface PanelManifest {
  id: string;
  title: string;
  /** 一句话：这是什么、什么时候看它。会进每轮注入，所以写得像"用法"而不是"简介"。 */
  description: string;
  /** lucide 图标名或单个 emoji，可选。 */
  icon?: string;
  /** 入口文件（单段文件名），缺省 `index.html`。 */
  entry: string;
}

/** 清单里的一项。`broken` 有值时这个面板打不开（坏 JSON / 缺 title / 入口不存在）。 */
export interface PanelSummary extends PanelManifest {
  /** 最近一次变更的时间（`panel.json` 与入口文件取较大者），抽屉据此判断要不要重挂 iframe。 */
  updatedAt: number;
  broken?: string;
}

export interface PanelDetail extends PanelSummary {
  /** 目录里的文件名（已排序）。 */
  files: string[];
  /** 合计字节数（只算文件，不算目录）。 */
  totalBytes: number;
  /** 超出文件数或合计体积时的提示；只提示，不打断查看。 */
  overBudget?: string;
}

/**
 * 解析一份 `panel.json`。
 *
 * 坏掉的面板**不让整份列表 500**：一个 Agent 手写出一个逗号错误，不该让其它 9 个面板一起消失。
 * 所以这里返回"能用的部分 + 坏在哪"，由调用方决定是标 `broken` 还是拒开这一个。
 */
export function parsePanelManifest(raw: unknown, fallbackId: string): { manifest: PanelManifest } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "panel.json 不是对象" };
  const record = raw as Record<string, unknown>;
  const title = typeof record.title === "string" ? record.title.trim() : "";
  if (!title) return { error: "缺少 title" };
  const description = typeof record.description === "string" ? record.description.trim().replace(/\s+/g, " ") : "";
  const icon = typeof record.icon === "string" && record.icon.trim() ? record.icon.trim() : undefined;
  const entry = typeof record.entry === "string" && record.entry.trim() ? record.entry.trim() : PANEL_DEFAULT_ENTRY;
  // 入口是单段文件名：带 `/` 或 `..` 就等于给了一条"读面板目录之外文件"的路径。
  if (!isSafeAttachmentId(entry)) return { error: `entry 不是合法文件名：${entry}` };
  return {
    manifest: {
      id: fallbackId,
      title: clip(title, MAX_TITLE),
      description: clip(description, MAX_DESCRIPTION),
      ...(icon ? { icon } : {}),
      entry,
    },
  };
}

/** 截断到上限，超了补省略号（与注入清单的 `brief()` 同一套礼貌）。 */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

/** `panels/` 目录的绝对路径。 */
export function panelsDir(agentRoot: string): string {
  return path.join(agentRoot, PANELS_DIR);
}

/** 一个面板目录的绝对路径；id 不合法时返回 `null`（调用方据此 400）。 */
export function panelDir(agentRoot: string, id: string): string | null {
  if (!isSafePanelId(id)) return null;
  const dir = path.join(panelsDir(agentRoot), id);
  // 拼完再兜一次：id 已过单段校验，这一步是"证明而不是相信"（同 `assertUnderRoot` 的姿态）。
  return isUnderRoot(dir, agentRoot) ? dir : null;
}

/**
 * 读一个面板目录的清单。
 *
 * 两种失败分得开：
 * - `null`：这个目录不存在 / 不是目录 / 没有 `panel.json` —— 它只是不是面板；
 * - `{ error }`：`panel.json` 在但坏了 —— 这是一个**该被指出来的**面板。
 */
async function readManifest(dir: string, id: string): Promise<{ manifest: PanelManifest; mtimeMs: number } | { error: string; mtimeMs: number } | null> {
  const manifestPath = path.join(dir, PANEL_MANIFEST);
  const info = await stat(manifestPath).catch(() => null);
  if (!info?.isFile()) return null;
  const text = await readFile(manifestPath, "utf8").catch(() => null);
  if (text === null) return { error: "panel.json 读不出来", mtimeMs: info.mtimeMs };
  let raw: unknown;
  try {
    // 去 BOM：Windows 记事本存出来的 JSON 带 `\uFEFF`，`JSON.parse` 会直接抛。
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { error: "panel.json 不是合法 JSON", mtimeMs: info.mtimeMs };
  }
  const parsed = parsePanelManifest(raw, id);
  if ("error" in parsed) return { ...parsed, mtimeMs: info.mtimeMs };
  return { manifest: parsed.manifest, mtimeMs: info.mtimeMs };
}

/**
 * 一个 Agent 的全部面板。
 *
 * 成本：每个面板 2 次 `stat`（`panel.json` + 入口）。抽屉打开期间 2s 轮询这一次，所以**不能**在这里
 * 统计目录体积（50 面板 × 40 文件 = 2000 次 stat/2s，那会把这个功能变成负载）。
 */
export async function listPanels(agentRoot: string): Promise<{ panels: PanelSummary[]; truncated: boolean }> {
  const dir = panelsDir(agentRoot);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const names = entries
    .filter((entry) => entry.isDirectory() && isSafePanelId(entry.name))
    .map((entry) => entry.name)
    .sort();
  const truncated = names.length > PANEL_MAX_COUNT;
  const kept = names.slice(0, PANEL_MAX_COUNT);
  const panels = (await Promise.all(kept.map(async (id) => {
    const panelRoot = path.join(dir, id);
    const read = await readManifest(panelRoot, id);
    if (!read) return null; // 有目录没 panel.json：不是面板
    if ("error" in read) {
      return { id, title: id, description: "", entry: PANEL_DEFAULT_ENTRY, updatedAt: Math.round(read.mtimeMs), broken: read.error } as PanelSummary;
    }
    const entryInfo = await stat(path.join(panelRoot, read.manifest.entry)).catch(() => null);
    const updatedAt = Math.round(Math.max(read.mtimeMs, entryInfo?.mtimeMs ?? 0));
    return entryInfo?.isFile()
      ? { ...read.manifest, updatedAt } as PanelSummary
      : { ...read.manifest, updatedAt, broken: `入口文件不存在：${read.manifest.entry}` } as PanelSummary;
  }))).filter((panel): panel is PanelSummary => panel !== null);
  // 最近改的排在前面：用户和 Agent 都在"刚弄好的那个"上，列表跟着这个顺序走。
  panels.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return { panels, truncated };
}

/** 一个面板的详情（含文件清单与体积）。不存在或坏了返回 `null` / `{ error }`。 */
export async function readPanel(agentRoot: string, id: string): Promise<PanelDetail | { error: string } | null> {
  const dir = panelDir(agentRoot, id);
  if (!dir) return null;
  const read = await readManifest(dir, id);
  if (!read) return null;
  if ("error" in read) return { error: read.error };
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const info = await lstat(path.join(dir, entry.name)).catch(() => null);
    if (!info?.isFile()) continue;
    files.push(entry.name);
    totalBytes += info.size;
  }
  files.sort();
  const entryInfo = await stat(path.join(dir, read.manifest.entry)).catch(() => null);
  const updatedAt = Math.round(Math.max(read.mtimeMs, entryInfo?.mtimeMs ?? 0));
  const overBudget = files.length > PANEL_MAX_FILES
    ? `文件数 ${files.length} 超过上限 ${PANEL_MAX_FILES}`
    : totalBytes > PANEL_MAX_BYTES
      ? `合计 ${Math.round(totalBytes / 1024)}KB 超过上限 ${Math.round(PANEL_MAX_BYTES / 1024)}KB`
      : undefined;
  return {
    ...read.manifest,
    updatedAt,
    files,
    totalBytes,
    ...(entryInfo?.isFile() ? {} : { broken: `入口文件不存在：${read.manifest.entry}` }),
    ...(overBudget ? { overBudget } : {}),
  };
}

export type PanelFileResolution =
  | { ok: true; full: string; size: number; mtimeMs: number }
  | { ok: false; status: 400 | 404 | 413; message: string };

/**
 * 面板目录里的一个文件。
 *
 * 每个路径段必须先过 `isSafeAttachmentId`（`%2F` 能把分隔符塞进一段参数里），再用 `lstat` 拒符号链接
 * ——跟随后者的真实路径可能已经在工作区之外，而这条通道的设计前提是"只在本 Agent 的工作区里读"。
 */
export async function resolvePanelFile(agentRoot: string, id: string, file: string): Promise<PanelFileResolution> {
  const dir = panelDir(agentRoot, id);
  if (!dir) return { ok: false, status: 400, message: "invalid panel id" };
  if (!isSafeAttachmentId(file)) return { ok: false, status: 400, message: "invalid file name" };
  const full = path.join(dir, file);
  if (!isUnderRoot(full, dir)) return { ok: false, status: 400, message: "invalid file name" };
  const info = await lstat(full).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) return { ok: false, status: 404, message: "panel file not found" };
  if (info.size > PANEL_MAX_FILE_BYTES) return { ok: false, status: 413, message: `面板单文件不能超过 ${Math.round(PANEL_MAX_FILE_BYTES / 1024 / 1024)}MB` };
  return { ok: true, full, size: info.size, mtimeMs: info.mtimeMs };
}

/**
 * 路径里出现就不许读的段：`.git`（历史里有凭据）、`sessions`（对话与附件）、`.agent`（机器本地设置
 * 与清单）、`node_modules`/`.venv`/`__pycache__`（`isNeverAssetSegment` 那一类环境产物）。
 *
 * 这份清单是**硬编码**的：面板要展示的是工作区里的内容资产，而这几处无论放在哪一层都不是内容。
 */
const FORBIDDEN_ASSET_SEGMENTS = new Set([".git", "sessions", ".agent", ".ssh", ".aws", ".gnupg"]);

export type WorkspaceAssetResolution =
  | { ok: true; full: string; size: number; mtimeMs: number }
  | { ok: false; status: 400 | 403 | 404 | 413; message: string };

/**
 * 面板读**工作区里**的其它文件（`GET …/panels/:panel/asset?path=…`）。
 *
 * 为什么需要：面板要显示成片、文章正文、日志、统计结果——它们不可能都塞进 `panels/`（设计里
 * `panels/` 只放 HTML/CSS/JS/JSON，成片进 `artifacts/`）。所以开一条**只读**通道，基准是 Agent 工作区根。
 *
 * 边界：
 * - `path.resolve(root, rel)` 后必须 `isUnderRoot(target, root)` —— `..`、绝对路径、盘符都在这里被挡；
 * - 逐段拒绝 {@link FORBIDDEN_ASSET_SEGMENTS} 与 `isNeverAssetSegment`；
 * - `lstat` 拒符号链接（跟随后可能是任意位置）；
 * - 只给文件、不给目录；单文件 ≤ {@link PANEL_MAX_FILE_BYTES}；
 * - 本 Agent 限定：路由已经在 `:name` 上解析出工作区根，跨 Agent 读没有通道。
 */
export async function resolveWorkspaceAsset(agentRoot: string, relative: string): Promise<WorkspaceAssetResolution> {
  const trimmed = relative.trim();
  if (!trimmed) return { ok: false, status: 400, message: "path is required" };
  // Windows 上 `C:\x` 与 `\\server\share` 都是绝对路径，`path.isAbsolute` 在 POSIX 上认不出后者。
  if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) return { ok: false, status: 400, message: "path must be relative" };
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return { ok: false, status: 400, message: "path is required" };
  for (const segment of segments) {
    if (segment === "." || segment === "..") return { ok: false, status: 403, message: "path escapes the workspace" };
    if (FORBIDDEN_ASSET_SEGMENTS.has(segment) || isNeverAssetSegment(segment)) return { ok: false, status: 403, message: `path is not readable: ${segment}` };
  }
  const full = path.resolve(agentRoot, ...segments);
  if (!isUnderRoot(full, agentRoot)) return { ok: false, status: 403, message: "path escapes the workspace" };
  const info = await lstat(full).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) return { ok: false, status: 404, message: "file not found" };
  if (info.size > PANEL_MAX_FILE_BYTES) return { ok: false, status: 413, message: `单文件不能超过 ${Math.round(PANEL_MAX_FILE_BYTES / 1024 / 1024)}MB` };
  return { ok: true, full, size: info.size, mtimeMs: info.mtimeMs };
}

/**
 * 面板响应的 CSP。
 *
 * **同源沙箱**（2026-11-16 用户定：「不要搞成完全隔离」）。走同源是因为不透明源的 `'self'` 不匹配任何
 * URL——`<link href="style.css">`、`<script src="app.js">`、`fetch('data.json')` 全会被拦，面板就只能
 * 退化成"一坨内联 HTML"，那和设计 31 的代码块预览没区别，Agent 也没法把数据/样式/脚本分开改。
 *
 * 代价（设计 §7.0 照实写的）：面板能读 `parent.document` 与平台 `localStorage`。接受的理由是面板由
 * **本机 Agent** 编写，与本机 Agent 同一信任级别（它本来就有 shell、能读写工作区、能发 HTTP）；真正
 * 被收紧的是"这个显示面只跑同源脚本、不加载任何远程代码"——所以页面里跑的东西必然是 Agent 自己写的，
 * 而且完全离线可用。`connect-src 'self'` 允许读自己的 `data.json` 与工作区资产，但发不出去。
 *
 * `sandbox` 放在 CSP 里而不是只靠 iframe 属性：两者都写时浏览器取**更严**的那个，而写在响应头上
 * 意味着"用户把面板地址贴进地址栏直接打开"也仍然是沙箱文档。
 */
export function panelCsp(): string {
  return [
    "sandbox allow-scripts allow-same-origin allow-forms",
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

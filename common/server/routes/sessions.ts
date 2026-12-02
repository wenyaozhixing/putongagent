import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { injectedFileBody, shouldInjectPreviewLinks } from "../preview-link.js";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import { PREVIEW_COMMON_HEADERS, previewCsp } from "../preview.js";
import { fileEtag, parseRange as parseRangeHeader } from "../file-stream.js";
import { subscribeJobChanges } from "../job-events.js";
import { subscribeAgentFocus } from "../agent-focus.js";
import type { Route } from "../router.js";
import { attachmentPath, contentTypeFor, describeAttachment, isSafeAttachmentId, mimeForPath } from "../../engine/session/attachments.js";
import {
  buildExportArchive,
  collectExportAttachments,
  contentDisposition,
  exportArchiveName,
  exportFallbackName,
  exportFileName,
  exportMime,
  filterMessages,
  isExportFormat,
  MAX_EXPORT_BYTES,
  removeExportArchive,
  renderExport,
  sessionExportTitle,
} from "../../engine/session/export.js";
import type { Session, SessionAttachment } from "../../engine/session/types.js";
import { ConflictError } from "../../engine/errors.js";
import { isThinkingEffort, THINKING_EFFORTS } from "../../engine/runtime/index.js";
import { storeUpload } from "../attachments.js";
import { isLocalRequest, openWithSystem } from "../open-external.js";
import { approvalSecret, nonAssetPaths, platformRepoRun, writeApproval } from "../workflow/approvals.js";
import type { WorkflowRunRecord } from "../workflow/runs.js";
import type { WorkflowRunService } from "../workflow/service.js";
import { suggestCommitPaths } from "../workflow/suggest.js";

/**
 * 活跃的 SSE 客户端连接（每个连接一个"通知器"）。
 *
 * 停机时用它给客户端发一条 `restarting`：页面立刻显示"平台正在重启"，而不是等心跳超时、或等着
 * 下一次请求失败才反应过来。进程级连接表：与路由实例无关，一个进程一份。
 */
const liveStreams = new Set<() => void>();

/**
 * Labeled types a browser renders as a document rather than as media: navigating to one runs
 * whatever it contains. These are served inside a CSP `sandbox`, so an uploaded page gets an opaque
 * origin and cannot reach the app's own window, storage or API. Chosen by MIME, not by extension.
 */
const SANDBOXED_MIME = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);

/*
 * ETag 与 Range 的实现在 `server/file-stream.ts`：面板通道（`routes/agents.ts`）用的是同一套。
 * 两处各写一份的后果是"只有一处修好的 bug 在另一处复发"——32KB 内容 hash 就是为"原地改一行、
 * 长度不变、mtime 同秒"这种最常见的改写加上的（设计 31 §6.1），面板更需要它。
 */
const attachmentEtag = fileEtag;
const parseRange = parseRangeHeader;

/*
 * 会话 -> agentRoot 的小缓存。`/meta` 是 1.5s 一次的轮询，而 `sessions.get()` 每次都要把整份会话
 * JSON 读出来解析（store.readCandidate）——长会话下就是几毫秒到几十毫秒，纯浪费。agentRoot 在一份
 * 会话的生命周期里不变，缓存一次即可；文件找不到时丢掉重解析一次，防止它真的搬过家。
 */
const agentRootCache = new Map<string, string>();

async function resolveAttachment(deps: ApiDependencies, id: string, file: string) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cached = agentRootCache.get(id);
    const agentRoot = cached ?? (await deps.sessions.get(id)).agentRoot;
    const full = attachmentPath(agentRoot, id, file);
    const info = await stat(full).catch(() => null);
    if (info?.isFile()) {
      if (agentRootCache.size >= 500) agentRootCache.clear();
      agentRootCache.set(id, agentRoot);
      return { full, info };
    }
    if (!cached) break;
    agentRootCache.delete(id);
  }
  return null;
}

/*
 * 这份附件是用户传上来的（in）还是 Agent 产出的（out）？上传来的页面**不许跑脚本**：它可能是从网上下载
 * 的任意文件，而预览是这个平台第一次让「别人写的 HTML」在自己的窗口里执行。没在消息里登记过的文件必然是
 * Agent 刚写出来的（上传一定随消息落库），按 out 处理。
 */
async function attachmentDirection(deps: ApiDependencies, sessionId: string, file: string): Promise<"in" | "out"> {
  const session = await deps.sessions.get(sessionId);
  for (const message of session.messages ?? []) {
    for (const attachment of message.attachments ?? []) {
      if (attachment.id === file && attachment.direction === "in") return "in";
    }
  }
  return "out";
}

/** 通知所有 SSE 客户端平台即将重启。供停机钩子调用，幂等。 */
export function notifyServerRestarting(): void {
  for (const notify of [...liveStreams]) {
    try { notify(); } catch { /* 客户端可能已经走了 */ }
  }
}

/**
 * Validates the attachment metadata a client claims it uploaded against what is actually on disk.
 * `mime`, `size`, `direction` and `hasText` are read back here rather than taken from the request.
 */
async function resolveAttachments(agentRoot: string, sessionId: string, list: unknown): Promise<SessionAttachment[]> {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new ApiError(400, "attachments must be an array");
  const resolved: SessionAttachment[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") throw new ApiError(400, "each attachment must be an object");
    const { id, name } = item as { id?: unknown; name?: unknown };
    if (typeof id !== "string") throw new ApiError(400, "attachment.id must be a string");
    const described = await describeAttachment(agentRoot, sessionId, id, { direction: "in", ...(typeof name === "string" ? { name } : {}) });
    if (!described) throw new ApiError(400, `attachment not found: ${id}`);
    resolved.push(described);
  }
  return resolved;
}

/**
 * Approve / reject phrases a human types to decide a `type: human` gate. Kept tight on purpose: a
 * long message is a new instruction, not a decision, so the run stays parked and the message goes
 * to the Agent like any other turn instead of silently approving.
 */
const APPROVE_WORDS = ["批准", "同意", "确认", "通过", "可以", "继续", "执行", "approve", "ok", "go", "yes"];
const REJECT_WORDS = ["拒绝", "驳回", "取消", "不要", "停止", "终止", "reject", "cancel", "no", "stop"];

/** Whether a short reply names one of `words`: exact for a word, contained for a CJK phrase. */
function namesWord(value: string, words: string[]): boolean {
  return words.some((word) => value === word || (/[\u4e00-\u9fff]/.test(word) && value.includes(word)));
}

/**
 * Where a reply first names an approving word, or -1. Latin words must still be the whole reply (a
 * longer sentence is an instruction, not a decision); a CJK phrase may sit inside one.
 */
function approvalIndex(value: string): number {
  let at = -1;
  for (const word of APPROVE_WORDS) {
    const found = value === word ? 0 : /[\u4e00-\u9fff]/.test(word) ? value.indexOf(word) : -1;
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  return at;
}

/**
 * Whether the approving word at `at` is negated: 「不批准」「我不同意」「先不批准」「不能执行」 all mean
 * "do not approve", which is a rejection. Only the two characters right before the word count, so a
 * negation elsewhere in a phrase cannot flip a genuine approval.
 */
function negatedAt(value: string, at: number): boolean {
  return /[不别勿未没非毋]/.test(value.slice(Math.max(0, at - 2), at));
}

/** The decision a chat reply expresses, or null when it is not one. Exported for tests. */
export function parseApprovalDecision(text: string): "approve" | "reject" | null {
  const value = text.trim().toLowerCase();
  if (!value || value.length > 20) return null;
  if (namesWord(value, REJECT_WORDS)) return "reject";
  const at = approvalIndex(value);
  if (at < 0) return null;
  // 「不批准」不是批准：没有这一条，一个明确反对的人反而会把改动提交上去。
  return negatedAt(value, at) ? "reject" : "approve";
}

/** Record the human's chat reply as the gate's decision and resume the paused run. */
async function decideWorkflowRun(
  deps: ApiDependencies,
  workflowRuns: WorkflowRunService,
  run: WorkflowRunRecord,
  decision: "approve" | "reject",
  prompt: string,
): Promise<unknown> {
  const agent = await deps.agents.load(run.agent);
  const runDir = path.join(agent.root, "sessions", "workflow-runs", run.sessionId);
  // The Plan's write set is what the human is approving; `git_commit` still stages only this, so a
  // chat approval carries the same scope a dialog's path list used to, never an implicit `--all`.
  const paths = decision === "approve" ? (await suggestCommitPaths(agent.root, run.sessionId)).suggestedPaths : undefined;
  // 聊天里说「批准」走的也是这条路，所以批准即校验必须在这里同样生效：一个非资产路径混进批准范围，
  // 提交会在下一步整单失败，而人只看到自己已经批准了。这里停下，把要删的路径直接说清楚。
  // 平台自开发 run（repoRoot 不是本工作区）提交的是源码，本来就不是资产，不适用这道白名单。
  const notAssets = platformRepoRun(run, agent.root) ? [] : nonAssetPaths(paths ?? []);
  if (notAssets.length) {
    await deps.sessions.postNotice(
      run.sessionId,
      [
        "⏸ 这次批准没有生效：提交范围里有不是 Agent 资产的路径。",
        "",
        ...notAssets.map((entry) => `- ${entry}`),
        "",
        "这些路径不在资产白名单里（提交只认 agent.md / gene*.md / skills/ / knowledge/ / workflows/ / scripts/ / evaluation/ / evolution/ / experience/；tasks/ 是过程记录，不进版本控制），请先移到 skills/ 或 knowledge/ 下，或忽略掉，再回复「批准」。",
      ].join("\n"),
    );
    return deps.sessions.get(run.sessionId);
  }
  const note = decision === "reject" ? prompt : noteAfterDecision(prompt);
  // 署名密钥必须与 run 用的那一把相同：密钥不同 = 人真的批了，记录却验不过，run 会永远停在门口。
  await writeApproval(runDir, run.blockedUnit ?? "unknown", {
    decision,
    at: new Date().toISOString(),
    subject: "human",
    via: "chat",
    ...(note ? { reason: note } : {}),
    ...(paths?.length ? { paths } : {}),
  }, await approvalSecret(deps.runtimeRoot));
  await deps.sessions.postNotice(run.sessionId, prompt, "user");
  workflowRuns.resumeOnSession({ agent: run.agent, workflow: run.workflow, sessionId: run.sessionId, runDir });
  return deps.sessions.get(run.sessionId);
}

/**
 * 「批准」二字本身不是信息：剥掉决策词后还剩内容，才当作人给的补充记录下来（它会随恢复进入下一个
 * 步骤的提示；只写一句「批准」却把这句话当补充投进去，反而会干扰下一步）。
 */
function noteAfterDecision(text: string): string | undefined {
  const rest = text.replace(/批准|同意|确认|通过|继续|执行|approve|ok|go|yes/gi, "").replace(/[\s，,。.!！~～]+/g, "");
  return rest ? text.trim() : undefined;
}

/**
 * 把聊天里的一句话当作工作流 Gate 的决策处理；返回 null 表示"这不是决策，照常当提问"。
 *
 * 导出是给**渠道层**（QQ 等）复用的：在 QQ 里发「批准」和在 UI 里发「批准」必须是同一套判定，
 * 否则同一个人换个界面就得重新学一遍怎么批准。
 */
export async function decideWorkflowFromText(
  deps: ApiDependencies,
  workflowRuns: WorkflowRunService,
  sessionId: string,
  text: string,
): Promise<unknown | null> {
  const run = workflowRuns.get(sessionId);
  if (run?.status !== "blocked") return null;
  const decision = parseApprovalDecision(text);
  if (!decision) return null;
  return decideWorkflowRun(deps, workflowRuns, run, decision, text);
}

/**
 * 会话头部的运行时/模型选择器同时也是这个 Agent 的默认：选过之后写回它的 `.agent/runtime.yaml`，
 * 之后新建的会话都从同一个选择起步（任务级覆盖在 scheduler 那边，不看这里）。
 *
 * 写回失败不连坐这次会话切换：会话本身已经改好了，Agent 默认只是顺带持久化；配置坏了按平台惯例
 * 只警告并回退平台默认，而不是让一次正常的切换报错。
 */
async function pinAgentRuntime(deps: ApiDependencies, session: Session): Promise<void> {
  try {
    await deps.agents.setRuntime(session.agent, { provider: session.runtime, model: session.model });
  } catch (error) {
    console.warn(`Failed to persist runtime for Agent "${session.agent}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 可选的时间边界。写错就是客户端的 bug，直接 400，不悄悄当成“不限”。 */
function dateBoundary(value: string | null, name: "from" | "to"): string | undefined {
  if (value === null || value === "") return undefined;
  if (!Number.isFinite(Date.parse(value))) throw new ApiError(400, `${name} must be a valid ISO date`);
  return value;
}

export function createSessionRoutes(deps: ApiDependencies, workflowRuns: WorkflowRunService): Route[] {
  return [
    {
      method: "GET",
      path: "/api/sessions",
      handler: async ({ request, url }) => {
        const agent = url.searchParams.get("agent") ?? undefined;
        const archivedParam = url.searchParams.get("archived");
        const archived = archivedParam === null ? undefined : archivedParam === "true";
        const list = await deps.sessions.listSummaries(agent, archived);
        // 不限定 agent 的列表会跨过所有 agent：把锁住的 agent 的会话藏起来，除非本轮已解锁。
        if (agent || !deps.agentPasswords || !deps.agentLocks) return list;
        const locked = await deps.agentPasswords.lockedNames();
        if (!locked.size) return list;
        const locks = deps.agentLocks;
        return list.filter((session) => !locked.has(session.agent) || locks.isUnlocked(session.agent, request, url));
      },
    },
    { method: "GET", path: "/api/sessions/:id", handler: ({ params }) => deps.sessions.get(params.id!) },
    {
      // 导出：正文（md / html / json）或「正文 + 附件原件」的 zip。锁由 app.ts 的全局咽喉
      // （lockedAgentForRequest）统一把关，本路由不另写一套。
      method: "GET", path: "/api/sessions/:id/export", raw: true,
      handler: async ({ params, url }, response) => {
        const session = await deps.sessions.get(params.id!);
        const format = url.searchParams.get("format") ?? "md";
        if (!isExportFormat(format)) throw new ApiError(400, "format must be md, html or json");
        const from = dateBoundary(url.searchParams.get("from"), "from");
        const to = dateBoundary(url.searchParams.get("to"), "to");
        if (from && to && Date.parse(from) > Date.parse(to)) throw new ApiError(400, "from must not be later than to");
        const messages = filterMessages(session.messages, from, to);
        const exportedAt = new Date();
        const options = { session, messages, format, ...(from ? { from } : {}), ...(to ? { to } : {}), exportedAt };
        const attachmentFlag = url.searchParams.get("attachments");
        const wantsAttachments = attachmentFlag !== null && attachmentFlag !== "0" && attachmentFlag.toLowerCase() !== "false";
        // 所有可能失败的动作（校验、体积检查、打包、打开读流）都在 writeHead 之前完成：router
        // 在 handler 返回后还会兜底 send()，已经写过头再抛异常就是 ERR_HTTP_HEADERS_SENT。
        const attachments = wantsAttachments ? await collectExportAttachments(session, messages) : { items: [], bytes: 0 };
        if (attachments.bytes > MAX_EXPORT_BYTES) throw new ApiError(413, `附件合计超过 ${MAX_EXPORT_BYTES / 1024 / 1024} MB，请改用不含附件的格式`);
        const title = sessionExportTitle(session);
        const textHeaders = {
          "content-type": exportMime(format),
          "content-disposition": contentDisposition(exportFileName(title, format, exportedAt), exportFallbackName(format, exportedAt)),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        };
        // 勾了附件但一件都不在磁盘上：给正文，不包一个空壳 zip。
        if (!attachments.items.length) {
          const body = Buffer.from(renderExport(options), "utf8");
          (response as ServerResponse).writeHead(200, { ...textHeaders, "content-length": String(body.length) });
          (response as ServerResponse).end(body);
          return;
        }
        const archive = await buildExportArchive({ ...options, attachments: attachments.items });
        const { createReadStream } = await import("node:fs");
        const stream = createReadStream(archive.file);
        const res = response as ServerResponse;
        res.writeHead(200, {
          ...textHeaders,
          "content-type": "application/zip",
          "content-length": String(archive.bytes),
          "content-disposition": contentDisposition(exportArchiveName(title, exportedAt), exportFallbackName("zip", exportedAt)),
        });
        const cleanup = (): void => { void removeExportArchive(archive.file); };
        stream.on("close", cleanup);
        stream.on("error", () => { res.destroy(); cleanup(); });
        stream.pipe(res);
      },
    },
    { method: "DELETE", path: "/api/sessions/:id", handler: async ({ params }) => { await deps.sessions.delete(params.id!); return { deleted: params.id }; } },
    { method: "PATCH", path: "/api/sessions/:id", handler: async ({ request, params }) => {
      const data = await readJson(request);
      const { archived, title, pinned } = data;
      if (archived === undefined && title === undefined && pinned === undefined) throw new ApiError(400, "provide archived, title or pinned");
      if (archived !== undefined && typeof archived !== "boolean") throw new ApiError(400, "archived must be a boolean");
      if (title !== undefined && typeof title !== "string") throw new ApiError(400, "title must be a string");
      if (pinned !== undefined && typeof pinned !== "boolean") throw new ApiError(400, "pinned must be a boolean");
      // Rename is UI-only metadata and never touches the Runtime session, so unlike the config
      // setters it is safe at any time — including while a turn is running.
      let session = await deps.sessions.get(params.id!);
      if (archived !== undefined) session = await deps.sessions.setArchived(params.id!, archived);
      if (title !== undefined) session = await deps.sessions.setTitle(params.id!, title);
      if (pinned !== undefined) session = await deps.sessions.setPinned(params.id!, pinned);
      return session;
    } },
    {
      method: "POST", path: "/api/sessions", status: 201,
      handler: async ({ request }) => {
        const data = await readJson(request);
        if (typeof data.agent !== "string" || !data.agent.trim()) throw new ApiError(400, "agent is required");
        const agent = await deps.agents.load(data.agent);
        // Agent selects Runtime + model; the Runtime resolves platform model connections.
        // A configured provider that is no longer registered must not bind the session to a dead Runtime.
        const configured = agent.runtime?.provider;
        const usable = configured && deps.runtimes.has(configured);
        return deps.sessions.create({
          agent: agent.name,
          agentRoot: agent.root,
          agentRevision: agent.revision,
          runtime: usable ? configured : deps.runtimeProfile.provider,
          model: usable ? agent.runtime?.model ?? deps.runtimeProfile.model : deps.runtimeProfile.model,
          ...(agent.runtime?.permissions ? { permissions: agent.runtime.permissions } : {}),
        });
      },
    },
    {
      method: "POST", path: "/api/sessions/:id/messages", status: 202,
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        const prompt = typeof data.prompt === "string" ? data.prompt.trim() : "";
        const session = await deps.sessions.get(params.id!);
        const attachments = await resolveAttachments(session.agentRoot, params.id!, data.attachments);
        if (!prompt && !attachments.length) throw new ApiError(400, "prompt is required");
        // A Workflow parked on a human gate is decided HERE, in the conversation: 「批准」/「拒绝」
        // typed into the chat is routed to the gate instead of running a normal turn. Anything else
        // (a longer message, a new instruction) falls through and leaves the run parked.
        if (!attachments.length) {
          const decided = await decideWorkflowFromText(deps, workflowRuns, params.id!, prompt);
          if (decided) return decided;
        }
        try {
          return await deps.sessions.startSend(params.id!, prompt, attachments);
        } catch (error) {
          /**
           * 「这一轮还没收尾」是**状态冲突**（409），不是服务端坏了（500）。
           *
           * 以前它冒成 500：界面只能靠错误文案里的 `busy` 猜出「该排队」，日志里也看不出这是
           * 一次正常的并发拒绝（2026-11-29 实测：界面把消息排进队列、每 2s 重试一次，永远发不出去，
           * 用户看到的是「输入就排队」）。给一个机器可读的 code，界面才能把「排上了」和「坏了」分开。
           */
          if (error instanceof ConflictError) throw new ApiError(409, error.message, "SESSION_BUSY");
          throw error;
        }
      },
    },
    {
      // Raw body, streamed to disk. The file name travels in the path; the bytes are the whole body.
      method: "POST", path: "/api/sessions/:id/attachments/:name", status: 201,
      handler: async ({ request, params }) => {
        const session = await deps.sessions.get(params.id!);
        return storeUpload(session.agentRoot, params.id!, params.name!, request);
      },
    },
    {
      /*
       * 附件的读通道。两条形态共用一条路由：
       * - 默认：下载 / 新标签打开（没 `inline`）—— 老行为（严格沙箱 + 15 分钟级缓存）基本不变；
       * - `?inline=1`：聊天抽屉里的预览 —— 摘掉全局 X-Frame-Options、换成预览 CSP、可按 direction
       *   决定跑不跑脚本，并且允许 `Range`（视频拖进度条、PDF 查看器分段取）。
       *
       * `?v=` 只是「强制重挂」的触发器（同一 URL 再赋一次 `src` 在部分浏览器里是空操作），服务端忽略它；
       * 新鲜度靠 `no-cache` + `ETag`（子资源也走这条，所以改 `style.css` 不会命中旧缓存）。
       */
      method: "GET", path: "/api/sessions/:id/attachments/:file", raw: true,
      handler: async ({ request, params, url }, response) => {
        const { id, file } = params;
        if (!file || !isSafeAttachmentId(file)) throw new ApiError(400, "invalid file name");
        const found = await resolveAttachment(deps, id, file);
        if (!found) throw new ApiError(404, "attachment not found");
        const { full, info } = found;
        const mime = await mimeForPath(full, file);
        const inline = url.searchParams.get("inline") === "1";
        const etag = await attachmentEtag(full, info.size, info.mtimeMs);
        const res = response as ServerResponse;
        const cacheControl = "private, no-cache";
        // 预览要能嵌：全局 `x-frame-options: DENY`（app.ts）会把 iframe 整条拦掉，换成 CSP 自己收口。
        if (inline) res.removeHeader("x-frame-options");
        const etags = String(request.headers["if-none-match"] ?? "").split(",").map((value) => value.trim());
        if (etags.includes(etag)) {
          res.writeHead(304, { etag, "cache-control": cacheControl, ...PREVIEW_COMMON_HEADERS });
          res.end();
          return;
        }
        const headers: Record<string, string> = {
          // 文本类必须带 charset：少了它浏览器按系统区域编码（中文 Windows = GBK）解码，UTF-8 的 md 全篇乱码。
          "content-type": contentTypeFor(mime),
          "cache-control": cacheControl,
          "accept-ranges": "bytes",
          etag,
          ...PREVIEW_COMMON_HEADERS,
        };
        const scripts = inline && SANDBOXED_MIME.has(mime)
          ? (await attachmentDirection(deps, id, file)) !== "in"
          : false;
        if (inline) {
          headers["content-security-policy"] = SANDBOXED_MIME.has(mime)
            ? previewCsp(scripts)
            : "frame-ancestors 'self'";
        } else if (SANDBOXED_MIME.has(mime)) {
          // 直接打开（用户把地址贴进地址栏）仍按最严的沙箱发：不执行、不加载任何子资源。
          headers["content-security-policy"] = "sandbox; default-src 'none'";
        }
        const range = parseRange(request.headers.range, info.size);
        if (range === "invalid") {
          res.writeHead(416, { ...headers, "content-range": `bytes */${info.size}` });
          res.end();
          return;
        }
        /*
         * 生成的 HTML 预览：注入一段外链桥接（页面里的 `target="_blank"` 被沙箱静默拦掉，用户看到的是
         * 「点了没反应」）。注入后体积变了，所以与 Range 互斥——HTML 页面不是视频，不需要分段。
         * 上传来的页面不注入：那条通道 `script-src 'none'`，注入也不执行。
         */
        const bridge = scripts && shouldInjectPreviewLinks(mime) && !range
          ? await injectedFileBody(full, info.size)
          : null;
        if (bridge) {
          res.writeHead(200, { ...headers, "content-length": String(bridge.byteLength) });
          res.end(bridge);
          return;
        }
        const start = range ? range.start : 0;
        const end = range ? range.end : info.size - 1;
        const length = info.size === 0 ? 0 : end - start + 1;
        res.writeHead(range ? 206 : 200, {
          ...headers,
          "content-length": String(length),
          ...(range ? { "content-range": `bytes ${start}-${end}/${info.size}` } : {}),
        });
        // 先 stat 再 writeHead：文件被删时真的返回 404，而不是「200 + 空 body」（后者让抽屉以为加载成功）。
        createReadStream(full, length > 0 ? { start, end } : undefined).on("error", () => res.end()).pipe(res);
      },
    },
    {
      /*
       * 变更探测：抽屉开着时 1.5s 一次。只 stat，不解析会话（见 agentRootCache 的注释）。
       * 2026-11-11 加：这个路由本身就是「自动刷新」的成本上限——它贵一分，功能就贵一分。
       */
      method: "GET", path: "/api/sessions/:id/attachments/:file/meta",
      handler: async ({ params }, response) => {
        const { id, file } = params;
        if (!file || !isSafeAttachmentId(file)) throw new ApiError(400, "invalid file name");
        const found = await resolveAttachment(deps, id, file);
        if (!found) throw new ApiError(404, "attachment not found");
        (response as ServerResponse | undefined)?.setHeader("cache-control", "no-store");
        return {
          id: file,
          name: file,
          mime: await mimeForPath(found.full, file),
          size: found.info.size,
          mtime: Math.round(found.info.mtimeMs),
          etag: await attachmentEtag(found.full, found.info.size, found.info.mtimeMs),
        };
      },
    },
    {
      /**
       * 交给本机系统默认程序打开这个附件（docx/xlsx/zip 这些浏览器只会下载）。
       *
       * 只认附件目录里的文件（`isSafeAttachmentId` + 拼路径），不接任意路径——这个接口等于
       * 「让服务端把某个文件交给桌面程序」，能被它打开的东西越少越好。打不开就把原因带回去，
       * 由界面回退成下载，而不是假装成功。
       */
      method: "POST", path: "/api/sessions/:id/attachments/:file/open",
      handler: async ({ request, params }) => {
        const { id, file } = params;
        if (!file || !isSafeAttachmentId(file)) throw new ApiError(400, "invalid file name");
        const session = await deps.sessions.get(id);
        // 页面可能是从别的电脑打开的（局域网 / Tailscale）。那时系统程序只会在**服务端**那台机器上
        // 弹出来，用户面前什么也不发生——直接当下载处理，别去开。
        if (!isLocalRequest(request.socket.remoteAddress)) return { opened: false, reason: "remote" };
        const open = deps.openExternal ?? openWithSystem;
        const result = await open(attachmentPath(session.agentRoot, id, file));
        return result.opened ? { opened: true } : { opened: false, reason: result.reason };
      },
    },
    {
      // 全局事件流：一个连接覆盖所有 tab / 页面。
      //   snapshot —— 连接时所有正在跑的会话（刷新后立刻能标出「运行中」）；
      //   agent    —— 任意会话的实时事件（带 sessionId + executionId）；
      //   status   —— 执行状态迁移（running / 终态）。
      // 连接时还会把在途回合已产生的事件补发一遍（replay），所以刷新/重连不丢思考过程。
      // `executionId` 让客户端把过程块归到**它自己那一轮**：按会话分桶时，回调/续跑回合（没有客户端
      // 侧的 send）会把新事件折进上一轮的投影，于是旧过程块被画到新回复前面。
      method: "GET", path: "/api/events", raw: true,
      handler: async ({ request, url }, response) => {
        const res = response as ServerResponse;
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*" });
        const write = (payload: Record<string, unknown>): void => { res.write(`data: ${JSON.stringify(payload)}\n\n`); };
        // 锁定的 Agent 不进这条流：全局流跨过所有 Agent，必须和列表接口一样把它们藏起来。
        const locked = deps.agentPasswords ? await deps.agentPasswords.lockedNames() : new Set<string>();
        const allowed = (agent: string): boolean => !locked.has(agent) || Boolean(deps.agentLocks?.isUnlocked(agent, request, url));
        const running = (await deps.sessions.listSummaries()).filter((session) => session.executionStatus === "running" && allowed(session.agent));
        write({ type: "snapshot", sessions: running.map((session) => ({ sessionId: session.id, agent: session.agent, executionId: deps.sessions.activeExecutionId(session.id) ?? null, lastEventAt: deps.sessions.lastEventAt(session.id) ?? null, systemTurn: deps.sessions.isSystemTurn(session.id) })) });
        for (const session of running) { const executionId = deps.sessions.activeExecutionId(session.id); for (const event of deps.sessions.bufferedEvents(session.id)) write({ type: "agent", sessionId: session.id, executionId: executionId ?? null, event }); }
        const unsubLive = deps.sessions.subscribeLive((sessionId, agent, event, executionId) => { if (allowed(agent)) write({ type: "agent", sessionId, executionId: executionId ?? null, event }); });
        const unsubStatus = deps.sessions.subscribeStatus((session, systemTurn, finishedExecutionId) => { if (allowed(session.agent)) write({ type: "status", sessionId: session.id, agent: session.agent, executionStatus: session.executionStatus, executionId: finishedExecutionId ?? session.activeExecutionId ?? null, systemTurn }); });
        // 后台任务变了（登记 / 起进程 / 结束 / 取消）就推一条「变了」：只带这个事实，不带任务内容。
        // 前端收到后重拉一次 `/api/jobs`（详情仍走那个接口，权限口径只在那里实现一次）。
        // 以前没有这条，徽标只能靠前端 5s（空闲 20s）轮询，于是「登记完要等五六秒才出现」。
        const unsubJobs = subscribeJobChanges(() => write({ type: "jobs" }));
        // 别的 Agent 建了一个新 Agent（后台 HTTP，不是本页面发起的）：推一条「去这个会话」，
        // 前端据此跳转。锁定的 Agent 一样不能借这条流被打开。
        const unsubFocus = subscribeAgentFocus((focus) => { if (allowed(focus.agent)) write({ type: "agent-focus", agent: focus.agent, sessionId: focus.sessionId }); });
        const notifyRestart = (): void => { write({ type: "restarting" }); res.end(); };
        liveStreams.add(notifyRestart);
        const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15000);
        const cleanup = (): void => { clearInterval(heartbeat); unsubLive(); unsubStatus(); unsubJobs(); unsubFocus(); liveStreams.delete(notifyRestart); };
        res.on("close", cleanup);
        request.on("close", cleanup);
      },
    },
    {
      method: "GET", path: "/api/sessions/:id/events", raw: true,
      handler: async ({ request, params }, response) => {
        const sessionId = params.id!;
        const session = await deps.sessions.get(sessionId);
        const res = response as ServerResponse;
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*" });
        const write = (payload: Record<string, unknown>): void => { res.write(`data: ${JSON.stringify(payload)}\n\n`); };
        write({ type: "connected", id: sessionId, executionStatus: session.executionStatus, status: session.status });
        const unsub = deps.sessions.subscribeEvents(sessionId, (event) => write({ type: "agent", event }));
        // 收到重启通知后就主动收掉这条流：`server.close()` 只等已建立的连接自然结束，而 SSE 是长连接，
        // 不收就会把停机拖到兜底超时（实测 1.5s）。收掉后停机几乎瞬时，客户端照样先收到 `restarting`。
        const notifyRestart = (): void => { write({ type: "restarting" }); res.end(); };
        liveStreams.add(notifyRestart);
        const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15000);
        const cleanup = (): void => { clearInterval(heartbeat); unsub(); liveStreams.delete(notifyRestart); };
        res.on("close", cleanup);
        request.on("close", cleanup);
      },
    },
    { method: "POST", path: "/api/sessions/:id/complete", handler: ({ params }) => deps.sessions.complete(params.id!) },
    {
      // 事实（notice）：只落盘，**不唤醒**，不开回合（见 `SessionService.queueNotice`）。
      // 平台内部、其它 Agent、外部脚本都走这一个口子告诉某个会话「世界变了」——它下次自然开口时会读到。
      method: "POST", path: "/api/sessions/:id/notices", status: 201,
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        const text = typeof data.text === "string" ? data.text.trim() : "";
        if (!text) throw new ApiError(400, "text is required");
        const key = typeof data.key === "string" ? data.key.trim() : "";
        const item = await deps.sessions.queueNotice(params.id!, text, key ? { key } : {});
        return { ok: true, id: item?.id ?? null };
      },
    },
    {
      // 重启请求：不立即重启，也不打断本轮。记录意图 + 等本轮收尾，然后由 RestartController
      // 拉起新进程；新进程启动后读取意图、自动续跑本会话。Agent 在部署脚本/工具里调用它，
      // 先在本轮回复里说“正在重启”，接口返回后本轮自然结束——于是没有“被打断的回合”。
      method: "POST", path: "/api/sessions/:id/restart",
      handler: async ({ request, params }) => {
        if (!deps.restart) throw new ApiError(503, "restart is not available");
        const data = await readJson(request).catch((): Record<string, unknown> => ({}));
        const reason = typeof data.reason === "string" ? data.reason : undefined;
        const expectVersion = typeof data.expectVersion === "string" ? data.expectVersion : undefined;
        const instruction = typeof data.instruction === "string" ? data.instruction : undefined;
        const intent = await deps.restart.request(params.id!, { reason, expectVersion, instruction });
        return { ok: true, restartId: intent.id };
      },
    },
    { method: "POST", path: "/api/sessions/:id/abort", handler: ({ params }) => deps.sessions.abort(params.id!) },
    {
      method: "POST", path: "/api/sessions/:id/runtime",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        if (typeof data.runtime !== "string" || !data.runtime.trim()) throw new ApiError(400, "runtime is required");
        const model = typeof data.model === "string" ? data.model.trim() : undefined;
        const session = await deps.sessions.setRuntime(params.id!, data.runtime.trim(), model);
        await pinAgentRuntime(deps, session);
        return session;
      },
    },
    {
      method: "POST", path: "/api/sessions/:id/model",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        if (typeof data.model !== "string" || !data.model.trim()) throw new ApiError(400, "model is required");
        const session = await deps.sessions.setModel(params.id!, data.model.trim());
        await pinAgentRuntime(deps, session);
        return session;
      },
    },

    {
      method: "POST", path: "/api/sessions/:id/permissions",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        const allowed = ["read-only", "workspace-write", "danger-full-access"];
        if (typeof data.preset !== "string" || !allowed.includes(data.preset)) {
          throw new ApiError(400, `permissions.preset must be one of: ${allowed.join(", ")}`);
        }
        const approval = data.approval === undefined ? "never" : data.approval;
        if (approval !== "never") {
          // `ask` 需要一条"中途向用户提问"的通道，平台还没有；接受它就等于存下一个没人兑现的值。
          throw new ApiError(400, "permissions.approval: only \"never\" is implemented (no approval channel yet)");
        }
        return deps.sessions.setPermissions(params.id!, { preset: data.preset as "read-only" | "workspace-write" | "danger-full-access", approval });
      },
    },

    {
      method: "POST", path: "/api/sessions/:id/thinking",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        // Every session runs at a concrete level now: there is no "default" to clear to.
        if (!isThinkingEffort(data.effort)) throw new ApiError(400, `effort must be one of: ${THINKING_EFFORTS.join(", ")}`);
        return deps.sessions.setThinkingEffort(params.id!, data.effort);
      },
    },
  ];
}

import path from "node:path";
import os from "node:os";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import type { AgentAssetGroup, AgentRuntimeConfig } from "../../engine/agent/types.js";
import { auditAll } from "../../engine/agent/upgrade.js";
import { poolExists, sharedPoolSource, SHARED_POOL_NAME, upgradeSharedPool } from "../../engine/agent/shared-pool.js";
import { listSkills } from "../../engine/agent/index.js";
import { estimateExport, exportAgent, importAgentPack } from "../../engine/agent/transfer.js";
import { listPanels, panelCsp, readPanel, resolvePanelFile, resolveWorkspaceAsset } from "../../engine/agent/panels.js";
import { contentTypeFor, mimeForPath } from "../../engine/session/attachments.js";
import { PREVIEW_COMMON_HEADERS } from "../preview.js";
import { injectedFileBody, shouldInjectPreviewLinks } from "../preview-link.js";
import { fileEtag, matchesEtag, parseRange } from "../file-stream.js";
import { isPermissionPreset, PERMISSION_PRESETS } from "../../engine/runtime/index.js";
import { TimedCache } from "../runtime-cache.js";
import { streamRequestToFile } from "../attachments.js";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import { publishAgentFocus } from "../agent-focus.js";
import type { Route } from "../router.js";

/** Ceiling on one Agent pack upload. Generous: it is a guard against a runaway body, not a quota. */
const MAX_AGENTPACK_BYTES = 512 * 1024 * 1024;

/** The Skill every Agent inherits from the foundation; a fresh Agent designs itself through it. */
const ONBOARDING_SKILL = "create-agent";

/** 元智能体的身份名：升级机制里唯一会被升级的那个 Agent（池另外单算）。 */
const META_AGENT_NAME = "meta-agent";

/** 一次「本机还有没有可升的」的完整答案（含审计明细，供接口原样透出）。 */
interface UpgradeStatusSnapshot {
  metaBehind: boolean;
  poolBehind: boolean;
  audit: Awaited<ReturnType<typeof auditAll>>;
}

/**
 * 数据根里的池有没有「出厂有东西没落地」（按内容比，不看版本号有没有写忘）。
 *
 * 不用整池指纹：本机改过的、本机自己加的（`kept`）不是升级动作能解决的，指纹一比就恒亮，
 * 于是首页徽标永远亮着、逼元智能体一遍遍研究怎么清掉它（2026-11-20 实测）。
 * 基线丢了就分不清「本机旧」与「本机改过」，保守点亮。
 *
 * 哪一边没有把池装全（缺 `shared-pool.yaml`）都当「没这回事」：那不是可升级，是安装不全，
 * `pool upgrade` 也不该被一个半残目录驱动去覆盖另一边。
 */
async function poolBehindInstaller(repoRoot: string, dataRoot: string): Promise<boolean> {
  const shipped = sharedPoolSource(repoRoot);
  const local = path.join(dataRoot, SHARED_POOL_NAME);
  if (!(await poolExists(shipped)) || !(await poolExists(local))) return false;
  const report = await upgradeSharedPool(repoRoot, dataRoot, { dryRun: true }).catch(() => null);
  if (!report) return false;
  if (report.added.length || report.updated.length || report.deleted.length) return true;
  return Boolean(report.baselineMissing && report.kept.length);
}

/**
 * 把一个面板/工作区文件写成响应。
 *
 * 与附件预览同一套语义（`routes/sessions.ts` 的 inline 分支），但两处 CSP 不同：面板走 `panelCsp()`
 * （同源沙箱，能载兄弟文件），附件预览走 `previewCsp()`（不透明源）。剩下的一致性靠共用的
 * `fileEtag` / `parseRange`（`server/file-stream.ts`）。
 *
 * `no-cache` 而不是 `no-store`：抽屉 2s 轮询拿 `ETag` 换 304，才能真正做到"改了就跟上"而不重传全文。
 */
async function streamWorkspaceFile(
  request: Parameters<Route["handler"]>[0]["request"],
  response: ServerResponse,
  full: string,
  size: number,
  mtimeMs: number,
  fileName: string,
): Promise<void> {
  const mime = await mimeForPath(full, fileName);
  const etag = await fileEtag(full, size, mtimeMs);
  const cacheControl = "private, no-cache";
  // 预览要能嵌：全局 `x-frame-options: DENY` 会把 iframe 整条拦掉，换成 CSP 自己收口。
  response.removeHeader("x-frame-options");
  const headers: Record<string, string> = {
    // 文本类必须带 charset：少了它浏览器按系统区域编码（中文 Windows = GBK）解码，UTF-8 全篇乱码。
    "content-type": contentTypeFor(mime),
    "cache-control": cacheControl,
    "accept-ranges": "bytes",
    etag,
    "content-security-policy": panelCsp(),
    ...PREVIEW_COMMON_HEADERS,
  };
  if (matchesEtag(request.headers["if-none-match"], etag)) {
    response.writeHead(304, { etag, "cache-control": cacheControl, ...PREVIEW_COMMON_HEADERS });
    response.end();
    return;
  }
  const range = parseRange(request.headers.range, size);
  if (range === "invalid") {
    response.writeHead(416, { ...headers, "content-range": `bytes */${size}` });
    response.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const length = size === 0 ? 0 : end - start + 1;
  /*
   * 面板里的外链同样被沙箱拦（`panelCsp()` 不给 `allow-popups`）：注入桥接，让抽屉就地换页。
   * 注入后体积变了，所以与 Range 互斥——面板页面不需要分段。
   */
  const bridge = !range && shouldInjectPreviewLinks(mime) ? await injectedFileBody(full, size) : null;
  if (bridge) {
    response.writeHead(200, { ...headers, "content-length": String(bridge.byteLength) });
    response.end(bridge);
    return;
  }
  response.writeHead(range ? 206 : 200, {
    ...headers,
    "content-length": String(length),
    ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
  });
  // 先 stat 再 writeHead：文件被删时真的返回 404，而不是"200 + 空 body"（后者让抽屉以为加载成功）。
  createReadStream(full, length > 0 ? { start, end } : undefined).on("error", () => response.end()).pipe(response);
}

export function createAgentRoutes(deps: ApiDependencies): Route[] {  /**
   * 审计结果的短缓存。
   *
   * 一次审计现在只过元智能体一个（两次 git + 逐个模板文件比对，几十毫秒），
   * 而首页挂载、切回窗口、每轮对话结束都会来问一次同一件事——它只用来在 meta 卡上显示一个标记，
   * 不是实时数据。TTL 之内直接给缓存；过期后先给旧值、后台再刷（SWR），所以点开界面不会为它等。
   * 代价是刚升完级的那一刻可能还显示旧状态，最晚下一次问（聚焦/下一轮结束）就对上。
   * `?fresh=1` 明示「我要现在的」，丢弃缓存同步重建。
   */
  const upgradeAudits = new TimedCache<UpgradeStatusSnapshot>(10_000);

  /**
   * 「这台机器有没有东西可升」——**只问元智能体自己 + 共享池**。
   *
   * 新升级机制下元智能体只升这两块：它自己的先天资产、以及全平台共用的那份池。
   * 别的 Agent 落后**不再是可升级**：共享资产靠 `pool adopt` 收成对池的引用（一次迁移），
   * 不再由元智能体逐个推模板；把它们算进标记，用户点进去只会得到一个「不该做」的任务。
   */
  const probeUpgrade = async (info: NonNullable<ApiDependencies["platformInfo"]>): Promise<UpgradeStatusSnapshot> => {
    const [audit, poolBehind] = await Promise.all([
      // 只审元智能体：明细没有消费者（界面只读 count），全量审计的代价随 Agent 数量线性涨——
      // 数据根里堆到近 500 个工作区时实测 10s，前端 8s 超时先到，一次「问个标记」被当成了平台断线。
      auditAll(info.agentsRoot, path.join(info.repoRoot, "meta-agent"), [META_AGENT_NAME]),
      poolBehindInstaller(info.repoRoot, info.dataRoot),
    ]);
    // “可升级”= 有先天可升的（即使工作区有**无关**未提交改动也算 —— 那些不挡先天）；被本地改动挡住的单独给 blocked。
    const meta = audit.find((a) => a.name === META_AGENT_NAME);
    return { metaBehind: Boolean(meta && meta.upgradable.length > 0), poolBehind, audit };
  };
  /** Names with a password set; empty when the feature is not wired. */
  const lockedNames = async (): Promise<Set<string>> => (deps.agentPasswords ? deps.agentPasswords.lockedNames() : new Set<string>());
  const withLock = async <T extends { name: string }>(agent: T): Promise<T & { locked: boolean }> => ({
    ...agent,
    locked: await deps.agentPasswords?.isLocked(agent.name).catch(() => false) ?? false,
  });

  return [
    {
      method: "GET",
      path: "/api/agents",
      handler: async () => {
        const locked = await lockedNames();
        return (await deps.agents.list()).map((agent) => ({ ...agent, locked: locked.has(agent.name) }));
      },
    },

    // Must be registered before "/api/agents/:name" so "summary" is not captured as a name.
    {
      method: "GET",
      path: "/api/agents/summary",
      handler: async () => {
        const [agents, counts, locked] = await Promise.all([deps.agents.list(), deps.sessions.countByAgent(), lockedNames()]);
        return agents.map((agent) => ({
          name: agent.name,
          description: agent.description,
          revision: agent.revision,
          sessionCount: counts.get(agent.name) ?? 0,
          locked: locked.has(agent.name),
        }));
      },
    },

    /**
     * 这台机器还有没有东西可升（只有元智能体自己 + 共享池算，见 {@link probeUpgrade}）。
     *
     * **只给一个布尔**：首页 meta-agent 卡片上那个「可升级」标记要的就是它。**明细不在平台这儿** ——
     * 升级运维是元智能体的事，明细由它在对话里盘点/报进度，用户点标记进对话看。
     *
     * ⚠️ 必须注册在 `/api/agents/:name` **之前**，否则会被当成一个叫 "upgrade-status" 的 agent。
     */
    {
      method: "GET",
      path: "/api/agents/upgrade-status",
      handler: async ({ url }) => {
        const info = deps.platformInfo;
        if (!info) return { count: 0, agents: [] }; // 没接线（或测试）时不报，别把首页弄崩
        if (url.searchParams.get("fresh") === "1") upgradeAudits.clear();
        const snapshot = await upgradeAudits.resolve(() => probeUpgrade(info));
        return {
          count: snapshot.metaBehind || snapshot.poolBehind ? 1 : 0,
          agents: snapshot.audit.map((a) => ({ name: a.name, clean: a.clean, upgradable: a.upgradable.length, blocked: a.blocked.length, conflicted: a.conflicted.length, deleted: a.deleted.length })),
        };
      },
    },
    { method: "GET", path: "/api/agents/:name", handler: async ({ params }) => withLock(await deps.agents.load(params.name!)) },

    /**
     * 导出前问一句「各勾选项各有多大」：资产 / 会话 / 附件 / 记忆的原始字节数。
     *
     * 存在的理由只有一个：**附件可能是几百 MB**，用户必须能先看到这个数再决定勾不勾。
     * 走本地文件系统遍历，不打包，所以很快；数字是原始体积（偏大），见 `transfer.ts` 的 `estimateExport`。
     */
    { method: "GET", path: "/api/agents/:name/export-estimate", handler: async ({ params }) => estimateExport((await deps.agents.load(params.name!)).root) },

    /**
     * Export one Agent as a single portable `.zip`（**只含资产**）: a single-commit snapshot `git bundle`
     * of the workspace's assets, plus the ignored runtime state (`sessions/`, `memory/`).
     *
     * 包内不含 git 历史，也不含 `artifacts/` 等产物：导出边界是资产，不是「仓库历史 + 运行时状态」。
     * 工作区脏不再报错 —— 未提交 / 未跟踪的文件本来就在快照里（见 `transfer.ts`）。
     *
     * 运行时要带什么由用户勾：`?sessions=0`、`?attachments=0`、`?memory=0` 各关一样（旧口径 `?includeState=0`
     * 三样全关）；`?assets=0` 只备份数据（这种包导入不回来）；`?withHistory=1` 回到全历史（整机迁移用）；
     * `?system=1` 才带共享池（系统）资产 —— **默认不带**（2026-11-05 用户要求：导出默认只含 Agent 自己的资产）。
     * 各选项的体积先用 {@link estimateExport}（`GET /api/agents/:name/export-estimate`）问，别让用户盲勾。
     */
    {
      method: "GET", path: "/api/agents/:name/export", raw: true,
      handler: async ({ params, url }, response) => {
        const agent = await deps.agents.load(params.name!);
        const res = response!;
        const dir = await mkdtemp(path.join(os.tmpdir(), "agent-export-"));
        const file = path.join(dir, `${agent.name}.zip`);
        try {
          const result = await exportAgent(agent.root, file, {
            includeAssets: queryFlag(url, "assets", true),
            includeSessions: queryFlag(url, "sessions", true),
            includeAttachments: queryFlag(url, "attachments", true),
            includeMemory: queryFlag(url, "memory", true),
            includeState: queryFlag(url, "includeState", true),
            withHistory: queryFlag(url, "withHistory", false),
            includeSystemAssets: queryFlag(url, "system", false),
          });
          res.writeHead(200, {
            "content-type": "application/zip",
            "content-length": String(result.bytes),
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(agent.name)}.zip`,
          });
          const { createReadStream } = await import("node:fs");
          const stream = createReadStream(file);
          const cleanup = () => void rm(dir, { recursive: true, force: true }).catch(() => undefined);
          stream.on("close", cleanup);
          stream.on("error", () => { res.destroy(); cleanup(); });
          stream.pipe(res);
        } catch (error) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      },
    },

    /**
     * Import an Agent pack (raw body). `?name=` renames on the way in; `?onConflict=` is
     * `abort` (default) | `replace` | `rename`; `?restoreState=0` restores assets only.
     */
    {
      method: "POST", path: "/api/agents/import", status: 201,
      handler: async ({ request, url }) => {
        const name = url.searchParams.get("name")?.trim() || undefined;
        const onConflict = url.searchParams.get("onConflict");
        // `merge` 也收：这就是「更新」的语义（保留本机新增的会话与记忆），市场更新走的就是它。
        // 手动导入以前只允许 replace，于是同事发来同名新版只能整份覆盖——本机新增的会话与记忆
        // 被挪进一个 `.replaced-` 目录里，界面上看不见（2026-11-07 review P2）。
        if (onConflict && !["abort", "replace", "rename", "merge"].includes(onConflict)) throw new ApiError(400, "onConflict must be abort, replace, rename or merge");
        const dir = await mkdtemp(path.join(os.tmpdir(), "agent-import-"));
        const file = path.join(dir, "incoming.zip");
        try {
          await streamRequestToFile(request, file, MAX_AGENTPACK_BYTES, "导入包");
          const knownConnectionIds = new Set((await deps.modelConnections.list()).map((connection) => connection.id));
          return await importAgentPack(deps.agents.agentsRoot, file, { name, onConflict: onConflict as "abort" | "replace" | "rename" | undefined, knownConnectionIds, restoreState: queryFlag(url, "restoreState", true) });
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      },
    },

    /**
     * Verify an Agent's password and receive an unlock token. The only Agent route reachable while
     * locked — it is the door. An Agent without a password returns `locked: false` and never needs it.
     */
    {
      method: "POST",
      path: "/api/agents/:name/unlock",
      handler: async ({ request, params }) => {
        const name = params.name!;
        const passwords = deps.agentPasswords;
        const locks = deps.agentLocks;
        if (!passwords || !locks) throw new ApiError(503, "Agent password store is not configured");
        // 一律用**身份名**做键：`:name` 可能是显示名别名（命名空间里两者都唯一，`load` 会解析回来）。
        // 用别名当键会造出第二份密码/解锁令牌——同一个 Agent，两套锁。
        const target = (await deps.agents.load(name)).name; // 404 when the Agent does not exist
        if (!(await passwords.isLocked(target))) return { locked: false, token: null };
        const data = await readJson(request);
        const password = typeof data.password === "string" ? data.password : "";
        if (!password) throw new ApiError(400, "password is required");
        if (!(await passwords.verify(target, password))) throw new ApiError(401, "密码不正确");
        const grant = locks.issue(target);
        return { locked: true, token: grant.token, expiresAt: grant.expiresAt };
      },
    },

    /**
     * Set (`password: "..."`) or clear (`password: null`) an Agent's password. Changing an already
     * locked Agent requires that Agent to be unlocked first, so knowing the old password is what
     * lets you rotate it — and clearing it revokes every outstanding unlock token.
     */
    {
      method: "POST",
      path: "/api/agents/:name/password",
      handler: async ({ request, url, params }) => {
        const name = params.name!;
        const passwords = deps.agentPasswords;
        const locks = deps.agentLocks;
        if (!passwords || !locks) throw new ApiError(503, "Agent password store is not configured");
        const target = (await deps.agents.load(name)).name;
        const data = await readJson(request);
        const raw = data.password;
        if (raw !== null && typeof raw !== "string") throw new ApiError(400, "password must be a string or null");
        const password = typeof raw === "string" ? raw : null;
        if (password !== null && password.length === 0) throw new ApiError(400, "password must not be empty (send null to clear it)");
        if (password !== null && password.length > 128) throw new ApiError(400, "password must be at most 128 characters");
        if ((await passwords.isLocked(target)) && !locks.isUnlocked(target, request, url)) throw new ApiError(401, "请先解锁该智能体再修改密码");
        await passwords.set(target, password);
        if (password === null) locks.revoke(target);
        return { locked: password !== null };
      },
    },

    {
      method: "DELETE",
      path: "/api/agents/:name",
      handler: async ({ params, url }) => {
        const name = params.name!;
        const agent = await deps.agents.load(name);
        const sessions = await deps.sessions.list(agent.name);
        const running = sessions.filter((session) => session.executionStatus === "running");
        /**
         * 「正在跑」要**先说清楚，再动手**。
         *
         * 以前这里不做区分，直接 abort 掉活动会话再删目录：用户在列表里误点一下，另一头正在干的活
         * 就被静默中断了；而在 Windows 上子进程还没退完，目录删到一半回 EBUSY，用户看到的是一句
         * 系统错误而不是「这个智能体还有任务在跑」。
         *
         * 所以默认不删，回 409 + `code: AGENT_RUNNING`，界面弹一句「还有 N 个任务在跑，删除会先
         * 中断它们」；用户确认后带 `?force=1` 再来，才真的中断并删除。
         */
        if (running.length && !queryFlag(url, "force", false)) {
          throw new ApiError(
            409,
            `智能体「${agent.displayName ?? agent.name}」还有 ${running.length} 个任务正在运行。删除会先中断它们，它的定时任务会一并删除，工作区也会从磁盘移除、不可撤销。`,
            "AGENT_RUNNING",
            { running: running.length },
          );
        }
        for (const session of sessions) {
          if (session.status === "active" || session.executionStatus === "running") await deps.sessions.abort(session.id).catch(() => undefined);
        }
        await deps.agents.remove(agent.name);
        // 密码按**身份名**存在 `<agentsRoot>/.platform/passwords.json`（不在工作区里，删目录带不走）：
        // 不清掉的话，同名重建的新 Agent 一出生就锁着，而且只有那个人早已忘掉的旧密码能解——
        // 解锁需要旧密码、连密码接口自己都要求先解锁，DELETE 又被锁拦住，界面上无路可走。
        await deps.agentPasswords?.set(agent.name, null).catch(() => undefined);
        deps.agentLocks?.revoke(agent.name);
        // 展示层元数据（展示名/分组/背景图）平台所有，Agent 没了就一并清掉——否则同名重建会继承旧外观。
        await deps.agentUi?.removeAgent(agent.name).catch(() => undefined);
        // 定时任务的定义在**平台级** `runtime/schedules.json`（按身份名存），删目录带不走它：
        // 不清的话 cron 一到就报「智能体不存在」，而作业永远不摘（`maxRuns` 默认 0 = 不限），
        // 界面上那条任务还在，用户得自己想到去删（2026-11-07 review P2）。
        const orphanTasks = await deps.scheduleStore.list(agent.name).catch(() => []);
        for (const task of orphanTasks) await deps.scheduleStore.remove(task.id).catch(() => undefined);
        if (orphanTasks.length) {
          await deps.scheduleState.prune((await deps.scheduleStore.list()).map((task) => task.id)).catch(() => undefined);
          await deps.scheduler.reconcile().catch(() => undefined);
        }
        return { deleted: agent.name, ...(orphanTasks.length ? { schedulesRemoved: orphanTasks.length } : {}) };
      },
    },

    {
      /** 更新描述：写 `manifest.yaml` 并单独提交（随 fork/导出走）。锁定 Agent 由锁统一拦截。 */
      method: "POST",
      path: "/api/agents/:name/description",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        if (typeof data.description !== "string") throw new ApiError(400, "description must be a string");
        return deps.agents.setDescription(params.name!, data.description.trim());
      },
    },

    { method: "GET", path: "/api/agents/:name/revision", handler: ({ params }) => deps.agents.currentRevision(params.name!) },

    /*
     * 面板（`panels/<id>/`）：Agent 写给用户**看**的第二块屏（设计 32）。
     *
     * 全部只读：面板由 Agent 用文件工具自己写，平台不提供任何写盘通道——否则界面就成了「能改服务器」的
     * 一条越权面，而 Agent 本来就能写自己的工作区。
     *
     * 响应的 CSP 是**同源沙箱**（`panelCsp()`），所以面板能用兄弟文件（`style.css` / `app.js` /
     * `data.json`），同时加载不了任何远程脚本。XFO 要摘掉：全局 `x-frame-options: DENY` 会把 iframe 整条拦。
     */
    {
      /** 列表：抽屉的「面板」下拉与空态网格。2s 轮询走这里，所以只 stat、不统计体积。 */
      method: "GET", path: "/api/agents/:name/panels",
      handler: async ({ params }) => {
        const agent = await deps.agents.load(params.name!);
        return listPanels(agent.root);
      },
    },
    {
      /** 详情：文件清单 + 体积（打开面板时取一次）。 */
      method: "GET", path: "/api/agents/:name/panels/:panel",
      handler: async ({ params }) => {
        const agent = await deps.agents.load(params.name!);
        const panel = await readPanel(agent.root, params.panel!);
        if (!panel) throw new ApiError(404, "面板不存在");
        if ("error" in panel) throw new ApiError(422, panel.error);
        return panel;
      },
    },
    {
      /**
       * 面板读**工作区里**的其它文件（成片、文章正文、日志……）。
       *
       * 必须注册在 `:file` **之前**：`asset` 是字面量段，但两份模式都是六段，注册顺序决定了谁先匹配——
       * 面板里真有一个叫 `asset` 的文件时，这条通道优先，那个文件改用详情里的文件名列表判断。
       */
      method: "GET", path: "/api/agents/:name/panels/:panel/asset", raw: true,
      handler: async ({ request, params, url }, response) => {
        const agent = await deps.agents.load(params.name!);
        const resolved = await resolveWorkspaceAsset(agent.root, url.searchParams.get("path") ?? "");
        if (!resolved.ok) throw new ApiError(resolved.status, resolved.message);
        await streamWorkspaceFile(request, response!, resolved.full, resolved.size, resolved.mtimeMs, path.basename(resolved.full));
      },
    },
    {
      /** 面板目录里的文件（入口、样式、脚本、数据）。 */
      method: "GET", path: "/api/agents/:name/panels/:panel/:file", raw: true,
      handler: async ({ request, params }, response) => {
        const agent = await deps.agents.load(params.name!);
        const resolved = await resolvePanelFile(agent.root, params.panel!, params.file!);
        if (!resolved.ok) throw new ApiError(resolved.status, resolved.message);
        await streamWorkspaceFile(request, response!, resolved.full, resolved.size, resolved.mtimeMs, params.file!);
      },
    },

    {
      method: "POST",
      path: "/api/agents",
      status: 201,
      handler: async ({ request }) => {
        const data = await readJson(request);
        if (typeof data.name !== "string" || !data.name.trim()) throw new ApiError(400, "name is required");
        const name = data.name.trim();
        const description = typeof data.description === "string" ? data.description.trim() : "";
        const goal = typeof data.goal === "string" && data.goal.trim() ? data.goal.trim() : description || `构建一个“${name}”领域的 Agent`;
        // 计划在**建之前**就谈过了：`create-agent` Skill 在用户认可后把整份计划带回来，新 Agent 拿到的是
        // 「照这个执行」。为空 = 老路径（按钮创建：先建工作区，再在新会话里谈计划），行为不变。
        const approvedPlan = typeof data.approvedPlan === "string" ? data.approvedPlan.trim() : "";
        // 显示名是可选的一次填清：不给 = 历史行为（显示名等于身份名），给了就与身份名一起查重。
        // 类型不对直接 400，不要 `String()` 硬转——`{displayName:{}}` 会变成一个叫 `[object Object]` 的名字。
        if (data.displayName !== undefined && data.displayName !== null && typeof data.displayName !== "string") {
          throw new ApiError(400, "displayName must be a string when provided");
        }
        const displayName = typeof data.displayName === "string" ? data.displayName.trim() : undefined;
        const runtime = parseRuntimePreference(data.runtime);
        // 运行时不存在时以前照建：工作区落盘、HTTP 201，第一个回合才在会话里报错，用户以为建成了。
        // 工作流那边对同一件事是硬 400（2026-11-07 review P2）。
        if (runtime && !deps.runtimes.has(runtime.provider)) {
          throw new ApiError(400, `找不到运行时「${runtime.provider}」，请先在「模型连接」里确认它已接入；换个运行时或去掉这一段再建`);
        }
        const agent = await deps.agents.create({ name, description, runtime, ...(displayName ? { displayName } : {}) });
        const successCriteria = normalizeCriteria(data.successCriteria, goal);
        // 往下**全部是「开局」**：建会话、取技能、发第一句话。它们任何一个失败都不能把一次已经
        // 落地的创建变成「创建智能体失败」——2026-11-07 实测过这条路：工作区与首个提交都在，用户
        // 却收到一句报错，回头再建一次又撞「名字已被占用」。开局失败只降级：日志留痕，界面上照常
        // 打开这个 Agent（会话列表是懒的，用户在对话框里说句话就有会话）。
        let sessionId: string | undefined;
        try {
          const session = await deps.sessions.create({
            agent: agent.name,
            agentRoot: agent.root,
            agentRevision: agent.revision,
            runtime: agent.runtime?.provider ?? deps.runtimeProfile.provider,
            model: agent.runtime?.model ?? deps.runtimeProfile.model,
            ...(agent.runtime?.permissions ? { permissions: agent.runtime.permissions } : {}),
          });
          sessionId = session.id;
          // 新建 Agent 走自进化的 Skill 路径：不自动起工作流（那会先跑 understand/diagnose，用户看到的
          // 第一屏是诊断报告而不是创建计划）。直接把用户要求交给新 Agent，让它用 `create-agent` skill
          // 先给一份简短创建计划，在对话框里多轮讨论、等用户认可后再落地。取不到这条 skill（或清单读不
          // 出来）时退回更一般的说法，别把创建卡死。
          const canOnboard = await listSkills(agent).then((skills) => skills.includes(ONBOARDING_SKILL)).catch(() => false);
          const instruction = approvedPlan
            ? [
                "下面这份创建计划已经与用户逐条确认过（认可之后平台才建的这个工作区）。直接执行它：",
                approvedPlan,
                "",
                "执行口径：按计划改你自己的资产（身份 / 能力 / 知识 / 记忆 / 流程），每改一处都要有可跑的验证，然后提交；只做计划里写的范围。计划里没写清的细节自己判断，不要再回头跟用户要一遍计划认可。",
                // 计划里通常第 1 条就是身份，但「改 agent.md」在硬规则里写着要人类批准——2026-11-14 实测
                // `avatar-designer` 因此一字未改（`git log -- agent.md` 只有建仓那一条），四个技能都搭完了、
                // 身份段还是元智能体。所以这里把授权说清，别让它把「批准」理解成要再问一轮。
                "第一件事：把 `agent.md` 的 `## Identity` 换成计划里那条身份（那是平台占位）。用户认可这份计划时，这段授权就已经给了，不用再问一遍；计划之外的定位改动才需要人类批准。",
              ].join("\n")
            : canOnboard
              ? `请用 ${ONBOARDING_SKILL} skill：先根据需求快速给出简洁的「创建计划」，在对话框里与我讨论，我认可后再动手。`
              : "请先根据需求给出简洁的计划，在对话框里与我讨论，我认可后再动手。";
          // 「你是谁」放在第一句，且先于任务本身。新 Agent 的 `agent.md` 是从 meta-agent 逐字继承来的
          // **元智能体人设**（「创建 Agent 是我的本职 → 调 fork 接口建工作区」），而它的 cwd 就是平台刚
          // 建好的这个工作区。身份只活在继承资产里、又与处境矛盾时，它会把「建 Agent」继续当成自己的
          // 本职——2026-10-28 实测：用户说「名字改一下」，它照人设又 fork 了一个，一次创建意图留下两个
          // 工作区。它不是判断错，是没人告诉它它是谁。
          // 每轮注入（`injection.ts` 的 `identitySection`）接着说同一件事，这里负责让**第一句话**就是事实。
          const identity = [
            `你是「${agent.name}」，工作区就是当前目录 \`${agent.root}\`——平台按需求刚建好它并初始化了 git，你已经站在里面。`,
            `落地 = 让这个工作区符合你认可的计划，不是再造一个工作区；名字要改就改显示名（\`POST /api/agent-ui/agents/${agent.name}\`），目录名是身份。`,
          ].join("\n");
          await deps.sessions.startSend(session.id, `${identity}\n\n${goal}\n\n成功标准：${successCriteria.join("；")}\n\n${instruction}`);
          // 发起创建的一端常常不是浏览器（另一个 Agent 用 HTTP 建），它替不了用户切页面：推一条
          // 「去这个会话」，前端据此跳转。按钮那条路本来就自己 openTab，多一条也无害。
          publishAgentFocus({ agent: agent.name, sessionId: session.id });
        } catch (error) {
          // 不是“没建成”：那个 Agent 已经能用。警告里带上原因，排障时不用再猜。
          console.warn(`[warn] 智能体「${agent.name}」已创建，但开局会话没起来：${error instanceof Error ? error.message : String(error)}（不影响使用，在它的对话框里发一句话即可）`);
        }
        return sessionId ? { ...agent, sessionId } : agent;
      },
    },

    {
      method: "POST",
      path: "/api/agents/:name/runtime",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        if (data.runtime === null || data.runtime === undefined) {
          return deps.agents.setRuntime(params.name!, undefined);
        }
        return deps.agents.setRuntime(params.name!, parseRuntimePreference(data.runtime));
      },
    },

    {
      method: "POST",
      path: "/api/agents/:name/fork",
      status: 201,
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        if (typeof data.name !== "string" || !data.name.trim()) throw new ApiError(400, "name is required");
        if (data.revision !== undefined && (typeof data.revision !== "string" || !data.revision.trim())) throw new ApiError(400, "revision must be a non-empty string when provided");
        return deps.agents.fork(params.name!, {
          name: data.name.trim(),
          description: typeof data.description === "string" ? data.description : undefined,
          sourceRevision: typeof data.revision === "string" ? data.revision.trim() : undefined,
          assets: parseAssetGroups(data.assets),
        });
      },
    },
  ];
}

/**
 * Boolean query flag. Only an explicit `0` / `false` turns it off — absent or anything else means
 * "on", which keeps the default (full package) when an older client omits the parameter entirely.
 */
function queryFlag(url: URL, key: string, fallback: boolean): boolean {
  const raw = url.searchParams.get(key);
  if (raw === null) return fallback;
  return raw !== "0" && raw.toLowerCase() !== "false";
}

/** Fork asset groups the API accepts; mirrored by the UI. Unknown values are a 400, not silently ignored. */
const ASSET_GROUPS: readonly AgentAssetGroup[] = ["skills", "knowledge", "workflows", "scripts", "memory"];

/**
 * Parse the fork body's `assets`.
 *
 * `undefined` (field absent) means "inherit all" and is passed through as such — that keeps every
 * older client hitting the historic behaviour, which copies the versioned groups and nothing
 * personal (`memory/`). An explicit `[]` means "inherit no optional group"
 * (the child keeps only agent.md + skills/self-improve). Duplicates are collapsed; order is kept.
 */
function parseAssetGroups(value: unknown): AgentAssetGroup[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new ApiError(400, "assets must be an array");
  const groups: AgentAssetGroup[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !(ASSET_GROUPS as readonly string[]).includes(item)) {
      throw new ApiError(400, `assets must be a subset of: ${ASSET_GROUPS.join(", ")}`);
    }
    if (!groups.includes(item as AgentAssetGroup)) groups.push(item as AgentAssetGroup);
  }
  return groups;
}

function normalizeCriteria(value: unknown, goal: string): string[] {
  if (Array.isArray(value)) {
    const criteria = value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
    if (criteria.length) return criteria;
  }
  return [`能够稳定完成目标：${goal}`];
}

/**
 * Agent owns only a runtime/model preference.
 * Connection details (Base URL/API key/provider discovery) stay in the platform/runtime layer.
 */
function parseRuntimePreference(value: unknown): AgentRuntimeConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") throw new ApiError(400, "runtime must be an object");
  const runtime = value as Record<string, unknown>;
  if (typeof runtime.provider !== "string" || !runtime.provider.trim()) {
    throw new ApiError(400, "runtime.provider is required");
  }

  const model = runtime.model;
  if (model !== undefined && model !== null && typeof model !== "string") {
    throw new ApiError(400, "runtime.model must be a string");
  }

  return {
    provider: runtime.provider.trim(),
    model: typeof model === "string" ? model.trim() || undefined : undefined,
    ...(parsePermissions(runtime.permissions) ? { permissions: parsePermissions(runtime.permissions) } : {}),
  };
}

function parsePermissions(value: unknown): AgentRuntimeConfig["permissions"] {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") throw new ApiError(400, "runtime.permissions must be an object");
  const input = value as Record<string, unknown>;
  // Trimmed like the sibling `provider` / `model`: a preset pasted from a file or config generator
  // with a trailing space is the same preset, not a 400.
  const preset = typeof input.preset === "string" ? input.preset.trim() : undefined;
  if (!isPermissionPreset(preset)) {
    throw new ApiError(400, `runtime.permissions.preset must be one of: ${PERMISSION_PRESETS.join(", ")}`);
  }
  const approval = input.approval === undefined ? "never" : input.approval;
  if (approval !== "ask" && approval !== "never") throw new ApiError(400, "runtime.permissions.approval must be ask or never");
  return { preset, approval };
}

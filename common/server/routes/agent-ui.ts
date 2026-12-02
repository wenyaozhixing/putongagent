import { mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { imageExtensionFor, imageMime, normalizeAppearanceKey, normalizeGroupName, type AgentUiData, type AgentUiEntry } from "../../engine/agent/ui-store.js";
import { manifestDisplayName } from "../../engine/agent/names.js";
import type { Agent } from "../../engine/agent/types.js";
import { streamRequestToFile } from "../attachments.js";
import { ApiError, readJson, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";

/** 背景图上限。展示用图片，不需要更大。 */
const MAX_BACKGROUND_BYTES = 5 * 1024 * 1024;

export function createAgentUiRoutes(deps: ApiDependencies): Route[] {
  const storeOf = () => {
    if (!deps.agentUi) throw new ApiError(503, "Agent UI store is not configured");
    return deps.agentUi;
  };
  const backgroundUrl = (file: string): string => `/api/agent-ui/backgrounds/${encodeURIComponent(file)}`;
  /**
   * 排序用的时间戳：`createdAt`（工作区目录创建时间）与 `lastActiveAt`（最近一次会话写入）。
   * 都是「列表怎么排」的展示层派生数据，不是 Agent 资产；任一取不到就缺席（前端回退）。
   */
  const stats = async (agents: Agent[]): Promise<{ createdAt: Record<string, number>; activity: Record<string, number> }> => {
    // 把手上这份列表直接交给「最近使用时间」：不传的话它会自己再 `list()` 一遍，把 37 个 Agent
    // 的 manifest + 版本号全部重读（机器忙时实测 250–500ms，全部是重复劳动）。
    const owners = agents.map((agent) => ({ name: agent.name, root: agent.root }));
    const lastActivity = typeof deps.sessions.lastActivityByAgent === "function"
      ? await deps.sessions.lastActivityByAgent(owners).catch(() => new Map<string, number>())
      : new Map<string, number>();
    const createdAt: Record<string, number> = {};
    await Promise.all(agents.map(async (agent) => {
      try { const info = await stat(agent.root); createdAt[agent.name] = info.birthtimeMs || info.mtimeMs; } catch { /* 目录缺失：跳过，排序回退名称 */ }
    }));
    return { createdAt, activity: Object.fromEntries(lastActivity) };
  };
  /**
   * 一个 Agent 的展示视图。
   *
   * 显示名只来自 **Agent 自己的资产**（`manifest.display_name`）——它要随 fork/导出走。
   * 平台侧 `agent-ui.json` 里老版本存的那份**不再参与显示**：它在导出/换机时丢失，而且查重读不到它，
   * 留着就是「界面叫一个名、命名空间里根本没这个名字」的双源漏洞。启动时由
   * `migrateLegacyDisplayNames()` 把它搬进 manifest 后删掉。
   */
  const displayNameOf = (agent: Agent): string | null => manifestDisplayName(agent.manifest);
  const view = async (data: AgentUiData) => {
    const agents = await deps.agents.list();
    const byName = new Map(agents.map((agent) => [agent.name, agent]));
    return {
      ...(await stats(agents)),
      groups: [...data.groups].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)),
      membership: data.membership,
      // 只回那些「有展示设置且 Agent 还在」的条目：删掉 Agent 后残留的样式/分组不回来。
      agents: Object.fromEntries(Object.entries(data.agents)
        .filter(([name]) => byName.has(name))
        .map(([name, entry]) => [name, entryView(entry, displayNameOf(byName.get(name)!))])),
    };
  };
  const entryView = (entry: AgentUiEntry | undefined, displayName: string | null) => ({
    displayName,
    background: entry?.background ? { file: entry.background, url: backgroundUrl(entry.background) } : null,
    // `icon` 保留在响应里是给旧界面读的：与 `mascot` 同值，两边都发。
    icon: entry?.icon ?? entry?.mascot ?? null,
    mascot: entry?.mascot ?? entry?.icon ?? null,
    placement: entry?.placement ?? null,
    color: entry?.color ?? null,
  });

  return [
    {
      method: "GET",
      path: "/api/agent-ui",
      handler: async () => view(await storeOf().read()),
    },

    {
      /**
       * 改显示名。写的是 **Agent 的 `manifest.yaml`**（随 fork/导出走），不是平台展示元数据；
       * 提交只包含这一个文件，所以 Agent 工作区里其它未提交的改动不会被顺手带进历史。
       * 重名（含与别人身份名撞）返回 409。
       */
      method: "POST",
      path: "/api/agent-ui/agents/:name",
      handler: async ({ request, params }) => {
        const name = params.name!;
        const data = await readJson(request);
        if (data.displayName !== null && typeof data.displayName !== "string") throw new ApiError(400, "displayName must be a string or null");
        const agent = await deps.agents.setDisplayName(name, data.displayName === null ? null : String(data.displayName));
        // 老版本的显示名存在平台侧的 `agent-ui.json`：用户一旦改名/清空就必须把它一起抹掉。
        // 否则「清空」在存量 Agent 上会返回 200 而名字纹丝不动——manifest 是空的，平台侧那个旧值
        // 继续顶着，"清空"变成了没人能完成的动作。键用**身份名**：`name` 可能是显示名别名。
        const store = storeOf();
        await store.clearDisplayName(agent.name);
        const entry = (await store.read()).agents[agent.name];
        return entryView(entry, displayNameOf(agent));
      },
    },

    {
      // 卡片外观（左上角图标 / 颜色）。PUT 语义上就是「整份覆盖」，所以缺省的字段按 null 处理，
      // 界面每次都会把两项一起发上来。
      method: "POST",
      path: "/api/agent-ui/agents/:name/appearance",
      handler: async ({ request, params }) => {
        const name = params.name!;
        await deps.agents.load(name);
        const agent = await deps.agents.load(name);
        const data = await readJson(request);
        let mascot: string | null;
        let placement: string | null;
        let color: string | null;
        let legacyIcon: string | null;
        try {
          // 新字段 `mascot` 优先；只发 `icon` 的旧界面照旧能设。清空时两者都按 null 处理。
          mascot = normalizeAppearanceKey(data.mascot ?? data.icon, "形象");
          legacyIcon = normalizeAppearanceKey(data.icon, "图标");
          // 落点只认有值的 key；空 = 回退默认（`icon`），与"没设过"同义。
          placement = data.placement === undefined ? null : normalizeAppearanceKey(data.placement, "落点");
          color = normalizeAppearanceKey(data.color, "颜色");
        } catch (error) {
          throw new ApiError(400, error instanceof Error ? error.message : String(error));
        }
        const entry = await storeOf().setAppearance(agent.name, {
          mascot: data.mascot !== undefined || data.icon !== undefined ? mascot : undefined,
          icon: data.icon !== undefined ? legacyIcon : undefined,
          placement: data.placement !== undefined ? placement : undefined,
          color,
        });
        return entryView(entry, displayNameOf(agent));
      },
    },

    {
      method: "POST",
      path: "/api/agent-ui/agents/:name/background",
      handler: async ({ request, params }) => {
        const name = params.name!;
        const agent = await deps.agents.load(name);
        const store = storeOf();
        await mkdir(store.backgroundsDir, { recursive: true });
        const temp = path.join(store.backgroundsDir, `.upload-${randomUUID()}.tmp`);
        await streamRequestToFile(request, temp, MAX_BACKGROUND_BYTES, "背景图");
        let ext: ReturnType<typeof imageExtensionFor>;
        try {
          const handle = await open(temp, "r");
          try {
            const buffer = Buffer.alloc(16);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            ext = imageExtensionFor(buffer.subarray(0, bytesRead));
          } finally {
            await handle.close();
          }
          if (!ext) throw new ApiError(400, "只支持 PNG / JPEG / WebP / GIF 图片");
        } catch (error) {
          await rm(temp, { force: true });
          throw error;
        }
        const file = await store.commitBackground(temp, ext);
        const entry = await store.setBackground(agent.name, file);
        return entryView(entry, displayNameOf(agent));
      },
    },

    {
      method: "DELETE",
      path: "/api/agent-ui/agents/:name/background",
      handler: async ({ params }) => {
        const name = params.name!;
        const agent = await deps.agents.load(name);
        const entry = await storeOf().setBackground(agent.name, null);
        return entryView(entry, displayNameOf(agent));
      },
    },

    {
      method: "GET",
      path: "/api/agent-ui/backgrounds/:file",
      raw: true,
      handler: async ({ params }, response) => {
        const file = params.file!;
        const full = storeOf().backgroundPath(file);
        if (!full) throw new ApiError(400, "invalid file name");
        const res = response!;
        res.writeHead(200, { "content-type": imageMime(path.extname(file).slice(1)), "cache-control": "public, max-age=31536000, immutable" });
        const { createReadStream } = await import("node:fs");
        createReadStream(full).on("error", () => {
          if (!res.headersSent) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "Not found" })); }
          else res.end();
        }).pipe(res);
      },
    },

    {
      method: "POST",
      path: "/api/agent-ui/groups",
      handler: async ({ request }) => {
        const data = await readJson(request);
        let name: string;
        try { name = normalizeGroupName(data.name); } catch (error) { throw new ApiError(400, error instanceof Error ? error.message : String(error)); }
        try { return await storeOf().createGroup(name); } catch (error) { throw new ApiError(409, error instanceof Error ? error.message : String(error)); }
      },
    },

    {
      /**
       * 改一个分组：`{ name }` 改名、`{ hidden }` 隐藏/显示，两个都给就一起改。
       * 隐藏只是「页签条上不占位」，组与成员关系都不动——想彻底去掉用 DELETE。
       */
      method: "PATCH",
      path: "/api/agent-ui/groups/:id",
      handler: async ({ request, params }) => {
        const data = await readJson(request);
        if (data.name === undefined && data.hidden === undefined) throw new ApiError(400, "name 或 hidden 至少要给一个");
        if (data.hidden !== undefined && typeof data.hidden !== "boolean") throw new ApiError(400, "hidden must be a boolean");
        // 组不存在 → 404；重名 → 409。store 两种都抛 Error，靠先查存在性区分（否则「找不到」会被吞成 409）。
        if (!(await storeOf().read()).groups.some((group) => group.id === params.id)) throw new ApiError(404, "分组不存在");
        const store = storeOf();
        let group = data.hidden === undefined ? undefined : await store.setGroupHidden(params.id!, data.hidden === true);
        if (data.name !== undefined) {
          let name: string;
          try { name = normalizeGroupName(data.name); } catch (error) { throw new ApiError(400, error instanceof Error ? error.message : String(error)); }
          try { group = await store.renameGroup(params.id!, name); } catch (error) { throw new ApiError(409, error instanceof Error ? error.message : String(error)); }
        }
        return group;
      },
    },

    {
      method: "DELETE",
      path: "/api/agent-ui/groups/:id",
      handler: async ({ params }) => {
        await storeOf().deleteGroup(params.id!);
        return { deleted: params.id! };
      },
    },

    {
      /**
       * 成员关系写入。有两种用法：
       * - `{ agent, groupId, action }`：`action` 为 `add`（缺省）/ `remove`，只动这一组；
       * - `{ agent, groupId: null }`：退出**所有**组（旧的「移出分组」）。
       * Agent 可以同时在多个组——组只是页签标签，不是文件夹。
       */
      method: "POST",
      path: "/api/agent-ui/membership",
      handler: async ({ request }) => {
        const data = await readJson(request);
        if (typeof data.agent !== "string" || !data.agent.trim()) throw new ApiError(400, "agent is required");
        // 只认 string（非空）/ null：空串是坏请求，不能当成「移出分组」静默通过。
        if (data.groupId !== null && (typeof data.groupId !== "string" || !data.groupId)) throw new ApiError(400, "groupId must be a non-empty string or null");
        const action = data.action === undefined ? "add" : data.action;
        if (action !== "add" && action !== "remove") throw new ApiError(400, "action must be add or remove");
        const agent = (await deps.agents.load(data.agent.trim())).name;
        const store = storeOf();
        try {
          if (data.groupId === null) await store.setMembership(agent, null);
          else if (action === "remove") await store.removeMembership(agent, String(data.groupId));
          else await store.addMembership(agent, String(data.groupId));
        } catch (error) { throw new ApiError(400, error instanceof Error ? error.message : String(error)); }
        return view(await store.read());
      },
    },

    {
      /**
       * 速查：某个 Agent 在哪些组、这些组里还有谁。
       *
       * 分组是**平台 UI 的元数据**，不在 Agent 工作区里（不随 fork/导出走），所以 Agent 自己读文件
       * 是找不到的；这个只读接口（以及 `cli/groups.ts` 的等价 CLI）就是它唯一的自查入口。
       */
      method: "GET",
      path: "/api/agent-ui/agents/:name/groups",
      handler: async ({ params }) => {
        const agent = (await deps.agents.load(params.name!)).name;
        const data = await storeOf().read();
        const ids = data.membership[agent] ?? [];
        const agents = await deps.agents.list();
        const labelOf = new Map(agents.map((item) => [item.name, manifestDisplayName(item.manifest)]));
        return {
          agent,
          displayName: labelOf.get(agent) ?? null,
          groups: data.groups
            .filter((group) => ids.includes(group.id))
            .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
            .map((group) => ({
              id: group.id,
              name: group.name,
              members: Object.entries(data.membership)
                .filter(([, memberIds]) => memberIds.includes(group.id))
                .map(([member]) => ({ name: member, displayName: labelOf.get(member) ?? null }))
                .sort((a, b) => a.name.localeCompare(b.name)),
            })),
        };
      },
    },
  ];
}

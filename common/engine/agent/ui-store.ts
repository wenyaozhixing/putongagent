import { mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic, withLockRetry } from "./atomic-write.js";

/**
 * 展示层元数据（分组 / 展示名 / 背景图）——**平台所有，不进 Agent 工作区**。
 *
 * 它们是「怎么看这些 Agent」，不是 Agent 自己的一部分：写进平台 `runtimeRoot`，既不随 fork/导出
 * 走，也不会因为换一张背景图就让 Agent 的工作区变脏（脏工作区挡 fork / export）。
 * 描述不在这里——描述是 Agent 自己的信息，仍写 `manifest.yaml`（见 AgentRepository.setDescription）。
 */
export interface AgentUiGroup {
  id: string;
  name: string;
  order: number;
  /**
   * 隐藏 = 目录页签条上不显示这个组，但**组本身和成员关系都留着**（「暂时收起来」，随时可恢复）。
   * 与「删除」的区别很硬：删除会连成员关系一起抹掉且不可逆，隐藏只是不占位。
   */
  hidden?: boolean;
}

export interface AgentUiEntry {
  /**
   * @deprecated 显示名已经住进 Agent 自己的资产（`.agent/manifest.yaml` 的 `display_name`），因为它要
   * 随 fork/导出/换机一起走，而平台侧的元数据不行。这里只保留**读**：老版本存下来的值在升级后照常显示，
   * 一旦通过接口改名就以 manifest 为准（路由层 `displayNameOf()` 做优先回退）。新代码不要再写它。
   */
  displayName?: string;
  /** 背景图文件名（位于 `agent-ui/backgrounds/`）；文件名唯一，天然做缓存失效。 */
  background?: string;
  /**
   * 形象 key 的**旧字段名**：与 `mascot` 同义。保留它是为了让老版本读得懂、也让回退到旧版本时设置不丢；
   * 新代码只写 `mascot`，读到只有 `icon` 的条目按 `mascot` 处理（见 `setAppearance`）。
   */
  icon?: string;
  /** 形象 key：画哪一只（清单在界面 `agents/mascots/`，服务端不认识具体值，只校验形状）。 */
  mascot?: string;
  /** 形象落点 key：画在哪（`icon` = 身份方块里，`card` = 整张卡当画布）。空 = `icon`。 */
  placement?: string;
  /** 卡片左上角的颜色预设 key；空 = 按名称哈希挑一个稳定族色。 */
  color?: string;
}

export interface AgentUiData {
  groups: AgentUiGroup[];
  agents: Record<string, AgentUiEntry>;
  /**
   * Agent 名 → 组 id 列表。**一个 Agent 可以同时在多个组**（组只是页签标签，不是文件夹）。
   * 空数组不落盘；老版本存的是单个字符串，读取时归一成数组（见 `coerce()`），所以旧数据不用迁移。
   */
  membership: Record<string, string[]>;
}

function emptyData(): AgentUiData {
  return { groups: [], agents: {}, membership: {} };
}

/** 组名去空白后 1–40 字符。空/超长由路由翻成 400。 */
export function normalizeGroupName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) throw new Error("分组名不能为空");
  if (name.length > 40) throw new Error("分组名不能超过 40 个字符");
  return name;
}

/**
 * 从字节头部认出图片类型。上传口子只认这四种光栅格式——扩展名/Content-Type 都是客户端说了算，
 * 魔数才是文件自己说了算。返回 `null` 表示不是受支持的图片。
 */
export function imageExtensionFor(bytes: Buffer): "png" | "jpg" | "webp" | "gif" | null {
  const ascii = (start: number, end: number): string => bytes.subarray(start, end).toString("latin1");
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 6 && ascii(0, 4) === "GIF8") return "gif";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  return null;
}

export function imageMime(ext: string): string {
  if (ext === "png") return "image/png";
  if (ext === "jpg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  return "application/octet-stream";
}

/**
 * 外观预设 key：只接受小写字母/数字/连字符。这里**不校验是不是预设里那几个**——预设清单是界面知识，
 * 服务端多存一个未知 key 无害（界面认不出就回退默认），但绝不能让它变成任意字符串塞进 JSON。
 */
const APPEARANCE_KEY = /^[a-z][a-z0-9-]{0,23}$/;

export function normalizeAppearanceKey(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  const key = typeof value === "string" ? value.trim() : "";
  if (!key) return null;
  if (!APPEARANCE_KEY.test(key)) throw new Error(`${field} 取值不合法`);
  return key;
}

/** 背景图文件名只允许安全字符，且必须是单段路径——防 `../` 穿越。 */
export function isSafeBackgroundFile(file: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file) && path.basename(file) === file;
}

/**
 * 文件版展示元数据：`<runtimeRoot>/agent-ui.json` + `<runtimeRoot>/agent-ui/backgrounds/`。
 *
 * 读宽松（缺失/损坏回退到空，绝不抛——界面永远能起来）；写则是 **temp+rename 原子写 + 进程内串行
 * 队列**：建组/改名、移组、改展示名、上传背景都会并发触发，裸 `writeFile` 既可能丢更新，也可能
 * 留下半截 JSON。
 */
export class AgentUiStore {
  private readonly file: string;
  readonly backgroundsDir: string;
  /** 串行化所有读-改-写，避免两次并发写互相覆盖。 */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.file = path.join(root, "agent-ui.json");
    this.backgroundsDir = path.join(root, "agent-ui", "backgrounds");
  }

  async read(): Promise<AgentUiData> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.file, "utf8"));
    } catch {
      return emptyData();
    }
    return coerce(parsed);
  }

  /** 该组的成员 Agent 名（用于锁校验：改组会影响这些 Agent）。 */
  async groupMembers(groupId: string): Promise<string[]> {
    const data = await this.read();
    return Object.entries(data.membership).filter(([, ids]) => ids.includes(groupId)).map(([agent]) => agent);
  }

  // 这里**没有** `setDisplayName`：显示名只有一个写入点（`AgentRepository.setDisplayName()`，
  // 走查重 + 写 manifest + 单文件提交）。曾经这个 store 也能写，于是存在一条绕过唯一性校验和
  // 32 字上限的暗路——界面上显示的名字与查重认的名字从此有两套。旧值只由启动迁移搬走后删除。

  /**
   * 抹掉老版本存在平台侧的显示名（升级迁移用）：用户一改名或清空就调用，别让旧值顶回来。
   *
   * 只删 `displayName` 一项，背景图/图标/颜色不动（它们是货真价实的平台侧展示元数据）。
   */
  async clearDisplayName(name: string): Promise<void> {
    await this.mutate((data) => {
      const entry = data.agents[name];
      if (!entry?.displayName) return;
      delete entry.displayName;
      storeEntry(data, name, entry);
    });
  }

  /**
   * 设置卡片外观（形象 / 落点 / 颜色）；`undefined` = 这一项不动，`null` = 清掉回退默认。
   *
   * `icon` 仍作为入参接受，并**同时**写进 `mascot`：旧版本界面只会发 `icon`，
   * 新旧两个字段同时存在，任意方向回退都不会丢用户的形象选择。
   */
  async setAppearance(
    name: string,
    appearance: { icon?: string | null; mascot?: string | null; placement?: string | null; color?: string | null },
  ): Promise<AgentUiEntry> {
    const mascot = normalizeAppearanceKey(appearance.mascot ?? appearance.icon, "形象");
    const placement = normalizeAppearanceKey(appearance.placement, "落点");
    const color = normalizeAppearanceKey(appearance.color, "颜色");
    const writesMascot = appearance.mascot !== undefined || appearance.icon !== undefined;
    return this.mutate((data) => {
      const entry = data.agents[name] ?? {};
      if (writesMascot) {
        // 两个字段保持一致；都没了就把两个都删掉，别留一个空壳。
        if (mascot) { entry.mascot = mascot; entry.icon = mascot; }
        else { delete entry.mascot; delete entry.icon; }
      }
      if (appearance.placement !== undefined) { if (placement) entry.placement = placement; else delete entry.placement; }
      if (appearance.color !== undefined) { if (color) entry.color = color; else delete entry.color; }
      storeEntry(data, name, entry);
      return { ...entry };
    });
  }

  async setBackground(name: string, file: string | null): Promise<AgentUiEntry> {
    const previous = (await this.read()).agents[name]?.background;
    const entry = await this.mutate((data) => {
      const next = data.agents[name] ?? {};
      if (file) next.background = file; else delete next.background;
      storeEntry(data, name, next);
      return { ...next };
    });
    if (previous && previous !== file) await this.removeBackgroundFile(previous);
    return entry;
  }

  /** 新建分组；重名拒绝（路由翻成 409）。顺序取当前最大 order + 1，追加在末尾。 */
  async createGroup(name: string): Promise<AgentUiGroup> {
    return this.mutate((data) => {
      if (data.groups.some((group) => group.name === name)) throw new Error(`分组已存在：${name}`);
      const order = data.groups.reduce((max, group) => Math.max(max, group.order + 1), 0);
      const group: AgentUiGroup = { id: `g_${randomUUID()}`, name, order };
      data.groups.push(group);
      return group;
    });
  }

  /** 隐藏 / 显示一个分组。隐藏只影响页签条（界面侧过滤），数据与成员关系原样保留。 */
  async setGroupHidden(id: string, hidden: boolean): Promise<AgentUiGroup> {
    return this.mutate((data) => {
      const group = data.groups.find((item) => item.id === id);
      if (!group) throw new Error("分组不存在");
      // 落盘只写 true：`hidden: false` 与「没这个字段」是同一个意思，别在文件里留噪音。
      if (hidden) group.hidden = true; else delete group.hidden;
      return { ...group };
    });
  }

  async renameGroup(id: string, name: string): Promise<AgentUiGroup> {
    return this.mutate((data) => {
      const group = data.groups.find((item) => item.id === id);
      if (!group) throw new Error("分组不存在");
      if (data.groups.some((item) => item.id !== id && item.name === name)) throw new Error(`分组已存在：${name}`);
      group.name = name;
      return group;
    });
  }

  async deleteGroup(id: string): Promise<void> {
    await this.mutate((data) => {
      data.groups = data.groups.filter((group) => group.id !== id);
      // 成员退出这个组——删分组不该删里面的 Agent，也不该动它在别的组的成员关系。
      for (const [agent, ids] of Object.entries(data.membership)) storeMembership(data, agent, ids.filter((groupId) => groupId !== id));
    });
  }

  /** 把一个 Agent 加进某组（已在该组则不重复）；返回它现在的组 id 列表。 */
  async addMembership(agent: string, groupId: string): Promise<string[]> {
    return this.mutate((data) => {
      if (!data.groups.some((group) => group.id === groupId)) throw new Error("分组不存在");
      const ids = data.membership[agent] ?? [];
      storeMembership(data, agent, ids.includes(groupId) ? ids : [...ids, groupId]);
      return [...(data.membership[agent] ?? [])];
    });
  }

  /** 把一个 Agent 移出某组（不在该组则无操作）。 */
  async removeMembership(agent: string, groupId: string): Promise<string[]> {
    return this.mutate((data) => {
      const ids = data.membership[agent] ?? [];
      storeMembership(data, agent, ids.filter((id) => id !== groupId));
      return [...(data.membership[agent] ?? [])];
    });
  }

  /**
   * 一次性覆盖成员关系（旧接口语义）：`null` = 退出所有组，字符串 = 只属于这一组。
   * 新代码用 `addMembership` / `removeMembership`，别用这个去表达「再加一个组」。
   */
  async setMembership(agent: string, groupId: string | null): Promise<void> {
    await this.mutate((data) => {
      if (groupId && !data.groups.some((group) => group.id === groupId)) throw new Error("分组不存在");
      storeMembership(data, agent, groupId ? [groupId] : []);
    });
  }

  /** 把上传好的临时文件收编成唯一文件名，返回文件名。扩展名来自魔数校验，不信任客户端。 */
  async commitBackground(tempPath: string, ext: string): Promise<string> {
    const file = `bg_${randomUUID()}.${ext}`;
    await mkdir(this.backgroundsDir, { recursive: true });
    // 目标名每次唯一，但 Windows 上「新目录里刚落地一个文件」也会被实时扫描短暂挡住（EPERM）；
    // 退避一次比让用户重传一张图便宜（同 atomic-write.ts 的成因）。
    await withLockRetry(async () => rename(tempPath, path.join(this.backgroundsDir, file)));
    return file;
  }

  /** 绝对路径（已校验文件名安全）；非法返回 `null`。 */
  backgroundPath(file: string): string | null {
    if (!isSafeBackgroundFile(file)) return null;
    return path.join(this.backgroundsDir, file);
  }

  /** Agent 被删除时清干净：展示名、成员关系与背景图文件，避免同名重建继承旧外观。 */
  async removeAgent(agent: string): Promise<void> {
    const background = (await this.read()).agents[agent]?.background;
    await this.mutate((data) => {
      delete data.agents[agent];
      delete data.membership[agent];
    });
    if (background) await this.removeBackgroundFile(background);
  }

  private async removeBackgroundFile(file: string): Promise<void> {
    const target = this.backgroundPath(file);
    if (target) await rm(target, { force: true });
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  private mutate<T>(change: (data: AgentUiData) => T | Promise<T>): Promise<T> {
    return this.run(async () => {
      const data = await this.read();
      const result = await change(data);
      await this.write(data);
      return result;
    });
  }

  private async write(data: AgentUiData): Promise<void> {
    // 复用全仓统一原子写：临时名带 uuid、失败清理残留（自造 temp+rename 会漏这两点）。
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`);
  }
}

/** 空组成员关系不落盘：一个 Agent 不在任何组里，就不该在 `membership` 里留一个空数组。 */
function storeMembership(data: AgentUiData, agent: string, ids: string[]): void {
  if (ids.length) data.membership[agent] = ids;
  else delete data.membership[agent];
}

/** 空 entry 不落盘：只清了展示名、又没有背景图，就不该在 `agents` 里留一条空壳。 */
function storeEntry(data: AgentUiData, name: string, entry: AgentUiEntry): void {
  if (entry.displayName || entry.background || entry.mascot || entry.placement || entry.icon || entry.color) data.agents[name] = entry;
  else delete data.agents[name];
}

function coerce(parsed: unknown): AgentUiData {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyData();
  const value = parsed as Record<string, unknown>;
  const data = emptyData();
  if (Array.isArray(value.groups)) {
    const seen = new Set<string>();
    for (const item of value.groups) {
      if (!item || typeof item !== "object") continue;
      const group = item as Record<string, unknown>;
      if (typeof group.id !== "string" || typeof group.name !== "string") continue;
      // 生成的 id 一律 `g_…`（UI 拿 `all` 当「全部」哨兵）；手改文件里的重复 id / 保留 id / 空名一律丢，
      // 否则会出重复 React key、两枚页签同时高亮。
      if (!group.name.trim() || !group.id.startsWith("g_") || seen.has(group.id)) continue;
      seen.add(group.id);
      data.groups.push({
        id: group.id,
        name: group.name,
        order: typeof group.order === "number" ? group.order : 0,
        ...(group.hidden === true ? { hidden: true } : {}),
      });
    }
  }
  if (value.agents && typeof value.agents === "object" && !Array.isArray(value.agents)) {
    for (const [name, raw] of Object.entries(value.agents as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      const next: AgentUiEntry = {};
      if (typeof entry.displayName === "string" && entry.displayName.trim()) next.displayName = entry.displayName.trim();
      if (typeof entry.background === "string" && isSafeBackgroundFile(entry.background)) next.background = entry.background;
      // 手改文件里的非法外观 key 一律丢：它只会被塞进 CSS 变量与查表，坏值等于没设。
      if (typeof entry.mascot === "string" && APPEARANCE_KEY.test(entry.mascot)) next.mascot = entry.mascot;
      if (typeof entry.icon === "string" && APPEARANCE_KEY.test(entry.icon)) next.icon = entry.icon;
      // 只有 `icon` 的老条目：把它读成 `mascot`，界面因此只需要认一个字段。
      if (!next.mascot && next.icon) next.mascot = next.icon;
      if (typeof entry.placement === "string" && APPEARANCE_KEY.test(entry.placement)) next.placement = entry.placement;
      if (typeof entry.color === "string" && APPEARANCE_KEY.test(entry.color)) next.color = entry.color;
      if (next.displayName || next.background || next.mascot || next.placement || next.icon || next.color) data.agents[name] = next;
    }
  }
  // 成员关系只认存在的组：组被手改删掉后残留的 membership 直接丢弃，不让 Agent 掉进「幽灵组」。
  // 老版本存的是单个字符串（一人一组），一并认成 `[id]`——升级不需要数据迁移这一步。
  if (value.membership && typeof value.membership === "object" && !Array.isArray(value.membership)) {
    const groupIds = new Set(data.groups.map((group) => group.id));
    for (const [agent, raw] of Object.entries(value.membership as Record<string, unknown>)) {
      const list = Array.isArray(raw) ? raw : [raw];
      const ids = [...new Set(list.filter((id): id is string => typeof id === "string" && groupIds.has(id)))];
      if (ids.length) data.membership[agent] = ids;
    }
  }
  return data;
}

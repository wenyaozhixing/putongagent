import type { RuntimePermissionConfig } from "../runtime/types.js";
export interface AgentManifest {
  name: string;
  /**
   * 显示名——给人看的名字，**住在 Agent 自己的资产里**（`manifest.yaml`），随 fork/导出走。
   *
   * 空/缺省 = 与身份名相同（存量 Agent 的常态：它们从没设过显示名）。身份名（目录名）永远是
   * 解析、派发、工作流、A2A 的唯一标识，显示名只影响界面文字与 Agent 对自己的称呼。
   */
  display_name?: string;
  description?: string;
  foundation?: { source: string; source_revision?: string };
  /**
   * 资产引用：`skills/`、`knowledge/`、`workflows/`、`scripts/` 不再复制一份，而是引用**平台共享池**
   * （数据根下的 `shared-pool/`）的那一份。
   *
   * 只有 `create`（新建 Agent）写它，并且**只指向池一层**；`fork`（继承）永远整份复制，副本里没有这个
   * 字段（见 `engine/agent/reference.ts` 的文件头）。`memory` 不在引用范围内：记忆属于用户，共享等于
   * 把一个人的偏好灌给每个新 Agent。身份（`agent.md`）与基因（`gene.md`）同样不在范围内：它们每个
   * Agent 各有一份，各走各的升级。
   */
  asset_ref?: AssetReference;
}

/** 引用的形状：池名、组、以及建引用时的版本号（只作记录，不做版本锁）。 */
export interface AssetReference {
  /** 池名（缺省 `shared-pool`）。池的实际位置由数据根推导，不存绝对路径。 */
  pool: string;
  /** 建引用那一刻池的 revision。**不是**升级目标：池发布后下一轮就生效，这里只留作审计。 */
  revision?: string;
  groups: Array<"skills" | "knowledge" | "workflows" | "scripts">;
}

/** Per-Agent runtime preference. Credentials are platform-owned. */
export interface AgentRuntimeConfig {
  provider: string;
  model?: string;
  /** Agent default Runtime permission preset; sessions may override it. */
  permissions?: RuntimePermissionConfig;
  /** @deprecated legacy fields are accepted only for migration; new writes omit them. */
  baseUrl?: string;
  apiKey?: string;
  active?: string;
  endpoints?: AgentRuntimeEndpoint[];
}
/** @deprecated Legacy Agent-owned endpoint shape. Do not create new values. */
export interface AgentRuntimeEndpoint {
  id: string;
  name?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface Agent { name: string; description: string; root: string; revision: string; manifest: AgentManifest; /**
 * Agent 自己设的显示名（`manifest.display_name`），**没设就是 `null`**——不要在这里回退成身份名。
 *
 * 回退是**显示层**的事（`agentTitle()`）：它还要照顾 `meta-agent → 元智能体` 这类展示特例与老版本
 * 存在平台侧的显示名。引擎若提前把 null 填成身份名，前端那些兜底全成死代码，升级后平台上的中文名
 * 会一起退回英文身份名。
 */ displayName: string | null; runtime?: AgentRuntimeConfig; }
/**
 * `create` / `fork` 的入参。
 *
 * `displayName` 可空：**不给**就是历史行为（显示名 = 身份名，两个名字从第一天起一致）；给了就只有
 * 这一个入口写它——用户拿英文标识当身份名（`jianying-agent`）、中文当显示名（`剪映剪辑师`）时，
 * 不必再「建完补一次改名」（那两步不是原子的，改名失败就静默退回同名）。校验与查重和
 * `setDisplayName` 完全一致（`normalizeDisplayName` + 与身份名共用的命名空间），空串/全空白视为未给。
 */
export interface CreateAgentOptions { name: string; description?: string; sourceRevision?: string; runtime?: AgentRuntimeConfig; displayName?: string | null; }

/**
 * A top-level asset group a fork may choose to inherit — the coarse-grained unit the UI offers.
 *
 * Two things are never selectable: `agent.md` + `.agent/` (identity/manifest — a workspace without
 * them is invalid) are always inherited, and `sessions/` (the user's transcript) never rides along.
 * `skills/self-improve/` is always kept even when `skills` is declined, so a child can never be born
 * unable to self-evolve.
 *
 * `memory` is opt-in: it is personal state, so it is copied **only** when the caller names it in
 * `assets`. An absent `assets` keeps the historic behaviour (every *versioned* group, no memory).
 */
export type AgentAssetGroup = "skills" | "knowledge" | "workflows" | "scripts" | "memory";

/** A fork's options: everything `create` takes, plus which asset groups to carry over. */
export interface ForkAgentOptions extends CreateAgentOptions { assets?: AgentAssetGroup[]; }

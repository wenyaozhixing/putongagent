/** Agent-owned Runtime preference. Connection credentials are platform-owned. */
export interface AgentRuntime { provider: string; model?: string; permissions?: SessionPermissions; }
/** 导出时用户勾了什么。`memory` 没有独立开关：跟随会话（带会话就带记忆），免得又多一个没人懂的选项。 */
export interface AgentExportSelection { assets: boolean; sessions: boolean; attachments: boolean; memory: boolean; /** 共享池（系统）资产：默认不勾，包里只装这个 Agent 自己的资产。 */ system: boolean; }
/**
 * 导出前各勾选项的体积预估（字节）。服务端遍历文件系统算出，**原始体积**、不打折：
 * 附件进 zip 还会被 deflate 压一点，所以真实包不会比这里报的更大。
 */
export interface AgentExportEstimate { assets: number; /** 共享池（系统）里本地没有的那部分；不勾「共享资源」就不进包。 */ system: number; sessions: number; attachments: number; memory: number; }
export interface Agent { name: string; description: string; root: string; revision: string; runtime?: AgentRuntime; /** 给人看的名字（`manifest.display_name`，缺省=没有：界面回退身份名或展示特例）。身份名才是路径/派发/接口的键。 */ displayName?: string | null; /** 已设置密码：需要先解锁才能操作。 */ locked?: boolean; }
/** 分组（页签标签语义：一个 Agent 可以同时在多个组）。平台所有，不进 Agent 工作区。 */
export interface AgentUiGroup { id: string; name: string; order: number; /** 隐藏 = 页签条上不显示，组与成员关系保留。 */ hidden?: boolean; }
/** 展示层元数据：每 Agent 的展示名与背景图。平台所有，不进 Agent 工作区。 */
export interface AgentUiBackground { file: string; url: string; }
/** 卡片外观：图标 / 颜色都是预设 key（见 `agents/appearance.ts`），null = 未设置、走默认。 */
export interface AgentUiEntry {
  displayName: string | null;
  background: AgentUiBackground | null;
  /** 形象 key（旧字段名）：与 `mascot` 同义。老数据只有这一个，读取时优先 `mascot`。 */
  icon: string | null;
  /** 形象 key：画哪一只（当前是 `classic` 那套自绘萌宠）。 */
  mascot: string | null;
  /** 落点 key：画在哪（`icon` = 身份方块里，`card` = 整张卡当画布）。`null` = `icon`。 */
  placement: string | null;
  color: string | null;
}
/**
 * 写外观时发出去的那三项。`undefined` = 这一项不动，`null` = 清掉回退默认。
 * 服务端按字段分别处理，所以只改颜色时不必把形象也发一遍。
 */
export interface AgentAppearance { mascot?: string | null; placement?: string | null; color?: string | null; icon?: string | null; }
/** 展示层元数据：组、成员关系、每 Agent 的展示名与背景图。 */
export interface AgentUiData {
  groups: AgentUiGroup[];
  /** Agent 名 → 组 id 列表（可同时在多个组；空数组不出现）。 */
  membership: Record<string, string[]>;
  agents: Record<string, AgentUiEntry>;
  /** 工作区目录创建时间（ms），排序「最新」用；缺失则回退名称。 */
  createdAt?: Record<string, number>;
  /** 最近一次会话写入时间（ms），排序「最近」用；从未用过则缺席。 */
  activity?: Record<string, number>;
}
export const EMPTY_AGENT_UI: AgentUiData = { groups: [], membership: {}, agents: {}, createdAt: {}, activity: {} };
/** Wire protocol a model connection can serve. Kept in sync with engine/model-connections/types.ts. */
export type ConnectionProtocol = "openai" | "anthropic";
/** Optional tool endpoints a provider offers next to chat; kept in sync with engine/model-connections/types.ts. */
export type ConnectionToolKind = "search" | "tts" | "asr";
/** One tool endpoint as the browser sees it: **never carries a key**, only whether it has its own. */
export interface PublicToolEndpoint { baseUrl?: string; model?: string; /** true = this endpoint has its own key; false = it reuses the connection's main key. */ hasApiKey: boolean }
export interface PublicTtsEndpoint extends PublicToolEndpoint { voiceId?: string; format?: string }
export interface PublicConnectionTools { search?: PublicToolEndpoint; tts?: PublicTtsEndpoint; asr?: PublicToolEndpoint }
export interface ModelConnection { id: string; name: string; baseUrl: string; /** Anthropic-compatible base URL; absent when the provider does not offer one. */ anthropicBaseUrl?: string; /** Provider website for getting a key / topping up; absent hides the link. */ websiteUrl?: string; /** Hand-written model ids, listed even when the endpoint's `/models` says nothing. */ models?: string[]; /** Configured search / TTS / ASR endpoints; absent when none are configured. */ tools?: PublicConnectionTools; hasApiKey: boolean; createdAt: string; updatedAt: string; }
export interface RuntimeModel { id: string; name?: string; detail?: string; /** Known request modalities; absent means unknown rather than text-only. */ input?: string[]; /** Context window in tokens when the Runtime knows it; absent means unknown. */ contextWindow?: number; }
/**
 * 外部 CLI 运行时的**接入状态**（`/api/runtime/runtimes` 的 `contract`）。
 *
 * 只有这类运行时才有：它们的调用参数由**接入**时探测生成、冻结成契约，平台代码里没有版本相关的参数
 * 知识（见 `engine/runtime/contract.ts`）。`state` 说的是**契约**的状态；这个运行时能不能跑是
 * `healthy` 的事——两个都要满足才真的可用。
 */
export interface RuntimeContractInfo { state: "missing" | "invalid" | "stale" | "ready"; cliVersion?: string; derivedBy?: string; derivedAt?: string; liveVersion?: string; problems?: string[]; }
/**
 * 运行时可以由平台**按需安装**时的状态（`claude-acp`）。`available` = 前置条件齐、可以装；
 * `installing` = 正在装；`failed` = 上次装失败（`error` 里是 npm 的最后几行输出）；
 * `blocked` = **现在点也一定失败**（`blockedBy` 说缺什么：npm / 它驱动的那个 CLI）——界面不给按钮。
 */
export interface RuntimeInstallBlocker { missing: string; message: string; }
/**
 * 「接入」前置命令（驱动背后用户自己的 CLI）的定位结果。`path` 缺省 = **平台没扫到**。
 * 设置页要把这一项显示出来：用户问的第一个问题永远是“平台到底认到了哪个文件”。
 */
export interface RuntimePrerequisiteInfo { command: string; path?: string; }
export interface RuntimeInstallInfo { package: string; version: string; state: "available" | "installing" | "failed" | "blocked"; error?: string; blockedBy?: RuntimeInstallBlocker; prerequisite?: RuntimePrerequisiteInfo; }
/**
 * 运行时**逐环节诊断**的一项（`GET /api/runtime/:name/diagnose`）。
 *
 * 为什么界面要看得懂它：`claude-acp` 是三层串起来的（驱动 → 用户自己的 `claude` → SDK），断哪一层
 * 都只报一句 `Internal error`。`status` 与 `hint` 就是"哪一环断了、该怎么办"的机器可读版本。
 */
export interface RuntimeDiagnoseStep { id: string; label: string; status: "ok" | "missing" | "broken" | "skipped"; detail: string; hint?: string; }
export interface RuntimeDiagnosis { runtime: string; ok: boolean; summary: string; steps: RuntimeDiagnoseStep[]; }
/** 同一家人的其它通道（目录把 `claude`/`claude-acp` 合成一条，见 engine/runtime/families.ts）。 */
export interface RuntimeChannelInfo { runtime: string; healthy: boolean; preferred: boolean; install?: RuntimeInstallInfo; }
export interface RuntimeInfo { runtime: string; provider?: string; healthy: boolean; capabilities: Record<string, boolean | undefined>; models: RuntimeModel[]; /** Protocols this Runtime can drive a connection over; absent means openai-only. */ connectionProtocols?: ConnectionProtocol[]; /** 需要接入的运行时才有；缺这一项 = 这个运行时不需要接入。 */ contract?: RuntimeContractInfo; /** 可由平台按需安装时才有；缺这一项 = 平台不会替你装。 */ install?: RuntimeInstallInfo; /** family 条目才有：这一家人还有哪些通道（`runtime` 是默认通道）。 */ channels?: RuntimeChannelInfo[]; }
export interface AgentSummary { name: string; description: string; revision: string; sessionCount: number; locked?: boolean; }
export interface ActiveRuntime { runtime: string; provider?: string; model?: string; providers: string[]; healthy: boolean; capabilities: Record<string, boolean | undefined>; }
/** 平台自身的只读信息（`/api/platform`）。目录来自启动期，运行期不可改，所以设置页只读展示。 */
export interface PlatformInfo { version: string | null; node: string; os: string; pid: number; port: number | null; repoRoot: string | null; /** 当前用户主目录：界面把路径里的它写成 `~`（见 `path-display.ts`），只做显示。 */ home?: string | null; dataRoot: string | null; agentsRoot: string | null; runtimeRoot: string | null; uiDir: string | null; /** 构建指纹（后端 `dist/` + UI 产物的摘要）。任意一版构建变了它就是变，页面据此刷新。 */ buildId: string | null; /** 精简包（单一运行时 pi-sdk）：界面隐藏「运行时」这一层。 */ lite?: boolean; /** 安装态桌面版：界面把「升级」段摆出来（读同源的 `/api/desktop/update`）。 */ desktopUpdate?: boolean; /** 精简版启动器在跑：首启门的「不同意，退出」可以做成真按钮（POST `/api/desktop/quit`）。 */ launcher?: boolean; /** 机器上 git 能不能用；false 时界面挂一条降级提示（版本历史/派生/自进化提交不可用）。 */ gitAvailable?: boolean | null; }
/** 出站网络（代理）设置（`/api/network`）。`proxy` 空 = 直连；`effective` 是保存后服务端回报的生效摘要。 */
export interface NetworkSettings { proxy: string; noProxy: string; effective?: string; }
/** 全平台默认运行时/模型（`/api/defaults`）。`startup` 是启动期那组，用来区分"改过"与"没改过"。 */
export interface PlatformDefaults { runtime: string; model: string; startup: { runtime: string; model?: string } | null; }
/**
 * 一个设置项的解析结果：「现在生效的值」+「来自哪一层」。
 *
 * `source` 是这个类型存在的全部意义 —— 没有它，设置页就变成「我不知道我改的是哪一层」：
 * `agent` 是本智能体自己的覆盖，`global` 是全平台默认，`builtin` 是平台内置值（谁都没设过）。
 * 解析在后端一处完成（`engine/settings/resolve.ts`），界面不做任何合并。
 */
export interface ResolvedSetting<T> { value: T; source: "agent" | "global" | "builtin"; overridable: boolean; }
/** 记忆上限：值 + 内置默认 + 合法区间（前端据此提示，不在本地另写一份边界）。 */
export interface MemoryLimitSetting extends ResolvedSetting<number> { builtin: number; min: number; max: number; }
/** `GET/PATCH /api/agents/:name/settings` 的响应：三层解析后的视图 + 记忆用量（字符）。 */
export interface AgentSettingsPayload {
  agent: string;
  settings: { runtime: ResolvedSetting<AgentRuntime | null>; "memory.hot": MemoryLimitSetting; "memory.index": MemoryLimitSetting };
  /** 当前用量（字符）。与上限**同单位**才能并排显示 `1492 / 1600`。 */
  usage: { hot: number; index: number };
  /** 全平台层那组值，用来在智能体页说清「全平台默认现在是什么」。 */
  global: { "memory.hot": MemoryLimitSetting; "memory.index": MemoryLimitSetting };
}
/** 全平台设置（`/api/settings`）。目前只有记忆上限。 */
export interface GlobalSettingsPayload { global: { "memory.hot": MemoryLimitSetting; "memory.index": MemoryLimitSetting } }
/** PATCH/POST 的请求体：`null` = 删掉这一层，回到继承（不是写 0，也不是写空）。 */
export interface SettingsPatch { runtime?: AgentRuntime | null; "memory.hot"?: number | null; "memory.index"?: number | null; }

/**
 * 运行时二进制路径设置（`/api/runtime-commands`）。`known` 是本进程真的启用了的运行时。
 * `restartRequired` 是真的：适配器只在构造时读一次命令，所以改完要重启平台才生效。
 */
export interface RuntimeCommands { commands: Record<string, string>; known: string[]; restartRequired: boolean }
/** 全平台皮肤（`/api/appearance`）。`skins` 是可选清单，服务端给，前端只管渲染。 */
export type Skin = "warm" | "dark" | "indigo" | "coral" | "violet" | "teal" | "magenta" | "midnight";
export interface Appearance { skin: Skin; skins: Skin[]; }
export interface SessionAttachment { id: string; name: string; mime: string; size: number; direction: "in" | "out"; hasText?: boolean; }
/**
 * 附件的最新状态（抽屉的变更探测用）：只够判断"变了没有"，不带内容。
 * `etag` 由服务端算：小文件是内容 hash，大文件是 size+mtime（见 routes/sessions.ts）。
 */
export interface AttachmentMeta { id: string; name: string; mime: string; size: number; mtime: number; etag: string }
/** 本机任意文件的元数据（本文 §6.1b）。与 {@link AttachmentMeta} 同形，只是多一个绝对路径、没有 id。 */
export interface LocalFileMeta { path: string; name: string; mime: string; size: number; mtime: number; etag: string; /** 是文件夹：抽屉画不了，`openLocalPath` 会直接交给文件管理器。 */ isDirectory?: boolean }
/**
 * 一个面板（`panels/<id>/panel.json`，设计 32）。
 *
 * `broken` 有值 = 这个面板打不开（坏 JSON / 缺 title / 入口不存在）。它照样留在列表里：
 * 一个 Agent 手写出一个逗号错误，不该让其它面板一起消失；而它自己也正需要被看到、被修。
 */
export interface PanelSummary { id: string; title: string; description: string; icon?: string; entry: string; updatedAt: number; broken?: string }
export interface SessionMessage { id: string; role: "user" | "assistant"; text: string; attachments?: SessionAttachment[]; createdAt: string; status?: "pending" | "running" | "completed" | "failed" | "cancelled"; executionId?: string; }
export type PermissionPreset = "read-only" | "workspace-write" | "danger-full-access";
export interface SessionPermissions { preset: PermissionPreset; approval?: "ask" | "never"; }
/** Platform thinking-effort levels; each Runtime maps these onto its own native reasoning levels. */
export type ThinkingEffort = "low" | "medium" | "high" | "max";

/**
 * One run's live projection, in the order the Runtime emitted it.
 *
 * Thinking and answer text are deltas that extend the currently open segment. A tool call is its own
 * segment, opened by `tool_started` and filled in by `tool_completed` (paired on `callId`). `done`
 * is false while the tool runs; a run that ends mid-tool leaves one dangling. A `notice` is an
 * out-of-band status line from the Runtime (a provider retry) — it is its own block, not part of the
 * thinking/answer stream. Nothing here is persisted — the projection lives only as long as the turn,
 * kept on screen until the next send.
 */
export type LiveSegment =
  | { kind: "thinking"; text: string }
  | { kind: "text"; text: string }
  | { kind: "notice"; text: string }
  | { kind: "tool"; callId: string; tool: string; input?: unknown; output?: string; isError?: boolean; done: boolean };
export interface Session { id: string; runtimeSessionId?: string; agent: string; runtime: string; model?: string; agentRevision: string; permissions?: SessionPermissions; thinkingEffort?: ThinkingEffort; archived?: boolean; pinned?: boolean; /** 用户自定义的会话名；缺省时列表从首条消息推导。纯 UI 元数据，不进入 Runtime 上下文。 */ title?: string; status: "active" | "completed" | "aborted"; executionStatus: "idle" | "running" | "succeeded" | "failed" | "cancelled"; activeExecutionId?: string; lastError?: string; messages: SessionMessage[]; createdAt: string; updatedAt: string; }
/**
 * `GET /api/sessions` 的列表项：侧栏需要的字段，不含任何 `messages`（完整会话走 `GET /api/sessions/:id`）。
 * `preview` 是首条消息的截断文本，用来在用户没自定义标题时推导默认标题。
 */
export interface SessionSummary { id: string; agent: string; archived: boolean; pinned: boolean; title?: string; executionStatus: Session["executionStatus"]; status: Session["status"]; preview: string; messageCount: number; updatedAt: string; }
export interface Knowledge { id: string; title: string; statement: string; evidence: string[]; createdAt: string; updatedAt: string; /** `"doc"` = 来自 Agent 自己写的一篇 markdown，不是平台写入的结构化条目。 */ kind?: "doc"; /** true = 来自平台共享池（共享资源），界面默认不显示。 */ inherited?: boolean; }

/** 一个 Agent 的长期记忆（全在它自己的 `memory/` 里，平台只读）。 */
export interface AgentMemory {
  /** L1 热记忆全文；没写过则 null。 */ hot: string | null;
  /** L2 索引全文；没写过则 null。 */ index: string | null;
  /** `memory/entries/` 下的条目名（不含 `.md`）。 */ entries: string[];
  /** 三层合计的记忆条数（tab 徽标用）。 */ count: number;
  /** 每轮注入的上限与用量（字符）——与注入侧同一份解析结果，见 `GET /api/agents/:name/memory`。 */
  limits?: { hot: MemoryLimitSetting; index: MemoryLimitSetting };
  usage?: { hot: number; index: number };
}
export interface McpServerSummary { name: string; transport: "stdio" | "http"; target: string; scope: "agent" | "workspace"; enabled: boolean; exposure?: string; description?: string; source: string; override?: string; }
export interface McpListing { servers: McpServerSummary[]; autoEnableCodemode?: boolean; errors: string[]; }
/** A Workflow as listed in the Agent overview. `invalid` = the file cannot be loaded, `error` says why. */
/** `inherited: true` = 这条流程定义在元智能体那边（共用一份，不是本地副本）。 */
export interface WorkflowInfo { id: string; name: string; description?: string; version?: number; invalid?: boolean; error?: string; inherited?: boolean; }
/** A Skill as shown in the Agent overview: name plus the SKILL.md frontmatter a card displays. */
/** `inherited: true` = 这个技能定义在元智能体那边（共用一份，不是本地副本）。 */
export interface SkillSummary { name: string; description?: string; version?: string; category?: string; inherited?: boolean; }
export interface SkillRunResult { status: "success" | "failed"; output: string; sessionId?: string; }
/** A platform-tracked Workflow run. `blocked` means a `type: human` gate is waiting for a decision. */
export interface WorkflowRun {
  sessionId: string; agent: string; workflow: string;
  startedAt: string; finishedAt?: string;
  done: boolean;
  status: "running" | "blocked" | "done";
  blockedUnit?: string;
  /** Attached while blocked: workspace changes and the paths a human should consider approving. */
  changedPaths?: string[];
  suggestedPaths?: string[];
  error?: string;
}
/**
 * 后台任务（definition + status 合并视图）——只声明界面用得到的字段，
 * 与服务端 `common/engine/job/types.ts` 的 `JobTask` 保持一致。
 * `phase`：pending / running / firing / fired / failed / cancelled。
 */
export interface JobTask {
  id: string; agent: string; sessionId: string; title: string;
  phase?: string; pid?: number; startedAt?: string; finishedAt?: string;
  createdAt?: string; expiresAt?: string; done?: boolean; exitCode?: number;
  reason?: string; detail?: string; lastError?: string;
  /** 派活批次的任务带这三个标记（见 `engine/job/types.ts`）。界面据此避开重复计数。 */
  batchId?: string; taskId?: string; silent?: boolean;
  /** 子代理登记的任务（另一个会话在干）：界面标成子代理，其余口径与普通后台任务一致。 */
  subagent?: boolean;
  /** 已经在跑、平台只是等它结束（`tool-background` 转后台 / 子代理）：算「在跑」。 */
  attached?: boolean;
  /** 托管命令 / 等待条件：没有命令、只有条件的任务是「在等」，不是「在跑」（见 `jobActivity.isWatching`）。 */
  command?: { run: string; cwd?: string };
  wait?: { hook?: boolean; file?: string; pid?: number; after?: string };
}
/** A platform-scheduled task plus the Scheduler's runtime status. Kept in sync with engine/schedule/types.ts. */
export interface ScheduleTask {
  id: string; agent: string; schedule: string; prompt: string; enabled: boolean; timezone?: string;
  /** 运行 Runtime/模型覆盖；不填 = 跟随 Agent 默认。 */
  runtime?: string; model?: string;
  /** 会话复用模式：reuse（默认，复用上一次的执行会话）/ new（每次触发新建会话）。 */
  sessionMode?: "new" | "reuse";
  /** 总执行次数上限；不填 / 0 = 不限制。已执行次数见 runCount。 */
  maxRuns?: number;
  lastRunAt?: string; lastRunStatus?: "success" | "failed"; lastError?: string; nextRunAt?: string; running?: boolean;
  /** Session created by the latest run — lets the UI open that run's conversation. */
  lastSessionId?: string;
  /** 已经执行的次数（含失败与手动执行）。 */
  runCount?: number;
}

/**
 * 这台机器有没有东西可升（首页 meta 卡上那个徽标）。
 *
 * `count` 只看元智能体自己与共享池；`agents` 明细随之只剩元智能体一条——界面从不读它，
 * 所以不再为了它把数据根里每个工作区都审计一遍（见 server/routes/agents.ts 的 `probeUpgrade`）。
 */
export interface UpgradeStatus {
  count: number;
  agents: Array<{ name: string; clean: boolean; upgradable: number; blocked: number; conflicted: number; deleted: number }>;
}

/** 渠道会话轮换策略。与 `engine/channel/types.ts` 的 `ChannelRotationPolicy` 一致。 */
export interface ChannelRotationPolicy {
  /** 关掉 = 永远在同一段会话里聊（上下文会一直变长）。 */
  enabled?: boolean;
  /** 空闲多少小时换一段。 */
  idleHours?: number;
  /** 一段会话聊满多少条换一段。 */
  maxMessages?: number;
  /** 一段会话超过多少 tokens 换一段。 */
  maxTokens?: number;
  /** 判断「用户是不是要换会话」的方式。 */
  intentJudge?: "off" | "rule" | "rule+ai";
  /** 换段时把旧会话归档（不归档 = 会话列表里越堆越多）。 */
  archivePrevious?: boolean;
}

/** 一个作用域（私聊 / 群聊）的准入策略。`allow` 是平台侧的 openid。 */
export interface ChannelScopePolicy { mode: "open" | "allowlist" | "disabled"; allow: string[]; }

/** 渠道类型。加一种要同时加一个适配器（见平台源码 engine/channel/）。 */
export type ChannelKind = "qqbot" | "feishu" | "weixin";

/**
 * 一个渠道账号（一个 QQ 机器人 / 飞书应用 / 微信号）及其运行状态。与 `engine/channel/types.ts` 保持一致。
 * **不带 appSecret**：平台只报 `hasSecret`，密钥进了服务就不会再出来。
 */
export interface Channel {
  id: string; kind: ChannelKind; name: string; enabled: boolean;
  appId: string; hasSecret: boolean;
  /** 渠道自己的网关/域名覆盖（飞书 feishu/lark、微信 ilink 网关）；缺省用适配器内置的。 */
  baseUrl?: string;
  agent: string;
  dm: ChannelScopePolicy; group: ChannelScopePolicy;
  requireMentionInGroup: boolean; rateLimitPerMinute: number; createdAt: string;
  /** 会话轮换策略（缺项用引擎默认：开启、48h、80 条）。以前没有界面字段，用户既看不到也关不掉。 */
  rotation?: ChannelRotationPolicy;
  status: {
    state: "stopped" | "connecting" | "connected" | "error";
    lastError?: string; connectedAt?: string; lastMessageAt?: string;
    messagesIn?: number; messagesOut?: number; conversations?: number;
    /** 连着但降级了（例如飞书拿不到机器人身份，「必须 @ 我」判不了）；不是错误，不该被连接成功抹掉。 */
    warning?: string;
  };
}

/** 新建 / 修改渠道账号时提交的字段。`appSecret` 缺省 = 保持原密钥不动。 */
export interface ChannelInput {
  /** 只有新建时看；建完渠道类型不再变（换渠道 = 新建一个）。 */
  kind?: ChannelKind;
  name?: string; appId?: string; appSecret?: string; agent?: string; enabled?: boolean;
  baseUrl?: string;
  dm?: ChannelScopePolicy; group?: ChannelScopePolicy;
  requireMentionInGroup?: boolean; rateLimitPerMinute?: number;
  /** 整份替换（不逐字段合并）：关掉某条触发要能真关掉。缺省 = 保持原策略。 */
  rotation?: ChannelRotationPolicy;
  /** 扫码会话 id：用扫码拿到的 AppID/AppSecret 建渠道（服务端自己去取密钥，不进浏览器）。 */
  qrId?: string;
}

/**
 * 扫码绑定的进度（`POST/GET /api/channels/qr`）。
 * 只有 `state === "ready"` 时才有 `appId`；`appSecret` **永远不在这里**。
 */
export interface QrSession {
  id: string;
  state: "pending" | "ready" | "failed";
  /** 二维码内容（一个 URL），`pending` 期间才有；过期刷新后会变，UI 要跟着重画。 */
  url?: string;
  appId?: string;
  /** 扫码人的私聊 openid：顺手填进白名单，省掉一次"先收到消息才知道填什么"。 */
  userOpenid?: string;
  error?: string;
}

/**
 * 一个「继承」时可勾选的顶层资产组，与服务端 `AgentAssetGroup` 一一对应。
 * 身份（agent.md）与自进化入口永远继承；会话（历史对话）永远不继承；记忆是个人状态，
 * **默认不带**，只有显式勾选「记忆」才会复制一份到子智能体。
 */
export type AgentAssetGroup = "skills" | "knowledge" | "workflows" | "scripts" | "memory";

/**
 * 智能体市场（`/api/market/*`）。字段与上游 `hub` 的契约一一对应，**不在这里改名**：
 * 少一层映射就少一处「上游加了字段、本地忘了抄」。
 */
export interface MarketItem {
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  priceCents: number;
  currency: string;
  free: boolean;
  version: string;
  size: number;
  sha256: string;
  downloads: number;
  hotScore: number;
  /** 分类 key（`office` / `ai` …）与它的中文名；老版本 hub 没有这两个字段。 */
  category?: string;
  categoryName?: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  /** 本机安装记录（已与服务端 `/api/agents` 对过账）；没装过是 `null`。 */
  installed: { version: string; installedName: string; installedAt: string } | null;
  /** 市场版本比本机新。 */
  updateAvailable: boolean;
  /** 正在安装的进度（服务端给）；不在安装中是 `null`。 */
  installing: { received: number; total: number } | null;
}

export interface MarketDetail extends MarketItem {
  descriptionMd: string;
  /** 上游原样给的 manifest JSON 字符串。 */
  manifest: string;
  changelog: string;
  versions: Array<{ version: string; size: number; sha256: string; changelog: string; created_at: string }>;
  /** 上游的静态体检结论；`null` = 判不了（不能当作「没有脚本」显示）。 */
  hasScripts: boolean | null;
  /** 包体检摘要里列出的脚本（相对路径，最多 40 条）；空数组 = 没有或判不了。 */
  scriptFiles?: string[];
  /** 包里的资产文件数。 */
  assetFiles?: number | null;
}

/** 订单（`/api/market/orders*`，字段与 hub 契约 §A.4 一一对应）。金额一律整数分。 */
export interface MarketOrder {
  orderId: number;
  orderNo: string;
  provider: "wechat" | "alipay";
  status: "pending" | "paid" | "closed" | "refunded";
  amountCents: number;
  currency: string;
  createdAt: string;
  paidAt: string | null;
  expiresAt: string | null;
  outTradeNo: string | null;
  items: Array<{ slug: string; title: string; priceCents: number }>;
}

/** 市场分类导航的一项（`GET /api/market/categories`）。`count` 与点进去后的条数同口径。 */
export interface MarketCategory {
  key: string;
  name: string;
  count: number;
}

/**
 * 可收款通道（`GET /api/market/capabilities` 的 `payMethods`）。
 * `wechat` = 弹窗里就地扫码；`alipay` = 系统浏览器打开收银台，付完靠「我付过了」对齐。
 */
export type MarketPayMethod = "wechat" | "alipay";

export interface MarketConfig {
  enabled: boolean;
  baseUrl: string;
  lastFetchedAt: string | null;
}

/**
 * 登录态（`GET /api/market/account`）。`signedIn` 只信服务端核对过的结果，离线时带 `unverified`。
 *
 * `available: false` = 本机构建没配市场账号：界面连登录按钮都不显示，别给一个点了报错的入口。
 * token 只在服务端 `runtime/market/session.json`，浏览器拿不到——这里只有「谁登录了」。
 */
export interface MarketAccount {
  available: boolean;
  signedIn: boolean;
  user?: MarketUser;
  expiresAt?: string;
  /** 上游说 token 已失效（已自动登出）。 */
  expired?: boolean;
  /** 没能核对（断网/市场关闭），显示的是本地记录。 */
  unverified?: boolean;
}

/** `/api/market/installed` 的一行：本机装了什么、市场有没有新版。 */
export interface MarketInstalledRow {
  slug: string;
  title: string;
  installedName: string;
  installedVersion: string;
  installedAt: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  /** 连不上上游：拿不到最新版本，不当成「已是最新」。 */
  unreachable: boolean;
}

export interface MarketInstallResult {
  slug: string;
  version: string;
  sha256: string;
  /** 安装后的本机身份名（`rename` 时会带后缀）。 */
  name: string;
  displayName: string;
  revision: string;
  renamed: boolean;
  /** `replace` 时旧 Agent 被挪到的位置。 */
  replaced?: string;
  warnings: string[];
}

/** 市场账号本人。上游 `verify-code` 与 `/me` 都只保证 email，其余按可选处理。 */
export interface MarketUser {
  id?: number;
  email: string;
  displayName?: string;
  createdAt?: string;
}

/** 作者视角的一个商品（`GET /api/market/author/agents` 的 item，字段与上游契约同名）。 */
export interface MarketAuthorAgent {
  slug: string;
  title: string;
  status: "draft" | "review" | "live" | "delisted";
  priceCents: number;
  latestVersion: string | null;
  /** 最新那一版自己的状态：还在 `review` 时不该再发一版（会和正在审的那版抢状态）。 */
  latestVersionStatus?: string | null;
  downloads: number;
  grossCents: number;
  netCents: number;
  /** 审核意见：拒稿时作者最需要看到的那句话，空串 = 没有意见。 */
  reviewNote: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * 上架表单。`agent` 是本机身份名，服务端据此导出、上传、建档——浏览器不碰包也不碰 token。
 * 全免费期间 `priceCents` 由服务端强制为 0，所以这里不填。
 */
export interface MarketPublishInput {
  agent: string;
  title: string;
  summary: string;
  descriptionMd: string;
  tags: string[];
  version: string;
  changelog: string;
  license: "personal-use" | "commercial-use" | "custom";
  licenseText?: string;
  /** 权利声明：服务端要求 `true`，否则 400。 */
  rightsConfirmed: true;
}

export interface MarketPublishResult {
  agent: MarketAuthorAgent;
  upload: { sha256: string; size: number; hasScripts: boolean | null };
  warnings: string[];
}

/** 分成与提款口径（`GET /api/v1/author/summary`）。全免费期间 `payoutEnabled` 恒为 false。 */
export interface MarketSalesSummary {
  grossCents: number;
  platformFeeCents: number;
  netCents: number;
  payableCents: number;
  paidOutCents: number;
  shareBp: number;
  payoutMinCents: number;
  nextPayoutDate: string;
  payoutEnabled: boolean;
  note: string;
}

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { PERMISSION_PRESETS } from "./permissions.js";
import { THINKING_EFFORTS } from "./thinking.js";
import type { PermissionPreset, ThinkingEffort } from "./types.js";

/**
 * 运行时契约：**平台怎么调用一个外部 CLI** 的全部知识，一个运行时一个文件。
 *
 * 为什么要有它：调用参数的写法跟 CLI 的大版本走（`--effort` 是 2.1 才有的、`--permission-mode`
 * 的取值也换过），而平台**不能**把"我见过的那一版长什么样"写死在代码里——写死了就永远是给那一版
 * 写的，用户装的是哪一版只能靠猜。所以参数知识在**接入**时由元智能体探测 `--version` / `--help`
 * 现取一次，冻结成契约文件；此后平台只是"读契约 → 拼 argv"，热路径里没有 AI、也没有版本假设。
 *
 * 分工（谁负责哪一半，别记混）：
 *
 * | 谁        | 负责什么                                                        |
 * |-----------|------------------------------------------------------------------|
 * | 元智能体  | 探测 CLI、**生成**契约（`invoke` / `model` / `thinking` / `permissions`） |
 * | 平台      | **读**契约、校验形状、按契约拼 argv、按需判断"要不要重新接入"     |
 *
 * 契约不是"给 CLI 用的配置"，是**平台自己的输入**：形状由平台定（就是本文件），所以校验在这里，
 * 不在适配器里——适配器只消费校验过的东西。
 *
 * 放在 `<runtimeRoot>/<runtime>/contract.json`，与那个运行时的会话目录同级（`runtimeRoot` 就是
 * `runtime/`，见 `data-home.ts`）。
 */
/**
 * 输出流协议：**这个 CLI 的 stdout 怎么读成平台事件**。
 *
 * `invoke` 解决"怎么把话送进去"（argv/stdin、基础开关），`stream` 解决"怎么把结果读出来"。
 * 整段省略 = 最简单的形态：进程跑完，stdout 全文就是这一轮的答案（没有流式、没有工具事件）。
 *
 * 这份映射**是元智能体在接入时按真实输出定下来的**：让它跑一次试用，看这个 CLI 到底吐什么，
 * 再把观察到的字段写进契约。平台只按这份映射解读，绝不去猜——这正是"未知 CLI 也能接"的关键：
 * 未知的是 CLI，不是平台；平台只要求"有个地方写下映射"。
 */
export interface RuntimeContractStream {
  /** 行怎么切：`text` 每行一段正文；`jsonl` 每行一个 JSON 对象（按行事件流，dsh / codex 那种）。 */
  framing: "text" | "jsonl";
  /**
   * 事件规则：每条消息按顺序试，第一条 `when` 命中的就映射成一个平台事件；都不命中就忽略。
   * `text` framing 且没有规则 = 每一行都是一段答案正文。
   */
  rules?: RuntimeContractStreamRule[];
  /** 进程非零退出时把 stderr 尾巴并进错误里（默认 true，便于用户看到 CLI 自己的报错）。 */
  stderrOnFailure?: boolean;
}

/** 一条"消息 → 平台事件"的映射规则。 */
export interface RuntimeContractStreamRule {
  event: RuntimeContractStreamEvent;
  /** 命中条件，**全部满足**才算命中（数组为空/省略 = 任何消息都命中，只适合放最后的兜底规则）。 */
  when?: RuntimeContractStreamCondition[];
  /** 平台事件的字段 → 消息里的取值路径（点分，见 {@link contractStreamValue}）。 */
  from?: Record<string, string>;
  /** `tool_completed` 专用：命中即算失败（省略时按 `from.status` 的取值判断 completed）。 */
  failed?: boolean;
}

export type RuntimeContractStreamEvent =
  | "text" | "reasoning" | "tool_started" | "tool_completed" | "final" | "error" | "session";

export interface RuntimeContractStreamCondition {
  /** 从这条消息里取值的路径（点分，`@` 表示消息本身）。 */
  path: string;
  /** 期望值；省略表示"这个路径存在"。 */
  equals?: string | number | boolean | Array<string | number | boolean>;
  /** `true` 表示取反（`not equals` / "不存在"）。 */
  not?: boolean;
}

export interface RuntimeContract {
  /** 契约属于哪个运行时；必须与目录名一致（写错会让"给 claude 写的契约"被 codex 读到）。 */
  runtime: string;
  /** `--version` 的原样输出。平台拿它跟实况比对，对不上就是"CLI 换版本了、契约该重做"。 */
  cliVersion: string;
  /** 探测时的 `--help` 全文 sha256（`sha256:<hex>`）。见 {@link helpFingerprint} 的说明：不逐轮校验。 */
  helpFingerprint: string;
  /**
   * 谁生成的（`meta-agent`）与什么时候（ISO 8601）。审计用：这文件不是人写的。
   * 缺失不算契约无效（它不参与拼 argv）——会因为一个审计字段把一份能用的契约判死，得不偿失。
   */
  derivedBy: string;
  derivedAt: string;
  /** 每一轮都要带的基础参数（非交互、流式输入输出等）。 */
  invoke: {
    args: string[];
    /** 这一轮的任务怎么交付：`stdin`（默认，写进标准输入）或 `argv`（追加到命令行末尾）。 */
    task?: "argv" | "stdin";
    /**
     * 任务走 stdin 时，命令行**末尾**要加的那个标记（dsh 的 `-`）：有的 CLI 靠它才知道去标准输入读任务。
     * 省略表示不加；它一定排在所有开关之后。
     */
    taskArg?: string;
  };
  /**
   * 怎么用这个 CLI **自己的**会话 id 续上多轮（`--session-id <id>` 那种）。
   * 整段省略表示它不记上下文——每轮互相独立，平台不会假装它记得。
   */
  session?: { flag: string };
  /** 怎么读 stdout；整段省略 = 全文即答案。 */
  stream?: RuntimeContractStream;
  /** 怎么把智能体的身份（`agent.md`）交给 CLI；没有这种开关就整段省略。 */
  systemPrompt?: RuntimeContractSystemPrompt;
  /** 怎么指定模型；省略表示这个 CLI 不接受模型参数（那就跟随它自己的默认）。 */
  model?: RuntimeContractSlot;
  /** 怎么指定思考强度：平台的四档 → 这个 CLI 的取值。 */
  thinking?: RuntimeContractThinking;
  /** 参数不吃开关、而是吃一份配置文档时，那份文档怎么写（见 {@link RuntimeContractConfig}）。 */
  config?: RuntimeContractConfig;
  /** 平台的三个权限档各自对应哪些参数。 */
  permissions: Record<PermissionPreset, RuntimeContractPermission>;
}

/**
 * 一个「有开关就拼 argv、没有开关就把取值交给配置文档」的可选段。
 *
 * `flag` **可以省略**：有的 CLI 根本没有对应的开关，这个取值只能走 {@link RuntimeContractConfig} 的
 * 占位符（dsh 的模型与思考强度就活在它的插件配置里）。省略时平台不往 argv 里发这一项，但取值照样
 * 交给文档里的 `{{model}}` / `{{thinking}}`。
 */
export interface RuntimeContractSlot {
  flag?: string;
}

/**
 * 身份（`agent.md`）怎么交给 CLI。
 *
 * `kind: "text"`（默认，也是所有旧契约的形状）= flag 后面直接跟身份全文。
 * `kind: "file"` = flag 后面跟**文件路径**：平台把身份写进会话目录，再把路径交过去。
 *
 * 为什么要有 file：身份全文进 argv 意味着它同时出现在**进程表**里（任何本机用户 `ps` 都看得到），
 * 而 Claude Code 这类 CLI 恰好提供了 `--append-system-prompt-file`。用它既隐藏了提示词，也绕开了
 * 超长 argv 的上限；文件写在数据目录的会话目录下（0600），与平台自己的其它会话数据同级。
 */
export interface RuntimeContractSystemPrompt extends RuntimeContractSlot {
  kind?: "text" | "file";
}

/** 思考强度：平台四档 → 这个 CLI 自己的叫法（`{{thinking}}` 占位符取的就是这里查出来的值）。 */
export interface RuntimeContractThinking extends RuntimeContractSlot {
  levels: Record<ThinkingEffort, string>;
}

export interface RuntimeContractPermission {
  /** 直接拼到命令行上的参数。 */
  args: string[];
  /**
   * 这一档会不会**绕过权限检查**（一般是 `danger-full-access`）。
   *
   * 只用来做一件事：`read-only` / `workspace-write` 声称自己 `escalates` 是自相矛盾的，那样的契约
   * 直接判无效——它要么写错了档，要么那个 CLI 根本没有只读档、被凑了一个"看起来只读"的档。
   */
  escalates?: boolean;
}

/**
 * **配置文档通道**：这个 CLI 的参数不吃开关，而吃一份文件 / 一个环境变量里的文档。
 *
 * 为什么契约里必须能表达它：`invoke` / `model.flag` / `permissions.args` 只覆盖「参数就是开关」的
 * CLI。dsh（`--patch` 一份 YAML）、opencode（`OPENCODE_CONFIG_CONTENT`）、codex（`-c key=value`）
 * 都不是这种——它们的模型、权限、身份全在插件配置层。而「那份文档怎么写」同样是**跟版本走的事实**
 * （插件行的名字、配置键、文档形状都会变），所以同样由接入时的探测给出，不写死在适配器里。
 *
 * 文档由片段拼成（见 {@link RuntimeContractConfigFragment}），片段里的字符串可以带 `{{…}}` 占位符
 * ——平台会话里选的东西（模型、思考强度、权限档）就是这样进到文档里的。取值见
 * {@link ContractConfigValues}；某个占位符没有取值（比如这一轮没选模型）时，**承载它的那个键整个不写**，
 * 而不是写一个空字符串（空字符串在多数 CLI 里是“显式设成空”，含义完全不同）。
 */
export interface RuntimeContractConfig {
  /** 文档怎么交给 CLI：写一份文件（`--patch <file>`），还是写进一个环境变量。 */
  kind: "file" | "env";
  /** `kind: "file"` 时带文件路径的那个开关（dsh 的 `--patch`）。 */
  flag?: string;
  /** `kind: "env"` 时那个环境变量名。 */
  env?: string;
  /** 文档序列化成什么。默认 `json`。 */
  format?: "yaml" | "json";
  /** `kind: "file"` 的文件名（不含扩展名），默认 `config`。 */
  file?: string;
  /**
   * 平台连接在 CLI 侧的路由名模板（`{{connectionId}}` 可用），渲染结果就是占位符 `{{routeId}}`。
   * 有的 CLI 要求先注册一条供应商路由、再按那个名字引用它（dsh 的 `dsh-connection-<id>`），
   * 而这个名字怎么起只有 CLI 自己知道。
   */
  routeId?: string;
  /**
   * 把连接的密钥注入这些环境变量：变量名 → 占位符（目前只有 `{{apiKey}}` 有意义）。
   * 密钥仍然**只在子进程环境里**——不进 argv、不落盘（见本文件顶部的不变量）。
   */
  secrets?: Record<string, string>;
  /** 文档由这些片段拼成：数组拼起来，对象深合并，标量后者覆盖前者。 */
  fragments: RuntimeContractConfigFragment[];
}

/** 文档的一段；`when` 决定它什么时候进文档——平台这一轮用的是哪来的模型。 */
export interface RuntimeContractConfigFragment {
  when: "always" | "connection" | "cli";
  value: unknown;
}

/**
 * 渲染 `config` 文档时平台交出去的值：**平台侧的词汇**（会话里存的就是这些），不是 CLI 的。
 * 哪些能出现、写成什么样，由 {@link CONFIG_PLACEHOLDERS} 钉住。
 */
export interface ContractConfigValues {
  /** 这一轮的模型 id。 */
  model?: string;
  /** 模型来自 CLI 自带路由（`<provider>/<model>`）时的 provider 那一半。 */
  provider?: string;
  /** 模型来自平台连接时的连接 id。 */
  connectionId?: string;
  /** 模型来自平台连接时，那条连接的上游地址。 */
  baseUrl?: string;
  /** 模型来自平台连接时，那条连接的密钥（只该进 `secrets`）。 */
  apiKey?: string;
  /** 会话的权限档。 */
  permission?: PermissionPreset;
  /** 会话的思考强度。 */
  effort?: ThinkingEffort;
  /** CLI 侧声明模型元数据时的两个数（平台默认值）。 */
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 这个模型支持哪些输入（平台模型目录里知道时才有；不知道时不写这一项）。 */
  modelInput?: string[];
}

/** `config` 文档的渲染结果：文档全文 + 它该去哪 + 要注入哪些密钥。 */
export interface RenderedContractConfig {
  text: string;
  /** `kind: "file"`：文件名（调用方给出目录）。 */
  fileName?: string;
  /** `kind: "env"`：写进哪个环境变量。 */
  env?: string;
  /** 要注入子进程环境的密钥（变量名 → 密钥明文）。 */
  secrets: Record<string, string>;
}

/**
 * 占位符的词表：**只有这些**。写了别的直接判契约无效——拼出一个空字符串不会当场报错，而会变成
 * 每一轮都失败、且看不出原因的参数，比拒绝难查得多。
 */
export const CONFIG_PLACEHOLDERS = ["model", "provider", "connectionId", "routeId", "baseUrl", "permission", "thinking", "contextWindow", "maxOutputTokens", "modelInput"] as const;

/**
 * 配置文档的路径在 `invoke.args` 里怎么出现。
 *
 * 为什么要这个：**同一个 CLI 的参数可以分好几层解析**，顺序不是随便排的。dsh 就是现成例子：
 * `--patch` 属于启动层，`--json` / `--session-id` 属于那个 app，写成「`--json` 后再给 `--patch`」
 * 会被它自己的参数解析以 `unknown option '--patch'` 回绍（我们真机撞过）。这是那个 CLI 的事实，
 * 所以顺序写进契约（`"args": ["--profile","headless","--patch","{{config}}","--json"]`），
 * 而不是由适配器猜一个“通常放哪儿都行”的位置。
 */
export const CONFIG_ARG_PLACEHOLDER = "{{config}}";

/**
 * “该不该（重新）接入”的答案，给界面看。
 *
 * `stale` 是唯一需要解释的：契约在、CLI 也装了，但 `--version` 跟契约里记的对不上——CLI 升级过，
 * 参数可能已经变了。**不因此拒绝运行**（一次无害的小版本升级不该让整天在跑的东西停下），只是把
 * "该重新接入了"摆到界面上。
 */
export interface RuntimeContractStatus {
  state: "missing" | "invalid" | "stale" | "ready";
  cliVersion?: string;
  derivedBy?: string;
  derivedAt?: string;
  /** 实况版本（`stale` 时与 {@link cliVersion} 一起看，一眼看出"从哪变到哪"）。 */
  liveVersion?: string;
  /** 契约哪里不合形状（`invalid` 时逐条列出，不是一句"格式错误"）。 */
  problems?: string[];
}

export interface LoadedContract {
  /** 校验通过的契约；没有就是 `null`（原因在 `problems`）。 */
  contract: RuntimeContract | null;
  problems: string[];
}

/** 契约文件的位置。与那个运行时的会话目录同级（`runtimeRoot/claude/sessions/…`）。 */
export function contractPath(runtimeRoot: string, runtime: string): string {
  return path.join(runtimeRoot, runtime, "contract.json");
}

/**
 * `--help` 全文的指纹。**平台不每轮校验它**——校验要真的再跑一次 `--help`，而它跟版本号不同，
 * 拿不到便宜的信息。它的用途是"重新接入时能判断帮助文本变没变"，以及留一份审计线索。
 * 记住的是文本原文，所以 CLI 改了一句帮助也会变，比版本号灵敏。
 */
export function helpFingerprint(helpText: string): string {
  return `sha256:${createHash("sha256").update(helpText).digest("hex")}`;
}

/**
 * 契约 → 这次要用的 argv。
 *
 * 顺序固定：**基础参数 → 系统提示 → 模型 → 思考强度 → 权限**。权限放最后有实际意义：它含
 * `--dangerously-skip-permissions` 这类"覆盖前面"的开关，放最后才不会被别的参数夹在中间。
 *
 * 缺项就是"不发这一项"：没有 `model.flag` 的契约不传模型（跟随 CLI 自己的默认），与各适配器
 * "没选就什么都不发"的既有口径一致。
 */
export function contractInvocation(contract: RuntimeContract, request: {
  model?: string;
  effort?: ThinkingEffort;
  permission: PermissionPreset;
  /** 智能体身份（`agent.md`）的全文；契约里有 `systemPrompt.flag` 时才用得上。 */
  systemPrompt?: string;
  /** `config.kind: "file"` 时这一轮写好的那份文档的路径（调用方先渲染、落盘，再拼这一项）。 */
  configPath?: string;
}): string[] {
  const args: string[] = [];
  for (const arg of contract.invoke.args) {
    if (!arg.includes(CONFIG_ARG_PLACEHOLDER)) { args.push(arg); continue; }
    // 这一轮没写文档（`kind: "file"` 的契约里不该发生）：把它自己与紧邻它前面的那个开关一起不写，
    // 否则命令行上会留下一个没有取值的 `--patch`，比少一个参数更难看懂。
    if (!request.configPath) { if (args.at(-1)?.startsWith("-")) args.pop(); continue; }
    args.push(arg.replaceAll(CONFIG_ARG_PLACEHOLDER, request.configPath));
  }
  // 两种写法二选一（`parseContract` 不让同时出现）：
  // - `invoke.args` 里有 `{{config}}`：位置由契约给（dsh：启动层的 `--patch` 必须在 app 参数之前）；
  // - 否则 `config.flag` 给个开关，插在基础参数之后：它跟一次调用的输入有关，但不是权限那类“覆盖前面”的开关。
  if (contract.config?.kind === "file" && contract.config.flag && request.configPath && !contract.invoke.args.some((arg) => arg.includes(CONFIG_ARG_PLACEHOLDER))) {
    args.push(contract.config.flag, request.configPath);
  }
  if (contract.systemPrompt?.flag && request.systemPrompt) args.push(contract.systemPrompt.flag, request.systemPrompt);
  if (contract.model?.flag && request.model) args.push(contract.model.flag, request.model);
  if (contract.thinking?.flag && request.effort && contract.thinking.levels[request.effort]) args.push(contract.thinking.flag, contract.thinking.levels[request.effort]);
  const permission = contract.permissions[request.permission];
  if (permission) args.push(...permission.args);
  return args;
}

/**
 * 把契约里的 `config` 渲染成这一轮要交出去的那份文档（契约没写 `config` 就是 `undefined`）。
 *
 * 片段的选取看“这一轮的模型是哪来的”：平台连接 → `connection` 那组，CLI 自带路由 → `cli` 那组，
 * 两者都不是（跟着 CLI 自己的默认配置）→ 只有 `always` 那组。dsh 的 `agent-default-model` 就这样
 * 在“运行时默认模型”下自然消失——它不是被特判掉的，而是本来就没东西可写。
 *
 * **不抛错**：这一层只做拼装，形状已经由 `parseContract` 校验过。
 */
export function renderContractConfig(contract: RuntimeContract, values: ContractConfigValues): RenderedContractConfig | undefined {
  const config = contract.config;
  if (!config) return undefined;
  const vars: Record<string, unknown> = {
    model: values.model,
    provider: values.provider,
    connectionId: values.connectionId,
    routeId: config.routeId && values.connectionId ? fillPlaceholders(config.routeId, { connectionId: values.connectionId }) : undefined,
    baseUrl: values.baseUrl,
    permission: values.permission,
    thinking: values.effort ? contract.thinking?.levels[values.effort] : undefined,
    contextWindow: values.contextWindow,
    maxOutputTokens: values.maxOutputTokens,
    modelInput: values.modelInput,
  };
  const document = config.fragments
    .filter((fragment) => fragment.when === "always"
      || (fragment.when === "connection" && values.connectionId !== undefined)
      || (fragment.when === "cli" && values.provider !== undefined))
    .reduce<unknown>((merged, fragment) => mergeDocument(merged, fillPlaceholders(fragment.value, vars)), undefined);
  const text = config.format === "yaml" ? stringifyYaml(document) : `${JSON.stringify(document, null, 2)}\n`;
  const secrets: Record<string, string> = {};
  for (const [name, template] of Object.entries(config.secrets ?? {})) {
    const resolved = values.apiKey ? fillPlaceholders(template, { apiKey: values.apiKey }) : undefined;
    if (typeof resolved === "string") secrets[name] = resolved;
  }
  return {
    text,
    ...(config.kind === "file" ? { fileName: `${config.file ?? "config"}.${config.format === "yaml" ? "yml" : "json"}` } : { env: config.env }),
    secrets,
  };
}

/**
 * 契约与实况对不上时，附在运行时错误后面的那句话。
 *
 * 它替掉的是一段只会猜特定报错文案的代码：“这台机器上的 X 不认识 --json”这类判断不该由平台做
 * （它只知道用户装的那一版；报错本身由 CLI 给出），平台能确定的是**契约是按哪一版冻结的**。
 */
export function contractVersionNote(frozenAt: string, live: string | undefined): string {
  if (!live || live === frozenAt) return "";
  return `\n（这个运行时的调用参数是按 \`${frozenAt}\` 冻结的，这台机器上现在是 \`${live}\`：参数可能已经变了，去「设置 → 运行时」点「重新接入」，按现装的那一版重新探测一次。）`;
}

/** 一个运行时还没接入时给用户的那句话（借了“没接入”与“契约坏了”两种情形的歧义）。 */
export function contractMissingMessage(request: { runtime: string; command: string | undefined; runtimeRoot: string; problems: string[] }): string {
  const file = contractPath(request.runtimeRoot, request.runtime);
  const bin = request.command ? `\`${request.command}\`` : "这个 CLI";
  if (request.problems.length) return `运行时「${request.runtime}」的契约不可用（${file}）：${request.problems.join("；")}。在「设置 → 运行时」里点「接入」，让元智能体按这台机器上的 ${bin} 重新生成一份。`;
  return `运行时「${request.runtime}」还没有接入：平台不知道该怎么调用 ${bin}（缺少契约 ${file}）。在「设置 → 运行时」里点「接入」，让元智能体探测一次这台机器上的 ${bin}。`;
}

/**
 * 契约状态（`missing` / `invalid` / `stale` / `ready`）的**唯一一份**算法，给所有 `contractDriven`
 * 运行时的 `contractStatus()` 用。
 *
 * 它说的是**契约**的状态，不是这个运行时能不能用——后者是 `healthCheck()`。所以契约在、二进制没了
 * 的时候这里照样如实回答“就绪”，界面按 `healthy` 先把「不可用」摆出来。
 *
 * `liveVersion` 由调用方探（它同时是 `healthCheck` 的答案，两处走同一条探法才不会出现第三种状态）。
 * 版本变了就判 `stale`：`--help` 变了平台看不出来，但版本变了几乎一定意味着参数可能变了。
 */
export function contractStatusFor(runtimeRoot: string, runtime: string, liveVersion: string | undefined): RuntimeContractStatus {
  const { contract, problems } = loadContract(runtimeRoot, runtime);
  const live = liveVersion ? { liveVersion } : {};
  if (!contract) return problems.length ? { state: "invalid", problems, ...live } : { state: "missing", ...live };
  return {
    state: liveVersion && liveVersion !== contract.cliVersion ? "stale" : "ready",
    cliVersion: contract.cliVersion, derivedBy: contract.derivedBy, derivedAt: contract.derivedAt, ...live,
  };
}

/**
 * 读并校验契约。**从不抛错**：文件不存在、读不动、JSON 坏了、形状不对，都只是"没有可用契约"，
 * 由调用方决定怎么表现（界面显示"要接入"，会话开始时给一句能看懂的错误）。
 *
 * 校验是**形状**级的，不是语义级的：它保证"拼出来的 argv 不会因为一个字段写错而变成一个诡异的
 * 参数"，但不判断这些参数对某个 CLI 版本来讲对不对——那只有 CLI 自己知道，也正是"接入"要由 AI
 * 探一次的原因。
 */
export function loadContract(runtimeRoot: string, runtime: string): LoadedContract {
  let raw: string;
  try {
    raw = readFileSync(contractPath(runtimeRoot, runtime), "utf8");
  } catch {
    return { contract: null, problems: [] }; // 还没接入：不是错误状态
  }
  return parseContract(parseJson(raw), runtime);
}

export function parseContract(value: unknown, runtime: string): LoadedContract {
  const problems: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return { contract: null, problems: ["契约必须是一个 JSON 对象"] };
  const source = value as Record<string, unknown>;

  const name = text(source.runtime);
  if (!name) problems.push("runtime 缺失");
  else if (name !== runtime) problems.push(`runtime 是 "${name}"，与这个运行时的名字 "${runtime}" 不一致`);

  const cliVersion = text(source.cliVersion);
  if (!cliVersion) problems.push("cliVersion 缺失（应为 `--version` 的输出）");
  const fingerprint = text(source.helpFingerprint);
  if (!fingerprint) problems.push("helpFingerprint 缺失");
  const derivedBy = text(source.derivedBy);
  const derivedAt = text(source.derivedAt);

  const invoke = source.invoke as Record<string, unknown> | undefined;
  const invokeArgs = tokens(invoke?.args, "invoke.args", problems);
  if (!invokeArgs.length) problems.push("invoke.args 不能为空：至少要给出让 CLI 以流式、非交互方式跑起来的基础参数");
  const task = text(invoke?.task);
  if (task !== undefined && task !== "argv" && task !== "stdin") problems.push('invoke.task 只能是 "stdin" 或 "argv"');

  const taskArg = singleToken(invoke?.taskArg, "invoke.taskArg", problems);

  const session = flag(source.session, "session", problems);
  const stream = parseStream(source.stream, problems);

  const systemPrompt = systemPromptSlot(source.systemPrompt, "systemPrompt", problems);
  const model = slot(source.model, "model", problems);

  let thinking: RuntimeContractThinking | undefined;
  const thinkingSource = source.thinking as Record<string, unknown> | undefined;
  if (thinkingSource && typeof thinkingSource === "object") {
    const thinkingFlag = singleToken(thinkingSource.flag, "thinking.flag", problems);
    const levels = thinkingSource.levels as Record<string, unknown> | undefined;
    const resolved: Record<string, string> = {};
    for (const effort of THINKING_EFFORTS) {
      const level = singleToken(levels?.[effort], `thinking.levels.${effort}`, problems);
      if (!level) problems.push(`thinking.levels.${effort} 缺失：平台四档思考强度必须齐全`);
      else resolved[effort] = level;
    }
    if (THINKING_EFFORTS.every((effort) => resolved[effort])) thinking = { ...(thinkingFlag ? { flag: thinkingFlag } : {}), levels: resolved as Record<ThinkingEffort, string> };
  } else problems.push("thinking 缺失：平台四档思考强度必须给出映射");

  const config = parseConfig(source.config, problems);
  // 文档路径的两种写法：`config.flag`（开关放哪由平台按约定插）或 `invoke.args` 里的 `{{config}}`
  // （位置由契约给）。同时用两份 = 命令行上会出现两次路径，所以拒掉；一个都没有 = 那份文档根本交不到它手里。
  const configed = invokeArgs.some((arg) => arg.includes(CONFIG_ARG_PLACEHOLDER));
  if (!config) {
    if (configed) problems.push(`invoke.args 里用了 ${CONFIG_ARG_PLACEHOLDER}，但没有 config 段`);
  } else if (config.flag && configed) {
    problems.push(`${CONFIG_ARG_PLACEHOLDER} 与 config.flag 二选一：同时写会把文档路径给两次`);
  } else if (config.kind === "file" && !configed && !config.flag) {
    problems.push(`config.flag 缺失：kind 为 file 时要给出带路径的那个开关，或把它写进 invoke.args 的 ${CONFIG_ARG_PLACEHOLDER}`);
  } else if (config.kind === "env" && configed) {
    problems.push(`${CONFIG_ARG_PLACEHOLDER} 只对 kind: "file" 有意义：kind 为 env 时文档走环境变量`);
  }

  const permissionsSource = source.permissions as Record<string, unknown> | undefined;
  const permissions: Record<string, RuntimeContractPermission> = {};
  for (const preset of PERMISSION_PRESETS) {
    const entry = permissionsSource?.[preset] as Record<string, unknown> | undefined;
    if (!entry || typeof entry !== "object") { problems.push(`permissions.${preset} 缺失：三个权限档必须齐全`); continue; }
    const args = tokens(entry.args, `permissions.${preset}.args`, problems);
    const escalates = entry.escalates === true;
    if (escalates && preset !== "danger-full-access") problems.push(`permissions.${preset} 标了 escalates：只有会绕过权限检查的档才能这么标`);
    permissions[preset] = { args, ...(escalates ? { escalates: true } : {}) };
  }

  if (problems.length) return { contract: null, problems };
  return {
    contract: {
      runtime: name!, cliVersion: cliVersion!, helpFingerprint: fingerprint!,
      derivedBy: derivedBy ?? "unknown", derivedAt: derivedAt ?? "unknown",
      invoke: { args: invokeArgs, ...(task === "argv" || task === "stdin" ? { task } : {}), ...(taskArg ? { taskArg } : {}) }, ...(session ? { session } : {}), ...(stream ? { stream } : {}), ...(systemPrompt ? { systemPrompt } : {}), ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}), ...(config ? { config } : {}), permissions,
    },
    problems: [],
  };
}

/**
 * 交给元智能体的接入指令：**契约格式只在这里出现一次**，它和 {@link parseContract} 是一对
 * （校验拒什么，这里就要求什么）。
 *
 * 指令里刻意**不含任何具体 CLI 的参数**：那份知识正是要它去探出来的。这里只讲形状、口径和边界。
 */
export function contractActivationPrompt(request: { runtime: string; command: string; contractFile: string; now: string; /** 输出解读已经写在平台的专用适配器里（`ProviderFactory.outputMappingInAdapter`）时，契约不用再回答 `stream`。 */ outputMappingInAdapter?: boolean }): string {
  return [
    `平台要接入外部 CLI 运行时「${request.runtime}」，请探测这台机器上的 \`${request.command}\` 并生成它的**运行时契约**。`,
    "",
    "契约是平台此后调用这个 CLI 的唯一依据：平台代码里没有任何跟版本相关的参数知识，参数由你在这次接入时探一次、冻结下来。所以请**以实际输出为准**，不要凭记忆写。",
    "",
    "## 步骤",
    "",
    `1. 探版本：\`${request.command} --version\``,
    `2. 读帮助：\`${request.command} --help\`（参数知识的唯一来源；也可以看 \`--help\` 里指向的其它子命令帮助）`,
    `3. **试用（必做）**：真的跑一次，看它到底吐什么。按 \`--help\` 里“把任务传进去”的写法跑一句最简任务（例如让它在 stdout 上回一句 \`say OK\`），把 **stdout 原样抓下来**：`,
    ...(request.outputMappingInAdapter ? [] : [
      "   - 每一行是 JSON 对象还是纯文本？（决定 `stream.framing`）",
      "   - 助手正文 / 思考 / 工具调用 / 工具结果 / 最终答案 / 错误分别在哪一行的哪个字段？（决定 `stream.rules`）",
    ]),
    "   - 任务是从 stdin 读还是当命令行参数？末尾要不要加个标记（比如 `-`）才知道去 stdin 读？（决定 `invoke.task` / `invoke.taskArg`）",
    "   - 它会不会吐会话 id，或者接不接受你给的会话 id？（决定要不要写 `session`）",
    "   - 模型 / 思考强度 / 权限 / 身份（agent.md）在它这边是怎么配的？有没有一份配置文件（`--patch` / `--config`）或一个环境变量（`XXX_CONFIG_CONTENT`）能把它们交给它？（决定要不要写 `config`）",
    "   - 失败时长什么样（非零退出码？某个 `status`/`type` 字段？）",
    `4. 组装契约 JSON，写到：\`${request.contractFile}\``,
    "5. 回报：版本号、三个权限档各选了哪些参数、四档思考强度分别映射到什么、契约里每一项的依据（哪一条 `--help` / 哪一行输出），以及任何拿不准的地方。",
    "",
    "只写这一个文件。不要改平台代码、不要改任何配置。试用留下的临时文件删干净。",
    "",
    "## 契约格式",
    "",
    "```json",
    "{",
    `  "runtime": "${request.runtime}",`,
    '  "cliVersion": "<`--version` 的原样输出，去掉首尾空白>",',
    '  "helpFingerprint": "sha256:<`--help` 全文的 sha256，64 位十六进制>",',
    '  "derivedBy": "meta-agent",',
    `  "derivedAt": "${request.now}",`,
    '  "invoke": { "args": ["<每一轮都要带的基础参数：非交互、流式输入输出等>"], "task": "stdin", "taskArg": "<任务走 stdin 时末尾那个标记，常见是 `-`；不加就省掉这一项>" },',
    '  "session": { "flag": "<怎么传 CLI 自己的会话 id 以续上多轮；它每轮独立就整段省略>" },',
    ...(request.outputMappingInAdapter ? [] : [
      '  "stream": {',
      '    "framing": "jsonl",',
      '    "rules": [',
      '      { "event": "text", "when": [{ "path": "type", "equals": "text" }], "from": { "text": "text" } },',
      '      { "event": "session", "when": [{ "path": "type", "equals": "session" }], "from": { "sessionId": "sessionId" } },',
      '      { "event": "final", "when": [{ "path": "type", "equals": "final" }], "from": { "text": "text" } },',
      '      { "event": "error", "when": [{ "path": "type", "equals": "error" }], "from": { "message": "message" } }',
      '    ]',
      '  },',
    ]),
    '  "systemPrompt": { "flag": "<怎么把 agent.md 追加进去；没有这种开关就整段省略>", "kind": "<text | file：flag 吃正文还是吃文件路径；有 -file 形式时优先 file>" },',
    '  "model": { "flag": "<怎么指定模型；不接受模型参数就整段省略>" },',
    '  "thinking": { "flag": "<怎么指定思考强度；只能走配置文档就省掉 flag>", "levels": { "low": "<>", "medium": "<>", "high": "<>", "max": "<>" } },',
    '  "config": {',
    '    "kind": "file",',
    '    "flag": "<带文件路径的那个开关，比如 --patch>",',
    '    "format": "yaml",',
    '    "secrets": { "<环境变量名>": "{{apiKey}}" },',
    '    "routeId": "<要按路由名引用供应商时给它起名的模板，{{connectionId}} 可用>",',
    '    "fragments": [',
    '      { "when": "always", "value": { "<永远写进去的插件/配置行>": { "<键>": "<值>" } } },',
    '      { "when": "connection", "value": { "<模型来自平台连接时写的行>": { "<键>": "{{model}}" } } },',
    '      { "when": "cli", "value": { "<模型是 CLI 自带路由时写的行>": { "<键>": "{{provider}}/{{model}}" } } }',
    '    ]',
    '  },',
    '  "permissions": {',
    '    "read-only": { "args": ["<>"] },',
    '    "workspace-write": { "args": ["<>"] },',
    '    "danger-full-access": { "args": ["<>"], "escalates": true }',
    "  }",
    "}",
    "```",
    "",
    "各字段的口径：",
    "",
    "- `invoke.args`：让这个 CLI 以「一条命令服务整个会话、按行流式进出」的方式跑起来的那组开关。",
    "- `invoke.task`：`stdin` = 这一轮的话写进标准输入（默认；长提示词不进进程表）；`argv` = 追加到命令行末尾。",
    "- `invoke.taskArg`：任务走 stdin 时，命令行**末尾**要加的那个标记（`-` 那种）；不加就整项省略。",
    ...(request.outputMappingInAdapter ? [
      "- `stream`：这个运行时的输出解读**平台已经有了**（写在平台的专用适配器里，随平台版本走、有测试守着），所以**不要写 `stream`**——它写了也不会被用。",
    ] : [
      "- `stream`：**怎么读 stdout**。整段省略 = 进程跑完、stdout 全文就是答案（没流式、没工具事件）。写了就必须如实映射：写错的映射比没有映射更糟（会把错误当答案）。",
      "  - `framing`：`jsonl` 每行一个 JSON 对象；`text` 每行一段正文。",
      "  - `rules`：**按顺序**试，第一条命中的生效。`path` 是点分路径（`a.b.0.c`；`@` 表示整条消息）；`when` 数组表示**全部满足**；条件不写 `equals` 表示「这个字段在」；`not: true` 取反。",
      "  - `event` 与 `from` 字段名：`text`→`text`；`reasoning`→`text`；`tool_started`→`tool`/`callId`/`input`；`tool_completed`→`tool`/`callId`/`output`/`status`（可选 `\"failed\": true` 表示命中即算失败）；`final`→`text`；`error`→`message`；`session`→`sessionId`。取值缺失的项自动跳过（不会发出空名工具事件）。",
      "  - 只写你真的**在输出里见到**的规则；没见到的别写。全不命中时平台忽略那行，不报错。",
    ]),
    "- `session.flag`：CLI 自己的会话 id 怎么传（平台从第二轮起带上它；跨轮记忆靠这个）。它不记上下文就整段省略。",
    "- `systemPrompt.flag`：智能体的身份（agent.md）要**追加**在 CLI 自己的系统提示之后，不是替换它；只能靠配置文档或环境变量传就省掉 `flag`（那个取值走 `config` 的占位符）。",
    "- `systemPrompt.kind`：默认 `text`（flag 后面直接跟身份全文）。若这个 CLI 有接收**文件路径**的写法（如 `--append-system-prompt-file`），必须写 `file`——平台会把身份写进会话目录、argv 里只留路径，这样提示词不会出现在进程表里，也不受 argv 长度限制。",
    "- `config`（**参数不吃开关、而是吃一份文档的 CLI 才写**，否则整段省略）：那份文档怎么写、怎么交给它。",
    "  - `kind: \"file\"` 写一份文件，用 `flag` 把路径交给它（dsh 的 `--patch`）；`kind: \"env\"` 写进一个环境变量，用 `env` 给变量名（opencode 的 `OPENCODE_CONFIG_CONTENT`）。",
    "  - `fragments` 就是那份文档，按 `when` 分组：`always` 永远写进去（权限默认档、身份文件的找法这类）；`connection` 只在模型来自**平台配的连接**时写（把那条连接的上游地址、密钥环境变量、模型声明进去）；`cli` 只在模型是 CLI 自带路由（`<provider>/<model>`）时写。都不满足时（跟着 CLI 自己的默认模型）只有 `always` 那组进去。",
    "  - 片段叠法：数组拼起来，对象深合并，标量后者覆盖前者。",
    "  - 片段里的字符串可带占位符，**平台只认这些**（写别的名字整份契约作废）：`{{model}}` `{{provider}}` `{{connectionId}}` `{{routeId}}` `{{baseUrl}}` `{{permission}}` `{{thinking}}` `{{contextWindow}}` `{{maxOutputTokens}}` `{{modelInput}}`。某个占位符这轮没有取值时，**承载它的那个键整个不写**（不是写空字符串）——所以别为它再填一份“空”的默认值。",
    "  - `routeId`：这个 CLI 要按「路由名」引用供应商时，给它起名的模板（`{{connectionId}}` 可用）；它的取值就是占位符 `{{routeId}}`。",
    "  - `secrets`：连接密钥要注入哪些环境变量（`{\"OPENAI_API_KEY\": \"{{apiKey}}\"}`）。密钥**只进子进程环境**，不要把它写进文档别的地方。",
    "  - `format`：`yaml` / `json`；`file` 是文件名（不含扩展名，默认 `config`）。",
    "",
    "## 权限 / 模型 / 思考强度：必须和平台现有的选项一一对上",
    "",
    "这三项是**平台侧固定好的词汇**——会话里存的就是这几个值，平台只是把它们交给契约去翻译成参数。所以契约不是「自由发挥」，而是把平台的每个选项**逐个**接上；缺一个，那一档的会话就跑不起来。",
    "",
    "- **权限**（键固定为这三个，缺一不可）：",
    "  - `read-only`：真的不能改这台机器。没有原生只读档时，用「禁掉会改机器的工具」（写文件、改文件、跑命令的那几个）来表达。",
    "  - `workspace-write`：能在工作区里改文件，但**不该有**绕过检查的意思。",
    "  - `danger-full-access`：真的全权限（绕过检查 / 不问就做）。这一档写不实，用户的会话会一直卡在「等批准」上——那是这一档最要命的失败方式。",
    "  - `args` 里只有会**绕过权限检查**的档才写 `\"escalates\": true`（通常只有 `danger-full-access`）。给前两档标它会直接判为无效契约。",
    "- **思考强度**（键固定为这四个，缺一不可）：`low` / `medium` / `high` / `max`。**值**用这个 CLI 自己的叫法；它档位更少或名字不同时按最近邻映射（几档映射到同一个值是允许的，比硬塞一个 CLI 不认的值好）。",
    "- **模型**：`model.flag` 只回答「**怎么**把模型传进去」（传不了就省掉 `flag`，改用 `config` 里的 `{{model}}`）。模型 id 本身由平台给（用户在「模型提供商」里配的连接解析出来的那个），所以**不要把模型清单或任何具体模型名写进契约**；也不要在契约里替平台挑模型。",
    "",
    "共同的一条：参数名与取值都必须是这个 CLI **真的接受**的（`--help` 里列出的那些）。自己发明的名字不会立刻报错，而是每一轮都以非零退出码失败——比写错还难查。",
    "",
    "## 会被校验的形状（写错会整份作废）",
    "",
    "- 参数与各 `flag` 必须是**单个 token**：不含空白、不为空。平台把它们直接交给 spawn，不做二次切分，`\"--model abc\"` 这样写会变成一个诡异的参数。",
    "- JSON 必须合法；四档思考强度、三档权限齐全；`runtime` 必须等于上面那个名字。",
    ...(request.outputMappingInAdapter ? [] : [
      "- `stream.framing` 只能是 `\"text\"` 或 `\"jsonl\"`；每条 `rules` 的 `event` 只能是允许的那七个之一；`from` 的值必须是路径字符串。",
    ]),
    "- `config.kind` 只能是 `\"file\"` / `\"env\"`；`kind: \"file\"` 必须有 `flag`、**或者**把 `{{config}}` 写进 `invoke.args`（位置由你定）；`env` 必须给 `env`；`format` 只能是 `\"yaml\"` / `\"json\"`；`fragments` 不能为空。",
    "- `{{config}}` 是**命令行上的位置标记**（只出现在 `invoke.args` 里），跟上面那份文档占位符词表是两回事，别把它们混用；也不要跟 `config.flag` 同时出现（路径会被给两次）。",
    "- 占位符写错名字（不在上面那份词表里）会整份作废：拼出一个空串不会当场报错，只会变成每一轮都失败、且看不出原因的参数。",
    "- 写完自己再读一遍确认能解析。",
  ].join("\n");
}

/**
 * 一条消息该映射成哪个平台事件：返回第一条 `when` 命中的规则（都不命中就是 `undefined`，忽略）。
 * 规则与条件是**数据**（来自契约），平台这一侧只是执行它。
 */
export function matchStreamRule(stream: RuntimeContractStream, message: unknown): RuntimeContractStreamRule | undefined {
  return stream.rules?.find((rule) => streamConditionsMatch(message, rule.when));
}

/** 全部条件都满足才算命中（没写条件的规则总是命中）。 */
export function streamConditionsMatch(message: unknown, conditions: RuntimeContractStreamCondition[] | undefined): boolean {
  for (const condition of conditions ?? []) {
    const value = streamValue(message, condition.path);
    const exists = value !== undefined && value !== null;
    if (condition.equals === undefined) {
      if (condition.not ? exists : !exists) return false;
      continue;
    }
    const expected = Array.isArray(condition.equals) ? condition.equals : [condition.equals];
    const hit = expected.some((candidate) => candidate === value);
    if (condition.not ? hit : !hit) return false;
  }
  return true;
}

/**
 * 按点分路径从一条消息里取值（`a.b.0.c`）；`@` 表示消息本身，取不到返回 `undefined`。
 * 只支持"点分 + 数组下标"这种最小语法：契约里写不出表达式，也就没有解释器可被写坏。
 */
export function streamValue(message: unknown, path: string): unknown {
  if (path === "@" || path === "") return message;
  let current: unknown = message;
  for (const segment of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
    } else if (typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
    } else return undefined;
  }
  return current;
}

/** 取值 → 给人看的文本：字符串原样，标量 `String()`，对象/数组 JSON。 */
export function streamText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try { return JSON.stringify(value); } catch { return ""; }
}

/** 这一轮的任务怎么交给 CLI：契约没写就用 `stdin`（长提示词不进进程表）。 */
export function contractTask(contract: RuntimeContract): "argv" | "stdin" {
  return contract.invoke.task ?? "stdin";
}

function parseStream(value: unknown, problems: string[]): RuntimeContractStream | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) { problems.push("stream 必须是对象或整段省略"); return undefined; }
  const source = value as Record<string, unknown>;
  const framing = text(source.framing);
  if (framing !== "text" && framing !== "jsonl") { problems.push('stream.framing 必须是 "text" 或 "jsonl"'); return undefined; }
  const rules: RuntimeContractStreamRule[] = [];
  if (source.rules !== undefined && source.rules !== null) {
    if (!Array.isArray(source.rules)) problems.push("stream.rules 必须是数组");
    else source.rules.forEach((raw, index) => {
      const where = `stream.rules[${index}]`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) { problems.push(`${where} 必须是对象`); return; }
      const rule = raw as Record<string, unknown>;
      const event = text(rule.event);
      if (!event || !STREAM_EVENTS.includes(event as RuntimeContractStreamEvent)) { problems.push(`${where}.event 必须是 ${STREAM_EVENTS.join(" / ")} 之一`); return; }
      const when = parseConditions(rule.when, `${where}.when`, problems);
      const from: Record<string, string> = {};
      if (rule.from !== undefined && rule.from !== null) {
        if (typeof rule.from !== "object" || Array.isArray(rule.from)) problems.push(`${where}.from 必须是对象`);
        else for (const [field, value2] of Object.entries(rule.from as Record<string, unknown>)) {
          const value3 = text(value2);
          if (!value3) problems.push(`${where}.from.${field} 必须是路径字符串`);
          else from[field] = value3;
        }
      }
      rules.push({ event: event as RuntimeContractStreamEvent, ...(when.length ? { when } : {}), ...(Object.keys(from).length ? { from } : {}), ...(rule.failed === true ? { failed: true } : {}) });
    });
  }
  return { framing, ...(rules.length ? { rules } : {}), ...(source.stderrOnFailure === false ? { stderrOnFailure: false } : {}) };
}

function parseConditions(value: unknown, where: string, problems: string[]): RuntimeContractStreamCondition[] {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out: RuntimeContractStreamCondition[] = [];
  list.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { problems.push(`${where}[${index}] 必须是对象`); return; }
    const condition = raw as Record<string, unknown>;
    const path2 = text(condition.path);
    if (!path2) { problems.push(`${where}[${index}].path 缺失`); return; }
    const equals = parseEquals(condition.equals, `${where}[${index}].equals`, problems);
    out.push({ path: path2, ...(equals !== undefined ? { equals } : {}), ...(condition.not === true ? { not: true } : {}) });
  });
  return out;
}

function parseEquals(value: unknown, where: string, problems: string[]): string | number | boolean | Array<string | number | boolean> | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    if (!value.length) { problems.push(`${where} 不能是空数组`); return undefined; }
    if (value.some((item) => typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean")) { problems.push(`${where} 只能是字符串 / 数字 / 布尔`); return undefined; }
    return value as Array<string | number | boolean>;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  problems.push(`${where} 只能是字符串 / 数字 / 布尔（或它们的数组）`);
  return undefined;
}

const STREAM_EVENTS: readonly RuntimeContractStreamEvent[] = ["text", "reasoning", "tool_started", "tool_completed", "final", "error", "session"];

function text(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
}

function hasWhitespace(value: string): boolean {
  return /\s/.test(value);
}

/** 一个 `{ flag }` 形状的可选项：整段省略是允许的，写了一半（flag 缺失/含空白）不是。 */
function flag(value: unknown, where: string, problems: string[]): { flag: string } | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) { problems.push(`${where} 必须是 { "flag": "…" } 形状或整段省略`); return undefined; }
  const value2 = text((value as Record<string, unknown>).flag);
  if (!value2) { problems.push(`${where}.flag 缺失`); return undefined; }
  if (hasWhitespace(value2)) problems.push(`${where}.flag "${value2}" 含空白：参数必须是单个 token`);
  return { flag: value2 };
}

/** 一个可选的单 token 字符串：省略/空串给 `undefined`，含空白记一条 problem。 */
function singleToken(value: unknown, where: string, problems: string[]): string | undefined {
  const value2 = text(value);
  if (!value2) return undefined;
  if (hasWhitespace(value2)) { problems.push(`${where} "${value2}" 含空白：参数必须是单个 token`); return undefined; }
  return value2;
}

/**
 * 一个可选的 `{ flag }` 段：整段省略允许，写了但 `flag` 缺失**也**允许。
 * 后者不是坏契约：有些 CLI 根本没有对应的开关，这个取值只能走 `config` 文档的占位符。
 */
function slot(value: unknown, where: string, problems: string[]): RuntimeContractSlot | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) { problems.push(`${where} 必须是对象或整段省略`); return undefined; }
  const flagValue = singleToken((value as Record<string, unknown>).flag, `${where}.flag`, problems);
  return flagValue ? { flag: flagValue } : {};
}

/**
 * `systemPrompt` 比普通 slot 多一个 `kind`：它决定 flag 吃的是**正文**还是**文件路径**。
 * 只认这两个取值；写错会整份契约作废——一个拼错的 kind 会安静地退回 text，把身份重新塞回 argv。
 */
function systemPromptSlot(value: unknown, where: string, problems: string[]): RuntimeContractSystemPrompt | undefined {
  const parsed = slot(value, where, problems);
  if (!parsed) return undefined;
  const kind = text((value as Record<string, unknown>).kind);
  if (kind !== undefined && kind !== "text" && kind !== "file") {
    problems.push(`${where}.kind 只能是 "text" 或 "file"`);
    return undefined;
  }
  return { ...parsed, ...(kind ? { kind } : {}) };
}

/**
 * 校验 `config` 这一层。它跟其他层一样严：占位符写错名字、`kind` 两个必要字段缺一个，
 * 都不会在运行时报错，只会安静地拼出一份错文档——所以在这里就拒掉。
 */
function parseConfig(value: unknown, problems: string[]): RuntimeContractConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const before = problems.length;
  if (typeof value !== "object" || Array.isArray(value)) { problems.push("config 必须是对象或整段省略"); return undefined; }
  const source = value as Record<string, unknown>;
  const kind = text(source.kind);
  if (kind !== "file" && kind !== "env") { problems.push('config.kind 必须是 "file" 或 "env"'); return undefined; }
  const flagValue = singleToken(source.flag, "config.flag", problems);
  const envName = singleToken(source.env, "config.env", problems);
  // `kind: "file"` 要有东西把路径交给 CLI；到底是 `config.flag` 还是 `invoke.args` 里的 `{{config}}`，
  // 得两边都读完才知道，所以那条检查在 `parseContract` 里做。
  if (kind === "env" && !envName) problems.push("config.env 缺失：kind 为 env 时必须给出那个环境变量名");
  const format = source.format === undefined ? "json" : text(source.format);
  if (format !== "yaml" && format !== "json") problems.push('config.format 只能是 "yaml" 或 "json"');
  const file = singleToken(source.file, "config.file", problems);
  if (file && /[\\/]/.test(file)) problems.push(`config.file "${file}" 只能是文件名：不能带路径`);
  const routeId = text(source.routeId);
  if (routeId) checkPlaceholders(routeId, "config.routeId", problems, ["connectionId"]);
  const secrets: Record<string, string> = {};
  if (source.secrets !== undefined && source.secrets !== null) {
    if (typeof source.secrets !== "object" || Array.isArray(source.secrets)) problems.push("config.secrets 必须是对象");
    else for (const [name, template] of Object.entries(source.secrets as Record<string, unknown>)) {
      const secret = text(template);
      if (!secret) { problems.push(`config.secrets.${name} 必须是字符串`); continue; }
      checkPlaceholders(secret, `config.secrets.${name}`, problems, ["apiKey"]);
      secrets[name] = template as string;
    }
  }
  const fragments: RuntimeContractConfigFragment[] = [];
  if (!Array.isArray(source.fragments)) problems.push("config.fragments 必须是数组：文档由这些片段拼成");
  else if (!source.fragments.length) problems.push("config.fragments 不能为空");
  else source.fragments.forEach((raw, index) => {
    const where = `config.fragments[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { problems.push(`${where} 必须是对象`); return; }
    const fragment = raw as Record<string, unknown>;
    const when = text(fragment.when) ?? "always";
    if (when !== "always" && when !== "connection" && when !== "cli") { problems.push(`${where}.when 只能是 "always" / "connection" / "cli"`); return; }
    if (fragment.value === undefined) { problems.push(`${where}.value 缺失`); return; }
    checkPlaceholders(fragment.value, `${where}.value`, problems, CONFIG_PLACEHOLDERS);
    fragments.push({ when, value: fragment.value });
  });
  if (problems.length > before) return undefined;
  return {
    kind,
    ...(flagValue ? { flag: flagValue } : {}), ...(envName ? { env: envName } : {}),
    ...(format === "yaml" || format === "json" ? { format } : {}),
    ...(file ? { file } : {}), ...(routeId ? { routeId } : {}),
    ...(Object.keys(secrets).length ? { secrets } : {}), fragments,
  };
}

/** 把文档里的 `{{名字}}` 换成取值；取值没有时，整个键/整个数组成员丢掉（而不是变成空字符串）。 */
function fillPlaceholders(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === "string") return fillString(value, vars);
  if (Array.isArray(value)) return value.map((item) => fillPlaceholders(item, vars)).filter((item) => item !== undefined && item !== null);
  if (value && typeof value === "object") return fillKeys(value as Record<string, unknown>, vars);
  return value;
}

/** 一个字符串里的占位符：整串就是一个占位符时给**原值**（数字还是数字），否则就地拼接。 */
function fillString(value: string, vars: Record<string, unknown>): unknown {
  const whole = /^\{\{([a-zA-Z0-9_]+)\}\}$/.exec(value.trim());
  if (whole) return vars[whole[1]!];
  return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, name: string) => {
    const filled = vars[name];
    if (filled === undefined || filled === null) return "";
    return Array.isArray(filled) ? filled.join(",") : String(filled);
  });
}

/** 对象的键也可以带占位符（dsh 的 provider 映射就是按路由名起的键）；键没取值就整条不写。 */
function fillKeys(source: Record<string, unknown>, vars: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    const filledKey = fillString(key, vars);
    if (typeof filledKey !== "string") continue;
    const filled = fillPlaceholders(item, vars);
    if (filled === undefined || filled === null) continue;
    out[filledKey] = filled;
  }
  return out;
}

/** 片段怎么叠：数组拼起来，对象深合并，标量后者覆盖前者。 */
function mergeDocument(base: unknown, piece: unknown): unknown {
  if (piece === undefined || piece === null) return base;
  if (base === undefined || base === null) return piece;
  if (Array.isArray(base) && Array.isArray(piece)) return [...base, ...piece];
  if (typeof base === "object" && typeof piece === "object" && !Array.isArray(base) && !Array.isArray(piece)) {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [key, item] of Object.entries(piece as Record<string, unknown>)) {
      out[key] = key in out ? mergeDocument(out[key], item) : item;
    }
    return out;
  }
  return piece;
}

/** 一个值（含对象/数组）里出现的所有占位符名字。 */
function placeholdersIn(value: unknown): string[] {
  if (typeof value === "string") return [...value.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)].map((match) => match[1]!);
  if (Array.isArray(value)) return value.flatMap(placeholdersIn);
  if (value && typeof value === "object") return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => [...placeholdersIn(key), ...placeholdersIn(item)]);
  return [];
}

function checkPlaceholders(value: unknown, where: string, problems: string[], allowed: readonly string[]): void {
  for (const name of placeholdersIn(value)) {
    if (!allowed.includes(name)) problems.push(`${where} 里的占位符 {{${name}}} 不认识：只能用 ${allowed.map((item) => `{{${item}}}`).join(" / ")}`);
  }
}

function tokens(value: unknown, where: string, problems: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) { problems.push(`${where} 必须是字符串数组`); return []; }
  const out: string[] = [];
  for (const item of value) {
    const token = text(item);
    if (!token) { problems.push(`${where} 里含空项`); continue; }
    if (hasWhitespace(token)) { problems.push(`${where} 里的 "${token}" 含空白：参数必须是单个 token`); continue; }
    out.push(token);
  }
  return out;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

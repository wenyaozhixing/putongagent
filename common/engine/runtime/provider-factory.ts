/** Runtime provider factory API. Provider/model semantics stay inside each Runtime. */
import type { RuntimeAdapter, RuntimeCapabilities } from "./types.js";
import { ProcessRuntimeAdapter } from "./process.js";
import { findExecutableOnPath, locateClaudeCommand, resolveRuntimeCommand, type RuntimeCommandOverrides } from "./commands.js";
import { pathEnvPatch, resolveSdkExecutable } from "./sdk-executable.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { platform } from "../../../platforms/index.js";

/**
 * 一个运行时可以由平台**按需安装**的声明（目前只有 `claude-acp`）。
 *
 * 为什么要有它：ACP 入口本身是一个 npm 包（~70MB），把它预装进每个用户的机器、或塞进每个安装包，
 * 都是在为一个大多数人用不到的通道付体积；而"用不到"的人甚至看不到它。所以标准包不预装，只在这里
 * 声明"怎么装"：用户点「接入」时才下载到 `<runtimeRoot>/deps/<directory>`，装完即用（不需要重启，
 * 命令解析见 {@link findInstalledCommand}）。
 *
 * 例外是**按需预装**的发行变体：Windows 精简包可以用 `--with-claude-acp` 把同一个包装进
 * `<安装目录>/deps/<directory>`，启动器把该目录经 `PROTO_AGENT_BUNDLED_DEPS` 传给后端（见
 * common/desktop/lite/build.mjs 与 launcher.js）。标准包仍不预装。
 */
export interface RuntimeInstallSpec {
  /** npm 包名。 */
  package: string;
  /** 固定版本：接入时装的东西必须可复现，不跟 `latest` 漂。 */
  version: string;
  /** 包内的可执行文件名（`node_modules/.bin/<bin>`）。 */
  bin: string;
  /** 安装目录名（`<runtimeRoot>/deps/<directory>`）；缺省 = 运行时名。 */
  directory?: string;
  /**
   * 装之前**必须已经存在**的那条命令：平台装的是**驱动**，驱动背后那个 CLI 得是用户自己的。
   *
   * `claude-acp` 就是这种：它只是把用户已经装好的 `claude` 用 ACP 包起来（`CLAUDE_CODE_EXECUTABLE`
   * 指回去）。本机没有 `claude` 时装它等于装一个空壳——npm 白跑几十秒，装完还是不可用。所以这条
   * 声明让「接入」入口在**点之前**就能说清缺什么（见 server/runtime-install.ts 的 `blocked`）。
   */
  requires?: {
    /** 需要的命令名（同时也是「设置 → 运行时」里那条路径的键）。 */
    command: string;
    /** 这条命令还能用哪个启动变量给出（`RUNTIME_*_COMMAND`）。 */
    envVar?: string;
    /** 给用户看的一句话：为什么装驱动之前得先有它。 */
    message: string;
  };
}

export interface ProviderFactory { name: string; create(options: ProviderOptions): RuntimeAdapter | Promise<RuntimeAdapter>; defaultCapabilities?: RuntimeCapabilities;
  /** 可由平台按需安装时声明；没有这一项 = 平台不替用户装任何东西。 */
  install?: RuntimeInstallSpec;
  /**
   * 这个运行时的调用参数**由运行时契约决定**（`contract.ts`）：探测一次、冻结成文件，平台按它拼 argv。
   * 标了它就表示"没接入就不能用"，界面会给一个「接入」入口（见 `lazy-adapter.ts` 的 `contractStatus`）。
   */
  contractDriven?: boolean;
  /**
   * 输出解读是不是**也**由专用适配器自己管（而不是契约的 `stream`）。
   *
   * 默认不标：`contract-cli.ts` 那个通用适配器**没有**任何输出形状知识，它按契约的 `stream` 跑，
   * 所以接入时要把 `stream` 一并探出来。自己解析 stdout 的专用适配器（`dsh-cli.ts` 那种）标上它：
   * 它的解读随平台版本走、有测试守着，接入就只需要探「参数怎么拼」——省得元智能体去重写一份
   * 平台已经有的映射（写错了反而更糟）。
   */
  outputMappingInAdapter?: boolean; }
export interface ProviderOptions { sessionsRoot: string; environment?: Record<string, string>; timeoutSeconds?: number; noProgressSeconds?: number; /** 分档静默预算（pi-sdk）：只给要覆盖的那一档，未给的走适配器默认。 */ phaseBudgets?: { firstOutputSeconds?: number; streamSilenceSeconds?: number }; config?: Record<string, unknown>; /** 二进制路径设置（`runtime/runtime-commands.json`）；与 `createRuntimeRegistry` 同一来源。 */ commands?: RuntimeCommandOverrides; }
const builtinFactories = new Map<string, ProviderFactory>();
const customFactories = new Map<string, ProviderFactory>();
export function registerBuiltinFactory(factory: ProviderFactory): void { builtinFactories.set(factory.name, factory); }
export function registerCustomFactory(factory: ProviderFactory): void { customFactories.set(factory.name, factory); }
export function getFactory(name: string): ProviderFactory | undefined { return customFactories.get(name) || builtinFactories.get(name); }
/** 该运行时能不能由平台按需安装；不能则返回 `undefined`。 */
export function getInstallSpec(name: string): RuntimeInstallSpec | undefined { return getFactory(name)?.install; }
/** 按需安装的落点：`<runtimeRoot>/deps/<directory|name>`。 */
export function installDirectory(runtimeRoot: string, name: string, spec: RuntimeInstallSpec): string { return path.join(runtimeRoot, "deps", spec.directory ?? name); }
/**
 * 随安装包预装的运行时依赖根（`<安装目录>/deps`，由启动器经 `PROTO_AGENT_BUNDLED_DEPS` 传入）。
 * 开发态/标准包没有这个变量，返回 `undefined`。
 */
export function bundledDepsRoot(): string | undefined {
  const root = process.env.PROTO_AGENT_BUNDLED_DEPS?.trim();
  return root ? path.resolve(root) : undefined;
}
/**
 * 已安装的可执行文件路径；还没装返回 `undefined`。
 *
 * 每次都**现场**查（而不是构造适配器时算一次）：安装发生在平台运行期间，装完必须立刻可用，
 * 不能要求用户为了一个刚下载的包重启整个平台。Windows 的 `.bin` 里是 `.cmd` 垫片，要把扩展名补齐。
 *
 * 查找顺序：**用户点「接入」装到数据目录的那份** → **安装包预装的那份**。用户自己装的优先，
 * 这样预装不会挡住用户后来主动更新/重装；预装只是让"没网/不想点接入"的机器开箱可用。
 */
export function findInstalledCommand(runtimeRoot: string, name: string, spec: RuntimeInstallSpec): string | undefined {
  const roots = [installDirectory(runtimeRoot, name, spec)];
  const bundled = bundledDepsRoot();
  if (bundled) roots.push(path.join(bundled, spec.directory ?? name));
  const suffixes = platform.id === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const root of roots) {
    for (const suffix of suffixes) {
      const candidate = path.join(root, "node_modules", ".bin", `${spec.bin}${suffix}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}
export async function createProvider(name: string, options: ProviderOptions): Promise<RuntimeAdapter> { const factory = getFactory(name); if (!factory) throw new Error(`Provider factory not found: ${name}. Available: ${listProviders().join(", ")}`); return await factory.create(options); }
export function listProviders(): string[] { return [...new Set([...builtinFactories.keys(), ...customFactories.keys()])].sort(); }
export function listCustomProviders(): string[] { return [...customFactories.keys()].sort(); }

/**
 * 运行时的**唯一一张表**。以前这里有两份互不同步的清单（`factory.ts` 一个 switch、本文件一组
 * 注册），于是 `pi-sdk` 在一边有、在另一边没有，`dsh` 在两边的含义还不一样（一边是完整事件
 * 的 SDK，一边是一次性进程）——用户配了哪个名字得到什么，取决于代码里先执行到哪一行。
 *
 * 现在按名字查表，一个名字只有一个含义：
 *
 * | 名字              | 是什么                                                                 | 需要用户装什么 |
 * |-------------------|------------------------------------------------------------------------|----------------|
 * | `pi-sdk`          | 平台自带的 Pi SDK（进程内，唯一内置运行时）                              | 什么都不用     |
 * | `pi`              | Pi CLI                                                                  | `pi`           |
 * | `opencode`        | OpenCode CLI                                                            | `opencode`     |
 * | `codex`           | Codex CLI                                                               | `codex`        |
 * | `claude`          | Claude Code CLI（`-p` + stream-json，全事件流式）                        | `claude`       |
 * | `claude-headless` | 一次性 `claude -p`，无流式（兼容保留）                                   | `claude`       |
 * | `dsh`             | DSH 完整事件（spawn **用户自己装的** `dsh --profile headless --json`；参数走每 session 的 `--patch`） | `dsh`          | * | `dsh-headless`    | 一次性 `dsh --profile headless`，无流式（兼容保留）                      | `dsh`          |
 * | `contract`（自定义）| 任意有自己输出格式的 CLI：参数与输出映射由**契约**决定（接入时探一次），平台通用适配器按契约跑 | 用户指定的任意 CLI |
 * | `acp`             | **任意讲 ACP 的 agent**（JSON-RPC over stdio）：平台自带 client，多轮/工具/权限全齐 | 用户指定的 ACP CLI |
 * | `claude-acp`      | Claude Code 的 ACP 入口（`claude-agent-acp`）：prompt/身份都走 stdin，不进进程表 | `claude-agent-acp`（点接入才装） |
 * | `dsh-acp`         | DSH 自己的 ACP 入口（`dsh --profile acp`）：prompt/身份都走 stdin，不进进程表 | `dsh`（用户已装的那份） |
 *
 * `defaultCapabilities` 必须与适配器自己的 `capabilities()` 一致：它只是在适配器被构造出来之前
 * 回答"这个运行时能做什么"（见 `lazy-adapter.ts`），两边不一致界面就会前后矛盾。
 * `runtime-factory.test.ts` 里有一条对表测试守着这一点。
 */
const piFactory: ProviderFactory = { name: "pi", defaultCapabilities: { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true }, create: async (options) => { const { PiRuntimeAdapter } = await import("./adapters/pi.js"); return new PiRuntimeAdapter({ command: resolveRuntimeCommand(options.commands, "pi", "RUNTIME_PI_COMMAND", "pi")!, sessionsRoot: options.sessionsRoot, environment: options.environment, timeoutSeconds: options.timeoutSeconds }); } };
const opencodeFactory: ProviderFactory = { name: "opencode", defaultCapabilities: { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true }, create: async (options) => { const { OpenCodeRuntimeAdapter } = await import("./adapters/opencode.js"); return new OpenCodeRuntimeAdapter({ command: resolveRuntimeCommand(options.commands, "opencode", "RUNTIME_OPENCODE_COMMAND", "opencode")!, host: process.env.RUNTIME_OPENCODE_HOST || "127.0.0.1", sessionsRoot: options.sessionsRoot, environment: options.environment, timeoutSeconds: options.timeoutSeconds }); } };
function createProcessFactory(name: string, commandEnv: string, defaultCommand: string, argsEnv: string, defaultCapabilities: RuntimeCapabilities): ProviderFactory { return { name, defaultCapabilities, create: (options) => new ProcessRuntimeAdapter({ name, command: resolveRuntimeCommand(options.commands, name, commandEnv, defaultCommand)!, args: process.env[argsEnv]?.trim() ? JSON.parse(process.env[argsEnv]!) as string[] : [], capabilities: defaultCapabilities, environment: options.environment, timeoutSeconds: options.timeoutSeconds, sessionsRoot: options.sessionsRoot }) }; }

registerBuiltinFactory(piFactory);
registerBuiltinFactory(opencodeFactory);
registerBuiltinFactory({ name: "pi-sdk", defaultCapabilities: { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: false, connectionProtocols: ["openai", "anthropic"] }, create: async (options) => { const { PiSdkRuntimeAdapter } = await import("./adapters/pi-sdk.js"); return new PiSdkRuntimeAdapter({ sessionsRoot: options.sessionsRoot, environment: options.environment, timeoutSeconds: options.timeoutSeconds, noProgressSeconds: options.noProgressSeconds, phaseBudgets: options.phaseBudgets }); } });
registerBuiltinFactory({ name: "codex", defaultCapabilities: { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: true, connectionProtocols: ["openai"] }, create: async (options) => { const { CodexRuntimeAdapter } = await import("./adapters/codex.js"); return new CodexRuntimeAdapter({ command: resolveRuntimeCommand(options.commands, "codex", "RUNTIME_CODEX_COMMAND"), environment: options.environment, timeoutSeconds: options.timeoutSeconds }); } });
// `claude` = 用户自己装的 Claude Code 二进制。平台只 spawn，不 import 任何 Anthropic 的东西，
// 所以它既不需要那 250MB 的可选 SDK，也不受 SDK 的许可证约束——二进制是用户自己装的。
// 参数（基础开关 / 模型 / 思考强度 / 权限档）来自**运行时契约**，所以它是 `contractDriven`：
// 平台不再猜用户装的是哪一版 Claude Code，接入时由元智能体探一次、冻结下来（见 contract.ts）。
registerBuiltinFactory({ name: "claude", contractDriven: true, defaultCapabilities: { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, connectionProtocols: ["anthropic"], connectionModels: false }, create: async (options) => { const { ClaudeCliRuntimeAdapter } = await import("./adapters/claude-cli.js"); return new ClaudeCliRuntimeAdapter({ command: locateClaudeCommand(options.commands)?.command ?? "claude", sessionsRoot: options.sessionsRoot, environment: options.environment, timeoutSeconds: options.timeoutSeconds }); } });
registerBuiltinFactory(createProcessFactory("claude-headless", "RUNTIME_CLAUDE_HEADLESS_COMMAND", "claude", "RUNTIME_CLAUDE_HEADLESS_ARGS", { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: false, cancel: true }));
// `dsh` = 完整事件，但驱动的是**用户自己装的** dsh CLI（`--profile headless --json`）。平台既不装
// SDK，也不往用户的 `$DSH_HOME` 写 profile/插件：扫到二进制就能用，没装就「不可用」（见 dsh-cli.ts）。
// 参数形状（基础开关 / `--patch` 那份配置文档长什么样 / 三档权限）来自**运行时契约**——dsh 的模型与
// 思考强度根本不在命令行上，而在插件配置里，所以只能走 `config` 那一层（见 contract.ts）。
// 输出解读不写进契约（`outputMappingInAdapter`）：`--json` 事件流的语义在 dsh-cli.ts 里、有测试守着。
registerBuiltinFactory({ name: "dsh", contractDriven: true, outputMappingInAdapter: true, defaultCapabilities: { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: true }, create: async (options) => { const { DshCliRuntimeAdapter } = await import("./adapters/dsh-cli.js"); return new DshCliRuntimeAdapter({ name: "dsh", command: resolveRuntimeCommand(options.commands, "dsh", "RUNTIME_DSH_COMMAND"), sessionsRoot: options.sessionsRoot, environment: options.environment, timeoutSeconds: options.timeoutSeconds }); } });
registerBuiltinFactory(createProcessFactory("dsh-headless", "RUNTIME_DSH_HEADLESS_COMMAND", "dsh", "RUNTIME_DSH_HEADLESS_ARGS", { shell: true, filesystem: true, web: true, mcp: true, sessionResume: false, streaming: false, cancel: false }));
// `acp` = **任意实现了 ACP 的外部 agent**（JSON-RPC over stdin/stdout）。平台自带 client（约 100 行，
// 不引任何第三方 SDK），所以「用户有个讲 ACP 的 CLI」不需要平台写适配器——它和别的运行时一样被扫：
// 命令行来自「设置 → 运行时」或 `RUNTIME_ACP_COMMAND`，没配就是「不可用」，不报错、不提示装。
// 因为它是**通用槽位**而不是某个具体工具，所以没有默认命令名（不给 fallback，避免瞎猜一个不存在的命令）。
registerBuiltinFactory({ name: "acp", defaultCapabilities: { shell: true, filesystem: true, web: false, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: false, connectionModels: false }, create: async (options) => { const { AcpRuntimeAdapter } = await import("./adapters/acp.js"); return new AcpRuntimeAdapter({ name: "acp", command: resolveRuntimeCommand(options.commands, "acp", "RUNTIME_ACP_COMMAND"), args: process.env.RUNTIME_ACP_ARGS?.trim() ? JSON.parse(process.env.RUNTIME_ACP_ARGS) as string[] : [], sessionsRoot: options.sessionsRoot, environment: options.environment, timeoutSeconds: options.timeoutSeconds }); } });

// `claude-acp` = Claude Code 自己的 ACP 入口（`claude-agent-acp`）：仍然是用户装的 CLI、平台只
// spawn，但对话走 JSON-RPC over stdio —— **提示词与身份都不进 argv**，进程表里看不到（与 claude
// 运行时用 `--append-system-prompt-file` 的效果一致，且天然带多轮/工具/权限事件）。
// `environmentMode: "clean-anthropic"`：剥掉宿主的 Anthropic 凭证与会话变量，让它用自己
// `~/.claude/settings.json` 里的登录/代理（或会话选中的平台连接）；否则会记到拉起平台的宿主账上。
// `CLAUDE_CODE_EXECUTABLE` 指回用户自己的 `claude`：ACP 包可以按 `--omit=optional` 安装（68MB），
// 不必把 Anthropic 那个 255MB 的平台专用 CLI 一起装进来——用的仍然是用户已经装好的那份。
// **不预装**：这个包只在用户点「接入」时由平台下载到 `<runtimeRoot>/deps/claude-agent-acp`
// （见 `install` 与 server/routes/runtime.ts），没点过的人不必为一个用不到的通道付 71MB。
// `claude-acp` 的 `pathSandbox` 是 **false**：ACP 没有「改沙箱」的方法，这里只有 `mode` 档位
// （`plan` / `acceptEdits` / `bypassPermissions`，见 `desiredConfigOptions`）与一次性的 `fs` 代理，
// agent 自己跑 shell 时仍能写工作区外——声称「工作区」会是真的假话。
const CLAUDE_ACP_INSTALL: RuntimeInstallSpec = {
  package: "@agentclientprotocol/claude-agent-acp",
  version: "0.93.0",
  bin: "claude-agent-acp",
  directory: "claude-agent-acp",
  // 驱动 ≠ Claude Code 本身。没装 `claude` 时先装这个包是纯浪费：装完 `healthCheck()` 仍然红，
  // 用户只会看到「装好了但不能用」。所以这里声明前置命令，让界面在没装 Claude Code 时**不给按钮**、
  // 直接把「缺什么」写在行上（见 server/runtime-install.ts）。
  requires: { command: "claude", envVar: "RUNTIME_CLAUDE_COMMAND", message: "Claude 这一行驱动的是你自己装好的 Claude Code，平台不替你装它" },
};
registerBuiltinFactory({
  name: "claude-acp",
  install: CLAUDE_ACP_INSTALL,
  defaultCapabilities: { shell: true, filesystem: true, web: false, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: false, connectionModels: false },
  create: async (options) => {
    const { AcpRuntimeAdapter } = await import("./adapters/acp.js");
    // **每次现查**，不把结果冻在适配器创建那一刻：用户完全可能在平台已经跑起来之后才装好 claude
    // （0.1.45 在 Windows 上的实际场景：窗口 19:42 打开，Claude Code 19:57 才装好）。冻结的话，
    // 健康检查会一直说「没有 claude」、下一轮会话也拿不到 CLAUDE_CODE_EXECUTABLE，只能重启平台。
    const findClaude = (): string | undefined => locateClaudeCommand(options.commands)?.command;
    // 交给 SDK 之前必须换成**它能启动的形态**：Windows 上 npm 全局装的是 `claude.cmd` 垫片，原样传
    // 过去等于把 `.cmd` 当原生二进制 spawn（EINVAL，文案还写着「native binary 起不来」）。
    const claudeEnv = (): Record<string, string> => {
      const sdk = resolveSdkExecutable(findClaude(), (command) => platform.cliInvocation(command));
      return {
        ...(sdk.executable ? { CLAUDE_CODE_EXECUTABLE: sdk.executable } : {}),
        ...(sdk.pathPrefix ? pathEnvPatch(sdk.pathPrefix) : {}),
      };
    };
    return new AcpRuntimeAdapter({
      name: "claude-acp",
      // 现查：用户可能刚刚点了「接入」，包才落到 deps 里。顺序 = 设置里的绝对路径 → 平台按需安装
      // 的那份 → **安装包预装的那份** → PATH 上用户自己装的。四者都没有就是「未安装」。
      commandResolver: () => resolveRuntimeCommand(options.commands, "claude-acp", "RUNTIME_CLAUDE_ACP_COMMAND")
        ?? findInstalledCommand(options.sessionsRoot, "claude-acp", CLAUDE_ACP_INSTALL)
        ?? findExecutableOnPath("claude-agent-acp"),
      // 驱动 ≠ Claude Code 本身：`claude` 不在时不能说这个运行时可用了。预装包让驱动随包到达，
      // 这条前置判定就更不能省（否则新机器上会显示"可用"，一开聊才失败）。
      prerequisite: () => Boolean(findClaude()),
      args: process.env.RUNTIME_CLAUDE_ACP_ARGS?.trim() ? JSON.parse(process.env.RUNTIME_CLAUDE_ACP_ARGS) as string[] : [],
      sessionsRoot: options.sessionsRoot,
      environment: options.environment,
      // 与 commandResolver / prerequisite 同一条原则：`CLAUDE_CODE_EXECUTABLE` 和它的 PATH 补丁也现算。
      // 用户可能在窗口开着的时候才装好 claude；冻在构造时会让下一轮会话找不到它。
      environmentResolver: claudeEnv,
      // 起不来时别只说 "Internal error"：把「认到哪个 claude / 传了什么 / 默认位置有没有」现场探一遍
      // 拼进报错（见 claude-diagnose.ts）。惰性：成功路径不跑子进程。
      failureHint: async () => {
        const { describeClaudeAcpFailure } = await import("./claude-diagnose.js");
        return describeClaudeAcpFailure({ runtimeRoot: options.sessionsRoot, commands: options.commands });
      },
      timeoutSeconds: options.timeoutSeconds,
      environmentMode: "clean-anthropic",
      // 模型：`claude-agent-acp` 0.93 在 `session/new` 的 configOptions 里报 `model` 一项
      // （`default / opus / fable / sonnet / haiku`），并接受 `session/set_config_option` 现场改
      // （0.93.0 实测：设 `haiku` 后 currentValue 回来就是 `haiku`）。不打开探测，用户在平台上
      // 就只能看到「运行时默认模型」——明明 agent 自己支持选模型，却只能去改 `~/.claude/settings.json`。
      // 探测本身不开 prompt、不花 token，结果缓存 10 分钟（见 acp.ts 的 `runModelProbe`）。
      discoverModels: true,
    });
  },
});

// `dsh-acp` = DSH 自带的 ACP 入口（`dsh 0.2.0` 起内置 `--profile acp`）。和 `claude-acp` 同构：
// 对话、身份、工具事件全走 JSON-RPC over stdio，**进程表里只有 `dsh --profile acp`**，看不到提示词。
//
// 与 `dsh`（契约驱动、`--profile headless --json` + `--patch`）的区别：
// - 不需要契约、不需要接入：dsh 装在哪它就能用在哪（用 `resolveDshBin` 那一套 Windows 垫片/JS 入口的解析）；
// - 模型与思考强度不在 argv 上，而是通过 ACP 的 `session/set_config_option` 下发（dsh 的 ACP 会话里
//   `model` / `reasoning_effort` 就是两个 select）。所以这里的 `discoverModels: true`：平台起一条
//   临时会话把 dsh 自己的模型选项读出来列进下拉框（`deepseek-official/deepseek-v4-flash` 这种），
//   用户选中后就按那个值下发。
// - **平台的模型连接也能用**（`modelRoutes`）：dsh 只有它自己 profile 里的路由，平台连接它不认；
//   所以每次起进程前按连接生成一份 `--patch` 覆盖层（`llm-pi-ai.providers.<connection-xxx>`），
//   把 OpenAI 兼容 / Anthropic Messages 兼容的端点接成 dsh 的 provider，密钥经子进程环境传入。
//   见 `adapters/dsh-routes.ts`。这也是 dsh 作为「国产自由替代」与 pi-sdk 对齐的那一块。
// - 身份注入走首轮提示前缀（dsh 的 ACP 没有声明 `systemPrompt` 能力），与 claude-acp 的文件注入等价：
//   两者都不进 argv。
registerBuiltinFactory({
  name: "dsh-acp",
  defaultCapabilities: { shell: true, filesystem: true, web: false, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: true, connectionModels: true, connectionProtocols: ["openai", "anthropic"] },
  create: async (options) => {
    const { AcpRuntimeAdapter } = await import("./adapters/acp.js");
    const { resolveDshBin } = await import("./adapters/dsh-cli.js");
    const { dshModelRoutes } = await import("./adapters/dsh-routes.js");
    // 现查：用户可能中途才装/升级 dsh。顺序 = 设置里 dsh-acp 的路径 → 设置里 dsh 的路径 →
    // `RUNTIME_DSH_ACP_COMMAND` / `RUNTIME_DSH_COMMAND` → 本机已装的 dsh。
    // 连接路由的 `--dump-config` 也走同一个解析（否则它在 Windows 上会自己去猜一个裸名字）。
    const resolveCommand = () => resolveRuntimeCommand(options.commands, "dsh-acp", "RUNTIME_DSH_ACP_COMMAND")
      ?? resolveRuntimeCommand(options.commands, "dsh", "RUNTIME_DSH_COMMAND")
      ?? resolveDshBin(undefined);
    return new AcpRuntimeAdapter({
      name: "dsh-acp",
      commandResolver: resolveCommand,
      args: process.env.RUNTIME_DSH_ACP_ARGS?.trim() ? JSON.parse(process.env.RUNTIME_DSH_ACP_ARGS) as string[] : ["--profile", "acp"],
      sessionsRoot: options.sessionsRoot,
      environment: options.environment,
      timeoutSeconds: options.timeoutSeconds,
      // dsh 的 ACP 会在 `session/new` 里报出 `model`（deepseek-official 那三个）与 `reasoning_effort`：
      // 读出来列进模型下拉框，选中即通过 `session/set_config_option` 指定。
      discoverModels: true,
      // 平台连接的模型：按连接生成 `--patch` 覆盖层，把端点接成 dsh 的 provider（见 dsh-routes.ts）；
      // 挂上之后 dsh 自己就会把它们当「自己的模型」报出来（id 形如 `connection-x/<模型>`）。
      modelRoutes: dshModelRoutes({ sessionsRoot: options.sessionsRoot, runtimeName: "dsh-acp", command: resolveCommand }),
      connectionModels: true,
      // 权限档 → dsh 的沙箱档位。dsh 的 `sandbox-policy.mode` 与 `approval.policy` 默认都从
      // `DSH_PERMISSION_MODE`（缺省 `workspace-write`）派生：不传这个变量，界面选「完全访问」也只是
      // **平台侧**完全访问，dsh 仍会把文件写入限在会话工作区内（源码仓在沙箱外 → 写不进去）。
      // 三个档位的名字与 dsh 的 `sandbox-policy` 档位一致，原值透传即可。
      permissionEnv: (preset) => ({ DSH_PERMISSION_MODE: preset }),
    });
  },
});

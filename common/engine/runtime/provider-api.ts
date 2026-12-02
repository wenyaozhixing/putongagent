/**
 * Provider API - 简化添加新 Provider 的流程
 * 
 * 使用示例：
 *
 * ```typescript
 * import { defineProvider, registerProvider } from "./provider-api.js";
 *
 * // 1. 定义新 provider
 * const myProvider = defineProvider({
 *   name: "my-llm",
 *   command: "my-llm-cli",
 *   capabilities: {
 *     shell: true,
 *     filesystem: false,
 *     web: false,
 *     mcp: false,
 *     sessionResume: true,
 *     streaming: true,
 *     cancel: true,
 *   },
 *   // 可选：自定义 session 目录
 *   sessionsDir: (sessionsRoot, sessionId) => `${sessionsRoot}/my-llm/${sessionId}`,
 * });
 *
 * // 2. 注册 provider
 * registerProvider(myProvider);
 *
 * // 3. 在配置中使用
 * // RUNTIME_PROVIDERS=pi,my-llm
 * ```
 *
 * **不需要写代码的入口**（`platform.ts` 在装配运行时之前调用，所以文件里加了就生效）：
 *
 * - `<dataRoot>/runtime/providers.json`：`{"providers":[{"name":"my-llm","command":"my-llm-cli"}]}`
 * - 环境变量 `RUNTIME_CUSTOM_PROVIDERS`：同一份 JSON 字符串
 *
 * 不写代码能接的三种 CLI（`protocol` 字段选）：
 * - `process`（默认）：给一句话、吐一段 stdout 的简单 CLI；
 * - `acp`：讲 ACP（JSON-RPC over stdio）的 agent —— 平台自带 client，多轮/工具/权限全齐；
 * - `contract`：有自己的输出格式（按行 JSON 等）—— 在「设置 → 运行时」点一次接入，由元智能体
 *   探测真实输出、把格式冻结成 `contract.json`，平台此后按契约跑。
 */

import { readFileSync } from "node:fs";
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeSession, AgentEvent, AgentEventUnsubscribe, AgentInput } from "./types.js";
import { ProcessRuntimeAdapter } from "./process.js";
import { registerCustomFactory, type ProviderOptions } from "./provider-factory.js";
import { resolveRuntimeCommand } from "./commands.js";

/**
 * 一个 provider 用哪条通道接入。
 *
 * - `process`（默认）：一次性文本 CLI——给一句话、读整段 stdout。声明式描述得了。
 * - `acp`：对方讲 ACP（JSON-RPC over stdin/stdout）。平台自带 client，**不用写适配器**。
 * - `contract`：对方有自己的输出格式（按行 JSON 等），形状由元智能体接入时探一次、冻结成
 *   `contract.json`；平台按契约调（见 `adapters/contract-cli.ts`）。
 *
 * 三者的区别只在于「平台怎么跟它说话」，不在「用户怎么用」：都是声明式注册，都不需要改平台代码。
 */
export type ProviderProtocol = "process" | "acp" | "contract";

/** Provider 定义选项 */
export interface ProviderDefinition {
  /** Provider 名称（唯一） */
  name: string;
  
  /** CLI 命令（必填） */
  command: string;
  
  /** CLI 参数（可选） */
  args?: string[];
  
  /** 能力声明 */
  capabilities?: Partial<RuntimeCapabilities>;
  
  /** Session 目录（可选，用于多 provider 隔离） */
  sessionsDir?: (sessionsRoot: string, sessionId: string) => string;
  
  /** 环境变量 */
  environment?: Record<string, string>;
  
  /** 超时时间（秒） */
  timeoutSeconds?: number;
  
  /** 模型（可选） */
  model?: string;

  /**
   * 接入通道（默认 `process`）。平台里没有适配器的 CLI，用 `acp` 或 `contract` 就能接：
   * `acp`（对方讲 ACP，平台自带 client）或 `contract`（接入时由元智能体探一次输出格式，冻结成契约）。
   * 见 {@link ProviderProtocol}。
   */
  protocol?: ProviderProtocol;
}

/** 声明式 provider 的默认能力：一次性文本 CLI，没有流式、没有工具事件。 */
const PROCESS_CAPABILITIES: RuntimeCapabilities = { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: false, cancel: true };

/** ACP 的默认能力：工具事件、权限询问、取消、多轮都是协议自带的（见 `adapters/acp.ts`）。 */
const ACP_CAPABILITIES: RuntimeCapabilities = { shell: true, filesystem: true, web: false, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: true };

/** 契约通道的默认能力：按行事件流、每轮一个进程、权限与思考强度由契约翻译。 */
const CONTRACT_CAPABILITIES: RuntimeCapabilities = { shell: true, filesystem: true, web: false, mcp: false, sessionResume: true, streaming: true, cancel: true, permissions: true };

/** 定义 Provider（返回可注册的工厂） */
export function defineProvider(definition: ProviderDefinition): ProviderDefinition {
  return { capabilities: { ...PROCESS_CAPABILITIES }, ...definition };
}

/** `<NAME>_ARGS` 环境变量或定义里的 `args`。 */
function argsOf(definition: ProviderDefinition): string[] {
  const env = process.env[`RUNTIME_${definition.name.toUpperCase()}_ARGS`]?.trim();
  if (env) { try { return JSON.parse(env) as string[]; } catch { /* 坏掉的覆盖值忽略，用定义里的 */ } }
  return definition.args ?? [];
}

/** 注册 Provider（支持配置覆盖） */
export function registerProvider(definition: ProviderDefinition): void {
  const protocol = definition.protocol ?? "process";
  const capabilities: RuntimeCapabilities = { ...(protocol === "acp" ? ACP_CAPABILITIES : protocol === "contract" ? CONTRACT_CAPABILITIES : PROCESS_CAPABILITIES), ...definition.capabilities };

  registerCustomFactory({
    name: definition.name,
    defaultCapabilities: capabilities,
    contractDriven: protocol === "contract",
    create: async (options: ProviderOptions) => {
      const command = resolveRuntimeCommand(options.commands, definition.name, `RUNTIME_${definition.name.toUpperCase()}_COMMAND`, definition.command);
      if (protocol === "acp") {
        const { AcpRuntimeAdapter } = await import("./adapters/acp.js");
        return new AcpRuntimeAdapter({ name: definition.name, command, args: argsOf(definition), sessionsRoot: options.sessionsRoot, environment: { ...definition.environment, ...options.environment }, timeoutSeconds: definition.timeoutSeconds ?? options.timeoutSeconds });
      }
      if (protocol === "contract") {
        const { ContractCliRuntimeAdapter } = await import("./adapters/contract-cli.js");
        return new ContractCliRuntimeAdapter({ name: definition.name, command, sessionsRoot: options.sessionsRoot, environment: { ...definition.environment, ...options.environment }, timeoutSeconds: definition.timeoutSeconds ?? options.timeoutSeconds, capabilities });
      }
      const caps = { ...capabilities };
      const capsJson = process.env[`RUNTIME_${definition.name.toUpperCase()}_CAPABILITIES`];
      if (capsJson) { try { Object.assign(caps, JSON.parse(capsJson)); } catch { /* 坏掉的覆盖值忽略 */ } }
      return new ProcessRuntimeAdapter({
        name: definition.name,
        // 进程通道必须有命令（`command` 在定义里是必填）。
        command: command ?? definition.command,
        args: argsOf(definition),
        capabilities: caps,
        environment: { ...definition.environment, ...options.environment },
        timeoutSeconds: definition.timeoutSeconds || options.timeoutSeconds,
        sessionsRoot: options.sessionsRoot,
      });
    },
  });
}

/**
 * 从配置文件加载 providers（**同步**：必须在 `loadRuntimeProfile()` 之前跑完，profile 才会把
 * 它们合并进 `providers`——否则文件写了也没人看，那正是它以前的状态）。
 *
 * 配置文件格式（JSON）：
 * ```json
 * {
 *   "providers": [
 *     {
 *       "name": "my-llm",
 *       "command": "my-llm-cli",
 *       "capabilities": { "shell": true, "sessionResume": true }
 *     }
 *   ]
 * }
 * ```
 *
 * 文件不存在是最常见的情况（绝大多数机器没有这份文件），**不是错误**，安静返回。
 * 内容坏掉只影响自定义 provider，绝不拖垮启动。
 */
export function loadProvidersFromFile(configPath: string): void {
  let content: string;
  try { content = readFileSync(configPath, "utf-8"); }
  catch { return; }
  let config: { providers?: ProviderDefinition[] };
  try { config = JSON.parse(content) as { providers?: ProviderDefinition[] }; }
  catch (error) {
    console.warn(`[runtime] ${configPath} 不是合法 JSON，已忽略：${error instanceof Error ? error.message : error}`);
    return;
  }
  if (!Array.isArray(config.providers)) return;
  for (const provider of config.providers) registerProvider(provider);
}

/**
 * 从环境变量加载 providers
 * 
 * 环境变量格式：
 * RUNTIME_CUSTOM_PROVIDERS='[{"name":"my-llm","command":"my-llm-cli"}]'
 */
export function loadProvidersFromEnv(): void {
  const json = process.env.RUNTIME_CUSTOM_PROVIDERS;
  if (!json) return;
  
  try {
    const providers = JSON.parse(json);
    if (Array.isArray(providers)) {
      for (const provider of providers) {
        registerProvider(provider);
      }
    }
  } catch (error) {
    console.error("Failed to parse RUNTIME_CUSTOM_PROVIDERS:", error);
  }
}
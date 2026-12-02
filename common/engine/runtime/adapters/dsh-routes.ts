import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { platform } from "../../../../platforms/index.js";
import type { ModelConnection } from "../../model-connections/types.js";
import { anthropicBaseUrlOf, DEFAULT_CONTEXT_WINDOW, defaultMaxOutputTokens, discoverOpenAICompatibleModels, type DiscoveredModel } from "../model-catalog.js";
import type { AcpModelRoutes } from "./acp.js";

/**
 * 把平台的「模型连接」挂成 **dsh 自己的 provider 路由**。
 *
 * ## 为什么需要这一层
 *
 * dsh 的模型只来自它自己 profile 里声明的路由（`llm-pi-ai` 的 `providers` 字典）：它没有
 * 「跟平台共用一套连接」的概念，ACP 会话里报出来的模型选项也全是它自己配置里的那些。于是
 * 平台连接里的模型（DeepSeek / GLM / MiMo / OpenRouter / CommandCode…）在 dsh 里根本选不到。
 *
 * 但 dsh 的 `llm-pi-ai` 支持**手写路由**：`api` + `baseURL` + `models` 三件套就能把一个
 * OpenAI 兼容或 Anthropic Messages 兼容的端点接进来，`apiKeyEnv` 只写变量名、密钥由启动环境
 * 提供（`dsh-credentials-local` 的查找顺序是「启动环境 → 存储文件 → .env」，启动环境优先）。
 * 所以平台可以：
 *
 * 1. 按连接生成一份 `--patch` 覆盖层（`cordis.patch.yml` 同样的格式），把它作为 dsh 的 provider；
 * 2. 密钥只经**子进程环境**递进去（`PROTO_DSH_CONN_<ID>_KEY`），不落盘、不进 argv；
 * 3. 模型 id 用 dsh 自己的 `路由/模型`（`connection-deepseek/deepseek-chat`）。平台不翻译 id：
 *    覆盖层挂上去后，dsh 在 `session/new` 里就把它当成自己的模型报出来，选中时按原值下发。
 *
 * ## 兼容边界（不猜的地方）
 *
 * - 只接**协议兼容**的连接：有 OpenAI 兼容 `baseUrl` 的走 `openai-completions`，只有
 *   `anthropicBaseUrl` 的走 `anthropic-messages`（与 `pi-sdk` 的 `connectionEndpoint` 同序）。
 * - 模型清单来自连接的 `/models` 与手写 id；两者都没有的连接不生成路由（下拉框里也不会假装有）。
 * - `reasoningEfforts` 不声明：端点是否接受 thinking 参数平台不知道，声明错了会让整轮请求失败。
 *   不声明时 dsh 把它当普通模型，思考强度设不上（`applySessionConfig` 会吞掉这个错误）。
 */
export interface DshRouteModel {
  id: string;
  name: string;
  contextWindow: number;
}

/** dsh 配置里的一条 provider 路由（`llm-pi-ai.providers.<name>`）。 */
export interface DshRoute {
  /** 路由名（dsh 的 provider key）：`connection-<连接 id 的合法化形式>`。 */
  name: string;
  connectionId: string;
  displayName: string;
  /** dsh 的线协议名：`openai-completions` / `anthropic-messages`。 */
  api: "openai-completions" | "anthropic-messages";
  baseUrl: string;
  /** 承放密钥的环境变量名；连接没有密钥时省略（dsh 会退回它自己的环境发现）。 */
  apiKeyEnv?: string;
  models: DshRouteModel[];
}

const ROUTE_PREFIX = "connection-";
const KEY_ENV_PREFIX = "PROTO_DSH_CONN_";

/** 连接 id → dsh 路由名。dsh 的路由 key 是小写连字符标识符，其它字符一律折成 `-`。 */
export function dshRouteName(connectionId: string): string {
  return `${ROUTE_PREFIX}${connectionId.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
}

/** 承放该连接密钥的环境变量名（密钥本身只进子进程环境）。 */
export function dshKeyEnvName(connectionId: string): string {
  return `${KEY_ENV_PREFIX}${connectionId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_KEY`;
}

/** 这条连接该用哪种线协议：OpenAI 兼容优先，只有 Anthropic 地址时退到 Messages（与 pi-sdk 同序）。 */
export function dshConnectionEndpoint(connection: ModelConnection): { api: DshRoute["api"]; baseUrl: string } | undefined {
  if (connection.baseUrl?.trim()) return { api: "openai-completions", baseUrl: connection.baseUrl.trim().replace(/\/+$/, "") };
  if (connection.anthropicBaseUrl?.trim()) return { api: "anthropic-messages", baseUrl: anthropicBaseUrlOf(connection.anthropicBaseUrl) };
  return undefined;
}

/**
 * 一条连接的模型清单：端点 `/models` 报的 + 用户手写的 id。
 *
 * 探测失败不算事故：手写 id 照样能用（与 `pi-sdk` 的 `connectionModelEntries` 同口径），
 * 一个都没有时这条连接就没有路由——列表里也一起消失，不会出现「能选但不能用」的模型。
 */
async function modelsOfConnection(connection: ModelConnection): Promise<DiscoveredModel[]> {
  let discovered: DiscoveredModel[] = [];
  try {
    discovered = await discoverOpenAICompatibleModels(connection);
  } catch {
    discovered = [];
  }
  const merged = new Map<string, DiscoveredModel>();
  for (const model of discovered) if (model.id?.trim()) merged.set(model.id, model);
  for (const id of connection.models ?? []) {
    const trimmed = id?.trim();
    if (trimmed && !merged.has(trimmed)) merged.set(trimmed, { id: trimmed });
  }
  return [...merged.values()];
}

/** 一份可以直接落盘给 `dsh --patch` 用的覆盖层（不含任何密钥，密钥只在 `env` 里）。 */
export interface DshRoutePlan {
  routes: DshRoute[];
  /** 覆盖层 YAML 文本；`routes` 为空时是空串。 */
  yaml: string;
  /** 要并进子进程环境的密钥（变量名 → 值）。 */
  env: Record<string, string>;
}

/** 把平台连接算成一份 dsh 路由计划（纯计算 + 可能的 `/models` 探测，不写文件）。 */
export async function planDshRoutes(connections: readonly ModelConnection[]): Promise<DshRoutePlan> {
  const routes: DshRoute[] = [];
  const env: Record<string, string> = {};
  for (const connection of connections) {
    const endpoint = dshConnectionEndpoint(connection);
    if (!endpoint) continue;
    const candidates = await modelsOfConnection(connection);
    if (!candidates.length) continue;
    const routeModels: DshRouteModel[] = [];
    for (const model of candidates) {
      const contextWindow = model.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_CONTEXT_WINDOW;
      routeModels.push({ id: model.id, name: model.name || model.id, contextWindow });
    }
    const route: DshRoute = {
      name: dshRouteName(connection.id),
      connectionId: connection.id,
      displayName: connection.name,
      api: endpoint.api,
      baseUrl: endpoint.baseUrl,
      ...(connection.apiKey?.trim() ? { apiKeyEnv: dshKeyEnvName(connection.id) } : {}),
      models: routeModels,
    };
    if (route.apiKeyEnv) env[route.apiKeyEnv] = connection.apiKey!.trim();
    routes.push(route);
  }
  return { routes, yaml: dshRouteYaml(routes), env };
}

/** 一份 YAML 里只写地址与模型名——密钥永远只出现在环境变量上。 */
function dshRouteYaml(routes: readonly DshRoute[]): string {
  if (!routes.length) return "";
  const lines = [
    "# Proto Agent 生成：把平台「模型连接」挂成 dsh 的 provider 路由。",
    "# 连接或模型变化时平台会重写本文件；密钥不在文件里，只经启动环境传入。",
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
  ];
  for (const route of routes) {
    lines.push(`      ${route.name}:`);
    lines.push(`        displayName: ${yamlString(route.displayName)}`);
    lines.push(`        api: ${route.api}`);
    lines.push(`        baseURL: ${yamlString(route.baseUrl)}`);
    if (route.apiKeyEnv) lines.push(`        apiKeyEnv: ${route.apiKeyEnv}`);
    lines.push(`        defaultContextWindow: ${DEFAULT_CONTEXT_WINDOW}`);
    lines.push(`        defaultMaxTokens: ${defaultMaxOutputTokens(DEFAULT_CONTEXT_WINDOW)}`);
    lines.push("        models:");
    for (const model of route.models) {
      lines.push(`          - id: ${yamlString(model.id)}`);
      lines.push(`            name: ${yamlString(model.name)}`);
      lines.push(`            contextWindow: ${model.contextWindow}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** JSON 的字符串字面量正好是合法的 YAML 双引号标量（转义集是 YAML 的子集）。 */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

export interface DshRouteOptions {
  /** 平台数据根下的运行时目录（`<sessionsRoot>/<runtimeName>/connections.yml`）。 */
  sessionsRoot: string;
  runtimeName?: string;
  /** dsh 的 profile 名（`dsh --profile <name> --dump-config`）。 */
  profile?: string;
  /** 当下该用哪条 dsh 命令（与适配器同一个解析顺序：设置里的路径 → 环境变量 → PATH）。缺省现查 `resolveDshBin`。 */
  command?: () => string | undefined;
  /** 读当前合并后的配置；默认真跑 `dsh`，测试可注入。`undefined` = 没读到（与「读到了、内容是空」是两件事）。 */
  dumpConfig?: () => Promise<string | undefined>;
}

/**
 * 拿 dsh 自己算出来的合并配置（`--dump-config`，~70ms）。只看不写，失败就当拿不到（空串）。
 *
 * 命令经 `platform.cliInvocation` 转一道：Windows 上设置里的路径常常是 `.cmd` 垫片，直接 execFile
 * 一个 `.cmd` 是起不来的（跟 spawn 同一个坑）。
 */
async function dumpDshConfig(profile: string, command: string): Promise<string | undefined> {
  const { execFile } = await import("node:child_process");
  const invocation = platform.cliInvocation(command);
  return new Promise((resolve) => {
    execFile(invocation.command, [...invocation.prefixArgs, "--profile", profile, "--dump-config"], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : String(stdout)));
  });
}

/**
 * 用户自己在这个 profile 里声明过 `llm-pi-ai` 的 provider 路由吗？
 *
 * 问这个是因为 `--patch` 把插件的 `config` **整棵替换**（实测：两份 `--patch` 各写一条 provider，
 * 后一份把前一份的 `providers` 顶掉；同一份里也只留最后那份），不是深合并。没声明的用户
 * （默认 profile 就是）随便盖；声明过的用户一旦盖下去，他自己的路由就静默消失了——宁可少几个
 * 模型选项，也不能毀别人的配置。
 */
export function profileOwnsProviders(dump: string): boolean {
  const lines = dump.split("\n");
  const start = lines.findIndex((line) => /^- id: llm-pi-ai\s*$/.test(line));
  if (start < 0) return false;
  for (const line of lines.slice(start + 1)) {
    if (/^- id: /.test(line)) break;
    if (/^\s+providers:\s*$/.test(line)) return true;
  }
  return false;
}

let warnedAboutOwnProviders = false;
let warnedAboutDumpFailure = false;

/**
 * 给 ACP 适配器用的「连接路由」实现：`prepare()` 生成覆盖层文件与子进程环境。
 * 模型不在返回里——覆盖层挂上去后 dsh 自己就把它们报出来了。
 */
export function dshModelRoutes(options: DshRouteOptions): AcpModelRoutes {
  const runtimeName = options.runtimeName ?? "dsh-acp";
  const profile = options.profile ?? "acp";
  const dumpConfig = options.dumpConfig ?? (() => {
    const command = options.command?.();
    return command ? dumpDshConfig(profile, command) : Promise.resolve(undefined);
  });
  const file = path.join(options.sessionsRoot, runtimeName, "connections.yml");

  // 没有路由 = 没东西可盖：顺手把上一次的覆盖层删掉，不留一份已经不对的配置。
  const materialize = async (plan: DshRoutePlan): Promise<{ file?: string; signature: string }> => {
    await mkdir(path.dirname(file), { recursive: true });
    if (!plan.yaml) {
      await rm(file, { force: true });
      return { signature: "" };
    }
    let current: string | undefined;
    try {
      current = await readFile(file, "utf8");
    } catch {
      current = undefined;
    }
    if (current !== plan.yaml) {
      // 写临时名再 rename：`listModels` 与起进程会并发读它，读到半截 YAML 比缓存陈旧更贵。
      // 临时名里带 uuid：同一个平台进程里可能有多条会话同时准备覆盖层，光靠 pid 会撞名。
      const staging = `${file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(staging, plan.yaml, { encoding: "utf8", mode: 0o600 });
      await rename(staging, file);
    }
    return { file, signature: plan.yaml };
  };

  return {
    async prepare(connections) {
      // 拿不到 dsh 自己的配置就无法判断它是否已声明 providers（`--patch` 对插件 `config` 是
      // **整棵替换**）：这种情况宁可不盖（fail-closed，少几个模型选项），也不能静默盖掉用户的
      // 路由。上一次的覆盖层也不删——留着一份旧的不比毁棏用户配置更贵。
      const dump = await dumpConfig().catch(() => undefined);
      if (dump === undefined) {
        if (!warnedAboutDumpFailure) {
          warnedAboutDumpFailure = true;
          console.warn(`[dsh-acp] 读不到 dsh 的合并配置（\`--dump-config\`），本轮不挂平台连接覆盖层：只列 agent 自带模型`);
        }
        return { env: {}, signature: "" };
      }
      // 用户自己的 provider 不能被我们覆盖（见 `profileOwnsProviders`）：这种情况直接不盖，只提醒一次。
      if (profileOwnsProviders(dump)) {
        if (!warnedAboutOwnProviders) {
          warnedAboutOwnProviders = true;
          console.warn(`[dsh-acp] profile \`${profile}\` 里已声明 llm-pi-ai providers，跳过平台连接覆盖层（--patch 会整棵替换，不能合并）`);
        }
        await rm(file, { force: true });
        return { env: {}, signature: "" };
      }
      // 每次都现算：`discoverOpenAICompatibleModels` 自己缓存 `/models`，这里不重复做过期逻辑。
      const plan = await planDshRoutes(connections);
      const written = await materialize(plan);
      return { patchFile: written.file, env: plan.env, signature: written.signature };
    },
  };
}

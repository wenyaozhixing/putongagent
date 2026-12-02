import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager, createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension, type AgentSession, type AgentSessionEvent, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { AgentEvent, AgentEventUnsubscribe, AgentInput, RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeSession, RuntimeModel } from "../types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../types.js";
import type { ModelConnection } from "../../model-connections/types.js";
import { anthropicBaseUrlOf, connectionProviderId, discoverOpenAICompatibleModels, modelInputFor, resolveModelLimits, parseConnectionModelId, toConnectionModel, type DiscoveredModel } from "../model-catalog.js";
import { loadAgentMcpConfig } from "../pi-mcp-config.js";
import { createPiModelRuntime } from "../pi-model-runtime.js";
import { humanizeModelError } from "../model-error-text.js";
import { toPiSdkThinkingLevel } from "../thinking.js";
import { piToolsForPreset } from "../permissions.js";
import { createToolOutputBudgetExtension } from "../tool-output-budget.js";
import { createToolWaitGuardExtension } from "../tool-wait-guard.js";
import { createToolReadGuardExtension } from "../tool-read-guard.js";
import { createToolReadPatternExtension, resolveReadPatternEnabledOf } from "../tool-read-pattern.js";
import { createToolImageGuardExtension } from "../tool-image-guard.js";
import { createHostPreambleExtension } from "../pi-identity-preamble.js";
import { createSubagentExtension, parseArtifacts, resolveSubagentSettings, type SubagentRunRequest, type SubagentRunResult } from "../subagent.js";
import { applyToolPool, resolveToolPoolLimit } from "../tool-pool.js";
import { applyToolBackground, installBackgroundExitGuard, resolveToolBackgroundSeconds } from "../tool-background.js";
import { installToolDecorator, toolDecoratorInstalled } from "../tool-decorator.js";
import { GlobalSettingsStore } from "../../settings/global.js";
import { platform } from "../../../../platforms/index.js";
/**
 * How long one connection's identical discovery failure stays quiet once it has been reported.
 *
 * A failing `/models` is a property of the connection, not of the moment: `listModels` runs on every
 * UI load, so an endpoint that is down or a key that expired otherwise reprints itself each time and
 * buries the log (one stale Xiaomi key produced 167 lines in a day). Longer than `model-catalog`'s
 * 60s cooldown on purpose — that one bounds *probing*, this one only bounds *logging*, and the fix
 * (a new key, a new URL) is human-paced.
 */
export const PI_DISCOVERY_FAILURE_LOG_COOLDOWN_MS = 30 * 60_000;
/**
 * How many times pi retries a failed step before the whole turn is declared failed.
 *
 * pi's default is 3 retries (4 attempts), which is sized for a chat box, not for an hour-long task:
 * every attempt waits the full `headersTimeout` (see `runtime/network.ts`, 120s) before it is
 * abandoned, so the default buys about eight minutes of tolerance before the turn dies mid-way and
 * the user has to say "continue" — the complaint behind this knob. A gateway that accepts the TCP connection and then never sends
 * response headers (observed with the Cloudflare-fronted CommandCode endpoint) produces exactly that
 * pattern, and it is transient: the same request usually answers on the next attempt.
 *
 * 6 retries ⇒ 7 HTTP attempts, i.e. up to ~16 minutes of silence tolerated (7 × the 120s header
 * budget + 2s→60s backoff), still bounded. Raising it further is not free: each attempt re-sends the
 * whole context, so the cost of a bad window grows with every retry.
 * `PROTO_AGENT_RETRY_MAX` overrides it (`0` = no retry at all, only the first attempt).
 */
export const DEFAULT_RETRY_MAX_ATTEMPTS = 6;
/** The env knob above, read through one place so tests can pass their own environment. */
export function resolveRetryMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PROTO_AGENT_RETRY_MAX?.trim();
  if (!raw) return DEFAULT_RETRY_MAX_ATTEMPTS;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_RETRY_MAX_ATTEMPTS;
}
/** When each reported failure may speak again; set on the report, keyed per connection and message. */
const discoveryFailureReportedUntil = new Map<string, number>();
/**
 * The api key is part of the identity on purpose: replacing it is exactly the fix for a 401, so the
 * new credential re-reports at once instead of waiting out the window on the old one's silence.
 */
function shouldLogDiscoveryFailure(connection: ModelConnection, detail: string): boolean {
  const key = `${connection.id}\n${connection.baseUrl}\n${connection.apiKey ?? ""}\n${detail}`;
  const now = Date.now();
  if ((discoveryFailureReportedUntil.get(key) ?? 0) > now) return false;
  // Bounded: a connection alternating between messages must not grow this map without end.
  if (discoveryFailureReportedUntil.size > 100) discoveryFailureReportedUntil.clear();
  discoveryFailureReportedUntil.set(key, now + PI_DISCOVERY_FAILURE_LOG_COOLDOWN_MS);
  return true;
}
interface PiSdkAdapterOptions {
  sessionsRoot: string;
  environment?: Record<string, string>;
  timeoutSeconds?: number;
  noProgressSeconds?: number;
  /**
   * The two phase budgets, overridden individually — the seam for tests and for the two
   * `RUNTIME_FIRST_OUTPUT_SECONDS` / `RUNTIME_STREAM_SILENCE_SECONDS` settings (see `profile.ts`).
   * `noProgressSeconds` still wins over both when it is set.
   */
  phaseBudgets?: Partial<PhaseBudgets>;
}
/** The silence budget of a step with no output yet, and of one that has already printed. */
export interface PhaseBudgets { firstOutputSeconds: number; streamSilenceSeconds: number }

/**
 * How long a turn may stay silent **after it has produced assistant text**, when no tool is running.
 *
 * The whole-turn watchdog only fires at `timeoutSeconds` (24h by default), which is no answer at all
 * for the case this exists for: a provider stream that stops mid-answer. undici's `bodyTimeout`
 * (see `runtime/network.ts`) does not catch it either — an SSE endpoint that keeps the socket warm
 * with comment/keep-alive bytes resets the clock while nothing real arrives. The turn then reads as
 * `executionStatus: running` forever: the input box stays disabled and only a restart recovers it.
 *
 * 120s, not the 300s a single budget used to give: the expensive case is a stream that has already
 * delivered the whole answer and then never closes (no `agent_end`), and 300s of "still running" on
 * a finished answer is what users hit. Text already delivered is kept when the turn is settled (see
 * `dbe1aec`), so ending early costs nothing that was not already on screen.
 *
 * 120s, not 60s (用户 2026-11-29 要求)：60s 会把**还在推理的长回合**裁成半句——真事：模型在工具调用之间
 * 静默 61s（那次 provider 请求实际跑了 109s），看门狗按 60s 收尾，只留下 34 字当成整轮答案（`api.log`
 * 「收尾信号丢失：静默 60s」）。传输层自己的 60s `bodyTimeout` 仍然是「字节真的不来」那道闸；看门狗只该管
 * 「连接活着但一个字都不发」。
 */
export const DEFAULT_STREAM_SILENCE_SECONDS = 120;
/**
 * The same budget **before any assistant text** — prefill, first token, pi's own retry backoff.
 *
 * Wider than {@link DEFAULT_STREAM_SILENCE_SECONDS} on purpose: nothing has been shown yet, a big
 * prompt can spend a long time prefillng, and a false end here throws away a turn that was going to
 * produce its first word any second. Still bounded — the point is minutes, not forever.
 *
 * Both budgets are suspended while a tool is in flight: a build or a test run prints nothing for
 * minutes and is not a stall (that is what made an earlier, unconditional version of this watchdog
 * too destructive to keep). `RUNTIME_NO_PROGRESS_SECONDS` overrides both with one number (`0` = off),
 * and the two phases can be tuned separately with `RUNTIME_FIRST_OUTPUT_SECONDS` /
 * `RUNTIME_STREAM_SILENCE_SECONDS` (see `profile.ts`).
 *
 * The split is **per step, not per turn**: one run makes several model calls (`turn_start` after every
 * tool result), and each call has its own prefill. Measuring "did this run ever print" instead made
 * every call after the first one inherit the 60s post-answer budget — a long context handed back by a
 * tool then died as "no progress for 60s after the answer started (last event: turn_start)" while the
 * provider was simply still prefilling a healthy run (`stepOutputStarted`, 2026-10-23).
 *
 * 300s, deliberately **larger than the transport's `headersTimeout` (120s, `network.ts`)**: the
 * byte-level deadlines own the "has anything arrived yet" question — they fail the *request*, which
 * pi's own backoff retry re-issues, while this watchdog ends the whole turn and cannot retry it. At
 * an equal 120s the two raced and the watchdog won: a 70-minute tool-only run (building a code
 * animation; every step re-prefilled an ever-growing transcript and never printed text) died as
 * "no progress for 120s before any output (last event: turn_start)" while the provider was still
 * prefilling. What is left for this budget is the one thing the transport cannot see: a stream fed by
 * keep-alive bytes that never delivers real output.
 */
export const DEFAULT_FIRST_OUTPUT_SECONDS = 300;
/** The shipped split, spelled with the constants above so the two cannot drift apart. */
export const DEFAULT_PHASE_BUDGETS: PhaseBudgets = { firstOutputSeconds: DEFAULT_FIRST_OUTPUT_SECONDS, streamSilenceSeconds: DEFAULT_STREAM_SILENCE_SECONDS };

/**
 * The silence budget for a turn: `override` wins (an explicit `RUNTIME_NO_PROGRESS_SECONDS`, `0` = off),
 * otherwise the phase split. Exported so the split is testable without waiting a real minute.
 */
export function silenceBudgetSeconds(hasOutput: boolean, override?: number, phaseBudgets: Partial<PhaseBudgets> = DEFAULT_PHASE_BUDGETS): number {
  if (override !== undefined) return override;
  const phases = { ...DEFAULT_PHASE_BUDGETS, ...phaseBudgets };
  return hasOutput ? phases.streamSilenceSeconds : phases.firstOutputSeconds;
}
/** How long `agent_end` keeps being re-checked for pi to finish its own bookkeeping (see `handlePiEvent`). */
const SETTLE_CONFIRM_MS = 10_000;
const SETTLE_CONFIRM_INTERVAL_MS = 250;
/**
 * 上界：等 pi 安静下来（`AgentSession.abort()` = 请求取消 + `waitForIdle`）。
 *
 * 它要等这一轮真正停下，包括正在跑的工具；工具不响应取消信号时永不返回。这类调用绝不能被无限等。
 */
const RUNTIME_QUIET_TIMEOUT_MS = 3_000;
/**
 * pi 的 `prompt()` 被自己的守卫挡回来时，把坐标说清楚。
 *
 * 原文是 `Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.`
 * ——那是 pi 的**内部**提示（教调用方用 steer 排队），对用户毫无意义，历史上一律落成「平台没能识别出具体原因」。
 * 这里补一句人话：为什么会撞上，以及这一轮该怎么办。
 */
function describeSendError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!/already processing/i.test(message)) return message;
  return "这个会话上一轮还没彻底停下（通常在跑的工具或子会话还没响应取消），所以发不进去。已请求停止，再发一次即可。";
}

/** `promise` 带门限地等：到点就放手（返回 undefined），用于「尽力而为」的收尾调用。 */
function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); timer.unref?.(); });
  return Promise.race([promise, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * How one connection is spoken to: its endpoint plus the pi API that talks to it.
 *
 * A connection carries one base URL per protocol and the OpenAI-compatible one wins when both are
 * set (it is the one the user is likelier to have meant, and the one discovery can list models from).
 * Exhibited as a function because both the model listing (what the picker offers) and session
 * creation (what actually runs) have to agree on it — a picker that offers Claude over a protocol the
 * session refuses to speak is worse than not offering it at all.
 *
 * Returns `undefined` only for a connection with no base URL at all, which the store forbids.
 */
export function connectionEndpoint(connection: ModelConnection): { api: "openai-completions" | "anthropic-messages"; baseUrl: string } | undefined {
  if (connection.baseUrl) return { api: "openai-completions", baseUrl: connection.baseUrl };
  if (connection.anthropicBaseUrl) return { api: "anthropic-messages", baseUrl: anthropicBaseUrlOf(connection.anthropicBaseUrl) };
  return undefined;
}

/** One entry of `registerProvider`'s `models` list — the shape pi accepts for a dynamically added model. */
interface PiModelEntry { id: string; name: string; reasoning: boolean; input: string[]; cost: { input: number; output: number; cacheRead: number; cacheWrite: number }; contextWindow: number; maxTokens: number; thinkingLevelMap?: Record<string, string | null>; }

/**
 * 平台「最高」在 Pi SDK 里叫 `xhigh`（见 `thinking.ts`），而 Pi **只对声明了映射的模型**开放
 * `xhigh`/`max`：`getSupportedThinkingLevels` 把没映射的两档直接剔掉，`clampThinkingLevel` 于是把
 * `xhigh` 降回 `high` —— 用户选「最高」和选「高」发出的是同一条请求，而且没有任何提示。
 *
 * 连接里手工声明的模型没有目录信息，不会自带映射，所以这里替它们补上，落到网关认的 `max`。实测
 * CommandCode 上的 `deepseek/deepseek-v4.1-flash`（同一道题，看 reasoning_tokens）：`high` 306、
 * `xhigh` 306/210、`max` 475/506 —— `xhigh` 它不认，`max` 才是真顶档。
 */
const CONNECTION_THINKING_LEVEL_MAP: Record<string, string> = { xhigh: "max", max: "max" };

/**
 * pi 目录里带着、但平台用不上的内置提供商：这些模型只能靠云侧账号（AWS 凭据 + 区域）跑，平台的
 * 连接只交 base URL + key，填不出来。全部列出来就是噪音——pi 的目录里有近两百个 bedrock 模型，每一
 * 个都点不动，把用户真正能用的连接模型挤出视野。所以列模型时跳过它们（`getAll` 仍完整，选模型与
 * 模态回溯都不受影响）。
 */
const HIDDEN_BUILTIN_PROVIDERS = new Set(["amazon-bedrock"]);

/**
 * Every model pi should have for a connection **before** the session runs.
 *
 * Only the selected model used to be registered, and that quietly broke switching models inside a
 * chat: `setModel` can only look up, it cannot register, so any other model of the same connection
 * was "not found". Registering the whole set costs nothing (it replaces this provider's entries) and
 * makes the picker and the session agree.
 *
 * Anthropic-only connections get pi's own shipped Claude catalogue: `api.anthropic.com` has no
 * `/models` endpoint to discover from, so the alternative is an empty picker — the user would have to
 * hand-type model ids after being told to just paste a key.
 */
async function connectionModelEntries(registry: ModelRegistry, connection: ModelConnection, endpoint: NonNullable<ReturnType<typeof connectionEndpoint>>, reasoning: boolean, selectedId: string): Promise<PiModelEntry[]> {
  const entries = new Map<string, PiModelEntry>();
  if (endpoint.api === "anthropic-messages") {
    for (const model of registry.getAll()) {
      if (model.provider !== "anthropic") continue;
      // 目录里的模型自带档位映射（`claude-*` 各有自己的顶档叫法），原样带走，别用连接那份覆盖。
      entries.set(model.id, { id: model.id, name: model.name, reasoning: !!model.reasoning, input: [...model.input], cost: { input: model.cost.input, output: model.cost.output, cacheRead: model.cost.cacheRead, cacheWrite: model.cost.cacheWrite }, contextWindow: model.contextWindow, maxTokens: model.maxTokens, ...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}) });
    }
  }
  const declare = async (id: string): Promise<void> => {
    if (entries.has(id)) return;
    // What the endpoint said about its own limits outranks the platform fallback: a 1M-token model
    // registered with a 128k window is compacted at a tenth of its capacity.
    const limits = resolveModelLimits(connection, id);
    entries.set(id, { id, name: id, reasoning, input: await modelInputFor(connection, id), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: limits.contextWindow, maxTokens: limits.maxTokens, ...(reasoning ? { thinkingLevelMap: { ...CONNECTION_THINKING_LEVEL_MAP } } : {}) });
  };
  for (const id of connection.models ?? []) await declare(id);
  await declare(selectedId);
  return [...entries.values()];
}

/**
 * 把平台找到的 PowerShell 目录补进本进程 PATH。
 *
 * pi 的 `powershell` 工具自己只用 `where powershell.exe` / `where pwsh.exe` 查 PATH，没有"指定 exe"的入口：
 * 系统自带那份恒在 `%SystemRoot%\System32\WindowsPowerShell\v1.0\`，PATH 被裁剪过的机器就查不到，于是"没有
 * bash 就退到 PowerShell"这条兜底也跟着失效（用户看到的就是“一条命令都跑不了”）。这里只在确实走叉路时补一次，
 * 已经有该目录就不重复追加。
 */
function ensureOnPath(executable: string | undefined): void {
  if (!executable) return;
  const dir = path.dirname(executable);
  const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const entries = (process.env[key] ?? "").split(path.delimiter).filter(Boolean);
  const seen = entries.some((entry) => entry.toLowerCase() === dir.toLowerCase());
  if (!seen) process.env[key] = [dir, ...entries].join(path.delimiter);
}

type PiSdkHandle = { runtimeSession: RuntimeSession; agentSession: AgentSession; registry: ModelRegistry; listeners: Set<(event: AgentEvent) => void>; unsubscribeAgent: () => void; expectingTurn: boolean; aborting: boolean; turnContent: string; /** Has *this step* (the current model call) delivered any assistant text yet? Decides which silence budget applies, see {@link DEFAULT_FIRST_OUTPUT_SECONDS}. */ stepOutputStarted: boolean; /** 这一轮已经出过正文了（跨步骤累计）：下一个文字块开头要补 `\n\n`，否则多步回答会粘成一段。 */ emittedText: boolean; watchdog?: NodeJS.Timeout; progressWatchdog?: NodeJS.Timeout; settleConfirm?: NodeJS.Timeout; lastActivityAt: number; lastActivity: string; pendingTools: Set<string>; /** 重新给本会话的工具装并发池/转后台闸门（pi 若换了整个 agent 对象，装饰层会跟着丢）——见 `tool-decorator.ts`。 */ reinstallTools: () => boolean; /** 在跑的子代理会话（`disposeSession` / `abort` 时一并停掉，别留孤儿）。 */ subagents: Set<AbortController> };
export class PiSdkRuntimeAdapter implements RuntimeAdapter {
  readonly name = "pi-sdk" as const; private readonly sessionsRoot: string; private readonly environment: Record<string, string>; private readonly timeoutSeconds: number; /** `undefined` = use the split defaults (see {@link progressBudgetSeconds}). */ private readonly noProgressSeconds: number | undefined; private readonly phaseBudgets: PhaseBudgets; private readonly handles = new Map<string, PiSdkHandle>();
  constructor(options: PiSdkAdapterOptions) { this.sessionsRoot = options.sessionsRoot; this.environment = { ...options.environment }; this.timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS; this.noProgressSeconds = options.noProgressSeconds; this.phaseBudgets = options.phaseBudgets ? { ...DEFAULT_PHASE_BUDGETS, ...options.phaseBudgets } : DEFAULT_PHASE_BUDGETS; }
  capabilities(): RuntimeCapabilities { return { shell: true, filesystem: true, web: true, mcp: true, sessionResume: true, streaming: true, cancel: true, permissions: true, pathSandbox: false, connectionProtocols: ["openai", "anthropic"] }; }
  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    const connections = context.connections ?? [];
    // Shell facts are read once per session: on Windows the probe also decides whether this session
    // falls back to pi's `powershell` tool, and both answers must describe the same machine at the
    // same moment.
    const piShell = platform.piShell;
    // 叉路是 PowerShell 时先把它本机位置补进 PATH：pi 自己的 `where` 查找建立在同一个 PATH 上。
    if (piShell.providePowerShell) ensureOnPath(piShell.powerShellPath);
    const id = randomUUID(); const dir = path.join(this.sessionsRoot, "pi-sdk", "sessions", id); await mkdir(dir, { recursive: true });
    const runtime = await createPiModelRuntime(); const modelRegistry = new ModelRegistry(runtime); const model = await this.selectedModel(context, modelRegistry);
    // In-memory settings on purpose (no file to edit at run time), so the retry policy has to be passed
    // here or the platform is stuck with pi's chat-sized default — see {@link DEFAULT_RETRY_MAX_ATTEMPTS}.
    const settingsManager = SettingsManager.inMemory({
      ...(piShell.bashPath ? { shellPath: piShell.bashPath } : {}),
      retry: { maxRetries: resolveRetryMaxAttempts() },
    });
    /**
     * MCP, and the two tools that reach a server indirectly, are the CLI's own built-in extensions:
     * an SDK session gets none of them unless they are named here. `extensionFactories` still load
     * under `noExtensions` — that flag is about extension *files* on disk, and this session reads
     * none of those. `codemode` matters even without any MCP server: it is how the default server
     * exposure (`"codemode"`) makes a server's tools reachable, and the MCP extension activates it
     * when such a server connects. `tool_search` is the same for `"deferred"` servers.
     *
     * Servers come from `mcp.json` under the session's own agent dir (`.agent/pi`, this Agent's
     * user level) and from the workspace's `.pi/mcp.json` (project level), workspace entries
     * winning — see {@link loadAgentMcpConfig}, which is why `loadConfig` is overridden: pi would
     * otherwise look in its global agent dir, `~/.pi/agent`, and read another Agent's servers.
     */
    const agentDir = path.join(context.agentPath, ".agent", "pi");
    /** 本会话派出的子代理：`disposeSession` / `abort` 时连带停掉（不留孤儿句柄）。 */
    const subagentControllers = new Set<AbortController>();
    const subagentSettings = resolveSubagentSettings(new GlobalSettingsStore(this.sessionsRoot).read().tools?.subagents);
    /**
     * 子代理的提示词尾段：它是**同一个 Agent 的另一个会话**（同一份 `agent.md` 已经在前），所以这里只管
     * 「怎么交差」——它看不见主线的过程，主线也只看它最后一条消息。
     */
    const subagentPreamble = [
      "你是本 Agent 的子代理：独立做完交给你的那一件事。主会话看不到你的过程，只看你最后一条消息。",
      "规则：",
      "1 只做这一件事，不扩范围、不顺手重构。",
      "2 每个改过或新建的文件都要列出来，各带一句改动说明。",
      "3 最后一条消息严格用这个格式，不要写别的：",
      "   status: ok 或 failed",
      "   summary: 5~15 行结论与关键证据；失败必须写卡在哪、缺什么条件",
      "   artifacts: 每行一个文件路径",
    ].join("\n");
    /**
     * 平台闸门（输出截断 / 等待 / 重复读 / 图片）：主线与子会话共用同一份——子会话不能变成绕过
     * 平台策略的口子。
     */
    const platformGuards = (): ExtensionFactory[] => [
      // 提示词闸门：pi 首段那句「你是编码助手」不属于任何 Agent，身份在 `<addendum>` 里（见该文件头）。
      createHostPreambleExtension(),
      createToolOutputBudgetExtension(),
      createToolWaitGuardExtension(),
      createToolReadGuardExtension({ cwd: context.agentPath }),
      createToolReadPatternExtension({
        cwd: context.agentPath,
        // 每建会话现读：A/B 切臂只改 `runtime/settings.json`，不用重启平台。
        enabled: resolveReadPatternEnabledOf(new GlobalSettingsStore(this.sessionsRoot).read().tools?.readPattern),
      }),
      createToolImageGuardExtension(),
    ];
    const createMcp = (): ExtensionFactory =>
      createMcpExtension({ loadConfig: () => loadAgentMcpConfig(agentDir, context.agentPath), logPath: path.join(agentDir, "mcp.log") });
    const subagentExtension = createSubagentExtension({
      settings: subagentSettings,
      run: (request) =>
        this.runSubagent({ context, modelRuntime: runtime, registry: modelRegistry, model, settingsManager, piShell }, request, {
          parentDir: dir,
          platformGuards,
          createMcp,
          preamble: subagentPreamble,
          controllers: subagentControllers,
        }),
      // 子代理 = 「后台自己给自己开一个新会话」：登记成一条 attached 后台任务就立即返回，
      // 跑完把结论叫醒这个会话（与转后台的 shell 命令同一条回插路径，见 `background-job.ts`）。
      // 没有 sessionId（理论上不会：`runtimeContext` 必带）时退回「在本回合等它回来」。
      ...(context.sessionId
        ? { background: { runtimeRoot: this.sessionsRoot, sessionId: context.sessionId, agent: context.agent ?? path.basename(context.agentPath) } }
        : {}),
    });
    // `tool_output_budget` 是平台自己的第二道闸门：pi 单条工具输出可到 50KB，而上下文每轮全量重发，
    // 一条大 dump 会跟着此后每一次往返一起 prefill（见 `tool-output-budget.ts`）。它是平台策略，不是
    // 会话选项——所以和 MCP 一样作为内置扩展挂上来，agent 侧装不到、也关不掉。
    // `tool_wait_guard` 是同一类平台闸门：把「别在一轮里躺着等」从提示词里的软规矩变成工具层拒绝
    // （见 `tool-wait-guard.ts`）。同样是内置扩展，agent 侧关不掉。
    // `tool_read_guard` 同理：会话级记账，只拦「同一文件同一行段重复取」，并让重复的 read 结果不再重发正文
    // （见 `tool-read-guard.ts`；依据是 457 份会话 trace 里纯查看型 bash 占 70%+、同会话重复碰同一文件 3000+ 次）。
    // `tool_image_guard`：读出来的图片若是 gif/bmp 这类端点不收的格式，pi 会原样塞进 `image_url`，
    // 提供商回 400；而那条坏 block 已经进了 transcript，此后每一轮都跟着重发、每一轮都失败——
    // 2026-11-12 一个会话就这么死了 37/48 轮（见 `tool-image-guard.ts` 文件头）。同样是内置扩展，关不掉。
    // `noSkills: true`：不关掉的话，pi 会自动扫**用户级** `~/.agents/skills`（以及项目 `.pi/skills`、`.agents/skills`），
    // 于是每个 Agent 的提示词里都混进整台机器的通用 skill（本机 35 个，跟这个 Agent 的领域无关），每轮白白烧上下文，
    // 还会让人误以为「这些是平台给它的能力」。平台的能力来源只有一个：Agent 工作区的 `skills/`（见 `injection.ts`
    // 的 `buildCapabilityList`）——所以要某个 skill 就把它放进那个工作区，别指望用户目录泄漏进来。
    // `subagent` 是可开关的一项：关掉时连注册都不发生（模型眼前根本没这个工具），比注册后再拒绝省上下文。
    const resourceLoader = new DefaultResourceLoader({
      cwd: context.agentPath,
      agentDir,
      settingsManager,
      noSkills: true,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      appendSystemPrompt: [path.join(context.agentPath, "agent.md")],
      extensionFactories: [
        createCodemodeExtension(),
        createToolSearchExtension(),
        createMcp(),
        ...platformGuards(),
        ...(subagentSettings.enabled ? [subagentExtension] : []),
      ],
    });
    await resourceLoader.reload();
    // Permission preset -> the built-in tools this session may use; undefined keeps the SDK default set.
    const tools = piToolsForPreset(context.permissions?.preset, { powershell: piShell.providePowerShell });
    const { session } = await createAgentSession({ cwd: context.agentPath, modelRuntime: runtime, model, sessionManager: SessionManager.inMemory(context.agentPath), settingsManager, resourceLoader, ...(tools ? { tools } : {}), ...(context.thinkingEffort ? { thinkingLevel: toPiSdkThinkingLevel(context.thinkingEffort) } : {}) });
    /**
     * 并发池 + 转后台闸门：**两层都要活过 pi 每轮的工具重建**，所以都经 `installToolDecorator` 装到
     * `state` 的 `tools` 属性上，而不是写一次 `state.tools = ...` 了事。
     *
     * 2026-11-06 的教训：首版就是这么「写一次」的，而 pi 每轮请求前会走
     * `_preparePromptAndToolLoadout → _applyToolLoadout`，用注册表里的**原始工具对象**重建
     * `state.tools`——包装被整体覆盖，功能上线后零生效（评审 agent2 实测 14s/45s 两条命令照旧内联跑完，
     * 线上标题以「命令转后台」开头的任务 0 条）。
     *
     * 两层顺序：池在外、闸门在内。闸门计的是「命令自己跑了多久」，排队的时长不算；反过来闸门在外时，
     * 一条还在排队、根本没启动的命令也会被判「超过 10 秒」（评审 agent3 建议 1）。
     */
    const backgroundOptions = {
      // 闸门：配置文件优先于环境变量（2026-11-07 用户要求把这类旋钮放配置文件），每次建会话现读。
      maxSeconds: resolveToolBackgroundSeconds(process.env, new GlobalSettingsStore(this.sessionsRoot).read().tools?.backgroundSeconds),
      runtimeRoot: this.sessionsRoot,
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      agent: context.agent ?? path.basename(context.agentPath),
    };
    const poolLimit = resolveToolPoolLimit();
    installBackgroundExitGuard();
    const reinstallTools = (): boolean => {
      if (toolDecoratorInstalled(session.agent)) return false;
      return installToolDecorator(session.agent, (list) => applyToolPool(applyToolBackground(list, backgroundOptions), { limit: poolLimit }).tools);
    };
    reinstallTools();
    // MCP servers connect on `session_start`, which only `bindExtensions` emits. Per-server problems
    // (a bad config entry, a server that will not start) are reported as diagnostics rather than
    // thrown, so a broken `mcp.json` must not cost the user the chat — but it must not be silent.
    await session.bindExtensions({}).catch((error) => console.warn(`Pi SDK extension startup failed: ${error instanceof Error ? error.message : String(error)}`));
    const runtimeSession: RuntimeSession = { id, runtime: this.name, agentPath: context.agentPath, agentRevision: context.agentRevision, createdAt: new Date().toISOString(), providerMetadata: { model: context.model }, permissions: context.permissions, thinkingEffort: context.thinkingEffort };
    const handle: PiSdkHandle = { runtimeSession, agentSession: session, registry: modelRegistry, listeners: new Set(), unsubscribeAgent: () => undefined, expectingTurn: false, aborting: false, turnContent: "", stepOutputStarted: false, emittedText: false, lastActivityAt: 0, lastActivity: "", pendingTools: new Set(), reinstallTools, subagents: subagentControllers }; handle.unsubscribeAgent = session.subscribe((event) => this.handlePiEvent(handle, event)); this.handles.set(id, handle);
    await writeFile(path.join(dir, "runtime-session.json"), `${JSON.stringify(runtimeSession, null, 2)}\n`, "utf8");
    await writeFile(path.join(dir, "context.json"), `${JSON.stringify({ ...context, connections: connections.map(({ apiKey: _apiKey, ...c }) => c) }, null, 2)}\n`, "utf8"); return runtimeSession;
  }
  async resumeSession(id: string, context: RuntimeContext): Promise<RuntimeSession> { const handle = this.handles.get(id); if (!handle) throw new Error(`Pi SDK runtime session is not resumable across restarts: ${id}`); this.refreshConnectionCredentials(handle, context); return handle.runtimeSession; }
  /**
   * 换 Key 立即生效：**不动会话**，只把最新凭据重新注册进 provider。
   *
   * pi 的凭据是**每次请求现解析**的（`prepareRequest` → `getAuth` → provider 配置），所以改完 Key
   * 只要在每轮派发时把新值注册一遍就行：会话句柄、对话上下文、正在跑的工作目录全都不受影响。
   * 之前这里把 `context` 整个忽略掉，Key 就钉死在建会话那一刻——用户改完 Key 必须重开会话
   * （甚至重启平台）才生效，401 只能靠「再开一个新会话试试」来验证。
   *
   * 只换 `apiKey` / `baseUrl`，其余（模型条目、thinking 映射）沿用注册时的值：这里绝不能重跑模型
   * 发现，否则每条消息都要打一次 `/models`，慢 provider 会把聊天拖死。
   */
  private refreshConnectionCredentials(handle: PiSdkHandle, context: RuntimeContext): void {
    const parsed = context.model ? parseConnectionModelId(context.model) : undefined;
    if (!parsed) return; // 内置模型：Key 不在平台这边
    const connection = (context.connections ?? []).find((item) => item.id === parsed.connectionId);
    const endpoint = connection ? connectionEndpoint(connection) : undefined;
    if (!connection || !endpoint) return;
    const provider = connectionProviderId(connection);
    const previous = handle.registry.getRegisteredProviderConfig(provider);
    if (!previous) return;
    const apiKey = connection.apiKey ?? "";
    if ((previous.apiKey ?? "") === apiKey && (previous.baseUrl ?? "") === endpoint.baseUrl) return;
    try {
      handle.registry.registerProvider(provider, { ...previous, apiKey, baseUrl: endpoint.baseUrl, api: endpoint.api });
    } catch (error) {
      // 更新失败不能把这一轮打死：照旧用旧凭据发请求，用户至少还能看到真实的 401/403。
      console.warn(`Pi SDK 连接「${connection.name}」的凭据更新失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    const handle = this.requireHandle(session.id);
    if (handle.expectingTurn) throw new Error(`Pi SDK session is busy: ${session.id}`);
    // 自检：装饰层（并发池 + 转后台闸门）还在不在。pi 换代/换 agent 对象时会一起丢，
    // 丢了就等于「装了没用」——那一轮 shell 命令会重新占满整轮，而没人会发现。
    handle.reinstallTools();
    // pi can still be running something we are not tracking — a retry that outlived its turn (see
    // `handlePiEvent`), or a run we abandoned. `prompt()` would then throw pi's own guard ("Agent is
    // already processing"), and every later message would hit the same wall: the session looks dead.
    // Clear the run first, so this send starts from a clean slate.
    // 上一轮没被平台跟踪，pi 那边可能还在跑（超时重试遗支、被放弃的一轮）：先让它静下来再开新轮。
    // 这个 `abort()` 同样可能永远不返回（见本类的 `abort`），所以带门限——拿不到安静也继续往下发，
    // 让 pi 自己的 `already processing` 报成一句失败，总比这一轮凭空消失强。
    // 判据不能用 `isStreaming`：它只在模型吐字时为真，而「上一轮的工具/子会话还在跑」时它已经是 false，
    // `prompt()` 却照样撞 pi 的 `already processing`（2026-11-16 用户报的那句报错就是这么来的：子代理占着
    // 那一轮，父轮被取消后子会话还在跑，下一次发送直接失败，界面只看到「平台没能识别出具体原因」）。
    // `!isIdle` 才是「pi 手上还有活」的正确信号（同 `steer` 的判据）。
    if (!handle.agentSession.isIdle) await bounded(handle.agentSession.abort().catch(() => undefined), RUNTIME_QUIET_TIMEOUT_MS);
    handle.expectingTurn = true; handle.aborting = false; handle.turnContent = ""; handle.stepOutputStarted = false; handle.emittedText = false; handle.pendingTools.clear();
    this.noteActivity(handle, "turn started");
    // A run that never ends must not poison the handle forever — every other adapter bounds its turn.
    handle.watchdog = setTimeout(() => {
      if (!handle.expectingTurn) return;
      this.settle(handle, { type: "agent_error", message: `Pi SDK turn timed out after ${this.timeoutSeconds}s` });
      void this.abort(session);
    }, this.timeoutSeconds * 1000);
    this.armProgressWatchdog(handle);
    try { await handle.agentSession.prompt(input.text); } catch (error) { this.settle(handle, { type: "agent_error", message: describeSendError(error) }); }
  }
  /**
   * 插话：把一句话交给正在跑的这一轮。
   *
   * 只在「平台这边确实有一轮在跑、并且 pi 也还在流式输出」时才插。否则这句话会悬在 pi 的输入队列里，
   * 等下一次 `prompt` 才被消费——那时候它已经被当成新任务的一部分，顺序全乱，而且用户会看到一句
   * 与当前话题无关的答复。插不进去就返回 false，让调用方走可靠的那条路（收件箱 → 空闲补发）。
   */
  async steer(session: RuntimeSession, text: string): Promise<boolean> {
    const handle = this.handles.get(session.id);
    // 判据从 `isStreaming` 改成 `!isIdle`：isStreaming 只在模型正在吐字时为真，而**干活的时候**
    // （等在工具结果、跑一条 bash）它一直是 false——那正是最该收到消息的时刻。用旧判据时，后台任务
    // 在这一轮中途结束，平台也不插话，只能等这一轮收尾再开一轮，用户看到的就是「同一件事说两遍」
    // （2026-11-07 实盘：见面回执在收件箱里补发，不是中途插入）。
    // `isIdle` 才是「这一轮还在跑」的正确信号：pi 在工具批次结束后、下一次 LLM 调用前会取走队列。
    if (!handle || !handle.expectingTurn || handle.agentSession.isIdle) return false;
    // pi 的返回值要当真：`"handled"` 表示这句话被扩展的输入处理器吃掉了（`docs/sdk.md:68`），模型
    // 根本没读到。把 `handled` 当成功，等于平台自己骗自己「它已经知道了」。
    //
    // 光看返回值还不够：`queued` 只说明 pi 收下了，队列随后被 `clearQueue`/收尾清空时模型同样读不到
    // （2026-11-07 实盘：平台按 `queued` 认了成功，结果这一轮根本没看到那句话，同一条结果轮末又补说
    // 一遍）。所以再回读 pi 自己的待投递队列，确认这句话确实躺在里面。
    try {
      if ((await handle.agentSession.steer(text)) !== "queued") return false;
      const pending = handle.agentSession.pendingMessageCount;
      if (typeof pending === "number" && pending === 0) {
        console.warn(`[pi-sdk] 插话被 pi 收下却没进待投递队列，按没插进去处理：${session.id}`);
        return false;
      }
      return true;
    } catch { return false; }
  }
  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe { const handle = this.requireHandle(session.id); handle.listeners.add(listener); return () => handle.listeners.delete(listener); }
  /**
   * 取消这一轮：**先把平台这一轮结算掉，再尽力让 pi 安静下来**。
   *
   * pi 的 `AgentSession.abort()` 是「请求取消 + `await waitForIdle()`」——它要等这一轮彻底停下（含正在
   * 执行的工具）。工具有任何一处不响应取消信号，它就永不返回；曾经在它上面 await，于是「点停止」把平台
   * 自己卡在运行时里（controller 不 abort、状态不写 cancelled、界面一直显示运行中）。现在 settle 立即
   * 把 `run_cancelled` 交给平台，`agentSession.abort()` 丢到后台：挂住也不影响这次停止。
   */
  async abort(session: RuntimeSession): Promise<void> {
    const handle = this.handles.get(session.id);
    if (!handle) return;
    handle.aborting = true;
    // 先结算：平台那一轮到此为止，之后 pi 再冒出来的事件一律丢弃（见 `applyPiEvent` 的 `expectingTurn` 门）。
    if (handle.expectingTurn) this.settle(handle, { type: "run_cancelled" });
    // 用户点了停止：子代理也是这次运行的一部分，一起停——否则主线已经收尾、子会话还在后台烧 token。
    stopSubagents(handle);
    void handle.agentSession.abort().catch(() => undefined);
  }
  async setModel(session: RuntimeSession, model: string): Promise<void> { const handle = this.requireHandle(session.id); if (handle.expectingTurn) throw new Error(`Pi SDK session is busy: ${session.id}`); const parsed = parseConnectionModelId(model); const provider = parsed ? connectionProviderId({ id: parsed.connectionId } as ModelConnection) : model.includes("/") ? model.slice(0, model.indexOf("/")) : model; const modelId = parsed?.modelId ?? (model.includes("/") ? model.slice(model.indexOf("/") + 1) : model); const next = handle.registry.find(provider, modelId); if (!next) throw new Error(`Pi SDK model not found: ${model}`); await handle.agentSession.setModel(next); session.providerMetadata = { ...(session.providerMetadata ?? {}), model }; handle.runtimeSession = session; }
  async disposeSession(id: string): Promise<void> { const h = this.handles.get(id); if (!h) return; this.handles.delete(id); this.clearTimers(h); h.unsubscribeAgent(); stopSubagents(h); h.agentSession.dispose(); }
  async healthCheck(): Promise<boolean> { try { await createPiModelRuntime(); return true; } catch { return false; } }
  async listModels(connections: ModelConnection[]): Promise<RuntimeModel[]> { const registry = new ModelRegistry(await createPiModelRuntime()); const builtins = registry.getAll().filter((m) => !HIDDEN_BUILTIN_PROVIDERS.has(m.provider)).map((m: any) => ({ id: `${m.provider}/${m.id}`, name: m.name, detail: `Pi SDK · ${m.provider}`, input: m.input, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}) }));
    // Anthropic-only connections can't be discovered (`/models` does not exist there), so offer pi's own
    // shipped Claude catalogue under the connection — otherwise a user who pasted their Anthropic key
    // sees an empty provider and has no way to know which model ids are valid.
    const shippedAnthropic: DiscoveredModel[] = registry.getAll().filter((m) => m.provider === "anthropic").map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, input: [...m.input] }));
    const custom = (await Promise.all(connections.map(async (connection) => { try { const discovered = await discoverOpenAICompatibleModels(connection); const models = connectionEndpoint(connection)?.api === "anthropic-messages" ? [...discovered, ...shippedAnthropic] : discovered; return Promise.all(models.map((model) => toConnectionModel(connection, model, "Pi SDK"))); } catch (error) { const detail = error instanceof Error ? error.message : String(error); if (shouldLogDiscoveryFailure(connection, detail)) console.warn(`Pi SDK model discovery failed for ${connection.name} (${connection.id}): ${detail}`); return [] as RuntimeModel[]; } }))).flat(); return dedupeModels([...builtins, ...custom]); }

  /**
   * 子代理：**给同一件活开一个真正落盘的新会话**，跑完只把结论交回主线。
   *
   * 为什么不用 `SessionManager.inMemory`：子会话的价值一半在「主线收不到过程」，另一半在「过程还能查」。
   * 落盘才有 `sessionFile`（排查、续跑、审计），而 `inMemory` 会话关掉即蒸发，出了「子代理说它改了三个文件」
   * 这类纠纷就无从核对。
   *
   * 装配上唯一的差别是**工具集去掉 `subagent`**（不递归）＋提示词尾段换成「怎么交差」；其余（模型、权限预设、
   * MCP、四道平台闸门）与主线同源，见 `createSession` 里的 `platformGuards` / `createMcp`。
   */
  private async runSubagent(
    pieces: {
      context: RuntimeContext;
      modelRuntime: Awaited<ReturnType<typeof createPiModelRuntime>>;
      registry: ModelRegistry;
      model: Awaited<ReturnType<PiSdkRuntimeAdapter["selectedModel"]>>;
      settingsManager: SettingsManager;
      /** shell 事实只经平台层桶导出，不直接引类型（见 `platform-boundary.test.ts`）。 */
      piShell: typeof platform.piShell;
    },
    request: SubagentRunRequest,
    hooks: {
      parentDir: string;
      platformGuards: () => ExtensionFactory[];
      createMcp: () => ExtensionFactory;
      preamble: string;
      controllers: Set<AbortController>;
    },
  ): Promise<SubagentRunResult> {
    const id = randomUUID();
    const slug = (request.title ?? request.task).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "task";
    const sessionDir = path.join(hooks.parentDir, "subagents", `${id}.${slug}`);
    await mkdir(sessionDir, { recursive: true });
    const controller = new AbortController();
    const forward = (): void => controller.abort();
    if (request.signal.aborted) controller.abort();
    else request.signal.addEventListener("abort", forward, { once: true });
    // 自己再挂一次墙钟：外层 timer 只 abort 信号，这里保证「信号到了、子会话被 abort」还有一份冗余，
    // 免得某个中间层忘了转发，子会话在后台一直烧 token。
    const timer = setTimeout(() => controller.abort(), Math.max(0, request.deadlineAt - Date.now()));
    timer.unref?.();
    hooks.controllers.add(controller);
    const tools = piToolsForPreset(pieces.context.permissions?.preset, { powershell: pieces.piShell.providePowerShell });
    const allowed = new Set(request.tools ?? []);
    // 白名单只在子代理自己指定了才生效：收紧小孩的手，不是放宽（预设更严时以预设为准）。
    const narrowed = tools && allowed.size > 0 ? tools.filter((name) => allowed.has(name)) : tools;
    // 不递归**双保险**：子会话的装配里根本没挂 `subagent` 扩展（见下面的 `extensionFactories`），
    // 这里再排除一次，防的是将来有人给子会话换装配时把它一起带进来。
    const finalTools = narrowed?.filter((name) => name !== "subagent");
    const loader = new DefaultResourceLoader({
      cwd: pieces.context.agentPath,
      agentDir: path.join(pieces.context.agentPath, ".agent", "pi"),
      settingsManager: pieces.settingsManager,
      noSkills: true,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      appendSystemPrompt: [path.join(pieces.context.agentPath, "agent.md"), hooks.preamble],
      extensionFactories: [...hooks.platformGuards(), hooks.createMcp()],
    });
    await loader.reload();
    const sessionManager = SessionManager.create(pieces.context.agentPath, sessionDir);
    const { session } = await createAgentSession({
      cwd: pieces.context.agentPath,
      modelRuntime: pieces.modelRuntime,
      model: pieces.model,
      sessionManager,
      settingsManager: pieces.settingsManager,
      resourceLoader: loader,
      ...(finalTools ? { tools: finalTools } : {}),
      excludeTools: ["subagent"],
      ...(pieces.context.thinkingEffort ? { thinkingLevel: toPiSdkThinkingLevel(pieces.context.thinkingEffort) } : {}),
    });
    // 这里**不装**并发池/转后台闸门：那两层的语义建立在「平台会话」上（转后台要知道是哪个 sessionId 才能
    // 回插结果），而子会话是 pi 自己的另一个会话、没有那个身份。子代理的并发由 `subagent` 的信号量管
    // （最多 5 个），子会话内部的工具串行跑，不会额外放大并发。
    //
    // 步数上限：一步 = 一次模型往返，撞到就 abort（子代理自述的 `maxSteps` 不信，这里按实到了几次算）。
    let steps = 0;
    const unsubscribe = session.subscribe((event) => {
      if (event.type !== "turn_end") return;
      steps += 1;
      if (steps >= request.maxSteps) controller.abort();
    });
    // 取消要真的传到子会话：`controller` 只是平台这边的信号，不接上去的话父轮被取消/超时之后，
    // 子会话会继续烧 token 到把手上那件事做完（2026-11-16 实盘：父轮 07:57:40 就取消了，子代理写到
    // 08:02:06，`waitForIdle()` 一直在等它）。接上之后 `waitForIdle` 会随取消落地。
    const stopChild = (): void => void session.abort().catch(() => undefined);
    if (controller.signal.aborted) stopChild();
    else controller.signal.addEventListener("abort", stopChild, { once: true });
    try {
      await session.bindExtensions({}).catch((error) => console.warn(`Subagent extension startup failed: ${error instanceof Error ? error.message : String(error)}`));
      await session.prompt(request.task, { source: "extension" });
      await session.waitForIdle();
      const stats = session.getSessionStats();
      const text = lastSummaryText(session);
      const aborted = controller.signal.aborted;
      const status: SubagentRunResult["status"] = aborted
        ? Date.now() >= request.deadlineAt
          ? "limit"
          : "aborted"
        : "ok";
      // 中止不等于没成果：模型可能在被打断前已经写了几段判断（2026-11-17 三个评审子代理跑了 13~23 步，
      // 分析全在 transcript 里，却因为「最后一条是空消息」被整份丢掉，只剩一句「没有留下结论」）。
      // 所以这里往**历史**里多退一步拿最近写下的正文，并明确告诉外面「这是半截」。
      const summary = text.trim()
        ? aborted
          ? `[中止前写下的半截结论，不是最终稿]\n${text.trim()}`
          : text.trim()
        : aborted
          ? `子代理被中止，没留下正文。记录在 ${stats.sessionFile ?? session.getSessionStats().sessionId}，可从中捞回过程。`
          : "子代理没有留下结论。";
      return {
        status: status === "ok" && /^\s*status:\s*failed/i.test(summary) ? "failed" : status,
        summary,
        artifacts: parseArtifacts(summary),
        sessionId: session.getSessionStats().sessionId,
        ...(stats.sessionFile ? { logPath: stats.sessionFile } : {}),
        usage: { inputTokens: stats.tokens.input, outputTokens: stats.tokens.output, steps },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: controller.signal.aborted ? "aborted" : "failed",
        summary: `子代理抛出异常：${message}`,
        artifacts: [],
        sessionId: id,
        usage: { inputTokens: 0, outputTokens: 0, steps },
      };
    } finally {
      unsubscribe();
      clearTimeout(timer);
      request.signal.removeEventListener("abort", forward);
      controller.signal.removeEventListener("abort", stopChild);
      hooks.controllers.delete(controller);
      await session.dispose?.();
    }
  }

  /**
   * Resolve the session's model, registering it into pi's registry when it is a connection model —
   * **without ever probing the provider**.
   *
   * pi needs the chosen model present to build a session, and the old code discovered every
   * connection's `/models` to fill that in. A slow or flaky provider then failed discovery, which
   * aborted the whole turn and blamed the model for it (a bare "fetch failed"). The id and its
   * connection are both known here, so the entry is synthesized from them; an unreachable endpoint
   * now fails on the real request instead, where the chat can show it.
   */
  private async selectedModel(context: RuntimeContext, registry: ModelRegistry) {
    // No model selected: register nothing, so the SDK falls back to its own default. No connection
    // model is offered as a fallback any more — that was a side effect of the removed discovery.
    if (!context.model) return undefined;
    const parsed = parseConnectionModelId(context.model);
    if (!parsed) {
      // A builtin `provider/model` id: the registry already ships it, so nothing to register.
      const slash = context.model.indexOf("/");
      const provider = slash > 0 ? context.model.slice(0, slash) : context.model;
      const modelId = slash > 0 ? context.model.slice(slash + 1) : context.model;
      const builtin = registry.find(provider, modelId);
      if (!builtin) throw new Error(`Pi SDK model not found: ${context.model}`);
      return builtin;
    }
    const connection = (context.connections ?? []).find((c) => c.id === parsed.connectionId);
    if (!connection) throw new Error(`Pi SDK model connection not found: ${parsed.connectionId}`);
    const endpoint = connectionEndpoint(connection);
    if (!endpoint) throw new Error(`Pi SDK model connection has no base URL: ${connection.name}`);
    const provider = connectionProviderId(connection);
    registry.registerProvider(provider, {
      name: connection.name, baseUrl: endpoint.baseUrl, apiKey: connection.apiKey, api: endpoint.api,
      models: await connectionModelEntries(registry, connection, endpoint, context.thinkingEffort !== undefined, parsed.modelId),
    } as never);
    const registered = registry.find(provider, parsed.modelId);
    if (!registered) throw new Error(`Pi SDK model not found: ${context.model}`);
    return registered;
  }

  private handlePiEvent(handle: PiSdkHandle, event: AgentSessionEvent): void {
    this.applyPiEvent(handle, event);
    // Every pi event, mapped or not, is proof that the turn is alive: it resets the no-progress clock.
    // Re-armed *after* the event is applied so the budget reflects the turn's phase *now*: the first
    // text delta has to switch the turn to the shorter post-answer budget on its own event, not one
    // event later — a stream that delivers one delta and then goes quiet would otherwise sit on the
    // longer `DEFAULT_FIRST_OUTPUT_SECONDS`.
    if (handle.expectingTurn && !handle.aborting) this.noteActivity(handle, describePiEvent(event));
  }
  private applyPiEvent(handle: PiSdkHandle, event: AgentSessionEvent): void {
    if (event.type === "message_update") { const delta = event.assistantMessageEvent; if (delta.type === "thinking_delta") { if (!handle.aborting && handle.expectingTurn) this.dispatch(handle, { type: "reasoning", text: delta.delta }); return; } if (delta.type === "text_start") {
      // 一个新的**文字块**开始了（pi 每经一次工具往返就新起一块，见下面 `turn_start` 的注释）。块之间必须
      // 有分隔：裸拼出来的多步回答在存档里一个换行都没有，界面渲染成一整块（2026-11-13 实盘）。
      // 与 claude-cli 的 `pendingBreak` 同一口径：只在「这一轮已经出过字」之后补，标题块/重试后不补。
      if (handle.aborting || !handle.expectingTurn) return;
      if (handle.emittedText) { handle.turnContent += "\n\n"; this.dispatch(handle, { type: "message_delta", text: "\n\n" }); }
      return; }
    if (delta.type === "text_delta") {
      // 取消后的迟到正文一律丢弃：`settle` 已经把这一轮交给平台了，再往里追加只会让「点了停止字还在往外
      // 蹦」，下次发言前还会先闪一下上一轮的尾巴。`expectingTurn` 这道门同时盖住 settle 之后的那段窗口。
      if (handle.aborting || !handle.expectingTurn) return;
      handle.turnContent += delta.delta; handle.stepOutputStarted = true; handle.emittedText = true;
      this.dispatch(handle, { type: "message_delta", text: delta.delta }); return; } return; }
    // A new step starts here — pi emits `turn_start` per model call, i.e. once per tool round trip — so the
    // step is back to "no output yet" and earns the wider first-output budget again.
    if (event.type === "turn_start") {
      handle.stepOutputStarted = false;
      // 同一个地方同时给出成本读数：每步一次真模型往返。重试后的新 `turn_start` 也算——那也是一次
      // 真花出去的请求，正是「重试」这种浪费要被看见的原因。
      if (!handle.aborting && handle.expectingTurn) this.dispatch(handle, { type: "model_call" });
      return;
    }
    if (event.type === "tool_execution_start") { handle.stepOutputStarted = false; handle.pendingTools.add(event.toolCallId); this.dispatch(handle, { type: "tool_started", tool: event.toolName, callId: event.toolCallId, input: event.args }); return; }
    if (event.type === "tool_execution_end") { handle.pendingTools.delete(event.toolCallId); this.dispatch(handle, { type: "tool_completed", tool: event.toolName, callId: event.toolCallId, output: toolResultText(event.result), isError: event.isError }); return; }
    // A retry is a fresh attempt at the same turn: its text is the turn's text, so drop the dead attempt's.
    // Surface the retry too: pi re-issues silently, so a provider that is merely unreachable (a dead
    // proxy, a gateway hiccup) used to leave the turn visibly frozen for minutes on end — the display
    // only ever said "正在思考". `auto_retry_start` carries the provider's own message, which is the only
    // place the real cause is visible before the final failure. Informational only; it does not settle the turn.
    if (event.type === "auto_retry_start") {
      handle.turnContent = "";
      handle.stepOutputStarted = false;
      // 重试是同一轮的重来：作废的那次尝试的字已经不算数了，分隔也跟着作废——否则重试后的第一块会
      // 凭空顶着两个换行开头。
      handle.emittedText = false;
      // The raw wording is for the log, not for the screen: the SDK's own text ("configure a matching
      // undici fetch ...") describes a config mismatch that does not apply here and sends the reader to
      // the wrong layer (see `model-error-text.ts`).
      console.log(`[model] retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage ?? "no message"}`);
      if (!handle.aborting) this.dispatch(handle, { type: "run_retry", attempt: event.attempt, maxAttempts: event.maxAttempts, message: humanizeModelError(event.errorMessage) });
      return;
    }
    // pi 自己把上下文压成摘要了（阈值 / 溢出 / 手动都是这个事件）。与 auto_retry 同理：不结算这一轮，
    // 但平台必须知道——它每轮注入的规则正文可能已经不在模型眼前（见 `AgentEvent.context_compacted`）。
    // 失败的压缩不算：`aborted` / 没有 `result` / 带 `errorMessage` 都意味着上下文没被替换，重发就是白花钱。
    if (event.type === "compaction_end") {
      if (!event.aborted && event.result !== undefined && !event.errorMessage) this.dispatch(handle, { type: "context_compacted", detail: `pi ${event.reason}` });
      return;
    }
    if (event.type === "agent_start" && handle.expectingTurn) { this.dispatch(handle, { type: "agent_started" }); return; }
    if (event.type === "agent_end" && handle.expectingTurn) {
      // **pi retries a retryable failure AFTER emitting `agent_end`** (2s→4s→8s backoff, then a fresh run),
      // so this event may be the end of a doomed attempt, not of the turn. Settling here reported the turn
      // failed while pi kept running; the next send then hit pi's "already processing" guard and the session
      // was wedged for good. 1.x says so on the event itself (`willRetry`), and still ships the older
      // `isStreaming`/`retryAttempt` state: keep both, one macrotask later, once pi's own bookkeeping has run.
      if (event.willRetry) return;
      const messages = [...event.messages];
      this.settleWhenIdle(handle, () => this.terminalFromPiMessages(handle, messages));
      return;
    }
    // `agent_settled` 是 pi 给的**权威收尾信号**（`docs/json.md:48`、`docs/sdk.md:94`：重试、压缩恢复、
    // 排队消息都不会再有了）。只认 `agent_end` 会漏掉一条真实路径：pi 在压缩上下文之后收尾时只发
    // settled、不发 agent_end —— 2026-11-06 线上就有一轮答案已经完整出字（814 字全在屏幕上），平台
    // 却空等到 60s 静默看门狗把它判成失败（"made no progress for 60s after the answer started
    // (last event: agent_settled)"），界面上「正在生成回复」一直转。成败口径仍从会话消息里取，与
    // `agent_end` 那条路径一致。
    if (event.type === "agent_settled" && handle.expectingTurn) {
      const messages = [...handle.agentSession.messages];
      this.settleWhenIdle(handle, () => this.terminalFromPiMessages(handle, messages));
      return;
    }
  }
  /**
   * 等 pi 自己把 `isStreaming`/`retryAttempt` 落定后再结算，最多等 {@link SETTLE_CONFIRM_MS}。
   *
   * One macrotask is not always enough for pi to clear its own `isStreaming`/`retryAttempt`, and the
   * old single check gave up *silently* when it lost that race — no settle, so the session stayed
   * `running` with no event to explain it. Re-check for a bounded window instead: settle as soon as
   * pi is idle, and if it is genuinely running again (a retry) leave the turn to its events and to
   * the no-progress watchdog rather than reporting a dead attempt's text as the result.
   *
   * 已经排了一次确认就不再排：第一个收尾信号的结算口径先到先得（{@link settle} 也只看最先到的那个），
   * 后来者的 `terminal` 若会覆盖，就会把「失败」说成「成功」。
   *
   * **放弃必须解锁**：确认窗口到期时 `settleConfirm` 只是「有人负责结算了」的占位，pi 还在跑就等于
   * 这次确认死了——不清掉它，之后每一个收尾信号（包括权威的 `agent_settled`）都会被上面那道门挡回去，
   * 这一轮谁都结算不了，只能等看门狗报无进展。2026-11-10 线上那轮 60s 判负就是这么来的：`agent_end`
   * 之后 pi 还在跑阈值压缩（真模型调用，秒级），10s 窗口到期、占位留着，压完发来的 `agent_settled` 被
   * 静默吃掉。
   */
  private settleWhenIdle(handle: PiSdkHandle, terminal: () => AgentEvent): void {
    if (!handle.expectingTurn || handle.settleConfirm) return;
    const deadline = Date.now() + SETTLE_CONFIRM_MS;
    const confirm = (): void => {
      if (!handle.expectingTurn) { handle.settleConfirm = undefined; return; }
      if (handle.agentSession.isStreaming || handle.agentSession.retryAttempt > 0) {
        if (Date.now() < deadline) { handle.settleConfirm = setTimeout(confirm, SETTLE_CONFIRM_INTERVAL_MS); return; }
        handle.settleConfirm = undefined;
        return;
      }
      handle.settleConfirm = undefined;
      this.settle(handle, terminal());
    };
    handle.settleConfirm = setTimeout(confirm, 0);
  }
  private terminalFromPiMessages(handle: PiSdkHandle, messages: Array<{ role?: string; stopReason?: string; errorMessage?: string }>): AgentEvent { if (handle.aborting) return { type: "run_cancelled" }; const assistant = [...messages].reverse().find((m) => m?.role === "assistant"); if (assistant?.stopReason === "error" || assistant?.stopReason === "aborted" || typeof assistant?.errorMessage === "string") { const raw = assistant.errorMessage?.trim(); if (raw) console.log(`[model] turn failed: ${raw}`); return { type: "agent_error", message: raw ? humanizeModelError(raw) : humanizeModelError(`Agent run ended with ${assistant.stopReason ?? "error"}`) }; } return { type: "agent_completed", content: handle.turnContent }; }
  private settle(handle: PiSdkHandle, terminal: AgentEvent): void { if (!handle.expectingTurn) return; this.clearTimers(handle); handle.expectingTurn = false; handle.aborting = false; handle.turnContent = ""; handle.emittedText = false; handle.pendingTools.clear(); this.dispatch(handle, terminal); }
  private dispatch(handle: PiSdkHandle, event: AgentEvent): void { for (const listener of handle.listeners) { try { listener(event); } catch { handle.listeners.delete(listener); } } }
  private clearTimers(handle: PiSdkHandle): void { for (const timer of [handle.watchdog, handle.progressWatchdog, handle.settleConfirm]) clearTimeout(timer); handle.watchdog = undefined; handle.progressWatchdog = undefined; handle.settleConfirm = undefined; }
  /** Any pi event names itself in the clock's description, so a wedge reports *what* went quiet, not just how long. */
  private noteActivity(handle: PiSdkHandle, description: string): void { handle.lastActivityAt = Date.now(); handle.lastActivity = description; this.armProgressWatchdog(handle); }
  /**
   * The silence budget for this turn *right now*.
   *
   * Split by phase, because the two phases fail differently: nothing shown yet is a slow model that
   * deserves the benefit of the doubt, while a stream that has already delivered its answer and then
   * goes quiet is a lost `agent_end` — the incident this split comes from waited 300s with the whole
   * answer on screen. An explicitly configured `RUNTIME_NO_PROGRESS_SECONDS` wins for both phases:
   * an operator who pinned one number must not get two different ones after an upgrade.
   *
   * The phase is the *step*'s (`stepOutputStarted`), not the run's: each model call in a multi-step run
   * prefills from scratch, and only the calls that have already printed are `agent_end` candidates.
   */
  private progressBudgetSeconds(handle: PiSdkHandle): number {
    return silenceBudgetSeconds(handle.stepOutputStarted, this.noProgressSeconds, this.phaseBudgets);
  }
  /**
   * Re-arm the no-progress clock. Fires only when the turn is silent **and** no tool is executing —
   * a running tool is allowed to say nothing for as long as it needs (see {@link progressBudgetSeconds}).
   */
  private armProgressWatchdog(handle: PiSdkHandle): void {
    if (handle.progressWatchdog) { clearTimeout(handle.progressWatchdog); handle.progressWatchdog = undefined; }
    const budget = this.progressBudgetSeconds(handle);
    if (budget <= 0 || !handle.expectingTurn || handle.aborting) return;
    handle.progressWatchdog = setTimeout(() => {
      handle.progressWatchdog = undefined;
      if (!handle.expectingTurn || handle.aborting) return;
      if (handle.pendingTools.size > 0) { this.armProgressWatchdog(handle); return; }
      const idle = Math.round((Date.now() - handle.lastActivityAt) / 1000);
      // 已经出过字就是「答案已经给了，只是没等到收尾信号」：这一轮按正常结束收口，不把用户眼前已经
      // 看到的那段正文判成失败。丢 `agent_end` / `agent_settled` 是 pi 侧的收尾问题，用户不该看到一条
      // 「no progress for 60s」的技术错误挂在一条已经答完的回复上（2026-11-10 用户明确要求）。
      // 一个字都没出的静默才是真的不可用，那条路径继续判负。
      if (handle.turnContent.length > 0) {
        console.log(`[pi-sdk] 收尾信号丢失：静默 ${idle}s（最后事件：${handle.lastActivity || "none"}），按已出的 ${handle.turnContent.length} 字结束这一轮`);
        this.settle(handle, { type: "agent_completed", content: handle.turnContent });
        void this.abort(handle.runtimeSession);
        return;
      }
      this.settle(handle, { type: "agent_error", message: `Pi SDK made no progress for ${idle}s before any output (last event: ${handle.lastActivity || "none"})` });
      // Kill the wedged run too: settling alone would leave pi streaming and the next send would hit
      // its `already processing` guard.
      void this.abort(handle.runtimeSession);
    }, budget * 1000);
  }
  private requireHandle(id: string): PiSdkHandle { const handle = this.handles.get(id); if (!handle) throw new Error(`Pi SDK session not found: ${id}`); return handle; }
}
function dedupeModels(models: RuntimeModel[]): RuntimeModel[] { return [...new Map(models.map((m) => [m.id, m])).values()]; }

/** Short label for a pi event, so a no-progress failure names which stream or tool went quiet. */
function describePiEvent(event: AgentSessionEvent): string {
  if (event.type === "message_update") return `message:${event.assistantMessageEvent.type}`;
  if (event.type === "tool_execution_start" || event.type === "tool_execution_end") return `tool:${event.toolName}`;
  return event.type;
}

/**
 * pi hands a tool result back as `{ content: [{ type, text }] }`. The UI shows a tool's output to a
 * human, so it wants the text, not the envelope — the same normalization `claude-cli` and `dsh-cli`
 * already do. A shape we do not recognize falls back to JSON so nothing is silently dropped.
 */
/** 停掉本会话还在跑的子代理（`abort` / `disposeSession` / 会话被关时一起收）。 */
function stopSubagents(handle: PiSdkHandle): void {
  for (const controller of handle.subagents) controller.abort();
  handle.subagents.clear();
}

/**
 * 子代理最后写下的正文。比 `getLastAssistantText()` 多退一步：被中止时最后一条 assistant 往往是空的
 * （`stopReason: aborted`），而它前一条里的判断是值钱的。**只退一步**，不退到过程里：
 * 提示词要求结论写在最后一条，再往上就不是结论了，拿错比拿不到更糟。
 */
function lastSummaryText(session: { getLastAssistantText(): string | undefined; messages: readonly { role?: string; content?: unknown }[] }): string {
  const last = session.getLastAssistantText()?.trim();
  if (last) return last;
  const assistants = session.messages.filter((message) => message.role === "assistant");
  const previous = assistants.at(-2);
  const content = Array.isArray(previous?.content) ? (previous.content as { type?: string; text?: unknown }[]) : [];
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("").trim();
}

function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  const content = result && typeof result === "object" && "content" in result ? (result as { content: unknown }).content : result;
  if (Array.isArray(content)) return content.map((block) => block && typeof block === "object" ? (block as { text?: unknown }).text : undefined).filter((text): text is string => typeof text === "string").join("") || JSON.stringify(result ?? "");
  if (content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string") return (content as { text: string }).text;
  return JSON.stringify(result ?? "");
}

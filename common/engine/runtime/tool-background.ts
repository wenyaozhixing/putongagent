import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  backgroundLogPath,
  finishBackgroundJob,
  installBackgroundExitGuard as installExitGuard,
  registerBackgroundJob,
  type BackgroundJobReceipt,
} from "./background-job.js";
import { markDecorated } from "./tool-decorator.js";
import type { PoolableTool } from "./tool-pool.js";

/**
 * 平台给「一条 shell 命令」加的**转后台闸门**：跑到 {@link DEFAULT_TOOL_BACKGROUND_SECONDS} 秒还没结束，
 * 就不再占着这一轮——命令继续跑，平台登记一条后台任务，跑完把会话叫醒（用户 2026-11-06 的要求）。
 *
 * 为什么不杀进程：杀掉的代价比等更大。构建/测试被砍就是白跑一遍，`npm install` 被砍会留下半装的
 * `node_modules`，部署脚本被砍会让运行态停在中途——那是不可逆的。用户真正痛的是「一轮被一条命令挂死」，
 * 不是「命令跑了 40 秒」，所以这里只改**谁在等**，不改**命令跑不跑**。
 *
 * 为什么不靠提示词：`gene.md` 里早写了「长命令交给托管任务」，照样会被绕过（同一个教训见
 * `tool-wait-guard.ts` 的注释）。所以判据放在执行层：**按墙钟，不看命令长什么样**。
 *
 * 落地方式（复用既有后台任务链路，不造第二套）：
 * 1. 命令在闸门内结束 → 原样返回，与没有这道闸门完全一致；
 * 2. 到点未结束 → 注册一条 `wait.hook` 的后台任务（`runtime/jobs.json`），把已产出的输出写进
 *    `runtime/jobs/<id>.log`，工具当场返回一句「已转后台，别再重跑」；
 * 3. 命令真的结束时 → 把最终输出与退出码追加进同一个日志，再落 `signaled` 标记
 *    （等价于 `job.js complete` 的落盘路径）→ `JobWaiter` 的下一个对账周期叫醒原会话。
 *
 * 例外（{@link mustStayInline}）：**装平台 / 挂重启意图**那几条命令不许转后台。它们的危险不在慢，而在
 * 「平台在本回合一结束（或马上）就会重启」——把它挪到后台，重启会断掉管道，留下半装状态。
 *
 * 装配位置：不要在 adapter 里写 `state.tools = applyToolBackground(...)` ——pi 每轮请求前都会用注册表
 * 原件重建工具列表，那样装出来的是一次性包装（2026-11-06 首版就这样装了等于没装）。要经
 * `tool-decorator.ts` 的 `installToolDecorator` 装。
 */

/** 闸门秒数。`0` / `off` 关掉这座闸门。配置文件（`runtime/settings.json` → `tools.backgroundSeconds`）优先。 */
export const TOOL_BACKGROUND_ENV = "PROTO_AGENT_TOOL_BACKGROUND_SECONDS";

/**
 * 缺省 **120 秒**（2026-11-07 用户改的口径，原来的 10 秒是他 2026-11-06 定的）。
 *
 * 为什么从 10 往上调：实测一条 typecheck（15s）、一条全量测试（24s）、一次 push（2s）都会越过 10 秒闸门，
 * 每条白花一个回合（叫醒一次 = 一次 LLM 调用），而它们本来**没有跨回合价值**——结果当场就要。
 * 120 秒盖住常规开发循环（类型检查 / 测试 / adb / npm 小装），真长的那批（打包、部署、跨机构建）照旧转后台。
 *
 * 值放配置文件而不是环境变量：这是需要边看边调的旋钮，改环境变量等于每改一次就得重启一次平台。
 */
export const DEFAULT_TOOL_BACKGROUND_SECONDS = 120;

/** pi 的 shell 工具名（Windows 上是 `powershell`）。别的工具（read/write/MCP）不在这道闸门里。 */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

/**
 * 平台自己的「装/启停」脚本名：它们要么装文件、要么让平台重启——重启会断掉它们的 stdout 管道
 * （子进程直接 SIGPIPE 死掉），挪到后台等于把部署停在中途。
 *
 * `server.sh` / `server.mjs` / `start.sh` 必须在内：`server.sh restart`、`start.sh restart` 就是平台
 * 启停的标准入口（评审 agent3 阻塞 3）。少了它们，`restart` 会在「已停、未启动」之间被打断——
 * 平台停着起不来。
 *
 * 判据见 {@link inlineReason}：按**每段命令的第一个词**判，不再扫整条字符串。扫整串会把
 * `grep -rn "deploy.sh" .` 这类只读命令误留在前台（等于把闸门关掉），还漏掉重启入口。
 */
const INLINE_SCRIPT = /^(?:deploy(?:-fast)?|install(?:-and-restart)?|start|server|release)\.(?:sh|mjs|ps1)$/i;

/** 平台自己的 CLI（`common/bin/proto-agent`）：这些子命令一执行，本回合结束时平台就没了。 */
const INLINE_CLI = new Set(["proto-agent", "proto-agent.cmd", "proto-agent.ps1"]);

/** 这些子命令会停/重启平台；不带子命令时也按「可能是启停」处理（宁可误留）。 */
const INLINE_CLI_SUBCOMMANDS = new Set(["", "restart", "stop", "start", "reload"]);

/**
 * 包在命令前面的外壳词：它们不吃掉真正的 argv[0]。
 *
 * 快器（`sh`/`node`/`python`）也要跳过：`sh common/scripts/server.sh restart`、
 * `node common/scripts/server.mjs restart` 真正会重启平台的是后面那个脚本。
 */
const SHELL_WRAPPERS = new Set([
  "sudo", "exec", "nohup", "time", "env", "command", "nice", "ionice",
  "sh", "bash", "zsh", "dash", "busybox", "cmd", "pwsh", "powershell",
  "node", "nodejs", "deno", "bun", "python", "python3",
]);

/** 平台自己的重启接口：`curl -X POST .../api/sessions/<id>/restart`。 */
const INLINE_API = /\/api\/(?:sessions\/[^/\s]+\/)?restart\b/;

/** 够用的切词：引号内的空格不切开，`grep "deploy.sh"` 里的 `"deploy.sh"` 仍是一个词。 */
function argvOf(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function baseName(token: string): string {
  const clean = token.replace(/^["']|["']$/g, "");
  return clean.split(/[\\/]/).pop() ?? clean;
}

/**
 * 这条命令为什么必须留在本回合（`undefined` = 不豁免）。
 *
 * 判据是**每段命令的第一个词**：`./deploy.sh`、`sh start.sh restart`、`proto-agent restart` 命中；
 * `grep -rn "deploy.sh" .`、`npm run build | grep server.sh` 不命中（它们只是读文件）。
 * 这是评审 agent2 阻塞 3 的修法：旧实现扫整条字符串，两头都错。
 */
export function inlineReason(command: string): string | undefined {
  for (const segment of command.split(/&&|\|\||[;|]/)) {
    const argv = argvOf(segment.trim());
    let i = 0;
    // 去掉 `FOO=bar` 赋值与 `sudo`/`nohup`/`sh` 之类的外壳，找到真正的命令词。
    while (i < argv.length) {
      const word = argv[i]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || SHELL_WRAPPERS.has(baseName(word).toLowerCase())) {
        i += 1;
        continue;
      }
      break;
    }
    const head = argv[i];
    if (!head) continue;
    const name = baseName(head);
    if (INLINE_SCRIPT.test(name)) return `平台脚本 ${name}`;
    if (INLINE_CLI.has(name.toLowerCase())) {
      const sub = argv[i + 1]?.toLowerCase() ?? "";
      if (INLINE_CLI_SUBCOMMANDS.has(sub)) return `平台 CLI ${name} ${sub}`.trim();
    }
    if (INLINE_API.test(segment)) return "平台重启接口";
  }
  return undefined;
}

/** 平台重启意图文件（`common/server/restart.ts` 的 `RESTART_INTENT_FILE`；这里只读，不写）。 */
const RESTART_INTENT_FILE = "restart-intent.json";

/** 后台任务日志的上限：构建日志能到几十 MB，叫醒我之后读的只是尾巴。 */
const LOG_TAIL_CHARS = 200_000;

export interface ToolBackgroundOptions {
  /** 闸门秒数；`0` = 关闭。小数允许（测试用）。 */
  maxSeconds: number;
  /** 平台 runtime 根（`jobs.json` / `job-state.json` / `jobs/<id>.log` 都在它下面）。 */
  runtimeRoot: string;
  /** 叫醒谁：会话 id。缺省则不转后台（没有回调目标的「后台」等于丢了结果）。 */
  sessionId?: string;
  /** Agent 名（后台任务列表按它过滤）。 */
  agent?: string;
  /** 覆盖默认的 shell 工具集合（测试用）。 */
  shellTools?: ReadonlySet<string>;
  /** 现在几点（测试钉时钟用）。 */
  now?: () => number;
}

/**
 * 三层取值：**配置文件**（`runtime/settings.json` → `tools.backgroundSeconds`）> 启动期环境变量 > 缺省。
 *
 * 顺序与 `trace.reasoning` 一致（文件优先、env 兵底）：用户 2026-11-07 明确要求这一类旋钮放配置文件，
 * 环境变量只留给装机脚本和排障临时覆盖。
 *
 * `0` / `off` / 负数 → 关闭；缺省 → {@link DEFAULT_TOOL_BACKGROUND_SECONDS}。
 *
 * 写错的值（`9s`、`1min`）**不静默当默认值**：用户以为改过了、实际没改，是最难查的一类问题，
 * 所以留一条 warn，并退回缺省（退回缺省比退回「关闭」安全：关闭会让长命令重新占满整轮）。
 */
export function resolveToolBackgroundSeconds(env: NodeJS.ProcessEnv = process.env, fromSettings?: number): number {
  if (fromSettings !== undefined && Number.isFinite(fromSettings)) return fromSettings > 0 ? fromSettings : 0;
  const raw = env[TOOL_BACKGROUND_ENV]?.trim();
  if (raw === undefined || raw === "") return DEFAULT_TOOL_BACKGROUND_SECONDS;
  const text = raw.toLowerCase();
  if (text === "0" || text === "off" || text === "false" || text === "no") return 0;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) {
    console.warn(`[tool-background] ${TOOL_BACKGROUND_ENV}="${raw}" 不是数字，按缺省 ${DEFAULT_TOOL_BACKGROUND_SECONDS} 秒处理`);
    return DEFAULT_TOOL_BACKGROUND_SECONDS;
  }
  if (parsed <= 0) return 0;
  return parsed;
}

export interface InlinePatience {
  /** 前台愿意等多久（秒）。 */
  patience: number;
  /** 模型给的 timeout 超过闸门：这条命令按规则**直接交给后台**，不再耗满前台上限。 */
  overLimit: boolean;
}

/**
 * 模型给的 `timeout`（秒）→ 前台愿意等多久。
 *
 * - **没给** → 按闸门秒数等：模型没表态，就按平台的耐心；
 * - **给了** → 等 `min(timeout, 闸门)`：`timeout=3` 的活儿不必拖满闸门，`timeout=600` 的不可能把前台占满。
 *
 * 曾经「给了且超过闸门 → 只等 1 秒就转后台」，2026-11-07 改正：那条规则的本意是「模型自己说它长」，
 * 但实测是**反着用**的——带 `timeout: 300` 的 typecheck（真跑 15 秒）被 1 秒就踢到后台，
 * 每条命令白花一个叫醒回合。闸门本来就是「最多占前台这么久」，再叠一个更短的窗口只会把闸门架空。
 * `overLimit` 保留为日志里的原因，不再缩短等待。
 */
export function resolveInlinePatience(requested: number | undefined, gateSeconds: number): InlinePatience {
  if (requested === undefined) return { patience: gateSeconds, overLimit: false };
  if (requested <= gateSeconds) return { patience: Math.max(0.001, requested), overLimit: false };
  return { patience: gateSeconds, overLimit: true };
}

/** pi 的 bash 参数里的 `timeout`（秒）；非正数/非数字一律当作**没给**（别把 0 当成「立刻超时」）。 */
export function requestedTimeoutSeconds(params: unknown): number | undefined {
  const raw = (params as { timeout?: unknown } | null | undefined)?.timeout;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
}

/** 工具结果/增量里的正文（pi 的形状：`content: [{type:"text", text}]`）。 */
function textOf(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
      const text = (item as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

/** 日志留尾巴：中间省略的部分写清楚，别让「日志被截」看起来像「命令没输出」。 */
function tail(text: string, limit = LOG_TAIL_CHARS): string {
  if (text.length <= limit) return text;
  const head = 2_000;
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - head - (limit - head)} 字符）…\n${text.slice(-(limit - head))}`;
}

/**
 * 从工具结果里抠出真相：退出码与「完整输出在哪个文件」。
 *
 * pi 的非零退出**不是异常**，而是一个 `isError: true` 的正常返回，退出码在
 * `details.structuredContent.exit_code`（`pi-coding-agent/dist/core/tools/bash.js`）。
 * 不取它，会话被叫醒时看到的就是「命令已结束」——测试失败、构建失败都长得跟成功一样
 * （评审 agent2 建议 6 / agent3 建议 2）。
 */
function factsOf(result: unknown): { exitCode?: number; fullOutputPath?: string; lastLine?: string } {
  // pi 把 `exit_code` 放在结果的**顶层 `structuredContent`** 上（`bash.js:285-292` 的 `structuredContent`），
  // 不是塞在 `details` 里——`details` 只有 `truncation`/`fullOutputPath`。按旧写法读 `details.structuredContent`
  // 永远拿不到退出码，失败只能靠下面的文案正则兜底，一旦 pi 改文案，失败就长得跟成功一样
  // （2026-11-07 实盘：三条转后台的命令状态里 `exitCode` 全空）。
  const structured = (result as { structuredContent?: { exit_code?: unknown; full_output_path?: unknown; output?: unknown } } | null | undefined)
    ?.structuredContent;
  const details = (result as { details?: unknown } | null | undefined)?.details as
    | { fullOutputPath?: unknown; structuredContent?: { exit_code?: unknown } }
    | undefined;
  const raw = structured?.exit_code ?? details?.structuredContent?.exit_code;
  const fullOutputPath =
    typeof structured?.full_output_path === "string"
      ? structured.full_output_path
      : typeof details?.fullOutputPath === "string"
        ? details.fullOutputPath
        : undefined;
  const lastLine = lastLineOf(textOf(result));
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { exitCode: raw, ...(fullOutputPath ? { fullOutputPath } : {}), ...(lastLine ? { lastLine } : {}) };
  }
  const match = /exited with code (-?\d+)/i.exec(textOf(result));
  return {
    ...(match ? { exitCode: Number(match[1]) } : {}),
    ...(fullOutputPath ? { fullOutputPath } : {}),
    ...(lastLine ? { lastLine } : {}),
  };
}

/** 输出末行（≤200 字）：失败时随叫醒指令一起过去，模型不必再读日志。 */
function lastLineOf(text: string): string | undefined {
  const line = text
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean)
    .pop();
  if (!line) return undefined;
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/**
 * 这一轮里 **已经挂上重启意图**（`armed`）：接下来平台一定会退出，任何被挪到后台的命令都会被打断。
 *
 * 读文件而不是问 `RestartController`：adapter 拿不到它，而这份意图本来就落在 runtime 目录里。
 * 已消费（`consumed`）/失败（`failed`）的不算——那两种情况重启已经结束了。
 */
function restartArmed(runtimeRoot: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path.join(runtimeRoot, RESTART_INTENT_FILE), "utf8")) as { phase?: unknown };
    return parsed?.phase === "armed";
  } catch {
    return false;
  }
}

/** 必须在本来回合跑完的命令：平台自己的装/启停脚本，或平台正准备重启。 */
export function mustStayInline(command: string, options: { runtimeRoot: string; inlineOnly?: RegExp }): boolean {
  return inlineReasonOf(command, options) !== undefined;
}

/** 同 {@link mustStayInline}，但给出命中的原因（写进接口日志，便于事后解释「为什么这条没转后台」）。 */
export function inlineReasonOf(command: string, options: { runtimeRoot: string; inlineOnly?: RegExp }): string | undefined {
  if (!command) return undefined;
  if (options.inlineOnly) return options.inlineOnly.test(command) ? "自定义豁免规则" : undefined;
  const reason = inlineReason(command);
  if (reason) return reason;
  return restartArmed(options.runtimeRoot) ? "平台已挂重启意图" : undefined;
}

function logPathOf(runtimeRoot: string, jobId: string): string {
  return backgroundLogPath(runtimeRoot, jobId);
}

/** 已在本次登记后台任务：id + 日志路径（等待器醒来读的就是它）。 */
type Backgrounded = BackgroundJobReceipt;

/** 登记一条「命令已转到后台」的后台任务。失败返回 `undefined` —— 那就不转后台（宁可继续等）。 */
function registerJob(options: {
  runtimeRoot: string;
  sessionId: string;
  agent: string;
  title: string;
  header: string;
  expiresIn: string;
  now: Date;
}): Promise<Backgrounded | undefined> {
  return registerBackgroundJob({ ...options, tag: "[tool-background]" });
}

/**
 * 命令结束时：补完日志、落「已打钩」标记（落在 `background-job.ts`，与子代理共用一份）。
 *
 * `rewrite` 见那边的注释：成功收尾整份重写（避免同一段输出出现两次），失败/取消追加。
 */
function finishJob(
  runtimeRoot: string,
  jobId: string,
  body: string,
  payload: { exitCode?: number; note?: string; lastOutput?: string },
  rewrite?: { header: string },
): Promise<void> {
  return finishBackgroundJob(runtimeRoot, jobId, body, payload, rewrite ? { ...rewrite, tag: "[tool-background]" } : undefined);
}

/** 退出时的收尾、`runningJobs` 的记账、`signals/` 标记都搬到了 `background-job.ts`（与子代理共用）。 */
export { finalizeInterruptedJobs } from "./background-job.js";

/** 装一次就够，重复调用无害。 */
export function installBackgroundExitGuard(): void {
  installExitGuard();
}

/** 工具返回给模型的正文。首行的 {@link BACKGROUND_MARK} 是给**界面**认的稳定记号：
 * 前端拿不到 `details`（`tool_completed` 只带一段文本），只能靠这行把「已转后台」标出来。
 */
export const BACKGROUND_MARK = "[background]";

function failureNote(message: string, requested: number | undefined): string {
  // 平台自己的超时有两种写法：bash 工具在上层包成 `timeout:<秒>`，进程层抛 `Command timed out after N seconds`。
  // 不能用 `/timeout/i` 扫全串：curl 的 "Operation timed out after 5001 ms" 是命令自己的失败，
  // 被改写成「你设的 timeout 到了」正是这段文案要避免的误导。
  const text = message.trim();
  const platformTimeout = /^timeout:\d+/i.test(text) || /^Command timed out after \d+/i.test(text);
  if (platformTimeout) {
    return requested === undefined ? `命令超时被终止：${message}` : `你设的 timeout=${requested}s 到了，命令已被终止`;
  }
  return `命令被取消或失败：${message}`;
}

function backgroundedText(command: string, jobId: string, logPath: string): string {
  const preview = command.replace(/\s+/g, " ").trim().slice(0, 120);
  // 这里刻意**不教模型去描述「正在跑」**：那句话落地时任务往往已经结束（2026-11-07 实盘：10:22:36
  // 转后台、10:23:05 结束、10:23:09 才说出「三条都在跑」）。状态归界面角标，正文只说一句承诺。
  return [
    `${BACKGROUND_MARK} 已转到后台：这条命令不在本回合等它了。`,
    "",
    `- 命令：${preview}${preview.length < command.trim().length ? " …" : ""}`,
    `- 后台任务：${jobId}（它结束时会叫醒这个会话；长时间没结束，到期也会提醒一次）`,
    `- 日志：${logPath}`,
    "",
    "**不要重复执行同一条命令**（同名任务已经在跑，再跑一遍就是两份副作用、两份等待）。",
    "这一轮继续做不依赖它的部分；要跟用户说，就一句「交给后台了，跑完我说」——别报条数、别猜还要多久、别描述界面。",
  ].join("\n");
}

/**
 * 把工具数组包成「超过闸门就转后台」的新数组。
 *
 * 只包装 shell 工具；`maxSeconds <= 0`、没有 `sessionId`、或命令命中 {@link mustStayInline} 时原样执行
 * （等于这座闸门不存在）。返回值与入参等长同序，被豁免的工具是同一个引用。
 *
 * 装饰出来的对象带 {@link markDecorated} 标记：装配层（`tool-decorator.ts`）和测试靠它判断这层在不在。
 */
export function applyToolBackground<T extends PoolableTool>(tools: readonly T[], options: ToolBackgroundOptions): T[] {
  const seconds = options.maxSeconds;
  if (!(seconds > 0)) return [...tools];
  const shellTools = options.shellTools ?? SHELL_TOOLS;
  const sessionId = options.sessionId?.trim();
  const agent = options.agent?.trim();
  if (!sessionId || !agent) return [...tools];
  const now = options.now ?? Date.now;

  return tools.map((tool) => {
    if (!shellTools.has(tool.name)) return tool;
    const wrapped = {
      ...tool,
      execute: async (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: (update: unknown) => void, ...rest: unknown[]) => {
        const command = typeof (params as { command?: unknown } | null)?.command === "string" ? String((params as { command: string }).command) : "";
        // 多带出去的参数原样透传（pi 今天只传 4 个，将来若加 `ctx` 也不该在这里被吃掉）。
        const run = (update?: (value: unknown) => void) =>
          (tool.execute as (...args: unknown[]) => Promise<unknown>)(toolCallId, params, signal, update, ...rest);
        const inlineReasonText = inlineReasonOf(command, options);
        if (inlineReasonText) {
          // 可审计（原则 6）：豁免不该是「静默换个行为」，事后要能解释这条为什么没转后台。
          console.info(`[tool-background] 留在本回合执行（${inlineReasonText}）：${command.replace(/\s+/g, " ").slice(0, 120)}`);
          return run(onUpdate) as never;
        }

        // 模型给的 timeout 决定前台耐心（见 `resolveInlinePatience`）：超限的命令不等满闸门，直接去后台。
        const requested = requestedTimeoutSeconds(params);
        const plan = resolveInlinePatience(requested, seconds);
        // 原因只写进后台任务日志（排障用），**不进**模型看到的返回：用户 2026-11-06 明确说不要在返回里标。
        const backgroundReason = plan.overLimit
          ? `模型给了 timeout=${requested}s，超过前台上限 ${seconds}s——按规则放后台执行`
          : requested === undefined
            ? `模型没给 timeout，跑到前台上限 ${seconds}s 还没结束`
            : `模型给的 timeout=${requested}s 到了还没结束`;

        const startedAt = now();
        let lastText = "";
        let finished = false;
        // 日志边跑边写：命令转到后台之后，模型收到回执就会来 tail 日志查进度。以前只在收尾时
        // 一次性追加，所以命令跑着的时候日志只有表头（用户 2026-11-06 实测，连 `stdbuf -oL` 也没用——
        // 缓冲不在 shell，而在平台这边）。这里把每次增量写成的**最新快照**整份落盘（临时文件 +
        // rename，读的人永远看到完整的一份），200ms 合并一次，避免刷盘。
        let liveLog: { path: string; header: string } | undefined;
        let liveText = "";
        let liveSeq = 0;
        let liveDirty = false;
        let liveTimer: NodeJS.Timeout | undefined;
        let liveFlush: Promise<void> | undefined;
        const writeLive = async (): Promise<void> => {
          const target = liveLog;
          if (!target) return;
          const temp = `${target.path}.${process.pid}.${liveSeq += 1}.live.tmp`;
          await writeFile(temp, `${target.header}\n${tail(liveText)}\n`, "utf8");
          await rename(temp, target.path);
        };
        const flushLive = (): Promise<void> => {
          if (liveFlush) return liveFlush;
          liveFlush = (async () => {
            while (liveDirty) {
              liveDirty = false;
              try {
                await writeLive();
              } catch {
                /* 日志只是辅助：写不进去也不能打断命令或收尾 */
              }
              // 写的过程中又有输出：稍等一下再补一次，别把磁盘刷满。
              if (liveDirty) await new Promise((resolve) => setTimeout(resolve, 200));
            }
          })().finally(() => {
            liveFlush = undefined;
          });
          return liveFlush;
        };
        const scheduleLiveWrite = (): void => {
          if (!liveLog) return;
          liveDirty = true;
          if (liveFlush || liveTimer) return;
          liveTimer = setTimeout(() => {
            liveTimer = undefined;
            void flushLive();
          }, 200);
          liveTimer.unref?.();
        };
        /** 收尾前停掉流式写：先等在途的那次写完，再把日志交给 `finishJob`（否则会被覆盖回去）。 */
        const stopLiveWrite = async (): Promise<void> => {
          liveLog = undefined;
          if (liveTimer) {
            clearTimeout(liveTimer);
            liveTimer = undefined;
          }
          if (liveFlush) await liveFlush;
        };
        const collect = (update: unknown): void => {
          const text = textOf(update);
          if (text) lastText = text;
          onUpdate?.(update);
          if (liveLog && text) {
            liveText = text;
            scheduleLiveWrite();
          }
        };
        // 不 await：闸门到点时这条 promise 还在飞，我们只是「不再等它」，它自己会跑完。
        const running = Promise.resolve(run(collect));
        // 命令自己先结束了也要有人收尾（否则 unhandled rejection 会进日志、还找不到来源）。
        running.catch(() => undefined);

        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<"deadline">((resolve) => {
          timer = setTimeout(() => resolve("deadline"), plan.patience * 1000);
          timer.unref?.();
        });
        const settled = running.then(
          (result): { kind: "done"; result: unknown } => {
            finished = true;
            return { kind: "done", result };
          },
          (error): { kind: "failed"; error: unknown } => {
            finished = true;
            return { kind: "failed", error };
          },
        );
        const first = await Promise.race([settled, deadline]);
        if (timer) clearTimeout(timer);

        const settle = async (): Promise<never> => {
          const outcome = await settled;
          if (outcome.kind === "failed") throw outcome.error;
          return outcome.result as never;
        };

        if (first !== "deadline") {
          if (first.kind === "failed") throw first.error;
          return first.result as never;
        }
        // 恰好在到点那一毫秒结束的命令：别再登记一条「其实已经跑完」的噪音任务。
        if (finished) return settle();

        const elapsed = (now() - startedAt) / 1000;
        const preview = command.replace(/\s+/g, " ").trim().slice(0, 60);
        // 到期兜底跟着 timeout 走：固定 30 分钟会让 `timeout=3600` 的命令在 30 分钟被误判到期，
        // 状态落成 fired 之后命令再结束也不会补叫醒（`signaledStatus` 对终态返回 null），结果就丢了。
        const expiresIn = requested === undefined ? "30m" : `${Math.max(60, Math.ceil(requested) + 60)}s`;
        const header = [`# 命令已转到后台（跑了 ${Math.round(elapsed)} 秒还没结束；${backgroundReason}）`, command, ""].join("\n");
        const job = await registerJob({
          runtimeRoot: options.runtimeRoot,
          sessionId,
          agent,
          // 标题就是命令本身：足够的识别信息，且不带「命令转后台：」这类平台口吻的前缀
          // （用户 2026-11-07 要求去掉——那串字出现在角标、面板、回调每一处，纯噪音）。
          title: preview || "shell 命令",
          header,
          expiresIn,
          now: new Date(now()),
        });
        // 登记不上就**继续等原 promise**：绝不能再 `run()` 一次——那会让 `npm install`/构建跑两遍
        // （评审 agent2 阻塞 2 / agent3 阻塞 1）。
        if (!job) return settle();

        // 从这一刻起日志边跑边写；先把已经产出的那部分落进去，模型随后 tail 就有东西看。
        liveLog = { path: job.logPath, header };
        liveText = lastText;
        if (liveText) {
          liveDirty = true;
          void flushLive();
        }

        // 收尾：命令结束时补日志 + 敲钟。这里刻意不 await —— 工具必须马上返回，回合才能继续。
        void settled.then(async (outcome) => {
          if (outcome.kind === "failed") {
            const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
            await stopLiveWrite();
            const why = failureNote(message, requested);
            await finishJob(options.runtimeRoot, job.jobId, `\n[平台] ${why}\n`, { note: why, lastOutput: why });
            return;
          }
          const body = textOf(outcome.result) || lastText;
          const facts = factsOf(outcome.result);
          const source = facts.fullOutputPath ? `\n[完整输出] ${facts.fullOutputPath}` : "";
          await stopLiveWrite();
          await finishJob(
            options.runtimeRoot,
            job.jobId,
            `\n${tail(body)}${source ? `${source}\n` : ""}\n`,
            {
              ...(facts.exitCode === undefined ? {} : { exitCode: facts.exitCode }),
              note: facts.exitCode === undefined ? "命令已结束，日志里是它的输出" : `命令已结束（退出码 ${facts.exitCode}）`,
              ...(facts.lastLine ? { lastOutput: facts.lastLine } : {}),
            },
            { header },
          );
        });

        return {
          content: [{ type: "text", text: backgroundedText(command, job.jobId, job.logPath) }],
          details: { backgrounded: true, jobId: job.jobId, logPath: job.logPath, wallTimeSeconds: Math.round(elapsed) },
          isError: false,
        } as never;
      },
    };
    return markDecorated(wrapped as unknown as T);
  });
}

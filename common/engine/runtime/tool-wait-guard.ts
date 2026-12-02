import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";

/**
 * 平台给「会原地躺等」的命令加的闸门：**在工具层直接拒绝，而不是在提示里求它别这么干。**
 *
 * 为什么要有它：一轮里躺着等是最贵的动作——平台一轮只有一个执行槽，等 30 秒什么都不产出，
 * 后台任务结束的报告进不来、用户想补一句话也只能排队。这条规矩以前写在 `gene.md` 里（「等待不用
 * sleep 轮询」），但那是**软规矩**：模型读到了也照样写 `sleep 60 && curl ...`，因为一次睡过去看起来
 * 比多花两轮往返便宜。同一个道理在 dsh 那边是直接拒绝（`sleep` / 长超时 / 等 5 秒以上一律不许），
 * 理由是代码里的原话：一个阻塞步骤会挡住新候选。
 *
 * 判据刻意收窄，只拒绝**确定是白等**的三种：
 *   1. 整条命令只是睡（`sleep 30`、`Start-Sleep -Seconds 30`）——什么都没干，纯烧一次往返；
 *   2. 单次 sleep ≥ {@link LONG_SLEEP_SECONDS}（串在 `&&` 里也一样是长等）；
 *   3. 永远不自己结束的命令（`tail -f`、`journalctl -f`、`watch`、分页器/全屏编辑器）——它们不是
 *      「慢」，是**不会结束**，一直占着这一轮直到超时。
 *
 * 不拒绝的：真的在干活的命令（`npm test`、构建）、带条件的重试循环（`until curl -sf ...; do sleep 1; done`
 * 有界且在做实事）、以及「等一小会再接着做」的串联（`sleep 2 && curl ...`）——那些是正常手法，
 * 一刀切会把它们赶到更糟的替代方案（忙等、把动作拆成两轮）上。
 */
export const WAIT_GUARD_ENV = "PROTO_AGENT_WAIT_GUARD";

/** 一次 sleep 到这个秒数就算「长等」：跟别的东西串在一起也不许在一轮里干等。 */
export const LONG_SLEEP_SECONDS = 60;

/** pi 的 shell 工具名（`powershell` 在 Windows 顶上同一个位置）。 */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export interface WaitVerdict {
  block: boolean;
  reason?: string;
}

/** 段与段之间的分隔：`;` `&&` `||` 管道与换行（子 shell 的括号不算段，括号里由首词判断）。 */
const SEGMENT_SEPARATOR = /(?:&&|\|\||[;&|\n])/;

/**
 * 包在命令前面的词：它们不改变「这段到底在干什么」。
 *
 * 不走 shell 解析器：这里要判的是**意图**，不是语法。用词级切分能让判据可读、可测，代价是遇到
 * 极端写法（`eval "sleep 30"`）会漏——那没关系，这条闸门盯的是常见写法，不是对抗。
 */
const WRAPPER_WORDS = /^(?:sudo|command|exec|env|time|nohup|do|then|else|if|while)\s+/;
/** 子 shell / 取反 / 变量赋值前缀（`( sleep 30 )`、`! sleep 30`、`FOO=1 sleep 30`）。 */
const LEADING_PREFIX = /^(?:[({\[!]+|\(\s*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*))/;

/** 把一条命令切成「一段一段做的事」，并剥掉包在前面的修饰词。 */
export function commandSegments(command: string): string[] {
  return command
    .split(SEGMENT_SEPARATOR)
    .map((part) => {
      let text = part.trim();
      // 连续修饰（`nohup time sudo sleep 5`）要一直剥到不动为止；上限只是防写错死循环。
      for (let round = 0; round < 8; round += 1) {
        const stripped = text.replace(LEADING_PREFIX, "").replace(WRAPPER_WORDS, "").trim();
        if (stripped === text) break;
        text = stripped;
      }
      return text;
    })
    .filter(Boolean);
}

/** 一段命令的首词（去掉路径，`/bin/sleep` → `sleep`）。 */
function programOf(segment: string): { program: string; args: string[] } {
  const words = segment.split(/\s+/);
  const head = words[0] ?? "";
  // Windows 上命令名带后缀（`sleep.exe`）：去掉 `\\` 前面的路径**与** `.exe`，否则同一条规矩在 Windows 上静默失效。
  const program = head.slice(head.lastIndexOf("/") + 1).replace(/\.exe$/i, "").toLowerCase();
  return { program, args: words.slice(1) };
}

/**
 * 一段 `sleep` 命令要睡多久（秒）；算不出来返回 `undefined`，`sleep infinity` 返回 `Infinity`。
 *
 * 两种写法都要认：POSIX 的 `sleep 1.5m`（GNU coreutils 支持 s/m/h/d 后缀）与 PowerShell 的
 * `Start-Sleep -Seconds 30` / `-Milliseconds 500`（Windows 上没有 `sleep`）。
 */
export function sleepSeconds(program: string, args: string[]): number | undefined {
  const joined = args.join(" ");
  if (/^(?:infinity|inf)$/i.test(joined.trim())) return Infinity;
  const milliseconds = /-milliseconds?\s+([\d.]+)/i.exec(joined);
  if (milliseconds) return Number(milliseconds[1]) / 1000;
  const seconds = /-seconds?\s+([\d.]+)/i.exec(joined);
  const token = seconds?.[1] ?? args.find((word) => /^[\d.]+[a-z]*$/i.test(word));
  if (!token) return undefined;
  const parsed = /^([\d.]+)(ms|s|m|h|d)?$/i.exec(token);
  if (!parsed) return undefined;
  const amount = Number(parsed[1]);
  if (!Number.isFinite(amount)) return undefined;
  const unit = (parsed[2] ?? "s").toLowerCase();
  const factor = unit === "ms" ? 0.001 : unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 1;
  return amount * factor;
}

/** 永远不自己结束的命令：跟随日志、盯屏刷新、分页器、全屏编辑器。 */
const NEVER_ENDS: Record<string, (args: string[]) => boolean> = {
  tail: (args) => args.some((word) => /^-[a-zA-Z]*[fF][a-zA-Z]*$/.test(word)),
  tailf: () => true,
  journalctl: (args) => args.some((word) => word === "-f" || word === "--follow"),
  watch: () => true,
  top: () => true,
  htop: () => true,
  less: () => true,
  more: () => true,
  man: () => true,
  vi: () => true,
  vim: () => true,
  nano: () => true,
};

/** 拒绝时给模型看的话。**必须带上替代做法**——只说「不许」会把这一轮变成一次死胡同。 */
function pureWaitReason(seconds: number | undefined): string {
  const how = seconds === undefined ? "" : `睡 ${seconds}s`;
  return [
    `平台拒绝执行：这是一条**纯等待**命令（${how || "只 sleep，没有任何动作"}），它会白占这一轮，`,
    "而后台任务结束的回报、用户补的话都被挡在外面。",
    "",
    "改成：",
    "- 等后台的事（构建/打包/下载/部署）：先登记托管任务，退出即回调，别在回合里躺着等；",
    "- 等进程或端口就绪：把等待和要做的动作写成一条有界的命令（条件成立就继续，如 `sleep 2 && curl -sf …`）；",
    "- 只是想在下一轮再看结果：直接结束这一轮，把「回来看」交给托管任务。",
  ].join("\n");
}

function longWaitReason(seconds: number): string {
  return [
    `平台拒绝执行：这条命令里有一次 ${seconds >= Infinity ? "无限" : `${Math.round(seconds)}s`} 的 sleep（≥ ${LONG_SLEEP_SECONDS}s），`,
    "等于把这一轮原地挂住。跨回合才出结果的事交给托管任务：它一退出平台就叫醒这个会话，中间不用等。",
  ].join("\n");
}

function neverEndsReason(program: string): string {
  return [
    `平台拒绝执行：\`${program}\` 这个用法不会自己结束（跟随/刷新/分页/全屏），会一直占着这一轮直到超时。`,
    "改成一次取当前快照就够判断：`tail -n 200 <log>`、`journalctl -n 200`、`head`/`sed -n` 取需要的几行。",
  ].join("\n");
}

/**
 * 一条 shell 命令该不该被拒绝、为什么。**纯函数**：扩展只负责把它接到 pi 的 `tool_call` 上，
 * 判据本身不碰会话、不碰盘，方便单测（见 `tests/tool-wait-guard.test.ts`）。
 */
export function inspectCommandWait(toolName: string, command: string): WaitVerdict {
  if (!SHELL_TOOLS.has(toolName)) return { block: false };
  const segments = commandSegments(command);
  if (!segments.length) return { block: false };

  let sleeps = 0;
  for (const segment of segments) {
    const { program, args } = programOf(segment);
    if (program === "sleep" || program === "start-sleep") {
      sleeps += 1;
      const seconds = sleepSeconds(program, args);
      if (seconds !== undefined && seconds >= LONG_SLEEP_SECONDS) return { block: true, reason: longWaitReason(seconds) };
      continue;
    }
    const never = NEVER_ENDS[program];
    if (never?.(args)) return { block: true, reason: neverEndsReason(program) };
  }
  // 每一段都在睡：这条命令除了等，什么都没干（`sleep 5 && sleep 5` 也算）。
  if (sleeps === segments.length) {
    const total = segments.reduce((sum, segment) => {
      const { program, args } = programOf(segment);
      return sum + (sleepSeconds(program, args) ?? 0);
    }, 0);
    return { block: true, reason: pureWaitReason(Number.isFinite(total) ? Math.round(total) : undefined) };
  }
  return { block: false };
}

/** `0` = 关掉（回到提示词里的软规矩）；缺省开。非法值不静默生效。 */
export function resolveWaitGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[WAIT_GUARD_ENV]?.trim();
  if (!raw) return true;
  return raw !== "0" && raw.toLowerCase() !== "off" && raw.toLowerCase() !== "false";
}

/**
 * 挂到 pi 会话上的那个扩展（`pi-sdk.ts` 的 `extensionFactories` 里用）。
 *
 * 与 `tool_output_budget` 一样是**平台策略**而不是会话选项：从 `extensionFactories` 进，agent 侧
 * 既装不到也关不掉——能关掉就等于没装（模型会先关掉它再睡）。
 */
export function createToolWaitGuardExtension(options: { enabled?: boolean } = {}): (pi: ExtensionAPI) => void {
  const enabled = options.enabled ?? resolveWaitGuardEnabled();
  return (pi: ExtensionAPI): void => {
    if (!enabled) return;
    pi.on("tool_call", (event: ToolCallEvent): ToolCallEventResult | undefined => {
      const input = event.input as { command?: unknown };
      if (typeof input.command !== "string" || !input.command.trim()) return undefined;
      const verdict = inspectCommandWait(event.toolName, input.command);
      if (!verdict.block) return undefined;
      // 拒绝是「平台做了一次判断」，得能在日志里看见：否则用户只会觉得 agent 突然不会等东西了。
      console.log(`[wait-guard] blocked ${event.toolName}: ${input.command.trim().slice(0, 120)}`);
      return { block: true, reason: verdict.reason ?? "这条命令会原地等待，请改成托管任务或一次取全景。" };
    });
  };
}

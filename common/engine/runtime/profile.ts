import { DEFAULT_TIMEOUT_SECONDS, type RuntimeCapabilities, type RuntimeName } from "./types.js";
import { listCustomProviders } from "./provider-factory.js";

/** Providers the platform may host. Every listed provider is registered in the
 *  runtime registry so Agents can pick their own; `provider` is the default.
 *
 *  claude-headless / the legacy `pi` CLI are intentionally NOT auto-listed here:
 *  - the one-shot `claude-headless` CLI is only available via RUNTIME_PROVIDERS.
 *  - dsh is the single full-event DSH runtime (it drives the dsh the user installed).
 *  - pi-sdk is the in-process Pi SDK runtime; legacy `pi` CLI is opt-in only.
 *  - `claude` is the full-event Claude Code runtime: it spawns the user's own `claude` binary.
 *  - `codex` drives the user's own Codex CLI (`codex exec --experimental-json`); healthCheck scans
 *    the install, so listing it just makes a present Codex show up — it reports unavailable when absent.
 *  - `acp` is a **generic slot**, not a specific tool: any ACP-capable CLI can be driven through it
 *    once its command line is configured (Settings → Runtime, or `RUNTIME_ACP_COMMAND`). With nothing
 *    configured it reports unavailable and stays out of the way — the platform never guesses a name.
 *  - `dsh-acp` / `claude-acp` are the two **known** ACP entries: they drive the CLI the user already
 *    installed (`dsh --profile acp` / `claude-agent-acp`), so prompts and identity never reach argv.
 *    Health only checks the binary — no activation, no contract (compared with `dsh` / `claude`). */
export const BUILTIN_RUNTIMES: RuntimeName[] = ["pi-sdk", "opencode", "dsh", "dsh-acp", "claude", "codex", "acp", "claude-acp"];

/** 精简包里真正内置并能开箱用的运行时：不依赖外部进程的 pi-sdk，加随包那份 dsh。 */
export const LITE_RUNTIMES: RuntimeName[] = ["pi-sdk", "dsh"];

export interface RuntimeProfile {
  /** Default provider used when an Agent has no explicit runtime config. */
  provider: RuntimeName;
  /** Default model for the default provider (optional). */
  model?: string;
  /** Every provider hosted by this process. */
  providers: RuntimeName[];
  capabilities: RuntimeCapabilities;
  timeout_seconds: number;
  /** Pi-sdk: silence budget in seconds before the turn is judged wedged (suspended while a tool runs).
   *  Unset uses the phase split — see `pi-sdk.ts`'s `silenceBudgetSeconds` (60s once the answer has
   *  started, 300s before any output). Set = one budget for both phases; `0` disables. */
  no_progress_seconds?: number;
  /** Pi-sdk: the "this step has not produced its first token yet" budget (prefill). Unset = the
   *  adapter's default 300s. `RUNTIME_FIRST_OUTPUT_SECONDS`, `0` disables that phase. */
  first_output_seconds?: number;
  /** Pi-sdk: the "this step already printed and then went quiet" budget. Unset = the adapter's
   *  default 60s. `RUNTIME_STREAM_SILENCE_SECONDS`, `0` disables that phase. */
  stream_silence_seconds?: number;
  environment?: Record<string, string>;
  /**
   * 精简分发（Windows 精简包）：**发行包里内置 pi-sdk 与随包 dsh 两个**，别的运行时都不列
   * （claude / codex / opencode 那些要用户自己装 CLI，精简包不打算让用户操心这件事）。
   *
   * 它决定两件事：默认用哪个（`provider`，总是 pi-sdk——不依赖任何外部进程的保底），
   * 以及 `/api/platform` 的 `lite`（界面要不要渲染「运行时」这一层）。注意界面不是只看这个标记：
   * 真的有多于一个可用运行时，就照常显示（见 app.tsx 的 effectiveLite）。
   * `providers` 里的 dsh 指的是**随包那份**（`vendor/dsh`，见 adapters/dsh-cli.ts 的 resolveDshBin），
   * 用户自己装了 dsh 的机器也照常用他那份——两者共存，同一个 provider 名。
   */
  lite?: boolean;
}

export function loadRuntimeProfile(env = process.env): RuntimeProfile {
  // 精简包：内置 pi-sdk + 随包 dsh，两个都开箱可用；其余运行时（claude/codex/opencode/acp）
  // 一概不列——精简包的前提就是「用户不用自己装任何 CLI」。
  // 不读 `RUNTIME_PROVIDERS`；用户的自定义 provider 仍会在这里合并进来（那是他自己的选择）。
  if (isEnabled(env.PROTO_AGENT_LITE)) {
    const providers = [...LITE_RUNTIMES];
    for (const custom of listCustomProviders()) {
      if (!providers.includes(custom as RuntimeName)) providers.push(custom as RuntimeName);
    }
    return {
      provider: "pi-sdk",
      model: env.RUNTIME_MODEL?.trim() || undefined,
      providers,
      capabilities: parseCapabilities(env.RUNTIME_CAPABILITIES),
      timeout_seconds: parseTimeout(env.RUNTIME_TIMEOUT_SECONDS),
      no_progress_seconds: parseNoProgress(env.RUNTIME_NO_PROGRESS_SECONDS),
      first_output_seconds: parseNoProgress(env.RUNTIME_FIRST_OUTPUT_SECONDS, "RUNTIME_FIRST_OUTPUT_SECONDS"),
      stream_silence_seconds: parseNoProgress(env.RUNTIME_STREAM_SILENCE_SECONDS, "RUNTIME_STREAM_SILENCE_SECONDS"),
      environment: parseEnvironment(env.RUNTIME_ENVIRONMENT),
      lite: true,
    };
  }

  const provider = env.RUNTIME_PROVIDER?.trim() || "pi-sdk";
  
  // 合并三个来源的 providers：
  // 1. 环境变量指定的 providers（最高优先级）
  // 2. 通过 Provider API 注册的 custom providers
  // 3. 内置 providers（BUILTIN_RUNTIMES）
  const envProviders = parseProviders(env.RUNTIME_PROVIDERS);
  const customProviders = listCustomProviders();
  
  let providers: RuntimeName[];
  if (envProviders) {
    // 环境变量指定了，使用环境变量 + custom providers
    providers = [...envProviders];
    for (const custom of customProviders) {
      if (!providers.includes(custom as RuntimeName)) {
        providers.push(custom as RuntimeName);
      }
    }
  } else {
    // 没有环境变量，使用 BUILTIN + custom providers
    providers = [...BUILTIN_RUNTIMES];
    for (const custom of customProviders) {
      if (!providers.includes(custom as RuntimeName)) {
        providers.push(custom as RuntimeName);
      }
    }
  }
  
  if (!providers.includes(provider as RuntimeName)) providers.push(provider as RuntimeName);

  return {
    provider: provider as RuntimeName,
    model: env.RUNTIME_MODEL?.trim() || undefined,
    providers,
    capabilities: parseCapabilities(env.RUNTIME_CAPABILITIES),
    timeout_seconds: parseTimeout(env.RUNTIME_TIMEOUT_SECONDS),
    no_progress_seconds: parseNoProgress(env.RUNTIME_NO_PROGRESS_SECONDS),
    first_output_seconds: parseNoProgress(env.RUNTIME_FIRST_OUTPUT_SECONDS, "RUNTIME_FIRST_OUTPUT_SECONDS"),
    stream_silence_seconds: parseNoProgress(env.RUNTIME_STREAM_SILENCE_SECONDS, "RUNTIME_STREAM_SILENCE_SECONDS"),
    environment: parseEnvironment(env.RUNTIME_ENVIRONMENT),
  };
}

/**
 * 读一个布尔开关：只认几种常见的「开」写法，其余（包括未设）都是关。
 * 不用 `Boolean(value)` —— `PROTO_AGENT_LITE=0` 在很多人脑子里就是关，而 `Boolean("0")` 是 true。
 */
function isEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function parseProviders(value?: string): RuntimeName[] | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const providers = trimmed.split(",").map((item) => item.trim()).filter(Boolean);
  if (!providers.length) throw new Error("RUNTIME_PROVIDERS must name at least one provider");
  return providers;
}

function parseTimeout(value?: string): number {
  const trimmed = value?.trim();
  if (!trimmed) return DEFAULT_TIMEOUT_SECONDS;
  const parsed = Number(trimmed);
  // A typo like "3600s" would otherwise become NaN and instantly timeout every run.
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`RUNTIME_TIMEOUT_SECONDS must be a positive number of seconds, got: ${trimmed}`);
  return parsed;
}

/**
 * Pi-sdk no-progress threshold. Absent = the adapter's own default (300s before output, 60s after it
 * started). `0` disables the check outright — for an install that would rather wait out a wedged turn
 * than ever cut a quiet one short. Also used for the two per-phase settings, where `0` means "never
 * end a step in that phase".
 */
function parseNoProgress(value: string | undefined, name = "RUNTIME_NO_PROGRESS_SECONDS"): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative number of seconds (0 disables), got: ${trimmed}`);
  return parsed;
}

function parseCapabilities(value?: string): RuntimeCapabilities {
  if (!value) return {};
  try { return JSON.parse(value) as RuntimeCapabilities; }
  catch { throw new Error("RUNTIME_CAPABILITIES must be valid JSON"); }
}

function parseEnvironment(value?: string): Record<string, string> | undefined {
  if (!value) return undefined;
  try { return JSON.parse(value) as Record<string, string>; }
  catch { throw new Error("RUNTIME_ENVIRONMENT must be valid JSON"); }
}

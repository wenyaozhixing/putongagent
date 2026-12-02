import { RuntimeRegistry } from "./registry.js";
import { LazyRuntimeAdapter } from "./lazy-adapter.js";
import { getFactory, listProviders } from "./provider-factory.js";
import type { RuntimeProfile } from "./profile.js";
import type { RuntimeCommandOverrides } from "./commands.js";

/**
 * 按运行时档案装配「这台机器上能用的运行时」。
 *
 * 只有一处判断：**名字在不在表里**（`provider-factory.ts`）。不在表里就**跳过并告警**，绝不抛错。
 * 这条以前是反的——`profile.providers` 里多一个名字，整个平台启动即崩，而且崩在装配路径上，
 * 界面连错误都说不清。名字可能来自三处，都不可控：用户手写的 `RUNTIME_PROVIDERS`、旧版本存下的
 * 档案、以及自定义 provider 的注册表。一份"多写了一个词"的配置不该让整个平台起不来。
 *
 * 适配器用 `LazyRuntimeAdapter` 包一层，构造推迟到第一次真正用到（见 `lazy-adapter.ts`）：
 * 于是"少装了一个 CLI"只是那**一个**运行时不可用，`healthCheck()` 报 false，界面显示可以接入，
 * 其它运行时与平台启动都不受影响。
 */
export function createRuntimeRegistry(profile: RuntimeProfile, sessionsRoot: string, commands?: RuntimeCommandOverrides): RuntimeRegistry {
  const registry = new RuntimeRegistry();
  const phaseBudgets = phaseBudgetsFromProfile(profile);
  const options = {
    sessionsRoot,
    environment: profile.environment,
    timeoutSeconds: profile.timeout_seconds,
    noProgressSeconds: profile.no_progress_seconds,
    ...(phaseBudgets ? { phaseBudgets } : {}),
    // 「设置 → 运行时」里填的二进制路径：桌面/自启拉起的进程 PATH 常缺 nvm 目录，这条是它的补位。
    commands,
  };

  for (const provider of profile.providers) {
    const factory = getFactory(provider);
    if (!factory) {
      console.warn(`[runtime] 运行时档案里的 "${provider}" 不在运行时表里，已跳过（可用：${listProviders().join(", ")}）。`);
      continue;
    }
    registry.register(new LazyRuntimeAdapter(factory, options));
  }

  return registry;
}

/**
 * The per-phase silence budgets the profile asks for, or `undefined` when it asks for none.
 *
 * A phase that was not configured must stay **absent**, not become a default value: the adapter treats
 * `undefined` as its own default and only that keeps the two places from drifting apart
 * (`RUNTIME_FIRST_OUTPUT_SECONDS` / `RUNTIME_STREAM_SILENCE_SECONDS`, see `profile.ts`). Exported so the
 * mapping has a regression test of its own.
 */
export function phaseBudgetsFromProfile(profile: RuntimeProfile): { firstOutputSeconds?: number; streamSilenceSeconds?: number } | undefined {
  const budgets = {
    ...(profile.first_output_seconds !== undefined ? { firstOutputSeconds: profile.first_output_seconds } : {}),
    ...(profile.stream_silence_seconds !== undefined ? { streamSilenceSeconds: profile.stream_silence_seconds } : {}),
  };
  return Object.keys(budgets).length > 0 ? budgets : undefined;
}

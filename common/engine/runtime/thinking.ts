import type { ThinkingEffort } from "./types.js";

/**
 * Platform-neutral thinking effort. The platform owns this vocabulary so the UI and the
 * Session stay Runtime-independent; each Runtime translates it into its own native levels.
 *
 * Leaving it unset means "whatever the Runtime/model defaults to" — adapters send nothing.
 */
export const THINKING_EFFORTS: readonly ThinkingEffort[] = ["low", "medium", "high", "max"];

/**
 * The concrete level a session runs at when it does not pick one. There is no "unset" option any
 * more: an unset level resolved differently per Runtime/model (Pi SDK fell back to `medium`, while a
 * connection model was declared non-reasoning and was clamped to `off`), which made "默认"
 * impossible to reason about. `medium` mirrors the Pi SDK's own fallback. */
export const DEFAULT_THINKING_EFFORT: ThinkingEffort = "medium";

/**
 * The Pi SDK does not spell its top level the way DSH does, which is easy to get wrong: the Pi SDK
 * tops out at `xhigh` (its 1.x agent core also knows `max`, but `xhigh` is the level this platform
 * has verified end to end), while DSH's fork of pi-ai adds a real `max` — measured on the real
 * harness, `deepseek-official/deepseek-v4-flash` accepts `{off, low, high, max}` and rejects
 * `xhigh`. So `xhigh` is the Pi SDK's business, and what DSH accepts comes from the runtime contract
 * frozen at activation (`contract.thinking.levels`), never from a table in here.
 *
 * One trap lives on the Pi SDK side and is easy to miss: it only *offers* `xhigh` to a model that
 * declares a `thinkingLevelMap` (`getSupportedThinkingLevels` drops both top levels otherwise), so
 * without one `clampThinkingLevel` silently turns `xhigh` back into `high` — "最高" and "高" become
 * the same request. Connection models are registered with `{ xhigh: "max" }` for exactly that reason;
 * see `adapters/pi-sdk.ts`.
 */

/** The Pi SDK runtime's levels. */
export const PI_SDK_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
export type PiSdkThinkingLevel = (typeof PI_SDK_THINKING_LEVELS)[number];

/** OpenCode's own reasoning levels, in escalation order. */
export type OpenCodeReasoningEffort = "low" | "medium" | "high" | "max";

/**
 * Claude Code's `--effort` used to have a table here too ("it spells all four the same way, so the
 * mapping renames nothing"). It is gone on purpose: what a CLI accepts is a property of **the version
 * the user installed**, and the platform only knows that at activation time. Claude Code's mapping now
 * comes from its runtime contract (`contract.ts`) like every other per-CLI detail.
 */

const PI_SDK_LEVELS: Record<ThinkingEffort, PiSdkThinkingLevel> = { low: "low", medium: "medium", high: "high", max: "xhigh" };

const OPENCODE_LEVELS: Record<ThinkingEffort, OpenCodeReasoningEffort> = { low: "low", medium: "medium", high: "high", max: "max" };

export function toPiSdkThinkingLevel(effort: ThinkingEffort): PiSdkThinkingLevel {
  return PI_SDK_LEVELS[effort];
}

export function toOpenCodeReasoningEffort(effort: ThinkingEffort): OpenCodeReasoningEffort {
  return OPENCODE_LEVELS[effort];
}

export function isThinkingEffort(value: unknown): value is ThinkingEffort {
  return typeof value === "string" && (THINKING_EFFORTS as readonly string[]).includes(value);
}

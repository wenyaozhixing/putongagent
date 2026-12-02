import type { LiveSegment } from "./types.js";
import { currentLocale, translate } from "./i18n/index.js";

/**
 * The running turn's display model, in one React-free place.
 *
 * A long agent turn is mostly *silence*: the Runtime reasons for minutes and streams no answer text.
 * The transcript alone cannot tell "still working" from "hung", so the display needs one line that
 * says what is happening. It says **only** that. How long the turn has been quiet is deliberately
 * not shown: a slow model is not a hung one, and a "可能已卡住" warning on a healthy long run is
 * pure noise — it alarms the user at exactly the moment the agent is doing real work.
 */
export interface RunActivity {
  /** 当前在做什么：正在思考 / 正在生成回复 / 正在执行工具。 */
  stage: string;
  /** 正在执行的工具名，仅在阶段是「执行工具」时有值。 */
  tool?: string;
  /** 这一轮已经跑了多少秒。 */
  elapsed: number;
  /** 同一数字的人话版本（2m13s），因为 1337s 读起来不像时长。 */
  elapsedLabel: string;
}

/** 秒 → 紧凑时长：45s / 2m13s / 1h05m。 */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}m${seconds % 60}s` : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * What the run is doing, read off its last segment: a still-running tool wins the label so the line
 * says "正在执行工具 bash" instead of claiming to be generating a reply while a command is running.
 */
export function runStage(segment: LiveSegment | undefined): { stage: string; tool?: string } {
  const tool = segment?.kind === "tool" && !segment.done ? segment.tool : undefined;
  if (tool) return { stage: translate(currentLocale(), "run.stage.tool"), tool };
  // A retry notice is out-of-band: the turn is not generating tokens because the last attempt failed,
  // so name it instead of claiming to be thinking (which then reads as "stuck and silent").
  if (segment?.kind === "notice") return { stage: translate(currentLocale(), "run.stage.retry") };
  if (segment?.kind === "text") return { stage: translate(currentLocale(), "run.stage.text") };
  return { stage: translate(currentLocale(), "run.stage.thinking") };
}

export function deriveRunActivity(input: { segment?: LiveSegment; elapsed: number }): RunActivity {
  const { stage, tool } = runStage(input.segment);
  // The clock can beat the server's, or a message timestamp can predate a reload; never render a negative.
  const elapsed = Math.max(0, Math.floor(input.elapsed));
  return { stage, ...(tool ? { tool } : {}), elapsed, elapsedLabel: formatDuration(elapsed) };
}

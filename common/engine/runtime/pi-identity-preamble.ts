import type { BeforeAgentStartEvent, BeforeAgentStartEventResult, ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

/**
 * 平台给 pi 系统提示「首段」加的改写：**pi 写死的身份句不属于任何 Agent。**
 *
 * 问题：pi 的系统提示第一段永远是
 * `You are an expert coding assistant operating inside pi, a coding agent harness. …`，
 * 而平台 Agent 的身份（`agent.md`）只能走「追加」通道、落在末尾的 `<addendum>` 里。于是
 * 一个讲故事的 Agent 开聊时最先读到的是「我是编码助手」，排在它自己的身份之前 2.7K 字符处，
 * 权重最高的位置被宿主预设占着（实例与分析见 `knowledge/` 与用户送来的输入快照）。
 *
 * 为什么不走 pi 的 `customPrompt` 通道：设了它 pi 就连 `<tools>` / `<rules>` / `<docs>` 一起不生成
 * （`pi-coding-agent/dist/core/system-prompt.js:78-95`），工具清单要平台自己维护，得不偿失。
 * 所以这里取 `before_agent_start` 的 `systemPrompt` 返回值（pi 会把它投影成请求里的首条 system
 * 消息，transcript 仍保留结构化 sections，见 `dist/core/extensions/runner.js:1146-1148`）。
 *
 * 已知代价（刻意接受）：
 * - transcript 的 sections 还是旧的，界面「系统提示词」页签看到的仍是原文；
 * - 只对本平台起的 pi 会话生效，直接跑 pi CLI 不受影响。
 * 两者都要一致就得自己拼整段系统提示（工具清单随之自维护），不在这一步的范围里。
 */
export const PI_HOST_PREAMBLE =
  "You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.";

/**
 * 换上去的那句：句式与 pi 原句同形（让后面 `<tools>` 的语义仍然成立），但把「我是谁」交还给
 * `agent.md`——身份写在 `<addendum>` 里，且明确它优先于工具清单。
 */
export const PLATFORM_PREAMBLE =
  "You are an agent running inside pi, a coding agent harness. Who you are, who you work for, and what your work is, are defined by the <addendum> section of this prompt (that agent's own agent.md) — it takes precedence over the tools and rules below. The tools are means; identity is not a tool.";

/** 关掉这道改写的环境变量（`0` / `off` / `false`）：排障时回到 pi 原句。 */
export const PREAMBLE_GUARD_ENV = "PROTO_AGENT_HOST_PREAMBLE";

export function resolvePreambleRewriteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PREAMBLE_GUARD_ENV]?.trim();
  if (!raw) return true;
  return raw !== "0" && raw.toLowerCase() !== "off" && raw.toLowerCase() !== "false";
}

/** 只换首段那一句，其余（工具清单、规则、说明、身份）一个字不动；没命中返回 null。 */
export function swapHostPreamble(text: string): string | null {
  const at = text.indexOf(PI_HOST_PREAMBLE);
  if (at === -1) return null;
  return `${text.slice(0, at)}${PLATFORM_PREAMBLE}${text.slice(at + PI_HOST_PREAMBLE.length)}`;
}

/** 挂到 pi 会话上的那个扩展（`pi-sdk.ts` 的两个 `extensionFactories` 各用一次：主线与子会话）。 */
export function createHostPreambleExtension(options: { enabled?: boolean } = {}): ExtensionFactory {
  const enabled = options.enabled ?? resolvePreambleRewriteEnabled();
  return (pi: ExtensionAPI): void => {
    if (!enabled) return;
    pi.on("before_agent_start", (event: BeforeAgentStartEvent): BeforeAgentStartEventResult | undefined => {
      const swapped = swapHostPreamble(event.systemPrompt);
      return swapped === null ? undefined : { systemPrompt: swapped };
    });
  };
}

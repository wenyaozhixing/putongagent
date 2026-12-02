import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

/**
 * 平台给「模型看得见的工具输出」加的第二道闸门：**每条结果只留头尾，中间挖掉**。
 *
 * pi 自己已经截过一次（`bash` 保留最后 2000 行 / 50KB，全文落到临时文件）。可 50KB ≈ 1.2 万 token，
 * 而对话上下文是**每一轮全量重发**的：一条命令 dump 半个日志，后面每一次模型往返都在为它付 prefill。
 * 实测一段 247 回合的长会话里，单条工具输出最大到 3 万字符，模型往返占掉 79% 的墙钟时间——所以这里
 * 把「模型眼前那一份」压到 {@link DEFAULT_TOOL_OUTPUT_MAX_BYTES}（8KB ≈ 2k token），够判断，不够就让它
 * 按需再读（全文路径照旧由 pi 写进 `details.fullOutputPath`，这里把路径补进正文尾部）。
 *
 * 只盖「天生无界」的检索/执行类工具（{@link CAPPED_TOOLS}）。`read` 故意不管：读文件本身就是按行取的，
 * 再截一次只会逼模型带 `offset` 重读一次——那正好是我们想省的往返。`edit`/`write` 的正文是确认信息，
 * 本来就很短。
 *
 * 头尾各留一部分而不是只留尾部：命令输出里既可能有「开头那句话为什么失败」，也可能有「最后那行退出
 * 状态」，挖中间比砍一半更少让模型误判。
 */
export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 8 * 1024;

/** 关闭/调整这道闸门的环境变量：`0` = 不截（回到 pi 自己的 50KB）。 */
export const TOOL_OUTPUT_MAX_ENV = "PROTO_AGENT_TOOL_OUTPUT_MAX";

/**
 * 受管工具：pi 的检索与执行类工具。MCP 与自定义工具的返回格式不受控（还有 `structuredContent`
 * 要喂给脚本），不在这里动。
 */
export const CAPPED_TOOLS = ["bash", "powershell", "grep", "find", "ls"] as const;

/** 头尾比：前 60% 后 40%。 */
const HEAD_SHARE = 0.6;

/** 环境变量的解析口子，和 `pi-sdk.ts` 的 `PROTO_AGENT_RETRY_MAX` 一个套路：非法值不静默生效。 */
export function resolveToolOutputMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[TOOL_OUTPUT_MAX_ENV]?.trim();
  if (!raw) return DEFAULT_TOOL_OUTPUT_MAX_BYTES;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_TOOL_OUTPUT_MAX_BYTES;
}

/**
 * 按**字节**从头部切，且不切在多字节字符中间。
 *
 * `buf.subarray(0, n).toString("utf8")` 在截断点落在字符中间时会生成一个 U+FFFD，模型看到的就是
 * 一个替换符——这种「假字符」既污染判断又浪费 token，所以这里退 1~3 字节直到不再出现替换符。
 */
function decodePrefix(buf: Buffer, maxBytes: number): string {
  const end = Math.min(maxBytes, buf.length);
  for (let cut = 0; cut <= 3 && end - cut >= 0; cut += 1) {
    const text = buf.subarray(0, end - cut).toString("utf8");
    if (!text.endsWith("\uFFFD")) return text;
  }
  return buf.subarray(0, end).toString("utf8");
}

/** 同上，从尾部切：起点落在字符中间时跳过 1~3 字节。 */
function decodeSuffix(buf: Buffer, maxBytes: number): string {
  const start = Math.max(0, buf.length - maxBytes);
  for (let cut = 0; cut <= 3 && start + cut <= buf.length; cut += 1) {
    const text = buf.subarray(start + cut).toString("utf8");
    if (!text.startsWith("\uFFFD")) return text;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * 把一段文本压到 `maxBytes` 以内（字节）：保留头 {@link HEAD_SHARE} 与其余尾部，中间换成一行说明。
 * 未超限时**原样返回**（同一个字符串实例），调用方据此判断「改没改」。
 */
export function capToolOutputText(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return text;
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const head = decodePrefix(buf, Math.floor(maxBytes * HEAD_SHARE));
  const suffix = decodeSuffix(buf, maxBytes - Buffer.byteLength(head, "utf8"));
  const omitted = buf.length - Buffer.byteLength(head, "utf8") - Buffer.byteLength(suffix, "utf8");
  return `${head}\n\n…[中间省略 ${omitted} 字节 / 原文共 ${buf.length} 字节；需要就看全文或换更窄的查询]…\n\n${suffix}`;
}

/**
 * 一条工具结果要不要收窄、收窄成什么。**纯函数**，扩展只负责把它接到 pi 的事件上，方便单测。
 *
 * 返回 `undefined` = 不动。pi 的规则：改 `content` 而没有一并返回 `structuredContent` 会把结构化结果
 * **丢掉**，而 codemode 脚本拿到的正是它（`bash` 的 `output` 最多 1 MiB）——所以要原样带回去。
 */
export function applyToolOutputBudget(
  event: Pick<ToolResultEvent, "toolName" | "content"> & { details?: unknown; structuredContent?: unknown },
  maxBytes: number,
): ToolResultEventResult | undefined {
  if (maxBytes <= 0) return undefined;
  if (!(CAPPED_TOOLS as readonly string[]).includes(event.toolName)) return undefined;

  let changed = false;
  const content = event.content.map((block) => {
    if (block.type !== "text") return block;
    const capped = capToolOutputText(block.text, maxBytes);
    if (capped === block.text) return block;
    changed = true;
    return { ...block, text: capped };
  });
  if (!changed) return undefined;

  const fullOutputPath = (event.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
  if (fullOutputPath) {
    const last = content[content.length - 1];
    if (last?.type === "text") content[content.length - 1] = { ...last, text: `${last.text}\n[完整输出：${fullOutputPath}]` };
  }

  return {
    content,
    ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent as ToolResultEventResult["structuredContent"] } : {}),
  };
}

/**
 * 挂到 pi 会话上的那个扩展（`pi-sdk.ts` 的 `extensionFactories` 里用）。
 *
 * 截断发生在这条结果进 transcript **之前**（pi 的 `tool_result` 处理器先于落盘），所以省下来的是
 * 此后每一次模型往返的 prefill，而不是只省了这一次的显示。
 */
export function createToolOutputBudgetExtension(options: { maxBytes?: number } = {}): (pi: ExtensionAPI) => void {
  const maxBytes = options.maxBytes ?? resolveToolOutputMaxBytes();
  return (pi: ExtensionAPI): void => {
    if (maxBytes <= 0) return;
    pi.on("tool_result", (event) => applyToolOutputBudget(event, maxBytes));
  };
}

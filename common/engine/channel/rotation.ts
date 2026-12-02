/**
 * 渠道会话轮换的判定逻辑——**全部是纯函数**，因为它们必须可单测、可复现，不能散在适配器或路由里。
 *
 * 三件事：
 * 1. 「这句话是不是要求换会话 / 回到上一段」：规则优先（宁可漏判，不可误判），规则没把握时才交给模型
 *    兜底（判定与执行分开，见 `ChannelManager`）。
 * 2. 「这段会话该不该换了」：空闲时间与体积两条事实判定。
 * 3. 「交班写什么」：**零次模型调用**的纯文本交班——换会话不能以丢关键上下文为代价。
 */
import type { ChannelRotationPolicy, ChannelConversationRecord } from "./types.js";

/** 轮换策略的默认值：开启、空闲 48h、80 条、60k tokens、规则+AI、自动归档。 */
export const DEFAULT_ROTATION: ChannelRotationPolicy = {
  enabled: true,
  idleHours: 48,
  maxMessages: 80,
  maxTokens: 60_000,
  intentJudge: "rule+ai",
  archivePrevious: true,
};

/** 账号上的策略补上默认值（账号里只存改过的那几项）。 */
export function rotationPolicy(account: { rotation?: ChannelRotationPolicy }): ChannelRotationPolicy {
  return { ...DEFAULT_ROTATION, ...(account.rotation ?? {}) };
}

/** 用户的会话意图：换一段新的 / 回到上一段。`undefined` = 没在说会话。 */
export type SessionIntent = "rotate" | "resume";

/** 命中词按**长的在前**排：`开个新会话` 必须先于 `新会话` 被剥掉，否则剩余字数会误判成"派活"。 */
const ROTATE_PHRASES = [
  "开个新会话", "开一个新会话", "开新会话", "新建会话", "新开一个会话", "换个新会话",
  "换个会话", "换一个会话", "换会话", "换个话题", "换个新话题", "新话题",
  "重开一个", "重开", "重新开始", "从头开始", "清空上下文", "清空对话", "清空历史",
  "忘掉之前", "忘了之前", "忘记之前", "/new", "/reset",
];
const RESUME_PHRASES = ["继续上一个", "回到上一个", "上一个会话", "切回上一个", "回到刚才那段", "回到上一段"];
/** 否定词只在命中词前面 4 个字内算数：「不用管了」这种远距离的词不该把明确的指令否掉。 */
const NEGATIONS = ["别", "不要", "不用", "不必", "先不", "不换", "别急"];
/** 派活动词：句子里还剩这些，就说明用户要的是"做某件事"，不是"切会话"。 */
const DELEGATE = /(帮我|帮忙|请你|你给我|替我|查|写|改|跑|搜|找|看|读|装|执行|生成|分析|整理|翻译)/;
const QUESTION = /[?？]|吗|呢|为什么|怎么|如何|是否|能不能|会不会|是不是/;
/** 提到"对话本身"的词：只有它们出现，才值得为这一次判定去问模型。 */
const META = /(会话|对话|话题|上下文|历史|重新|从头|忘掉|清空)/;
/** 剥掉命中词之后还剩的无意义字，不应该让"开个新会话吧"被判成派活。 */
const FILLER = /[\s，,。.、！!～~吧了呢啊哦嗯好行可以一下]/g;

function negatedBefore(text: string, phrase: string): boolean {
  const at = text.indexOf(phrase);
  if (at < 0) return false;
  const before = text.slice(Math.max(0, at - 4), at);
  return NEGATIONS.some((word) => before.includes(word));
}

/**
 * 规则层判定。`undefined` 表示"没把握"——这时才轮到模型兜底，或干脆不换。
 *
 * 三条硬约束（写在这里也写在测试里）：问句不换、否定不换、句子里还有派活内容不换。
 */
export function ruleIntent(input: { text: string; previousText?: string }): SessionIntent | undefined {
  const text = (input.text ?? "").replace(/\s+/g, "");
  if (!text || text.length > 40) return undefined;

  const resume = RESUME_PHRASES.find((phrase) => text.includes(phrase));
  if (resume) return negatedBefore(text, resume) ? undefined : "resume";

  const hit = ROTATE_PHRASES.find((phrase) => text.includes(phrase));
  if (!hit) return undefined;
  if (QUESTION.test(text)) return undefined;
  if (negatedBefore(text, hit)) return undefined;

  const leftover = text.split(hit).join("").replace(FILLER, "");
  if (leftover.length > 8) return undefined;
  if (DELEGATE.test(leftover)) return undefined;
  return "rotate";
}

/**
 * 这条消息值不值得再问一次模型。
 *
 * 绝大多数消息不命中（省一次调用与一两秒延迟）；命中的只是"短句 + 提到对话本身"的边界情况，
 * 例如「你帮我换个会话吧，之前那些不用管了」——规则因为看到否定词而弃权，模型能读懂那是要换。
 */
export function intentCandidates(input: { text: string; previousText?: string }): boolean {
  const text = (input.text ?? "").replace(/\s+/g, "");
  if (!text || text.length > 40) return false;
  return META.test(text);
}

/**
 * 给模型的判定指令。
 *
 * 输入刻意只有这一句（加上一句上文用于判指代）：塞历史既贵、又容易让模型把"在聊会话"当成"要换会话"。
 */
export function judgePrompt(input: { text: string; previousText?: string }): string {
  const lines = [
    "判断用户这句话是不是在命令换会话（或回到上一段会话）。只输出一行 JSON，不要解释、不要 Markdown。",
    "判定为 rotate=true 需要三个条件同时成立：",
    "1) 指令性：用户在要求助手做事，不是询问、假设或陈述；",
    "2) 指向对话本身（这段对话），不是在说对话内容里的某个东西；",
    "3) 要求断开延续：切断、重置、从头开始，而不是\"接着说 / 继续\"。",
    "判定为 false 的典型：疑问句（为什么要开新会话？）、假设（如果开新会话会怎样）、带否定的（别开新会话）、",
    "转述别人的、要求在新会话里做某个具体任务的（那是派活）、指向别的 Agent 的、从头讲一遍某个方案的（指向内容）。",
    "用户要求回到上一段会话时输出 rotate=false 且 resume=true。",
    '输出格式：{"rotate":true|false,"resume":false,"why":"不超过10个字"}',
    `用户这句话：${(input.text ?? "").trim()}`,
  ];
  if (input.previousText) lines.push(`用户上一句（只用于判指代）：${input.previousText.trim().slice(0, 200)}`);
  return lines.join("\n");
}

/** 解析模型输出。**任何不确定都返回 undefined**（调用方按"不换"处理，绝不吞消息）。 */
export function parseJudgeAnswer(raw: string): SessionIntent | undefined {
  const text = (raw ?? "").trim();
  const rotate = /"rotate"\s*:\s*(true|false)/i.exec(text);
  if (!rotate) return undefined;
  if (rotate[1]!.toLowerCase() === "true") return "rotate";
  const resume = /"resume"\s*:\s*(true|false)/i.exec(text);
  if (resume && resume[1]!.toLowerCase() === "true") return "resume";
  return undefined;
}

/** 会话体量事实（由管理器从 Session 上取，判定本身是纯函数）。 */
export interface SessionFacts {
  /** 最后一条消息的时间（ISO）。**不能用 session.updatedAt**：改名/归档/换模型都会刷新它。 */
  lastMessageAt?: string;
  messageCount: number;
  estimatedTokens: number;
}

/** 估算 token：与 `session/context.ts` 同一口径（3 字符 ≈ 1 token）。 */
export function estimateTokens(text: string): number {
  return Math.ceil((text ?? "").length / 3);
}

/** 空闲太久：上一段对话已经结束，再把新消息接上去只会白背一堆旧上下文。 */
export function idleExceeded(facts: SessionFacts, policy: ChannelRotationPolicy, now: Date): boolean {
  if (!policy.enabled || policy.idleHours <= 0 || !facts.lastMessageAt) return false;
  const last = Date.parse(facts.lastMessageAt);
  if (!Number.isFinite(last)) return false;
  return now.getTime() - last > policy.idleHours * 3_600_000;
}

/** 体积太大：条数或估算 token 超限（检查点在一轮结束之后，避免把正要回答的长消息判给新会话）。 */
export function sizeExceeded(facts: SessionFacts, policy: ChannelRotationPolicy): boolean {
  if (!policy.enabled) return false;
  if (policy.maxMessages > 0 && facts.messageCount > policy.maxMessages) return true;
  if (policy.maxTokens > 0 && facts.estimatedTokens > policy.maxTokens) return true;
  return false;
}

/**
 * 交班文本：**零次模型调用**，只用主题行 + 上一段最后若干条原文。
 *
 * 换会话的正当性全压在这段文本上：没有它，"自动轮换"就等于"静默失忆"。
 */
export function handoffText(input: { theme?: string; lines: string[]; limit?: number; budget?: number }): string {
  const limit = input.limit ?? 20;
  const budget = input.budget ?? 4000;
  const kept: string[] = [];
  let used = 0;
  for (const line of [...input.lines].reverse()) {
    const text = line.trim();
    if (!text) continue;
    if (kept.length >= limit) break;
    if (used + text.length > budget && kept.length > 0) break;
    kept.push(text.slice(0, budget));
    used += text.length;
  }
  kept.reverse();
  const head = [
    "【交班｜以下是上一段会话的结尾，不是用户新说的话。用户换了会话，但事情是接着的。】",
    input.theme ? `主题：${input.theme}` : "",
  ].filter(Boolean);
  const body = kept.length ? ["最近几轮：", ...kept.map((line) => `- ${line}`)] : ["上一段没有留下可用的对话内容。"];
  return [...head, ...body].join("\n");
}

/** 换会话后的告知语。与「回答」合并成一条发出去（QQ 被动回复有时间窗，多发一条可能被丢）。 */
export function rotateNotice(generation: number, extra?: string): string {
  return [`（已开启新会话 #${generation}${extra ? `：${extra}` : ""}）`].join("");
}

/** 上一段的主题行：取首条用户消息的首行，与渠道会话标题同一口径。 */
export function themeOf(messages: { role: string; text: string }[]): string | undefined {
  const first = messages.find((message) => message.role === "user" && message.text.trim());
  if (!first) return undefined;
  const line = first.text.trim().split(/\r?\n/, 1)[0]!.replace(/\s+/g, " ").trim();
  return line ? line.slice(0, 120) : undefined;
}

/** 记录里的"上一段"链是否还能回退。 */
export function canResume(record: ChannelConversationRecord | undefined): boolean {
  return Boolean(record?.previous?.length);
}

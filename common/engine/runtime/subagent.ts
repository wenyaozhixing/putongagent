import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Semaphore } from "./tool-pool.js";
import { finishBackgroundJob, registerBackgroundJob, setBackgroundJobInstruction } from "./background-job.js";

/**
 * `subagent`：把一件事派给**一个真正的新会话**去干，主会话只收一条结论。
 *
 * 为什么需要它：pi 自己没有子代理（`pi-coding-agent/README.md:19`），只有**有损**的自动压缩。长任务里
 * 两件事会打架——「过程要读十几个文件才得出结论」和「主线的每一轮都要把这些过程重新 prefill 一遍」。
 * 派出去的子会话把脏过程关在自己的上下文里，主线只留结论，于是细节不再丢（压缩会丢），主线也不再胀。
 *
 * 与 `peer-collab` / `dispatch-agent` 的分界：那是**跨 Agent**（各自有工作区、权限、身份，走平台 HTTP，
 * 用户可见可审）；这里只是**同一个 Agent 的另一个会话**——同一份 `agent.md`、同一个权限预设、同一套
 * 平台闸门（输出截断/等待守卫/重复读/图片守卫）、同一个 MCP。
 *
 * 三条硬约束（用户 2026-11-15 定）：
 * 1. **同时跑 ≤5**：{@link SUBAGENT_MAX_CONCURRENT_CEILING}，配置写更大也只当 5。
 * 2. **单轮派发 ≤`maxPerTurn`**（缺省 5）：超出直接拒绝，逼主线别把活全外包出去自己空转。
 * 3. **不递归**：子会话的工具集永远不含 `subagent`（由调用方保证，见 `pi-sdk.ts` 的装配）。
 */

/** 同时运行上限的**天花板**。用户明确要求「最多不能超过 5 个子代理」，所以这不是缺省值而是硬上限。 */
export const SUBAGENT_MAX_CONCURRENT_CEILING = 5;
/** 缺省单轮派发上限；与并发上限同值——派出去的活主线自己还得收口验证。 */
export const SUBAGENT_MAX_PER_TURN = 5;
/**
 * 单次子代理的墙钟上限。到点 abort，并把已经拿到的结论按 `limit` 交回。
 *
 * 1 小时（2026-11-18 用户定：300s → 3600s）：一步 = 一次模型往返，带图的子会话一步就要 20 多秒，
 * 读一个大仓库往往要几十步，10 分钟也常在「刚读完、还没写报告」时被掐（2026-11-17 三个评审在 299s、
 * 2026-11-18 四个深挖子代理在 299s 全部中止）。要更短就写 `tools.subagents.maxSeconds`，不要改这个缺省值。
 * 注意：{@link SUBAGENT_MAX_STEPS} 仍是先撞的那道闸——跑飞的活会先撞步数。
 */
export const SUBAGENT_MAX_SECONDS = 3600;
/**
 * 单次子代理的步数上限（一步 = 一次模型往返）。
 *
 * 360（2026-11-19 用户定：40 → 360）：40 步在深挖型任务上常在「刚读完、还没写结论」就被掐断——
 * 2026-11-19 一次派出的子代理全部撞 40 步上限被中止。360 步按平均一步 8s 算约 48 分钟，仍在
 * {@link SUBAGENT_MAX_SECONDS}（1 小时墙钟）之内，所以真正的兜底仍是墙钟。要调小就写
 * `tools.subagents.maxSteps`，不要改这个缺省值。
 */
export const SUBAGENT_MAX_STEPS = 360;
/**
 * 总开关缺省**开**（2026-11-16 用户要求：默认打开，不必先改配置）。
 *
 * 要关时写 `runtime/settings.json` 的 `tools.subagents.enabled: false`——关掉后连注册都不发生，
 * 模型眼前没有这个工具、也不占上下文。
 */
export const SUBAGENT_ENABLED_DEFAULT = true;

export interface SubagentSettings {
  enabled: boolean;
  maxConcurrent: number;
  maxPerTurn: number;
  maxSeconds: number;
  maxSteps: number;
}

const DEFAULT_SETTINGS: SubagentSettings = {
  enabled: SUBAGENT_ENABLED_DEFAULT,
  maxConcurrent: SUBAGENT_MAX_CONCURRENT_CEILING,
  maxPerTurn: SUBAGENT_MAX_PER_TURN,
  maxSeconds: SUBAGENT_MAX_SECONDS,
  maxSteps: SUBAGENT_MAX_STEPS,
};

/**
 * 读配置：`runtime/settings.json` 的 `tools.subagents` 优先，非法值不静默生效（打一行日志再退回缺省）。
 *
 * `maxConcurrent` 超过 {@link SUBAGENT_MAX_CONCURRENT_CEILING} 时不报错而是**夹到上限**：这是用户可见的
 * 配额，不是程序错误；静默夹断加一行日志，比让设置页填了个 20 却只跑 5 个要好。
 */
export function resolveSubagentSettings(fromSettings?: Partial<SubagentSettings> | null): SubagentSettings {
  const raw = fromSettings ?? {};
  const pick = (key: keyof SubagentSettings, min: number, ceiling?: number): number => {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SETTINGS[key] as number;
    let out = Math.floor(value);
    if (out < min) {
      console.warn(`[subagent] ${key}=${value} 小于下限 ${min}，按 ${min} 处理`);
      out = min;
    }
    if (ceiling !== undefined && out > ceiling) {
      console.warn(`[subagent] ${key}=${value} 超过上限 ${ceiling}，按 ${ceiling} 处理`);
      out = ceiling;
    }
    return out;
  };
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SETTINGS.enabled,
    maxConcurrent: pick("maxConcurrent", 1, SUBAGENT_MAX_CONCURRENT_CEILING),
    maxPerTurn: pick("maxPerTurn", 1),
    maxSeconds: pick("maxSeconds", 1),
    maxSteps: pick("maxSteps", 1),
  };
}

/**
 * 全进程共享的并发信号量：**按配额缓存**。
 *
 * 为什么必须是进程级的：同一台机器上可以同时有多个会话（用户开两个聊天、加上定时任务），每个会话都是一个
 * 独立的 `subagent` 扩展。若每组扩展自建一个信号量，「最多 5 个」就变成了每个会话 5 个——合计 20 个小模型
 * 同时在跑，与本条硬约束的本意相反。
 */
const sharedSemaphores = new Map<number, Semaphore>();
function sharedSemaphore(limit: number): Semaphore {
  const existing = sharedSemaphores.get(limit);
  if (existing) return existing;
  const created = new Semaphore(limit);
  sharedSemaphores.set(limit, created);
  return created;
}

/** 一次子代理的执行请求（由本扩展交给运行时实现：模型、装配、会话落盘都在那边）。 */
export interface SubagentRunRequest {
  task: string;
  title?: string;
  /** 子会话可用的工具白名单（已去掉 `subagent`，见模块头第 3 条）。 */
  tools?: string[];
  maxSteps: number;
  maxSeconds: number;
  /** 墙钟到点的时刻（毫秒）。信号中断时据此区分「跑太久」和「外面取消」。 */
  deadlineAt: number;
  /** 取消信号：外部 abort（父会话关停 / 用户点停止）时子会话要跟着停。 */
  signal: AbortSignal;
}

export interface SubagentRunResult {
  status: "ok" | "failed" | "limit" | "aborted";
  /** 子代理自己写的结论（提示词要求 5~15 行）。 */
  summary: string;
  artifacts: string[];
  sessionId: string;
  /** 子会话 JSONL 的路径（人排查用；模型看不到也无所谓）。 */
  logPath?: string;
  usage: { inputTokens: number; outputTokens: number; steps: number };
}

export type SubagentRunner = (request: SubagentRunRequest) => Promise<SubagentRunResult>;

/** 工具结果里给模型看的那份文本：短、结构化、不夹过程。 */
export function formatSubagentResult(result: SubagentRunResult): string {
  const lines = [`status: ${result.status}`, `session: ${result.sessionId}`, `summary:`, result.summary.trim()];
  if (result.artifacts.length > 0) lines.push(`artifacts:`, ...result.artifacts.map((item) => `- ${item}`));
  const { inputTokens, outputTokens, steps } = result.usage;
  lines.push(`usage: ${steps} steps · ${inputTokens} in / ${outputTokens} out`);
  return lines.join("\n");
}

/** 从子代理的最终正文里挑出 `artifacts:` 段（提示词要求的格式；挑不到就空数组，不猜）。 */
export function parseArtifacts(summary: string): string[] {
  const out: string[] = [];
  let inSection = false;
  for (const line of summary.split("\n")) {
    const trimmed = line.trim();
    if (/^artifacts\s*:/i.test(trimmed)) {
      inSection = true;
      const inline = trimmed.replace(/^artifacts\s*:/i, "").trim();
      if (inline) out.push(...inline.split(/[,，]/).map((item) => item.trim()).filter(Boolean));
      continue;
    }
    if (!inSection) continue;
    if (/^[a-z_]+\s*:/i.test(trimmed)) {
      inSection = false;
      continue;
    }
    const item = trimmed.replace(/^[-*]\s*/, "").trim();
    if (item) out.push(item);
  }
  return [...new Set(out)];
}

/** 工具描述：判据写在这里，而不是靠提示词劝——它会每轮随工具清单一起来到模型眼前。 */
const SUBAGENT_DESCRIPTION = [
  "把一个自包含的任务派给一个**独立的新会话**去完成，只把结论收回来；它读过的文件、跑过的失败命令、试过的死路都留在那个会话里，不占你的上下文。",
  "",
  "该派（三条任一成立，且下面的前提全满足）：",
  "1. 过程会长篇占据上下文——为定位一处逻辑要读十几个文件、翻长日志、反复试错，最后只需要一小段结论。",
  "2. 要同步推进多项互不依赖的任务——拆成 3~5 个，一条消息里发多次调用，各自并行跑完回结论。",
  "3. 主线已经胀了（上下文过半）而后面还有活——拆出去，避免触发有损压缩把细节压没。",
  "",
  "前提（缺一不派）：任务能写成自包含的一段话（子代理看不到你的对话历史）；你只需要结论、不需要盯过程；过程中的脏东西不该留在主线。",
  "",
  "不该派：一次 read/grep 就能答的；依赖你已有上下文的；结果要逐字转给用户的；判断类工作（架构取舍、审美、和人对话）。",
  "",
  "硬限制：同时最多 5 个在跑（多的排队），单轮最多派 5 个（超了直接拒绝）。子代理不能再派子代理。",
  "task 要写全：做什么、做到什么算完、验收证据怎么看。它返回 status/summary/artifacts/session。",
].join("\n");

const SUBAGENT_PARAMS = Type.Object({
  task: Type.String({
    description: "交给子代理独立完成的完整任务：目标、上下文、完成判据。它看不到本会话历史，必须自包含。",
  }),
  title: Type.Optional(Type.String({ description: "一句话标题，用于子会话目录与界面显示。" })),
  tools: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "子会话可用的工具白名单（如 [\"read\",\"grep\",\"bash\"]）。缺省继承本会话工具集，但永远不含 subagent。",
    }),
  ),
});

export interface SubagentDetails {
  status: SubagentRunResult["status"];
  sessionId: string;
  title?: string;
  artifacts: string[];
  steps: number;
  inputTokens: number;
  outputTokens: number;
  /** 后台任务 id：派出去就返回，结论在它跑完后回到会话（见模块头的「后台任务模型」）。 */
  jobId?: string;
  logPath?: string;
}

/** 工具返回给模型的正文首行记号：与 `tool-background.ts` 同一个字符串（界面靠它标「在跑」）。 */
const SUBAGENT_BACKGROUND_MARK = "[background]";

/**
 * 挂到 pi 会话上的 `subagent` 扩展。
 *
 * 这里只管**平台策略**：单轮配额、全局并发信号量、超时/取消的收口、结果格式化，以及「派出去之后谁负责叫醒
 * 这个会话」。真正「开一个落盘的新会话并把它跑完」由 `run` 实现（在 `pi-sdk.ts` 里，因为模型注册表、
 * settings、资源装配都在那儿）。这样切分的好处：策略可以单测（给它一个假的 runner），装配也可以单测。
 *
 * **后台任务模型**（2026-11-16 用户定）：`execute` 不再 `await run()`。子代理登记成一条 `attached` 后台
 * 任务就立即返回——主线这一轮不被占住，界面里它和转后台的 shell 命令是同一类东西（后台角标、同一个面板、
 * 取消/重启一致），跑完统一走「后台结果回插」把结论送回会话。以前用的是「同一个工具调用里等它回来」，
 * 代价是派了 3 个子代理主线就干等 100 多秒，期间那条命令卡在工具调用里动不了。
 */
export function createSubagentExtension(options: {
  settings: SubagentSettings;
  run: SubagentRunner;
  /** 可注入：测试用。缺省取全进程共享的那个（见 {@link sharedSemaphore}）。 */
  semaphore?: Semaphore;
  /**
   * 后台任务登记要的两样东西：平台 runtime 根（`jobs.json` 在那下面）和**叫醒谁**。
   *
   * 缺一个就退回「在本回合等它回来」——没有回调目标的后台任务等于把结果扔掉，
   * 那比让主线多等一会儿糟糕得多（判据同 `tool-background.ts`）。
   */
  background?: { runtimeRoot: string; sessionId: string; agent: string };
}): (pi: ExtensionAPI) => void {
  const settings = options.settings;
  const semaphore = options.semaphore ?? sharedSemaphore(settings.maxConcurrent);
  return (pi: ExtensionAPI): void => {
    if (!settings.enabled) return;
    // 单轮配额：一次 agent run 里累计派了几个。`agent_start` 是 pi 对「一轮开始」的权威信号。
    let dispatchedThisTurn = 0;
    pi.on("agent_start", () => {
      dispatchedThisTurn = 0;
    });

    /** 真跑一次子代理：抢槽位 → 跑 → 交还槽位。排队时被取消也返回一条结果（不是异常）。 */
    const runOnce = async (request: SubagentRunRequest, controller: AbortController): Promise<SubagentRunResult> => {
      let release: (() => void) | undefined;
      try {
        release = await semaphore.acquire(controller.signal);
      } catch {
        return {
          status: "aborted",
          summary: "子代理在排队时被取消（还没开始跑，没有产生任何副作用）。",
          artifacts: [],
          sessionId: "",
          usage: { inputTokens: 0, outputTokens: 0, steps: 0 },
        };
      }
      try {
        return await options.run(request);
      } catch (error) {
        // 子代理失败不能打断主线：包成一条结果交回去，主线看得见原因才自救得了。
        const message = error instanceof Error ? error.message : String(error);
        return { status: "failed", summary: `子代理没能完成：${message}`, artifacts: [], sessionId: "", usage: { inputTokens: 0, outputTokens: 0, steps: 0 } };
      } finally {
        release();
      }
    };

    const detailsOf = (result: SubagentRunResult, title?: string): SubagentDetails => ({
      status: result.status,
      sessionId: result.sessionId,
      ...(title ? { title } : {}),
      artifacts: result.artifacts,
      steps: result.usage.steps,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      ...(result.logPath ? { logPath: result.logPath } : {}),
    });

    pi.registerTool({
      name: "subagent",
      label: "subagent",
      description: SUBAGENT_DESCRIPTION,
      parameters: SUBAGENT_PARAMS,
      // 不进并发池：它自己在内部再跑一整套工具，进池会和自己的子工具抢同一个槽（同 `codemode` 的理由，
      // 见 `tool-pool.ts:32`）。并发由本扩展自己的信号量管，语义也更准（算的是「几个子代理」）。
      async execute(_toolCallId, params, signal) {
        if (dispatchedThisTurn >= settings.maxPerTurn) {
          const text = `本轮已经派了 ${dispatchedThisTurn} 个子代理（上限 ${settings.maxPerTurn}）：剩下的自己做完，或留到下一轮再拆。`;
          return { content: [{ type: "text" as const, text }], details: { rejected: true, reason: "maxPerTurn" } };
        }
        dispatchedThisTurn += 1;
        const controller = new AbortController();
        const forward = (): void => controller.abort();
        if (signal?.aborted) controller.abort();
        else signal?.addEventListener("abort", forward, { once: true });
        // 墙钟从**真的开跑**算：排队等别的子代理的时间不拦在它的额度里（与转后台闸门同一口径，
        // 见 `tool-background.ts` 的「池在外、闸门在内」）。
        const deadlineAt = Date.now() + settings.maxSeconds * 1000;
        const timer = setTimeout(() => controller.abort(), settings.maxSeconds * 1000);
        timer.unref?.();
        const request: SubagentRunRequest = {
          task: params.task,
          ...(params.title ? { title: params.title } : {}),
          ...(params.tools && params.tools.length > 0 ? { tools: [...params.tools] } : {}),
          maxSteps: settings.maxSteps,
          maxSeconds: settings.maxSeconds,
          deadlineAt,
          signal: controller.signal,
        };
        const preview = params.task.replace(/\s+/g, " ").trim().slice(0, 120);
        const title = params.title ?? ((preview.length > 40 ? `${preview.slice(0, 40)}…` : preview) || "子代理");

        /** 没有回调目标（或登记不上）时的老路径：在本回合等它回来。 */
        const inline = async (): Promise<never> => {
          try {
            const result = await runOnce(request, controller);
            return {
              content: [{ type: "text" as const, text: formatSubagentResult(result) }],
              details: detailsOf(result, params.title),
            } as never;
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", forward);
          }
        };

        const background = options.background;
        if (!background) return inline();

        const job = await registerBackgroundJob({
          runtimeRoot: background.runtimeRoot,
          sessionId: background.sessionId,
          agent: background.agent,
          title,
          header: [`# 子代理：${title}`, "", params.task, ""].join("\n"),
          // 到期兜底只是提醒：它比子代理自己的墙钟多留一分钟，正常永远走不到（跑完自己敲钟）。
          expiresIn: `${Math.max(60, Math.ceil(settings.maxSeconds) + 60)}s`,
          tag: "[subagent]",
          // 子代理 = 另一个会话在干，界面要标成「子代理」而不是一条命令（2026-11-16 用户按现象反馈）。
          subagent: true,
        });
        // 登记不上就还按老路走：宁可这一轮多等一会儿，也不能把结论悄悄丢掉。
        if (!job) return inline();

        // 派出去之后：这一轮不等它。跑完把结论写进后台任务并敲钟——等待器收到信号后叫醒本会话
        // （会话忙就排进收件箱，闲就开一轮说一句），与转后台的 shell 命令走完全同一条回插路径。
        void (async () => {
          try {
            const result = await runOnce(request, controller);
            const text = formatSubagentResult(result);
            const failed = result.status !== "ok";
            await setBackgroundJobInstruction(
              background.runtimeRoot,
              job.jobId,
              `【子代理】${title} 回来了（后台任务 ${job.jobId}）\n\n${text}`,
            );
            await finishBackgroundJob(
              background.runtimeRoot,
              job.jobId,
              `\n${text}\n`,
              {
                ...(failed ? { note: `子代理${result.status === "limit" ? `跑满 ${settings.maxSeconds}s 被中止（不是额度上限）` : result.status === "aborted" ? "被取消" : "没做成"}：${result.summary.split("\n")[0]?.slice(0, 160) ?? ""}` } : { note: "子代理已交回结论" }),
                ...(failed ? { lastOutput: result.summary.split("\n").find((line) => line.trim())?.slice(0, 200) } : {}),
              },
              { header: [`# 子代理：${title}（${result.status}）`, "", params.task, ""].join("\n") },
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await finishBackgroundJob(background.runtimeRoot, job.jobId, `\n[平台] 收尾失败：${message}\n`, { note: `子代理收尾失败：${message}`, lastOutput: message });
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", forward);
          }
        })();

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `${SUBAGENT_BACKGROUND_MARK} 子代理已派出：不在本回合等它了。`,
                "",
                `- 任务：${title}`,
                `- 后台任务：${job.jobId}`,
                `- 日志：${job.logPath}`,
                "",
                "**不要重复派同一个任务**。这一轮继续做不依赖它的部分；它跑完会把结论送回来（结论就一句话，不必再去读日志）。",
              ].join("\n"),
            },
          ],
          details: { backgrounded: true, jobId: job.jobId, logPath: job.logPath },
        } as never;
      },
    });
  };
}

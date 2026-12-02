import { randomUUID } from "node:crypto";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { FileJobStateStore, FileJobStore, signaledStatus, validateJob } from "../job/index.js";

/**
 * 「平台自己已经跑起来了，只是不再让这一轮等它」这类任务的**唯一**登记路径。
 *
 * 两个使用者，同一份代码：
 * - `tool-background.ts`：一条 shell 命令跑太久，挪出这一轮（命令还在跑，跑完叫醒会话）；
 * - `subagent.ts`：派出去的子代理（另一个会话在跑，跑完把结论叫醒主会话）。
 *
 * 以前只有前者，逻辑长在 `tool-background.ts` 里；子代理要复用它时那些 `[tool-background]` 日志、
 * `已转到后台` 文案、`attached` 的注释就都成了第二个使用者的噪音。抽出来后各自只描述自己那件事。
 *
 * 与 `JobWaiter` 的分工没变：这里只负责**登记 + 落结果**（`attached` + `wait.hook`，等待器不轮询、
 * 不 spawn），叫醒由等待器做（`fire()` → `startSystemTurn`）。
 */

/** 还在跑（已登记、尚未收尾）的任务：进程退出时要靠它把「可能被中断」写进状态。 */
const runningJobs = new Map<string, string>();

let exitGuardInstalled = false;

export interface BackgroundJobReceipt {
  jobId: string;
  logPath: string;
}

export interface RegisterBackgroundJobOptions {
  /** 平台 runtime 根（`jobs.json` / `job-state.json` / `jobs/<id>.log` 都在它下面）。 */
  runtimeRoot: string;
  /** 叫醒谁。没有回调目标的「后台」等于丢了结果，所以缺失时直接不登记。 */
  sessionId: string;
  /** Agent 名（后台任务列表按它过滤）。 */
  agent: string;
  /** 一句话说明：进提醒文案与界面列表。 */
  title: string;
  /** 日志表头（给人看的：这是哪条命令 / 哪个子代理）。 */
  header: string;
  /**
   * 兜底期限。到期还没收尾时等待器提醒一次（`attached` 的到期只是提醒，不是终态）。
   * 正常情况下收尾时自己敲钟，走不到这条路。
   */
  expiresIn: string;
  /** 日志里出现的前缀，用来分辨是谁登记的任务（`[tool-background]` / `[subagent]`）。 */
  tag: string;
  /** 登记方是「另一个会话在干」（子代理）：界面标成子代理，不标成一条命令。 */
  subagent?: boolean;
  now?: Date;
}

/** 平台自己的 runtime 根下这条任务的日志路径。 */
export function backgroundLogPath(runtimeRoot: string, jobId: string): string {
  return path.join(runtimeRoot, "jobs", `${jobId}.log`);
}

/**
 * 登记一条「已经在跑」的后台任务。失败返回 `undefined` —— 调用方据此决定是否还按原路走
 * （shell 那边是「宁可继续等，也不造一条永远叫不醒的死登记」）。
 */
export async function registerBackgroundJob(options: RegisterBackgroundJobOptions): Promise<BackgroundJobReceipt | undefined> {
  const now = options.now ?? new Date();
  const jobId = randomUUID();
  const validated = validateJob(
    {
      id: jobId,
      agent: options.agent,
      sessionId: options.sessionId,
      title: options.title,
      // 只等「它跑完自己敲一下钟」；不做进程轮询：结束时刻只有登记方知道。
      wait: { hook: true },
      // 已经在跑了：等待器绝不能自己再起一份，界面也要靠它算成「在跑」。
      attached: true,
      ...(options.subagent ? { subagent: true } : {}),
      expiresIn: options.expiresIn,
      enabled: true,
      origin: "agent",
      createdAt: now.toISOString(),
    },
    now,
  );
  if (!validated.ok) {
    console.warn(`${options.tag} 后台任务登记不合法，这次不转后台：${validated.reason}`);
    return undefined;
  }
  const store = new FileJobStore(options.runtimeRoot);
  const logPath = backgroundLogPath(options.runtimeRoot, jobId);
  try {
    await store.create(validated.job);
  } catch (error) {
    console.warn(`${options.tag} 后台任务登记失败，这次不转后台：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  try {
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, options.header, "utf8");
  } catch (error) {
    // 日志写不进去 → 这条登记没有意义（醒来读不到任何东西），撤掉它。
    await store.remove(jobId).catch(() => undefined);
    console.warn(`${options.tag} 后台任务日志创建失败，这次不转后台：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  // 状态落成 `running`：它**确实在跑**，只是不再由某一轮等它。少这一步，`get()` 一律退回
  // `{ phase: "pending" }`，界面会把在跑的任务显示成「排队中」。
  try {
    await new FileJobStateStore(options.runtimeRoot).ensure(jobId, {
      phase: "running",
      startedAt: now.toISOString(),
    });
  } catch (error) {
    // 写不进去不致命：界面显示退化成 pending，东西照样跑、照样敲钟。
    console.warn(`${options.tag} 后台任务状态落盘失败（不影响它继续跑）：${error instanceof Error ? error.message : String(error)}`);
  }
  runningJobs.set(jobId, options.runtimeRoot);
  return { jobId, logPath };
}

/**
 * 收尾时要说的那句话换掉平台模板。
 *
 * 子代理的结论**就是**这句话：等待器叫醒会话时把它当指令发过去（`job.instruction`），
 * 主会话不必再花一次工具调用去读日志。
 */
export async function setBackgroundJobInstruction(runtimeRoot: string, jobId: string, instruction: string): Promise<void> {
  const store = new FileJobStore(runtimeRoot);
  const job = await store.get(jobId);
  if (!job) return;
  await store.update({ ...job, instruction }).catch((error: unknown) => {
    console.warn(`[background-job] 唤醒指令落盘失败（改成读日志也能拿到结果）：${error instanceof Error ? error.message : String(error)}`);
  });
}

/**
 * 结束：补完日志 + 落「已打钩」标记 —— 与 `job.js complete` 落盘的是同一份状态。
 *
 * `rewrite`：正常结束时用**整份重写**（表头 + 最终正文）。因为转后台之后日志一直边跑边写
 * （每次写的是「表头 + 当时的最新快照」），再追加一遍最终输出会让同一段内容出现两次。
 * 失败/取消那条路仍然追加：既要保留已经写进去的部分输出，又要留下失败原因。
 */
export async function finishBackgroundJob(
  runtimeRoot: string,
  jobId: string,
  body: string,
  payload: { exitCode?: number; note?: string; lastOutput?: string },
  rewrite?: { header: string; tag?: string },
): Promise<void> {
  try {
    const file = backgroundLogPath(runtimeRoot, jobId);
    if (rewrite) {
      const temp = `${file}.${process.pid}.${Date.now()}.finish.tmp`;
      await writeFile(temp, `${rewrite.header}${body}`, "utf8");
      await rename(temp, file);
    } else {
      await appendFile(file, body, "utf8");
    }
    const state = new FileJobStateStore(runtimeRoot);
    // 字段级合并（锁内读-改-写）：等待器可能正在别处写 `expiresWarned`/`attempts`，
    // 整份写回会把对方刚落的字段抹掉（所有写回都必须是合并）。
    await state.update(jobId, (previous) => {
      // 末行只在失败/结果丢失时才有意义：成功时它只是噪音，还会让叫醒文案变长。
      const failed = payload.exitCode !== undefined && payload.exitCode !== 0;
      const withTail = { ...payload, ...(failed && payload.lastOutput ? { lastOutput: payload.lastOutput } : {}) };
      const next = signaledStatus(previous, withTail);
      // `signaledStatus` 用 `delete` 清退避，patch 里必须写 `undefined` 才算删掉。
      return next ? { ...next, nextAttemptAt: undefined } : {};
    });
  } catch (error) {
    console.warn(`${rewrite?.tag ?? "[background-job]"} 后台任务收尾失败（会话会在到期时被叫醒）：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    runningJobs.delete(jobId);
  }
}

/**
 * 平台退出/重启时，把还在跑的后台任务当场收尾成「可能已被中断」。
 *
 * 为什么必须有：平台退出时这些活会跟着断掉（shell 命令被断掉的管道打死、子代理的会话没了驱动），
 * 而 `finishBackgroundJob` 跑在平台进程里、不会执行——登记只剩 `wait: { hook: true }`，等待器对
 * `hook` 不做轮询判定，于是会话要干等到逾期才第一次被叫起来。
 *
 * 只能同步写（`exit` 事件里没有 await 的机会），所以这里不走 job 模块的异步 store。
 */
export function finalizeInterruptedJobs(reason: string): number {
  let count = 0;
  for (const [jobId, runtimeRoot] of runningJobs) {
    try {
      markSignaledSync(runtimeRoot, jobId, reason);
      count += 1;
    } catch (error) {
      console.warn(`[background-job] 退出时收尾后台任务失败（${jobId}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  runningJobs.clear();
  return count;
}

/** 装一次就够，重复调用无害。 */
export function installBackgroundExitGuard(): void {
  if (exitGuardInstalled) return;
  exitGuardInstalled = true;
  process.once("exit", () => {
    if (runningJobs.size === 0) return;
    finalizeInterruptedJobs("平台正在重启或退出，这条后台任务可能已被中断；先看日志确认，再决定是否重跑（不要盲目重复执行）。");
  });
}

/**
 * 同步留一个「平台退出时这条还在跑」的标记。
 *
 * **不读-改-写共享状态**：退出钩子是同步的，拿不到 waiter 的异步锁；实测整份重写会把刚落定的
 * `fired` 拉回 `pending`，读文件失败时更会把别人的终态整份抹掉。这里只**新建**一个独立标记文件
 * （先写临时名再 rename，原子且不覆盖已有标记），由重启后的第一个对账周期在锁内合并进状态。
 */
function markSignaledSync(runtimeRoot: string, jobId: string, note: string): void {
  const dir = path.join(runtimeRoot, "jobs", "signals");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${jobId}.json`);
  if (existsSync(file)) return;
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ jobId, note, at: new Date().toISOString() }), "utf8");
  renameSync(temp, file);
}

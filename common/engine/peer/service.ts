import { randomUUID, createHash } from "node:crypto";
import { mkdir, stat, realpath, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentRepository } from "../agent/repository.js";
import type { JobStateStore, JobStore, JobDefinition } from "../job/types.js";
import type { JobWaiter } from "../job/waiter.js";
import { validateJob } from "../job/validate.js";
import type { SessionService } from "../session/service.js";
import { platform as platformLayer } from "../../../platforms/index.js";
import type { RuntimeRegistry } from "../runtime/registry.js";
import type { RuntimeProfile } from "../runtime/profile.js";
import {
  PEER_DEFAULT_TASK_TIMEOUT_MS,
  PEER_EVENT_LIMIT,
  PEER_EXECUTION_CAPTURE_MS,
  PEER_EXECUTION_POLL_MS,
  PEER_EXPIRES_GRACE_MS,
  PEER_MAX_TASKS,
  PEER_REWORK_LIMIT,
  PEER_WAKE_EXPIRES_MS,
  type PeerArtifact,
  type PeerBatch,
  type PeerEvent,
  type PeerTask,
} from "./model.js";
import type { FilePeerStore } from "./store.js";
import { deriveBatch, batchFinished, type PeerBatchView, type PeerJobFact, type PeerRow, type PeerRowStatus, type PeerSessionFact } from "./derive.js";
import { InvalidInputError } from "../errors.js";
import { planPathFor, renderPlan } from "./plan.js";

/**
 * 结算时可以自动重派的行状态：这些状态说明「上一轮真的结束了，而且没有可用的产物」。
 *
 * 反例（不能重派）：`running/queued`（还在跑或还没轮到）、`done/stale`（已完成，重做要走返工）、
 * `stuck`（要人来定），以及 `cancelled`（停下的不要自己爬起来）。
 */
const RETRYABLE_STATUSES = new Set<PeerRowStatus>(["pending", "rejected", "failed", "expired", "noOutput"]);

export interface PeerServiceOptions {
  store: FilePeerStore;
  /** runtime 根：简报等副产物落在这里（批次数据由 `store` 自己管）。 */
  runtimeRoot: string;
  agents: AgentRepository;
  sessions: SessionService;
  runtimes: RuntimeRegistry;
  runtimeProfile: RuntimeProfile;
  jobStore: JobStore;
  jobState: JobStateStore;
  jobWaiter: JobWaiter;
  /** `dispatch.mjs` 的绝对路径：派活只走它，**不自己发消息**（它管轮询、超时与中止）。 */
  dispatchPath: string;
  /** 平台当前 node（与 `process.execPath` 一致；显式传入便于测试）。 */
  nodePath?: string;
}

export interface AddTaskInput {
  title: string;
  agent: string;
  /** 已有会话（多轮沟通）时给 id；不给就新建一条。 */
  peerSessionId?: string;
  deps?: string[];
  /** 这步要交什么（一句话）：写进计划，也进下一轮 prompt。 */
  goal?: string;
  /** 验收判据：什么算做完。不写就由产物校验兜底。 */
  accept?: string;
  /** 这步的预算（毫秒）。缺省 `PEER_DEFAULT_TASK_TIMEOUT_MS`。 */
  timeoutMs?: number;
}

/**
 * 引号一律走平台层（`quoteShellArg`）：命令是用 `/bin/sh -c` 还是 `cmd.exe /d /s /c` 跑的，
 * 就决定了该用哪种引号。调用方自己拼 `'…'` 只在 POSIX 上对，Windows 上会把路径当普通字符（2026-11-10）。
 */
const quoteArg = (value: string): string => platformLayer.quoteShellArg(value);
/**
 * 派活编排。
 *
 * 只做三件事：**建批次/加任务**（顺手替任务起子会话 + 登记 job）、**按用户动作改事实**
 * （通过/打回/重试/放弃/叫停/延长）、**把事实读成面板行**（`derive.ts`）。
 * 这里不写界面文案，也不猜状态——推不出来就返回「推不出来」（见 `derive.ts`）。
 */
export class PeerService {
  private readonly settleTimer: NodeJS.Timeout;

  constructor(private readonly options: PeerServiceOptions) {
    // 结算不能只靠"有人看面板"：界面一关，依赖就没人放行。2026-11-02 实测：配音超时被判完成后，
    // 合成排队等了 33 分钟才开跑，因为那段时间没人调 `list`。这里自己走一圈，30 秒一次。
    this.settleTimer = setInterval(() => {
      void this.settleAll().catch(() => {
        /* 一次结算失败不该把进程带下去，下一轮还会再试 */
      });
    }, 30_000);
    this.settleTimer.unref?.();
  }

  /** 定时结算全部批次：把已完成但未记账的步骤记账，并放出可开工的下游。 */
  private async settleAll(): Promise<void> {
    for (const batch of await this.options.store.list()) {
      if (!batch.tasks.some((task) => task.state !== "done" && !task.abandoned)) continue;
      await this.settle(batch);
    }
  }

  /** 停掉定时器（测试与关停时用）。 */
  close(): void {
    clearInterval(this.settleTimer);
  }

  // ---------------------------------------------------------------- 读

  private async jobFactOf(id: string): Promise<PeerJobFact | undefined> {
    const status = await this.options.jobState.get(id);
    if (!status || !status.phase) return undefined;
    return {
      phase: status.phase,
      ...(status.reason ? { reason: status.reason } : {}),
      ...(typeof status.exitCode === "number" ? { exitCode: status.exitCode } : {}),
      ...(status.detail ? { detail: status.detail } : {}),
      ...(status.startedAt ? { startedAt: status.startedAt } : {}),
      ...(status.firedAt ? { finishedAt: status.firedAt } : {}),
    };
  }

  private async sessionFactOf(peerSessionId: string): Promise<PeerSessionFact | undefined> {
    let session;
    try {
      session = await this.options.sessions.get(peerSessionId);
    } catch {
      return undefined;
    }
    const lastAssistant = [...session.messages].reverse().find((message) => message.role === "assistant");
    const live = this.options.sessions.activeExecutionId(peerSessionId) ?? session.activeExecutionId;
    return {
      executionStatus: session.executionStatus,
      ...(live ? { activeExecutionId: live } : {}),
      ...(lastAssistant
        ? { lastAssistant: { id: lastAssistant.id, createdAt: lastAssistant.createdAt, ...(lastAssistant.executionId ? { executionId: lastAssistant.executionId } : {}) } }
        : {}),
    };
  }

  private async viewOf(batch: PeerBatch): Promise<PeerBatchView> {
    const jobFacts = new Map<string, PeerJobFact>();
    for (const task of batch.tasks) {
      for (const jobId of task.jobIds) {
        if (jobFacts.has(jobId)) continue;
        const fact = await this.jobFactOf(jobId);
        if (fact) jobFacts.set(jobId, fact);
      }
    }
    const sessionFacts = new Map<string, PeerSessionFact>();
    for (const task of batch.tasks) {
      if (sessionFacts.has(task.peerSessionId)) continue;
      const fact = await this.sessionFactOf(task.peerSessionId);
      if (fact) sessionFacts.set(task.peerSessionId, fact);
    }
    return deriveBatch(batch, (id) => jobFacts.get(id), (id) => sessionFacts.get(id));
  }

  async list(ownerSessionId: string): Promise<PeerBatchView[]> {
    const batches = await this.options.store.list(ownerSessionId);
    const out: PeerBatchView[] = [];
    for (const batch of batches) {
      // 在跑的任务把执行 id 落下来：叫停要靠它核对「当前这一轮还是不是我们派的那一轮」。
      let dirty = false;
      for (const task of batch.tasks) {
        if (task.executionId) continue;
        const live = this.options.sessions.activeExecutionId(task.peerSessionId);
        if (live) {
          task.executionId = live;
          dirty = true;
        }
      }
      if (dirty) await this.options.store.save(batch);
      // 一个批次坏了（手改坏、执行人不存在……）不该让整页面板消失。
      try {
        await this.settle(batch);
      } catch {
        /* 下一轮（30 秒定时器）还会再试 */
      }
      out.push(await this.viewOf(batch));
    }
    return out;
  }

  async get(batchId: string): Promise<PeerBatchView> {
    const batch = await this.requireBatch(batchId);
    await this.settle(batch);
    return this.viewOf(batch);
  }

  /**
   * 把「已经完成但还没记账」的任务落盘，并把依赖已就绪的下一步放出去。
   *
   * 为什么要它：2026-11-02 用户要求去掉「通过/打回」——完成与否由产物校验决定，那下游
   * 的解锁也必须由平台自己做，否则整批活会停在第一步等一个永远不会来的点击。
   * 结算放在读取路径上（界面 6 秒拉一次）**并且**由一个 30 秒的定时器兜底（见构造函数）：
   * 只挂读取路径的话，没人开界面时整批活就停在原地等下一个人看。
   */
  private async settle(batch: PeerBatch): Promise<void> {
    // 先重验一遍已通过的产物：路径只是地址，文件被覆盖后就不能再算「完成」（评审 01/02 阻断 2）。
    let changed = await this.revalidateArtifacts(batch);
    const view = await this.viewOf(batch);
    for (const row of view.rows) {
      const task = batch.tasks.find((item) => item.id === row.taskId);
      if (!task || task.abandoned) continue;
      if (task.state === "done" || task.state === "cancelled") continue;
      if (row.status !== "done") continue;
      task.state = "done";
      task.endedAt = task.endedAt ?? new Date().toISOString();
      this.logEvent(batch, "settle", `完成：${task.title}（${task.agent}）`, task.id);
      changed = true;
    }
    // 派活只按**能重派的行状态**：`pending / rejected / failed / expired / noOutput`。
    // 不能按「有没有 jobIds」——job 记录丢了就会永远不重派，下游永久排队（评审 01 阻断 3）。
    const statusById = new Map(view.rows.map((row) => [row.taskId, row.status]));
    let dispatched = false;
    for (const task of batch.tasks) {
      if (task.state !== "pending" || task.abandoned) continue;
      const ready = task.deps.every((id) => batch.tasks.find((item) => item.id === id)?.state === "done");
      if (!ready) continue;
      const status = statusById.get(task.id);
      if (!status || !RETRYABLE_STATUSES.has(status)) continue;
      try {
        await this.dispatch(batch, task);
        dispatched = true;
      } catch (error) {
        // 派不出去（执行人不存在、登记被拒……）是**我们这边**的事实：落成需处理，
        // 不能让异常一路抛到读接口上——那会让整批活都读不出来（评审 03 阻断 2）。
        const why = error instanceof Error ? error.message : String(error);
        task.state = "stuck";
        task.lastError = why;
        this.logEvent(batch, "settle", `派活失败：${task.title}（${task.agent}）——${why}`, task.id);
        changed = true;
      }
    }
    // 计划只在真有变化时重写：它要实时（谁都可能在下一次派活前读它），但不该每次轮询都写盘。
    // 全部落地 → 打钩叫醒发起方（只一次）。这一步取代了人手写的 `while … sleep` 轮询任务：
    // 任务回执只回执行人会话，发起方没有别的推送路径，只能自己轮询——而那条轮询会被界面
    // 当成另一条后台活在下面再报一遍（2026-11-09 用户按这个口径反馈）。
    if (batch.wakeJobId && !batch.wokeAt && batchFinished(await this.viewOf(batch))) {
      await this.wakeOwner(batch);
      changed = true;
    }
    if (changed) await this.options.store.save(batch);
    if (changed || dispatched) await this.writePlan(batch);
  }

  /**
   * 重验一遍已通过的产物。
   *
   * 只做两件事：文件不在了 / 内容变了 → 不再算通过。成本控制：大小与 mtime 都没变就跳过，
   * 变了才重算 sha256（几十 MB 的成片不能每 30 秒算一遍）。
   */
  private async revalidateArtifacts(batch: PeerBatch): Promise<boolean> {
    let changed = false;
    for (const task of batch.tasks) {
      for (const artifact of task.artifacts) {
        if (!artifact.verified || artifact.kind !== "file" || !artifact.path) continue;
        const check = await recheckFile(artifact.path, artifact);
        if (!check.ok) {
          artifact.verified = false;
          artifact.verifyNote = check.note;
          artifact.checkedAt = new Date().toISOString();
          this.logEvent(batch, "artifact", `产物失效：${task.title} 的 ${artifact.path}（${check.note}）`, task.id);
          changed = true;
          continue;
        }
        // 只比到毫秒：落盘时 `mtimeMs` 会被 `Math.round`（见 `normalizeArtifact`），严格相等
        // 会让每 6 秒一次的轮询都判成「变了」→ 每轮重写一遍批次文件（2026-11-07 实测 updatedAt 狂涨）。
        if (typeof check.mtimeMs === "number" && typeof artifact.mtimeMs === "number" && Math.abs(artifact.mtimeMs - check.mtimeMs) >= 1) {
          artifact.mtimeMs = check.mtimeMs;
          changed = true;
        }
      }
    }
    return changed;
  }

  // ---------------------------------------------------------------- 写：批次与任务

  async createBatch(input: { ownerAgent: string; ownerSessionId: string; title: string; specPath?: string }): Promise<PeerBatch> {
    const title = input.title.trim();
    if (!title) throw new Error("batch title is required");
    const now = new Date().toISOString();
    await this.options.agents.load(input.ownerAgent);
    const batch: PeerBatch = {
      id: randomUUID(),
      title,
      ownerAgent: input.ownerAgent,
      ownerSessionId: input.ownerSessionId,
      ...(input.specPath?.trim() ? { specPath: input.specPath.trim() } : {}),
      specVersion: 1,
      createdAt: now,
      updatedAt: now,
      tasks: [],
    };
    await this.options.store.save(batch);
    this.logEvent(batch, "created", `建批次《${batch.title}》（发起：${batch.ownerAgent}）`);
    await this.writePlan(batch);
    await this.registerWake(batch);
    return batch;
  }

  /**
   * 登记「这一批做完了」的叫醒任务（见 `PeerBatch.wakeJobId`）。
   *
   * 带 `batchId` 是关键：界面靠它把这条任务归到协作面板，不在「后台 N 条任务在跑」里再数一遍。
   * 登记不上不抛：批次已经落盘了，叫醒只是好事没办成——记一条事件，人还能在面板上看到结果。
   */
  private async registerWake(batch: PeerBatch): Promise<void> {
    const result = validateJob({
      id: randomUUID(),
      agent: batch.ownerAgent,
      sessionId: batch.ownerSessionId,
      title: `等《${batch.title}》这一批做完`,
      wait: { hook: true },
      expiresAt: new Date(Date.now() + PEER_WAKE_EXPIRES_MS).toISOString(),
      origin: "api",
      batchId: batch.id,
    });
    if (!result.ok) {
      this.logEvent(batch, "created", `叫醒任务登记被拒：${result.reason}`);
      await this.options.store.save(batch);
      return;
    }
    const job = result.job as JobDefinition;
    await this.options.jobStore.create(job);
    await this.options.jobState.ensure(job.id, { phase: "pending" });
    batch.wakeJobId = job.id;
    await this.options.store.save(batch);
  }

  /**
   * 给发起方打钩一次。
   *
   * 只落标记 + 叫醒（`complete`），不跑任何命令——这条钩子本来就没有命令。
   * 不抛：结算跑在读路径上（`list` / `get`），一次叫醒送不出去不该让整个面板读不出来。
   * `wokeAt` 先落：结算每 30 秒一遍，靠它保证同一批只叫一次。
   */
  private async wakeOwner(batch: PeerBatch): Promise<void> {
    const jobId = batch.wakeJobId;
    if (!jobId) return;
    batch.wokeAt = new Date().toISOString();
    const landed = batch.tasks.filter((task) => task.state === "done").length;
    const rest = batch.tasks.length - landed;
    const note =
      rest > 0 ? `《${batch.title}》结束：${landed} 步有产物、${rest} 步没落地` : `《${batch.title}》${landed} 步已全部落地`;
    try {
      await this.options.jobWaiter.complete(jobId, { note });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.logEvent(batch, "settle", `叫醒发起方失败（${jobId}）：${why}`);
    }
  }

  async #addTask(batchId: string, input: AddTaskInput): Promise<PeerRow> {
    const batch = await this.requireBatch(batchId);
    if (batch.tasks.length >= PEER_MAX_TASKS) throw new Error(`a batch holds at most ${PEER_MAX_TASKS} tasks`);
    const title = input.title.trim();
    if (!title) throw new Error("task title is required");
    // 先验执行人存在：写进批次之后才发现「agent 不存在」，这行会把整批活都读不出来
    // （评审 03 阻断 2：一条坏记录就让整个面板 400/404）。验不过就什么都不改。
    await this.options.agents.load(input.agent);

    const peerSessionId = input.peerSessionId?.trim() || (await this.createPeerSession(input.agent, title)).id;
    // 一条会话同一时刻只挂一个活跃任务：否则两行都显示「在跑」，而后派的那一轮必然撞上
    // `running execution`，界面会把它写成「跑失败了」——一个纯属自造的失败。
    await this.assertSessionFree(peerSessionId);

    // `--deps` 写了不存在的 id 以前被静默丢掉：依赖变成空数组 → `every()` 为 true → 本该等上游的
    // 这一步当场并行开跑，而界面上 `blockedBy` 永远为空，用户没有任何线索（2026-11-07 review P2）。
    // id 是 UUID，贴错一位、或把批次 id 当任务 id 都很容易发生，所以这里是**报错**而不是猜。
    const deps = input.deps ?? [];
    const unknownDeps = deps.filter((dep) => !batch.tasks.some((task) => task.id === dep));
    if (unknownDeps.length) {
      throw new InvalidInputError(`这些依赖在这一批里不存在：${unknownDeps.join(", ")}（会不会是把批次 id 当成了任务 id？）`);
    }
    const task: PeerTask = {
      id: randomUUID(),
      title,
      agent: input.agent,
      peerSessionId,
      deps,
      state: "pending",
      rework: 0,
      attempts: 0,
      jobIds: [],
      artifacts: [],
      ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
      ...(input.accept?.trim() ? { accept: input.accept.trim() } : {}),
      ...(input.timeoutMs && input.timeoutMs > 0 ? { timeoutMs: Math.round(input.timeoutMs) } : {}),
    };
    batch.tasks.push(task);
    // 加了活就把「关闭」标记作废：这是「这批又有新活」最直接的证据，别等它哪天被派出去才清。
    batch.dismissedAt = undefined;
    this.logEvent(batch, "task", `新增一步：${title}（${task.agent}）`, task.id);
    // 先落盘再派活：派活失败也不会丢任务（界面会显示「排队中 + 重试」）。
    await this.options.store.save(batch);
    // 依赖没做完就不派：派了只会被标成「排队」，却白占一条会话、还可能抢在上游产物之前开工。
    const ready = task.deps.every((id) => batch.tasks.find((item) => item.id === id)?.state === "done");
    if (ready) await this.dispatch(batch, task);
    else await this.writePlan(batch);
    return this.rowOf(batchId, task.id);
  }

  private async createPeerSession(agentName: string, title: string) {
    const agent = await this.options.agents.load(agentName);
    const configured = agent.runtime?.provider;
    const usable = configured && this.options.runtimes.has(configured);
    return this.options.sessions.create({
      agent: agent.name,
      agentRoot: agent.root,
      agentRevision: agent.revision,
      runtime: usable ? configured : this.options.runtimeProfile.provider,
      model: usable ? agent.runtime?.model ?? this.options.runtimeProfile.model : this.options.runtimeProfile.model,
      ...(agent.runtime?.permissions ? { permissions: agent.runtime.permissions } : {}),
      title,
    });
  }

  /**
   * 一条会话同一时刻只挂一个活跃任务。
   *
   * **跨批次也要查**：曾经只查当前批次，于是同一个会话能同时挂两条活（评審 03 阻断 3：换批次再挂就 201），
   * 两行都显示「运行中」，而后派那条注定撞 `Session is busy`。
   */
  private async assertSessionFree(peerSessionId: string): Promise<void> {
    const live = (await this.options.store.list())
      .flatMap((item) => item.tasks)
      .find((task) => task.peerSessionId === peerSessionId && task.state !== "done" && task.state !== "cancelled" && !task.abandoned);
    if (live) throw new Error(`session ${peerSessionId} already carries an unfinished task (${live.title})`);
  }

  // ---------------------------------------------------------------- 写：派活

  /** 派活：登记一条静默 job 跑 `dispatch.mjs`。job 才是执行载体，任务状态由 job 的终态推出来。 */
  private async dispatch(batch: PeerBatch, task: PeerTask): Promise<void> {
    const agent = await this.options.agents.load(task.agent);
    const timeoutMs = task.timeoutMs ?? PEER_DEFAULT_TASK_TIMEOUT_MS;
    const timeoutSec = Math.max(5, Math.round(timeoutMs / 1000));
    // 先写计划：子 Agent 起来时第一件事就是读它，不能让它读到上一版或读到不到。
    await this.writePlan(batch);
    const prompt = dispatchPrompt(batch, task);
    /*
     * 正文落盘、命令行只传路径。
     *
     * 不拼进命令行的原因（2026-11-10）：派活命令整条交给 shell 跑，Windows 上是 `cmd.exe /d /s /c`，
     * 而正文是多行 markdown——cmd 把换行当命令分隔符、把 POSIX 单引号当普通字符，于是那条命令
     * 一次都没起来，界面看到的是 191 次秒退重派。落盘后命令行只剩路径，两边完全同形，
     * 正文多长、多少引号、多少换行都不影响它。
     */
    // 文件名带随机后缀：同一任务的重试与「用户点重试」可能并发（两个 dispatch 都在跑），
    // 只按「第几次」取名会撞在同一个文件上，先写的正文被后写的覆盖（评审 2026-11-10 P1）。
    const promptDir = path.join(this.options.runtimeRoot, "peer-batches", "prompts");
    await mkdir(promptDir, { recursive: true });
    const promptPath = path.join(promptDir, `${task.id}.${task.attempts + 1}.${randomUUID().slice(0, 8)}.md`);
    await writeFile(promptPath, prompt, "utf8");
    const node = this.options.nodePath ?? process.execPath;
    const run = [
      quoteArg(node),
      quoteArg(this.options.dispatchPath),
      "--session",
      quoteArg(task.peerSessionId),
      "--timeout",
      String(timeoutSec),
      "--json",
      "--abort-on-timeout",
      "--prompt-file",
      quoteArg(promptPath),
    ].join(" ");

    task.attempts += 1;
    // 又有活开始跑了：之前的「关闭」当场作废，否则人看不到新的进展（2026-11-07）。
    batch.dismissedAt = undefined;
    task.state = "pending";
    task.startedAt = new Date().toISOString();
    task.endedAt = undefined;
    task.specVersion = batch.specVersion;
    this.logEvent(batch, "dispatch", `派活：${task.title} → ${task.agent}（第 ${task.attempts} 次）`, task.id);
    const jobId = randomUUID();
    const result = validateJob({
      id: jobId,
      agent: task.agent,
      sessionId: task.peerSessionId,
      title: `${batch.title} · ${task.title}`,
      command: { run, cwd: agent.root },
      wait: {},
      expiresAt: new Date(Date.now() + timeoutMs + PEER_EXPIRES_GRACE_MS).toISOString(),
      origin: "api",
      batchId: batch.id,
      taskId: task.id,
      silent: true,
    });
    if (!result.ok) throw new Error(`peer job rejected by validateJob: ${result.reason}`);
    task.jobIds.push(jobId);
    await this.options.store.save(batch);
    await this.options.jobStore.create(result.job as JobDefinition);
    await this.options.jobState.ensure(jobId, { phase: "pending" });
    await this.options.jobWaiter.reconcile();
    // 不阻塞派活（job 已经跑起来了），但把「这一轮是哪个执行」尽快落盘：叫停靠它才能精确。
    void this.captureExecution(batch.id, task.id, task.peerSessionId);
  }

  /**
   * 抓「发送那一刻」的执行 id（设计 v6 §二④）。
   *
   * 只写事实：看到会话里真有在跑的 execution 才落；窗口内拿不到就什么都不写，不编一个 id。
   * 落盘前重读一次，避免覆盖这期间用户的其它动作（叫停/打回）。
   */
  private async captureExecution(batchId: string, taskId: string, peerSessionId: string): Promise<void> {
    const deadline = Date.now() + PEER_EXECUTION_CAPTURE_MS;
    while (Date.now() < deadline) {
      const live = this.options.sessions.activeExecutionId(peerSessionId);
      if (live) {
        const fresh = await this.options.store.get(batchId).catch(() => null);
        const target = fresh?.tasks.find((item) => item.id === taskId);
        if (fresh && target && !target.executionId) {
          target.executionId = live;
          await this.options.store.save(fresh).catch(() => undefined);
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, PEER_EXECUTION_POLL_MS));
    }
  }

  // ---------------------------------------------------------------- 写：用户动作

  /**
   * 用户关掉这一批：**只记在批次文件里**，界面下次拿到 `dismissed: true` 就不再画横条。
   *
   * 没落地就不许关（服务端也拦一道，不只靠界面不画按钮）：那时关上等于把「接受/打回」一起藏了。
   */
  async #dismiss(batchId: string): Promise<PeerBatchView> {
    const batch = await this.requireBatch(batchId);
    const view = await this.viewOf(batch);
    if (!batchFinished(view)) {
      throw new InvalidInputError("这批活还没完（还有在跑、排队或等验收的步骤），完不成的不能关掉");
    }
    if (!batch.dismissedAt) {
      batch.dismissedAt = new Date().toISOString();
      // 用户已经关掉这一批：过一会儿再叫醒一次就是打扰。还没打钩的钩子直接撤掉，
      // 顺手记下 `wokeAt`——撤掉就等于已经交代过，免得结算每 30 秒再试一次。
      if (batch.wakeJobId && !batch.wokeAt) {
        await this.options.jobWaiter.cancel(batch.wakeJobId).catch(() => undefined);
        batch.wokeAt = new Date().toISOString();
      }
      this.logEvent(batch, "dismiss", `用户关掉了这一批（${batch.tasks.length} 步已全部落地）`);
      await this.options.store.save(batch);
    }
    return this.viewOf(batch);
  }

  async #accept(batchId: string, taskId: string): Promise<PeerRow> {
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    task.state = "done";
    task.endedAt = new Date().toISOString();
    this.logEvent(batch, "settle", `人工验收通过：${task.title}（${task.agent}）`, task.id);
    await this.options.store.save(batch);
    // 下游等这一步的产物：验收那一刻就该就绪，不等别人再点一次。
    for (const next of batch.tasks) {
      if (next.deps.includes(taskId) && next.state === "pending" && !this.hasAnyJob(next)) {
        await this.dispatch(batch, next);
      }
    }
    await this.writePlan(batch);
    return this.rowOf(batchId, taskId);
  }

  async #reject(batchId: string, taskId: string, note: string): Promise<PeerRow> {
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    const reason = note.trim();
    if (!reason) throw new Error("a rejection needs one line saying what to change");
    task.rework += 1;
    task.rejectNote = reason;
    task.endedAt = new Date().toISOString();
    this.logEvent(batch, "reject", `打回：${task.title}（${task.agent}）——${reason}`, task.id);
    if (task.rework > PEER_REWORK_LIMIT) {
      task.state = "stuck";
      this.logEvent(batch, "reject", `返工超上限，已停：${task.title}`, task.id);
      await this.options.store.save(batch);
      await this.writePlan(batch);
      return this.rowOf(batchId, taskId);
    }
    task.state = "rejected";
    await this.options.store.save(batch);
    await this.dispatch(batch, task);
    return this.rowOf(batchId, taskId);
  }

  // ---------------------------------------------------------------- 写：计划（分工 + 进度）

  /** 旧接口名保留：`brief` 就是计划（简报已合并进 plan.md），调用方不用改。 */
  async brief(batchId: string): Promise<{ path: string; markdown: string }> {
    return this.plan(batchId);
  }

  // ---------------------------------------------------------------- 写：计划（分工 + 进度）

  /**
   * 生成计划并落盘：分工、进度、产物指纹、事件流水，一个文件装完。
   *
   * 谁读它：**这一批里每个被派活的 agent**（dispatch prompt 里给绝对路径，要求先读）。
   * 所以每次状态变化都要重写，否则它会在第二步就过期，后面的人照着旧分工干。
   */
  async plan(batchId: string): Promise<{ path: string; markdown: string }> {
    const batch = await this.requireBatch(batchId);
    await this.settle(batch);
    return this.writePlan(batch);
  }

  private async writePlan(batch: PeerBatch): Promise<{ path: string; markdown: string }> {
    const view = await this.viewOf(batch);
    const methods = new Map<string, string>();
    for (const task of batch.tasks) {
      if (task.state !== "done") continue;
      const text = await this.lastReplyOf(task.peerSessionId);
      if (text) methods.set(task.id, text);
    }
    const markdown = renderPlan({ batch, view, methods });
    const file = planPathFor(batch, this.options.runtimeRoot);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, markdown, "utf8");
    if (batch.planPath !== file) {
      batch.planPath = file;
      await this.options.store.save(batch);
    }
    return { path: file, markdown };
  }

  /** 记一笔事实：谁在什么时候做了什么。计划里的「事件流水」就是这些。 */
  private logEvent(batch: PeerBatch, kind: PeerEvent["kind"], text: string, taskId?: string): void {
    batch.events = batch.events ?? [];
    batch.events.push({ at: new Date().toISOString(), kind, text, ...(taskId ? { taskId } : {}) });
    if (batch.events.length > PEER_EVENT_LIMIT) batch.events.splice(0, batch.events.length - PEER_EVENT_LIMIT);
  }

  private async lastReplyOf(peerSessionId: string): Promise<string | null> {
    try {
      const session = await this.options.sessions.get(peerSessionId);
      const last = [...session.messages].reverse().find((message) => message.role === "assistant" && message.text?.trim());
      return last?.text?.trim() || null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- 写：返工

  /**
   * 返工：**只重做这一步和它的下游**，上游产物原样复用。
   *
   * 为什么必须级联：产物是文件、路径固定，重跑配音会覆盖 `voice.mp3`，而成片还是旧的——
   * 界面会拿着上一版成果报「完成」。所以下游一律按「没做过」处理（清掉产物与 job 记录），
   * 等这一步交付后再由 `settle` 自动放行。
   *
   * 为什么 `note` 必填：没有一句「要改什么」就重跑，等于拿同一份规格再赌一次运气。
   */
  /**
   * 返工：**只重做这一步和它的下游**，上游产物原样复用。
   *
   * 上下文一次给全（这是返工最容易出错的地方）：这步原来要做什么、验收判据、上一版交了什么（路径 + 指纹）、
   * 上游产物（路径 + 指纹，直接用、不要重做）、不许碰的其它产物、以及哪几步会连带作废重做。
   * 只给一句「要改什么」等于让它自己翻目录、自己猜标准。
   */
  async #rework(batchId: string, taskId: string, input: { note: string; agent?: string }): Promise< { row: PeerRow; redone: string[] }> {
    const note = input.note?.trim();
    if (!note) throw new Error("a rework needs a note saying what to change");
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    if (task.abandoned) throw new Error("this task was abandoned; add a new one instead");
    const ready = task.deps.every((id) => batch.tasks.find((item) => item.id === id)?.state === "done");
    if (!ready) throw new Error("upstream of this task is not done yet; wait instead of reworking");

    // 旧的一轮还在跑就先停：两个 job 同时写同一个产物文件，最后谁赢说不清。
    if (this.hasAnyJob(task)) await this.stopLiveJob(task);

    const nextAgent = input.agent?.trim();
    const switched = Boolean(nextAgent && nextAgent !== task.agent);
    if (switched && nextAgent) {
      // 换人 = 换一套环境（新会话 + 那个 agent 自己的 root），旧会话留作档案。
      const session = await this.createPeerSession(nextAgent, `${batch.title} · ${task.title}`);
      task.agent = nextAgent;
      task.peerSessionId = session.id;
    }

    const downstream = downstreamOf(batch, task.id);
    // 重置会把产物记录清掉，但它上一版交的东西还在原位——先抄下来，返工时要告诉它改的就是这些。
    // 文字结论没有路径，抄 messageId：只说「上一版不要」而不给它在哪，等于让它重新想一版。
    const previous = task.artifacts.filter((item) => item.path).map((item) => item.path!);
    const previousReply = [...task.artifacts].reverse().find((item) => item.kind === "text" && item.messageId)?.messageId;
    resetForRework(task);
    for (const item of downstream) resetForRework(item);
    // 要求写在重置之后：重置会清掉上一条，先写就被清没了。
    task.rework += 1;
    task.rejectNote = note;
    task.reworkDownstream = downstream.map((item) => item.title);
    if (previous.length) task.reworkPrevious = previous;
    if (previousReply) task.reworkPreviousReply = previousReply;

    this.logEvent(
      batch,
      "rework",
      `返工：${task.title}（${task.agent}${switched ? "，换了执行人" : ""}）——${note}` +
        (downstream.length ? `；连带重做：${downstream.map((item) => item.title).join("、")}` : ""),
      task.id,
    );
    batch.updatedAt = new Date().toISOString();
    await this.options.store.save(batch);
    await this.dispatch(batch, task);
    return { row: await this.rowOf(batchId, taskId), redone: downstream.map((item) => item.title) };
  }

  /** 停掉这一步正在跑的 job（状态先落地再取消，与 `cancel` 同一顺序）。 */
  private async stopLiveJob(task: PeerTask): Promise<void> {
    const jobId = task.jobIds[task.jobIds.length - 1];
    if (!jobId) return;
    // 锁内 CAS（判定不能用手里这份快照）：已经有结果就不许取消，否则那条结果永久送不出去。
    await this.options.jobState.transition(jobId, {
      from: ["pending", "running", "firing"],
      to: "cancelled",
      patch: { reason: "rework" },
      unless: (status) => status.signaled !== true,
    });
    await this.options.jobWaiter.cancel(jobId);
  }

  /** 改共享要求 = 版本 +1（只增不减），记一笔。不改已完成的步骤，重做哪步由返工决定。 */
  async #bumpSpec(batchId: string, input: { path?: string } = {}): Promise< { specPath?: string; specVersion: number }> {
    const batch = await this.requireBatch(batchId);
    if (input.path?.trim()) batch.specPath = input.path.trim();
    batch.specVersion += 1;
    this.logEvent(batch, "spec", `共享要求更新到 v${batch.specVersion}${batch.specPath ? `：${batch.specPath}` : ""}`);
    batch.updatedAt = new Date().toISOString();
    await this.options.store.save(batch);
    await this.writePlan(batch);
    return { ...(batch.specPath ? { specPath: batch.specPath } : {}), specVersion: batch.specVersion };
  }

  async #retry(batchId: string, taskId: string): Promise<PeerRow> {
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    // 已完成的步重派会把「完成」盖成「在跑」，也可能把产物重写一遍：重做要走返工，不是重试。
    if (task.state === "done") throw new Error("this step is done; use rework to redo it");
    if (task.state === "stuck") task.rework = 0;
    task.lastError = undefined;
    this.logEvent(batch, "retry", `重试：${task.title}（${task.agent}）`, task.id);
    await this.options.store.save(batch);
    await this.dispatch(batch, task);
    return this.rowOf(batchId, taskId);
  }

  async #abandon(batchId: string, taskId: string): Promise<PeerRow> {
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    task.abandoned = true;
    task.state = "cancelled";
    task.endedAt = new Date().toISOString();
    this.logEvent(batch, "abandon", `放弃：${task.title}（${task.agent}）`, task.id);
    await this.options.store.save(batch);
    await this.writePlan(batch);
    return this.rowOf(batchId, taskId);
  }

  /** 延长预算 = 用更大的预算重派一次（旧 job 已是终态，不会被重新拉起）。 */
  async #extend(batchId: string, taskId: string): Promise<PeerRow> {
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    if (task.state === "done") throw new Error("this step is done; there is nothing to extend");
    task.timeoutMs = Math.round((task.timeoutMs ?? PEER_DEFAULT_TASK_TIMEOUT_MS) * 1.5);
    this.logEvent(batch, "extend", `延长预算：${task.title} → ${Math.round(task.timeoutMs / 60000)} 分钟`, task.id);
    await this.options.store.save(batch);
    await this.dispatch(batch, task);
    return this.rowOf(batchId, taskId);
  }

  /**
   * 叫停：**先写 cancelled，再收进程，最后才 abort 目标会话**。
   *
   * 顺序全部有理由：先写状态能挡住「进程被杀 → 退出事件把任务盖成 lost」，abort 只在执行 id 对得上
   * （当前这一轮就是我们派的那一轮）时才发——否则会把用户自己正在聊的那一轮掐掉。
   */
  async #cancel(batchId: string, taskId: string): Promise< { row: PeerRow; aborted: boolean }> {
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    // 叫停一个已完成的步只会把进度改小（实测 5/5 → 4/4），而产物还在盘上——那不是停止，是算错账。
    if (task.state === "done") throw new Error("this step is already done; there is nothing running to stop");
    if (task.state === "cancelled") throw new Error("this step was already stopped");
    const jobId = task.jobIds[task.jobIds.length - 1];
    if (jobId) {
      await this.options.jobState.transition(jobId, {
        from: ["pending", "running", "firing"],
        to: "cancelled",
        patch: { reason: "cancel" },
        unless: (status) => status.signaled !== true,
      });
      await this.options.jobWaiter.cancel(jobId);
    }
    task.state = "cancelled";
    task.endedAt = new Date().toISOString();
    this.logEvent(batch, "cancel", `叫停：${task.title}（${task.agent}）`, task.id);
    await this.options.store.save(batch);
    await this.writePlan(batch);

    const live = this.options.sessions.activeExecutionId(task.peerSessionId);
    const aborted = Boolean(live && (!task.executionId || task.executionId === live));
    if (aborted) {
      try {
        await this.options.sessions.abort(task.peerSessionId);
      } catch {
        return { row: await this.rowOf(batchId, taskId), aborted: false };
      }
    }
    return { row: await this.rowOf(batchId, taskId), aborted };
  }

  // ---------------------------------------------------------------- 写：产物

  /**
   * 登记产物。**校验不过就是不过**：`verified:false` 的任务永远进不了 review，
   * 界面也能说清是哪一项没过（0 字节 / 文件不在 / 时间早于开跑 / 消息不存在）。
   */
  async #addArtifact(batchId: string, taskId: string, input: { kind: "file" | "text" | "link"; path?: string; messageId?: string; url?: string; minBytes?: number }): Promise<PeerArtifact> {
    const batch = await this.requireBatch(batchId);
    const task = this.requireTask(batch, taskId);
    const checkedAt = new Date().toISOString();
    const artifact: PeerArtifact = {
      id: randomUUID(),
      taskId,
      kind: input.kind,
      verified: false,
      verifyNote: "unchecked",
      checkedAt,
    };

    if (input.kind === "file") {
      const target = input.path?.trim();
      if (!target) throw new Error("a file artifact needs a path");
      artifact.path = path.resolve(target);
      const check = await verifyFile(artifact.path, task.startedAt, input.minBytes ?? 1);
      artifact.verified = check.ok;
      artifact.verifyNote = check.note;
      if (check.sha256) artifact.sha256 = check.sha256;
      if (typeof check.bytes === "number") artifact.bytes = check.bytes;
      if (typeof check.mtimeMs === "number") artifact.mtimeMs = check.mtimeMs;
    } else if (input.kind === "text") {
      const messageId = input.messageId?.trim();
      if (!messageId) throw new Error("a text artifact needs the id of the reply");
      artifact.messageId = messageId;
      let session;
      try {
        session = await this.options.sessions.get(task.peerSessionId);
      } catch {
        artifact.verifyNote = "session missing";
        session = null;
      }
      if (session) {
        const message = session.messages.find((item) => item.id === messageId);
        if (!message) artifact.verifyNote = "message not found";
        else if (message.role !== "assistant") artifact.verifyNote = "not an assistant reply";
        else if (!message.text?.trim()) artifact.verifyNote = "empty reply";
        else {
          artifact.verified = true;
          artifact.verifyNote = "ok";
          if (message.executionId) artifact.executionId = message.executionId;
        }
      }
    } else {
      const url = input.url?.trim();
      if (!url) throw new Error("a link artifact needs a url");
      artifact.url = url;
      artifact.verifyNote = "link not checked";
    }

    task.artifacts.push(artifact);
    this.logEvent(
      batch,
      "artifact",
      `产物：${task.title} 交了 ${artifact.path ?? artifact.url ?? `回复 ${artifact.messageId ?? ""}`}（${artifact.verified ? `校验通过 ${artifact.sha256?.slice(0, 12) ?? ""}` : `未通过：${artifact.verifyNote}`}）`,
      task.id,
    );
    await this.options.store.save(batch);
    await this.writePlan(batch);
    return artifact;
  }

  // ---------------------------------------------------------------- 内部

  /** 这一步是否登过 job（不论它现在是何状态）。名字曾叫 `hasLiveJob`，它从来不看“活着”与否。 */
  private hasAnyJob(task: PeerTask): boolean {
    return task.jobIds.length > 0;
  }

  /**
   * 同一批次的写动作串行执行。
   *
   * 每个写动作都是「读整份批次 → 改内存 → 整份写回」，中间还夹着 `agents.load()` 与
   * `createPeerSession()`（几十毫秒）。两个并发的「加一步」会互相覆盖：两边都拿到 201、子会话
   * 都建好了，批次文件里却只剩后写的那一条，丢的那一步永远不会报错（2026-11-07 review P1，
   * 实测 2 并发 addTask 落盘只剩 1 条）。
   *
   * 用进程内按批次排队，不用文件锁：批次文件的写者只有平台进程（`peer.mjs` 走 HTTP 接口，
   * 不直接写盘），所以按批次排队就够了，也不必把请求体解析关进锁里。
   */
  private readonly chains = new Map<string, Promise<unknown>>();

  #withBatch<T>(batchId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(batchId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(batchId, next.catch(() => undefined));
    // 别让这条链无限长：超过阈值就丢掉已经完成的那批（未完成的还挂在别人手里，删了不影响它）。
    if (this.chains.size > 500) {
      for (const [key, chain] of this.chains) {
        if (this.chains.size <= 200) break;
        if (chain === this.chains.get(key)) { this.chains.delete(key); break; }
      }
    }
    return next;
  }

  /** 串行化：见 `#withBatch`。 */
  async addTask(batchId: string, input: AddTaskInput): Promise<PeerRow> {
    return this.#withBatch(batchId, () => this.#addTask(batchId, input));
  }
  /** 串行化：见 `#withBatch`。 */
  async accept(batchId: string, taskId: string): Promise<PeerRow> {
    return this.#withBatch(batchId, () => this.#accept(batchId, taskId));
  }
  /** 串行化：见 `#withBatch`。 */
  async reject(batchId: string, taskId: string, note: string): Promise<PeerRow> {
    return this.#withBatch(batchId, () => this.#reject(batchId, taskId, note));
  }
  /** 串行化：见 `#withBatch`。 */
  async rework(batchId: string, taskId: string, input: { note: string; agent?: string }): Promise<{ row: PeerRow; redone: string[] }> {
    return this.#withBatch(batchId, () => this.#rework(batchId, taskId, input));
  }
  /** 串行化：见 `#withBatch`。 */
  async bumpSpec(batchId: string, input: { path?: string } = {}): Promise<{ specPath?: string; specVersion: number }> {
    return this.#withBatch(batchId, () => this.#bumpSpec(batchId, input));
  }
  /** 串行化：见 `#withBatch`。 */
  async retry(batchId: string, taskId: string): Promise<PeerRow> {
    return this.#withBatch(batchId, () => this.#retry(batchId, taskId));
  }
  /** 串行化：见 `#withBatch`。 */
  async abandon(batchId: string, taskId: string): Promise<PeerRow> {
    return this.#withBatch(batchId, () => this.#abandon(batchId, taskId));
  }
  /** 串行化：见 `#withBatch`。 */
  async extend(batchId: string, taskId: string): Promise<PeerRow> {
    return this.#withBatch(batchId, () => this.#extend(batchId, taskId));
  }
  /** 串行化：见 `#withBatch`。 */
  async cancel(batchId: string, taskId: string): Promise<{ row: PeerRow; aborted: boolean }> {
    return this.#withBatch(batchId, () => this.#cancel(batchId, taskId));
  }
  /** 串行化：见 `#withBatch`。 */
  async addArtifact(batchId: string, taskId: string, input: { kind: "file" | "text" | "link"; path?: string; messageId?: string; url?: string; minBytes?: number }): Promise<PeerArtifact> {
    return this.#withBatch(batchId, () => this.#addArtifact(batchId, taskId, input));
  }
  /** 串行化：见 `#withBatch`。 */
  async dismiss(batchId: string): Promise<PeerBatchView> {
    return this.#withBatch(batchId, () => this.#dismiss(batchId));
  }
  private async requireBatch(batchId: string): Promise<PeerBatch> {
    const batch = await this.options.store.get(batchId);
    if (!batch) throw new Error(`batch not found: ${batchId}`);
    return batch;
  }

  private requireTask(batch: PeerBatch, taskId: string): PeerTask {
    const task = batch.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    return task;
  }

  private async rowOf(batchId: string, taskId: string): Promise<PeerRow> {
    const batch = await this.requireBatch(batchId);
    await this.settle(batch);
    const view = await this.viewOf(batch);
    const row = view.rows.find((item) => item.taskId === taskId);
    if (!row) throw new Error(`task not found: ${taskId}`);
    return row;
  }
}

/** 直接或间接依赖 `taskId` 的所有步骤（不含它自己）。 */
export function downstreamOf(batch: PeerBatch, taskId: string): PeerTask[] {
  const found: PeerTask[] = [];
  const seen = new Set<string>([taskId]);
  const queue = [taskId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const task of batch.tasks) {
      if (seen.has(task.id) || !task.deps.includes(current)) continue;
      seen.add(task.id);
      found.push(task);
      queue.push(task.id);
    }
  }
  return found;
}

/**
 * 把一步按「没做过」重置：产物与 job 记录都清掉。
 *
 * 光改 `state` 不够——`derive.ts` 会从最后一个 job 的终态 + 产物重新推出 done，
 * 清的必须是它读的那些字段，否则「返工中」的步骤一进列表就被判成完成。
 */
export function resetForRework(task: PeerTask): void {
  task.state = "pending";
  task.artifacts = [];
  task.jobIds = [];
  task.executionId = undefined;
  task.startedAt = undefined;
  task.endedAt = undefined;
  // 上一条返工要求与「连带作废」清单必须清掉：否则下游每一轮都会带着别人的要求去干活。
  task.rejectNote = undefined;
  task.reworkDownstream = undefined;
  task.reworkPrevious = undefined;
  task.reworkPreviousReply = undefined;
  // 上次平台自己这边的失败原因也清了：新的一轮从干净状态开始记。
  task.lastError = undefined;
}

/** 「这步做了什么、产物在哪」——返工时要原样复用上游结果，光给标题不够。 */
function describeDone(task: PeerTask): string {
  const files = task.artifacts
    .filter((item) => item.kind === "file" && item.path)
    .map((item) => `${item.path}${item.sha256 ? `（sha256 ${item.sha256.slice(0, 12)}）` : ""}`);
  const reply = task.artifacts.find((item) => item.kind === "text" && item.messageId);
  if (files.length) return `${task.title}（产物：${files.join("、")}）`;
  if (reply) return `${task.title}（产物：会话里那条结论回复 ${reply.messageId}）`;
  return task.title;
}

/** 文件产物校验：存在、不是空文件、不是开跑之前的旧文件；顺手算内容指纹（身份，不是地址）。 */
async function verifyFile(
  file: string,
  startedAt: string | undefined,
  minBytes: number,
): Promise<{ ok: boolean; note: string; sha256?: string; bytes?: number; mtimeMs?: number }> {
  let info;
  try {
    info = await stat(file);
  } catch {
    return { ok: false, note: "file missing" };
  }
  if (!info.isFile()) return { ok: false, note: "not a regular file" };
  if (info.size < Math.max(1, minBytes)) return { ok: false, note: `file too small (${info.size} bytes)` };
  if (startedAt) {
    const started = Date.parse(startedAt);
    if (Number.isFinite(started) && info.mtimeMs + 1000 < started) return { ok: false, note: "older than this run" };
  }
  // 真正的路径可能存在符号链接：解一次，确认它没有把我们带到别处（这里只做记录，不做策略）。
  try {
    await realpath(file);
  } catch {
    return { ok: false, note: "unresolvable path" };
  }
  let sha256: string | undefined;
  try {
    sha256 = createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    // 读不了内容就不能断言「交上来的就是这个」：指纹缺失时仍以大小/时间为准，但不编一个 hash。
    sha256 = undefined;
  }
  return { ok: true, note: "ok", bytes: info.size, mtimeMs: info.mtimeMs, ...(sha256 ? { sha256 } : {}) };
}

/**
 * 重验一个已通过的产物：路径只是地址，内容变了就不能再算「完成」。
 *
 * 省成本的顺序：先 stat；大小和 mtime 都没变（千秒内）就当没动过，**不算指纹**；
 * 变了才算 sha256 与登记时那枚比。成片几十 MB，30 秒一轮地重算不划算。
 */
export async function recheckFile(file: string, artifact: PeerArtifact): Promise<{ ok: boolean; note: string; mtimeMs?: number }> {
  let info;
  try {
    info = await stat(file);
  } catch {
    return { ok: false, note: "file missing (was verified before)" };
  }
  if (!info.isFile()) return { ok: false, note: "not a regular file anymore" };
  const sameSize = typeof artifact.bytes === "number" && artifact.bytes === info.size;
  const sameMtime = typeof artifact.mtimeMs === "number" && Math.abs(artifact.mtimeMs - info.mtimeMs) < 1000;
  if (sameSize && sameMtime) return { ok: true, note: "ok", mtimeMs: info.mtimeMs };

  let sha256: string | undefined;
  try {
    sha256 = createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    sha256 = undefined;
  }
  if (artifact.sha256 && sha256 && sha256 !== artifact.sha256) {
    return { ok: false, note: `content changed after it was checked (sha256 ${sha256.slice(0, 12)})`, mtimeMs: info.mtimeMs };
  }
  // 指纹一致（或本来就没指纹）：只是被 touch/拷过，仍算同一份交付，记下新的时间与大小。
  artifact.bytes = info.size;
  return { ok: true, note: "ok", mtimeMs: info.mtimeMs };
}

/**
 * 派给子 Agent 的话。
 *
 * 三层：**这是哪件事的哪一步**（计划文件 + 自己这步的目标与验收判据）、**能用什么**（上游产物，带指纹）、
 * **这一版要改什么**（返工要求 + 不许碰什么 + 哪几步会被连带重做）。
 * 不写清第三层，子 Agent 就只能自己翻目录、自己猜标准——那正是返工最常见的失败方式。
 */
export function dispatchPrompt(batch: PeerBatch, task: PeerTask): string {
  const lines = [`《${batch.title}》的一步：${task.title}`, "", "干完就结束这一轮，不要问我问题。"];
  if (batch.planPath) {
    lines.push("", `这份活的计划（分工、进度、各步交了什么）先读一遍：${batch.planPath}`);
  }
  if (task.goal) lines.push("", `这一步要做的事：${task.goal}`);
  if (task.accept) lines.push(`验收判据（按它自检）：${task.accept}`);
  if (batch.specPath) lines.push("", `共享要求（只读，按它做）：${batch.specPath}（v${batch.specVersion}）`);
  const upstream = task.deps
    .map((id) => batch.tasks.find((item) => item.id === id))
    .filter((item): item is PeerTask => Boolean(item))
    .map((item) => describeDone(item));
  if (upstream.length) lines.push("", "上游已经做完，产物直接用、不要重做：", ...upstream.map((item) => `  - ${item}`));
  const others = batch.tasks
    .filter((item) => item.id !== task.id && !task.deps.includes(item.id) && item.state === "done")
    .map((item) => describeDone(item));
  if (others.length) lines.push("", "其它已完成的步骤（同样不要重做）：", ...others.map((item) => `  - ${item}`));
  const foreign = batch.tasks
    .filter((item) => item.id !== task.id && !task.deps.includes(item.id))
    .flatMap((item) => item.artifacts.filter((art) => art.kind === "file" && art.path).map((art) => art.path!));
  if (task.rejectNote) {
    lines.push("", "【返工】上一版发起人不要，这一版必须照这句话改，其余照旧：", task.rejectNote);
    if (task.reworkPrevious?.length) {
      lines.push("", "你上一版交的东西（要改的就是它，位置不变）：", ...task.reworkPrevious.map((file) => `  - ${file}`));
    }
    if (task.reworkPreviousReply) {
      lines.push("", `你上一版的结论是这条会话里的那条回复（messageId ${task.reworkPreviousReply}）：先找到它，再改，不要另起一版。`);
    }
    if (foreign.length) lines.push("", "以下文件不属于这一步，不要改它们：", ...foreign.map((file) => `  - ${file}`));
    if (task.reworkDownstream?.length) {
      lines.push("", `改完之后这几步会连带作废、由平台重派，不要替它们做：${task.reworkDownstream.join("、")}`);
    }
  }
  lines.push(
    "",
    "做完后把交付登记到这一步，发起人才能看到你交了哪些东西：用 peer-collab 技能里 artifact 那一条，"
      + `批次 ${batch.id}、步骤 ${task.id}；交了文件就登记绝对路径，只有一段结论就登记你这条回复，链接直接给网址。`,
    "",
    "没做出东西就直说没做出来——不要编一个完成。",
  );
  return lines.join("\n");
}

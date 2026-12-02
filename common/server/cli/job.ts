/**
 * Job CLI — Agent 登记「到点叫醒我」的入口，**不走 HTTP、不碰端口**。
 *
 * 与 `schedule.js` 同样的理由（docs/详细设计/14 §八）：Agent 就跑在平台进程树里，桌面版又是
 * `API_PORT=0`（真端口只写在 `runtime/listen.json`），让它 `curl` 一个随机端口纯属自找麻烦。
 * 这里直接写同一份 `runtime/jobs.json`，运行中的等待器在一个轮询周期内对账生效。
 *
 * 与 Scheduler 的分工：`schedule.js` 决定「什么时候开始一轮」，`job.js` 决定「什么时候结束、
 * 结束之后叫谁」。所以这里没有 cron。
 */
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileJobStateStore } from "../../engine/job/state.js";
import { FileJobStore } from "../../engine/job/store.js";
import { isProcessAlive, killProcessTree, removeJobLogs } from "../../engine/job/process.js";
import { signaledStatus } from "../../engine/job/signal.js";
import { isInFlightStatus } from "../../engine/job/types.js";
import type { JobStateStore, JobStore } from "../../engine/job/types.js";
import { validateJob } from "../../engine/job/validate.js";
import { JOB_TIME_KEYS, withLocalTimes } from "../../engine/time/display.js";
import { dataRootNotice, resolveDataLayout } from "../data-home.js";
import { resolveRepoRoot } from "../platform.js";
import { printAndExit } from "./output.js";

const USAGE = `Usage:
  node dist/common/server/cli/job.js add --agent <name> --session <id> --command "<cmd>" [--cwd <dir>] [--title "<text>"] [--expires-in 45m] [--instruction "<text>"] [--batch <id>] [--id <id>]
  node dist/common/server/cli/job.js add --agent <name> --session <id> [--file <path>] [--pid <n>] [--after 30m] [--hook] [...]
  node dist/common/server/cli/job.js list [--agent <name>]
  node dist/common/server/cli/job.js cancel <id>
  node dist/common/server/cli/job.js complete <id> [--exit-code <n>] [--note "<text>"]
  node dist/common/server/cli/job.js remove <id>

add（别名 wait）登记一条「跑完就叫我」的后台任务。两种登记方式：

1) 托管命令（推荐，跨平台）：--command "<cmd>" [--cwd <dir>]
   平台自己起进程、自己看退出码，进程一结束就把会话叫醒，不需要你在命令里做任何事。
   日志落在 runtime/jobs/<id>.log，醒来那一轮直接读它。

2) 自己跑、只登记个观察条件：
   --file <path>   该路径出现即满足（构建产物、done 标记文件）
   --pid <n>       该进程消失即满足（你自己 nohup 起的那条命令的 pid）
   --after 30m     注册后过这么久即满足（30s / 5m / 2h / 1d，纯数字=秒）
   --hook          只等任务自己敲饱（POST /api/jobs/<id>/complete，可选）

登记成功后，用自己的话告诉用户「已经放到后台跑、跑完我回来说」，别套固定话术；
job id 是内部凭据，不要念给用户（界面会显示后台任务数与状态）。
写入 runtime/jobs.json；运行中的平台在下一个对账周期（5s）内接管。
--expires-in 是兜底期限（缺省 30m）：到点仍没结束就终止进程并提醒一次。
--batch <id> 是给「协作派活的某一步自己起的观察任务」用的标记：带上它，界面就不把这条
再数一遍「后台 N 条任务在跑」——那一步已经在协作面板里了（同一个事实只说一遍）。
它只是显示标记，不改变这条任务怎么跑、什么时候叫醒会话。`;

interface Flags { [key: string]: string }

function parseFlags(argv: string[]): Flags {
  const out: Flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    out[key] = next && !next.startsWith("--") ? argv[(i += 1)]! : "true";
  }
  return out;
}

/** Job ids are UUIDs; accept a unique prefix like the schedule CLI does. */
async function resolveId(store: JobStore, ref: string): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const jobs = await store.list();
  if (jobs.some((job) => job.id === ref)) return { ok: true, id: ref };
  const matches = jobs.filter((job) => job.id.startsWith(ref));
  if (matches.length === 1) return { ok: true, id: matches[0]!.id };
  if (matches.length === 0) return { ok: false, reason: `no job matches: ${ref}` };
  return { ok: false, reason: `ambiguous id prefix "${ref}" (${matches.length} matches)` };
}

export interface JobCliDeps {
  store: JobStore;
  state: JobStateStore;
  /** Agent 工作区根：只用于「会话文件是否存在」这一条早失败检查，缺省则跳过。 */
  agentsRoot?: string;
  /** 托管任务的日志目录（`<runtime>/jobs`）：缺省则不删日志（老的调用点行为不变）。 */
  jobsDir?: string;
}

/**
 * The command body, decoupled from process/argv so tests can drive it with an in-memory store.
 * Returns the text to print; a string starting with "error:" means exit 1.
 */
export async function runJobCli(argv: string[], deps: JobCliDeps): Promise<string> {
  const command = argv[0] ?? "";
  const flags = parseFlags(argv.slice(1));
  const positional = argv[1] && !argv[1].startsWith("--") ? argv[1] : flags.id;

  switch (command) {
    case "list": {
      const [jobs, status] = await Promise.all([deps.store.list(flags.agent), deps.state.all()]);
      if (jobs.length === 0) return "no jobs";
      // 每条记录附一份本地写法（`createdAtLocal` 这类）：Agent 拿到 JSON 就能照拄时间，
      // 不必自己拿 UTC 换算（2026-11-17：`04:23:04Z` 被原样当成本地钟点报给用户）。
      return JSON.stringify(
        jobs.map((job) => withLocalTimes({ ...job, ...(status[job.id] ?? { phase: "pending" as const }) }, JOB_TIME_KEYS)),
        null,
        2,
      );
    }

    case "add":
    case "wait": {
      const result = validateJob({
        id: flags.id ?? randomUUID(),
        agent: flags.agent,
        sessionId: flags.session ?? flags["session-id"],
        title: flags.title,
        command: flags.command ? { run: flags.command, cwd: flags.cwd } : undefined,
        wait: { hook: flags.hook === "true", file: flags.file, pid: flags.pid, after: flags.after },
        instruction: flags.instruction,
        expiresIn: flags["expires-in"] ?? flags.expires,
        // 观察派活的某一步时带 --batch：协作面板已经在报这一步，角标不该再说一遍。
        batchId: flags.batch,
        origin: "agent",
      });
      if (!result.ok) return `error: ${result.reason}`;
      const job = result.job;

      // 早失败：sessionId 写错的话，到点才发现要静默得多——那时用户已经等了半小时。
      if (deps.agentsRoot) {
        const file = path.join(deps.agentsRoot, job.agent, "sessions", `${job.sessionId}.json`);
        if (existsSync(path.join(deps.agentsRoot, job.agent, "sessions")) && !existsSync(file)) {
          return `error: session not found for agent "${job.agent}": ${job.sessionId}\n(检查 --agent / --session；会话文件应在 ${file})`;
        }
      }

      try {
        await deps.store.create(job);
      } catch (error) {
        return `error: ${error instanceof Error ? error.message : String(error)}`;
      }
      // `set` 会整份覆盖：同 id 若有残留状态（终态、已敲钟），一次 add 就把它清空，
      // 重启后 `advanceManaged` 见 pending 无 pid 会把命令再跑一遍（第七轮 P3 高）。
      await deps.state.ensure(job.id, { phase: "pending" });
      return [
        `job=${job.id}`,
        JSON.stringify({ ...job, phase: "pending" }, null, 2),
        "the running platform picks it up within one reconcile cycle (5s); this id is internal — do not quote it to the user (the UI shows running jobs)",
      ].join("\n");
    }

    case "cancel": {
      if (!positional) return `error: cancel needs an id\n${USAGE}`;
      const found = await resolveId(deps.store, positional);
      if (!found.ok) return `error: ${found.reason}`;
      const job = await deps.store.get(found.id);
      // 与 HTTP 路由同一条理：转后台的命令在会话里跑着，平台不拥有它的进程。写「已取消」只是
      // 「不再汇报」——命令照跑、结果静默丢弃，而 `job-ops` 恰好推荐用它处理卡住的任务。
      if (job?.attached) {
        return `error: ${found.id} 是一条在会话里跑着的命令，平台不拥有它的进程：取消只会丢掉它的结果，命令会继续。要停它请在会话里中止那一轮。`;
      }
      // 锁内 CAS：CLI 是另一个进程，判定不能用手里这份快照。`unless` 挡住「结果已经在盘上、
      // 只是还没送达」的登记——把它改成 cancelled 就等于把那条结果永久丢弃
      // （第七轮 P1 阻塞：`job-ops` 恰好推荐用这条命令处理卡住的任务）。
      const next = await deps.state.transition(found.id, {
        from: ["pending", "running", "firing"],
        to: "cancelled",
        patch: { reason: "cancel" },
        unless: (status) => status.signaled !== true,
      });
      return JSON.stringify({ id: found.id, ...next }, null, 2);
    }

    case "complete": {
      // 「任务自己敲饱」的跨进程形态：桌面版端口随机、服务也可能正在重启，打钩方没把握把 HTTP 送到。
      // 标记落盘后，平台在下一个对账周期（5s）就会把会话叫醒——宁可晚 5 秒，不能丢。
      // 以前这条只写在注释里（`job.js complete` 被 5 处代码当成既有事实），实跑却是 unknown command。
      if (!positional) return `error: complete needs an id\n${USAGE}`;
      const found = await resolveId(deps.store, positional);
      if (!found.ok) return `error: ${found.reason}`;
      const job = await deps.store.get(found.id);
      if (!job) return `error: no job matches: ${found.id}`;
      if (job.attached) {
        return `error: ${found.id} 是一条在会话里跑着的命令，它的结束只由登记它的进程上报，CLI 不替它打钩。`;
      }
      const rawCode = flags["exit-code"] ?? flags.exitCode;
      const exitCode = rawCode === undefined ? undefined : Number(rawCode);
      if (exitCode !== undefined && !Number.isInteger(exitCode)) return `error: --exit-code must be an integer`;
      const note = flags.note;
      const next = await deps.state.update(found.id, (previous) => signaledStatus(previous, {
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(note && note !== "true" ? { note } : {}),
      }) ?? {});
      return JSON.stringify({ id: found.id, ...next }, null, 2);
    }

    case "remove": {
      if (!positional) return `error: remove needs an id\n${USAGE}`;
      const found = await resolveId(deps.store, positional);
      if (!found.ok) return `error: ${found.reason}`;
      const job = await deps.store.get(found.id);
      // 删定义对 attached 同样只是「删掉汇报，不删命令」：命令还在跑，用户却看不到它了。
      if (job?.attached) {
        return `error: ${found.id} 是一条在会话里跑着的命令，删掉登记只会丢掉它的结果；等它跑完或中止那一轮再删。`;
      }
      // 删一条正在跑的任务要**真的停**：以前只删定义，进程照跑，跑完那条叫醒还会响一次——
      // 定义已经不在，用户看到的是一条凭空冒出来的汇报（2026-11-07 review P2）。
      const status = await deps.state.get(found.id);
      if (!status.done && status.phase !== "cancelled" && status.phase !== "fired" && status.phase !== "failed") {
        if (status.pid && isProcessAlive(status.pid)) killProcessTree(status.pid);
        // `firedAt` = 「落定的时间」：保留期清理按它算（与 waiter.cancel 同一口径）。
        await deps.state.update(found.id, { phase: "cancelled", reason: "cancel", firedAt: new Date().toISOString() });
      }
      try {
        await deps.store.remove(found.id);
      } catch (error) {
        return `error: ${error instanceof Error ? error.message : String(error)}`;
      }
      const keep = (await deps.store.list()).map((job) => job.id);
      await deps.state.prune(keep, isInFlightStatus);
      // 日志跟定义一起删：否则 runtime/jobs/ 里留下再也找不到的孤儿日志（2026-11-07 review P2）。
      if (deps.jobsDir) removeJobLogs(deps.jobsDir, found.id);
      return `removed ${found.id}`;
    }

    default: {
      // 无参数与 --help/-h 是「问用法」，退 0；认不出的子命令必须退非零——否则 ad / lst 这类笔误
      // 在脚本和 Agent 眼里就是「成功」，本文件头注释承诺的「error: 前缀即退 1」也就落空了。
      if (!command || command === "--help" || command === "-h") return USAGE;
      return `error: unknown command: ${command}\n${USAGE}`;
    }
  }
}

async function main(): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const layout = resolveDataLayout(process.env, resolveRepoRoot(here));
  // 先说清楚读的是哪一份数据：否则「no jobs」会被当成「真的没有」（见 data-home.ts 的 dataRootNotice）。
  process.stderr.write(`${dataRootNotice(layout).join("\n")}\n`);
  const store = new FileJobStore(layout.runtimeRoot);
  const state = new FileJobStateStore(layout.runtimeRoot);
  const text = await runJobCli(process.argv.slice(2), { store, state, agentsRoot: layout.agentsRoot, jobsDir: path.join(layout.runtimeRoot, "jobs") });
  // 见 output.ts：process.exit() 不等 stdout 刷完，`job.js list | jq` 曾被砍在 65536 字节。
  printAndExit(text, text.startsWith("error:") ? 1 : 0);
}

// 只有作为入口直接运行时才连进程 I/O；被 import（测试）时什么都不做。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

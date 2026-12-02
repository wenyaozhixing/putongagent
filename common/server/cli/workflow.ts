/**
 * Workflow CLI — the entry an Agent reaches through its shell.
 *
 * Design §1/§2: the Agent decides whether to use a Workflow; this command runs the one it picked.
 * It delegates to the running platform server over HTTP rather than running in-process, so the
 * run owns ONE Session inside the server and the UI can watch it live over that Session's SSE.
 *
 * Usage (documented for Agents in `meta-agent/agent.md`):
 *   node dist/common/server/cli/workflow.js run --agent <name> --workflow <id> --goal "<goal>"
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { printAndExit } from "./output.js";

const USAGE = `Usage:
  node dist/common/server/cli/workflow.js run --agent <name> --workflow <id> --goal "<goal>" [options]
  node dist/common/server/cli/workflow.js approve --session <id> --unit <unitId> [--reject] [options]

Run options:
  --agent <name>            Agent that owns the Workflow (required)
  --workflow <id>           Workflow directory under the Agent's workflows/ (required)
  --goal "<text>"           Goal for this run (required)
  --success-criteria "a;b"  Optional success criteria, split on ';'
  --session <id>            Continue a previous run's Session instead of starting a new one
  --runtime <name>          Runtime for the Session this run STARTS (default: Agent's runtime.yaml)
  --model <ref>             Model for that Session, e.g. connection:<id>:<model> (same default)
  --permissions <preset>    read-only | workspace-write | danger-full-access (same default)
  --repo-root <path>        Repository/workdir this run operates on (default: the Agent's workspace).
                            Platform self-development points this at the platform source checkout, so
                            the run's command steps and git_commit act on THAT repo.
  --from <unit>             Start at this unit instead of the workflow's first (fresh runs only).
                            E.g. --from review to re-run verification + review + commit only.
  --api <url>               Platform base URL (default: $PROTO_AGENT_API_BASE or $API_BASE_URL or http://127.0.0.1:$API_PORT or :8091)

  --runtime / --model / --permissions apply only when the run STARTS a Session: passing them beside
  --session is an error, because that Session already owns its Runtime and model. Omitted values fall
  back to the Agent's runtime.yaml, then the platform default. --permissions may narrow the new
  Session but never widen it past what the Agent already has, and it never changes approval.

Approve options (records a HUMAN decision on a run's human gate, then continues it):
  --session <id>            The blocked run's Session id (required)
  --unit <unitId>           The gate's unit (defaults to the run's blocked unit)
  --paths "a;b"             Paths the commit may stage — required to approve a run that will commit
  --reject                  Reject instead of approving (aborts the run)
  --reason "<text>"         Why, recorded with the decision

The run streams into the Agent's Session, so it is visible live in the UI. On completion the result
is printed as JSON ({ "status", "sessionId", "currentUnit", "variables", "runDir", "lastError" }).
Exit code is 0 when the Workflow passed, 1 otherwise, 2 when it is waiting for human approval.
`;

interface Args {
  command?: string;
  agent?: string;
  workflow?: string;
  goal?: string;
  session?: string;
  successCriteria?: string[];
  api?: string;
  runtime?: string;
  model?: string;
  permissions?: string;
  repoRoot?: string;
  from?: string;
  unit?: string;
  paths?: string[];
  reject?: boolean;
  reason?: string;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { help: false };
  args.command = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined;
  const rest = args.command ? argv.slice(1) : argv;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    const next = (): string => {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
      index += 1;
      return value;
    };
    switch (token) {
      case "--help": case "-h": args.help = true; break;
      case "--agent": args.agent = next(); break;
      case "--workflow": args.workflow = next(); break;
      case "--goal": args.goal = next(); break;
      case "--session": args.session = next(); break;
      case "--api": args.api = next(); break;
      case "--success-criteria": args.successCriteria = next().split(";").map((item) => item.trim()).filter(Boolean); break;
      case "--runtime": args.runtime = next(); break;
      case "--model": args.model = next(); break;
      case "--permissions": args.permissions = next(); break;
      case "--repo-root": args.repoRoot = next(); break;
      case "--from": args.from = next(); break;
      case "--unit": args.unit = next(); break;
      case "--paths": args.paths = next().split(";").map((item) => item.trim()).filter(Boolean); break;
      case "--reject": args.reject = true; break;
      case "--reason": args.reason = next(); break;
      default: throw new Error(`Unknown argument: ${token}`);
    }
  }
  // These describe the Session this command STARTS. Accepting them anywhere else and then not reading
  // them would let an operator believe a run was constrained when it was not.
  if ((args.runtime || args.model || args.permissions) && (args.command === "approve" || args.session)) {
    throw new Error("--runtime/--model/--permissions apply only when the run starts a Session: `approve` continues one, and --session reuses one, that already owns its Runtime and model");
  }
  return args;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try { return (await response.json()) as Record<string, unknown>; } catch { return {}; }
}

export interface RunPoll {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

/** 轮询循环碰到的外部世界：注入进来，测试就不必起服务器、也不必让它真退出。 */
export interface RunWatchIo {
  poll(sessionId: string): Promise<RunPoll>;
  sleep(ms: number): Promise<void>;
  /** 先刷完 stdout 再退出（见 output.ts）：`console.log` + `process.exit` 在管道里会被 64KB 缓冲砍断。 */
  print(text: string, code: number): void;
  fail(text: string, code: number): void;
}

const RUN_POLL_INTERVAL_MS = 1500;

interface RunView {
  done?: boolean;
  status?: string;
  blockedUnit?: string;
  error?: string;
  result?: { status?: string };
}

/**
 * Poll a run to a terminal state. A `blocked` run stops here — deciding it belongs to the caller.
 *
 * 「服务器不再认识这个 run」也是终态：`workflow/runs.ts` 的注册表只在内存里，重启就丢在途 run，
 * 200 条上限（MAX_RECORDS）还会淘汰旧记录，两种情况下 `routes/assets.ts` 都回 404。
 * 继续重试是调用方唯一无法与「还在跑」区分开的结果——实测（假 404 API + 真 CLI）连打 8 次 404，
 * 命令挂到被外部超时杀掉，stdout 空、退出码从不出现。
 */
export async function watchRun(io: RunWatchIo, sessionId: string, intervalMs = RUN_POLL_INTERVAL_MS): Promise<void> {
  for (;;) {
    const polled = await io.poll(sessionId);
    const run = polled.body.data as RunView | undefined;
    if (!polled.ok) {
      const detail = typeof polled.body.error === "string" ? `（${polled.body.error}）` : "";
      io.fail(
        `workflow run ${sessionId} is no longer tracked by the server${detail} — the platform restarted or the record was pruned, so its outcome is unknown; the Session is still listed in the UI`,
        1,
      );
      return;
    }
    if (!run) {
      io.fail(`server returned no run data for session ${sessionId} — nothing to wait for`, 1);
      return;
    }
    // Parked on a human gate: report the pending unit and exit 2, so the caller can decide it.
    if (run.status === "blocked") {
      io.print(JSON.stringify({ status: "blocked", sessionId, blockedUnit: run.blockedUnit }, null, 2), 2);
      return;
    }
    if (run.done) {
      if (run.error) {
        io.fail(`workflow run failed: ${run.error}`, 1);
        return;
      }
      io.print(JSON.stringify(run.result, null, 2), run.result?.status === "passed" ? 0 : 1);
      return;
    }
    await io.sleep(intervalMs);
  }
}

/** 真的进程 io：HTTP 打平台，成功结果走 printAndExit，失败走 stderr + exit。 */
export function processRunIo(base: string): RunWatchIo {
  return {
    poll: async (sessionId) => {
      const response = await fetch(`${base}/api/workflows/runs/${encodeURIComponent(sessionId)}`);
      return { ok: response.ok, status: response.status, body: await readJson(response) };
    },
    sleep,
    print: (text, code) => printAndExit(text, code),
    fail: (text, code) => { console.error(text); process.exit(code); },
  };
}

async function awaitRun(base: string, sessionId: string): Promise<void> {
  await watchRun(processRunIo(base), sessionId);
}

async function runWorkflowCli(args: Args, base: string): Promise<void> {
  if (!args.agent || !args.workflow || !args.goal) {
    console.error("--agent, --workflow and --goal are required");
    console.error(USAGE);
    process.exit(2);
    return;
  }
  const startUrl = `${base}/api/agents/${encodeURIComponent(args.agent)}/workflows/${encodeURIComponent(args.workflow)}/run`;
  // Flags only. The Agent's runtime.yaml is resolved server-side when nothing is sent, and nothing
  // in the repository ever exports a PLATFORM_* variable to this shell, so that fallback would only
  // ever have been decoration.
  const runtime = args.runtime;
  const model = args.model;
  const preset = args.permissions;
  const sessionConfig = {
    ...(runtime ? { runtime } : {}),
    ...(model ? { model } : {}),
    // A preset name, not a permission config: `approval` is the platform's to set.
    ...(preset ? { permissions: preset } : {}),
  };
  const started = await fetch(startUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal: args.goal, ...(args.session ? { sessionId: args.session } : {}), ...(args.successCriteria ? { successCriteria: args.successCriteria } : {}), ...(args.repoRoot ? { repoRoot: args.repoRoot } : {}), ...(args.from ? { from: args.from } : {}), ...sessionConfig }),
  });
  const startBody = await readJson(started);
  if (!started.ok) {
    console.error(`Failed to start workflow (${started.status}):`, JSON.stringify(startBody));
    process.exit(1);
    return;
  }
  const sessionId = (startBody.data as { sessionId?: string } | undefined)?.sessionId;
  if (!sessionId) {
    console.error("Server did not return a sessionId:", JSON.stringify(startBody));
    process.exit(1);
    return;
  }
  // Report these as what they are — a request. The server clamps the preset and may substitute the
  // model, so claiming the run is "on" them would be a statement this process cannot make.
  const requested = [
    runtime ? `runtime ${runtime}` : "",
    model ? `model ${model}` : "",
    preset ? `permissions ${preset}` : "",
  ].filter(Boolean).join(" · ");
  process.stderr.write(`workflow ${args.workflow} started (session ${sessionId})${args.session || !requested ? "" : ` — requested ${requested}`} — watch it live in the UI\n`);
  await awaitRun(base, sessionId);
}

/** Records a human decision on a blocked run, then continues it. */
async function approveWorkflowCli(args: Args, base: string): Promise<void> {
  if (!args.session) {
    console.error("--session is required to approve");
    console.error(USAGE);
    process.exit(2);
    return;
  }
  const url = `${base}/api/workflows/runs/${encodeURIComponent(args.session)}/approve`;
  const decided = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ unitId: args.unit, decision: args.reject ? "reject" : "approve", reason: args.reason, paths: args.paths }),
  });
  const body = await readJson(decided);
  if (!decided.ok) {
    console.error(`Failed to record decision (${decided.status}):`, JSON.stringify(body));
    process.exit(1);
    return;
  }
  process.stderr.write(`decision recorded for session ${args.session} — continuing\n`);
  await awaitRun(base, args.session);
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exit(2);
    return;
  }
  if (args.help || (args.command !== "run" && args.command !== "approve")) {
    console.log(USAGE);
    process.exit(args.help ? 0 : 2);
    return;
  }

  // 平台注入的 `PROTO_AGENT_API_BASE` 优先于 `API_BASE_URL` / `API_PORT`：桌面版 `API_PORT=0`，真端口只有
  // listen 之后才知道，而这一条是平台自己发布给 Agent 的（`common/server/main.ts` 的 listen 回调）——
  // Agent 继承了它，CLI 却只认 `API_PORT`，于是「技能里按注入值写」的调用会连到一个不存在的端口上。
  const base = (args.api ?? process.env.PROTO_AGENT_API_BASE ?? process.env.API_BASE_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 8091}`).replace(/\/$/, "");
  if (args.command === "approve") await approveWorkflowCli(args, base);
  else await runWorkflowCli(args, base);
}

// 只有作为入口直接运行时才连进程 I/O；被 import（测试）时什么都不做。与另三个 CLI 同款守卫。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error("Workflow run failed:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

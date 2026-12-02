/**
 * Schedule CLI — Agent 管理定时任务的入口，**不走 HTTP、不碰端口**。
 *
 * 为什么要它（docs/详细设计/14 §八）：Agent 就跑在平台进程树里，要改的是同进程的领域状态，却被迫
 * `curl` 一个随机端口 —— 桌面版是 `API_PORT=0`，真端口只写在 `runtime/listen.json`，而没人告诉它。
 * 既然 Agent 在调度这件事里只做"管理"（不参与执行），它就不需要"被够得着"：直接写同一份
 * `schedules.json`，运行中的调度器在一个轮询周期内对账生效。
 *
 * 不含 `run`：立即执行要在运行中的平台里起一个 Session，属 UI/API 的职责，CLI 不连平台。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileScheduleStateStore } from "../../engine/schedule/state.js";
import { FileScheduleStore } from "../../engine/schedule/store.js";
import type { ScheduleStateStore, ScheduleStore } from "../../engine/schedule/types.js";
import { validateDefinition } from "../../engine/schedule/validate.js";
import { SCHEDULE_TIME_KEYS, withLocalTimes } from "../../engine/time/display.js";
import { dataRootNotice, resolveDataLayout } from "../data-home.js";
import { resolveRepoRoot } from "../platform.js";
import { printAndExit } from "./output.js";

const USAGE = `Usage:
  node dist/common/server/cli/schedule.js list [--agent <name>]
  node dist/common/server/cli/schedule.js add --agent <name> --cron "<expr>" --prompt "<text>" [--timezone <tz>] [--runtime <id>] [--model <id>] [--session-mode new|reuse] [--max-runs <n>] [--enabled false] [--id <id>]
  node dist/common/server/cli/schedule.js update <id> [--agent <name>] [--cron "<expr>"] [--prompt "<text>"] [--timezone <tz>] [--runtime <id>] [--model <id>] [--session-mode new|reuse] [--max-runs <n>] [--enabled false]
  node dist/common/server/cli/schedule.js reset-count <id>
  node dist/common/server/cli/schedule.js remove <id>

--session-mode defaults to new (each trigger gets a fresh conversation); --max-runs 0 (默认) 表示不限制。

<id> may be a unique id prefix. Writes runtime/schedules.json; the running scheduler picks it up
within one reconcile cycle. "run now" is deliberately absent — it starts a Session inside the running
platform, so it lives in the UI/API.`;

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

/** Resolve a full id from an exact id or a unique prefix. */
async function resolveId(store: ScheduleStore, ref: string): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const defs = await store.list();
  if (defs.some((def) => def.id === ref)) return { ok: true, id: ref };
  const matches = defs.filter((def) => def.id.startsWith(ref));
  if (matches.length === 1) return { ok: true, id: matches[0]!.id };
  if (matches.length === 0) return { ok: false, reason: `no schedule matches: ${ref}` };
  return { ok: false, reason: `ambiguous id prefix "${ref}" (${matches.length} matches)` };
}

/**
 * The command body, decoupled from process/argv so tests can drive it with an in-memory store and
 * assert on the returned text. Returns the text to print; a string starting with "error:" means exit 1.
 */
export async function runScheduleCli(argv: string[], deps: { store: ScheduleStore; state: ScheduleStateStore }): Promise<string> {
  const command = argv[0] ?? "";
  const flags = parseFlags(argv.slice(1));
  const positional = argv[1] && !argv[1].startsWith("--") ? argv[1] : flags.id;

  switch (command) {
    case "list": {
      const defs = await deps.store.list(flags.agent);
      const status = await deps.state.all();
      if (defs.length === 0) return "no schedules";
      // 同 `job.js list`：`nextRunAt` / `lastRunAt` 是 UTC，附一份本地写法就不必自己换算。
      return JSON.stringify(
        defs.map((def) => withLocalTimes({ ...def, ...(status[def.id] ?? {}) }, SCHEDULE_TIME_KEYS)),
        null,
        2,
      );
    }

    case "add": {
      const result = validateDefinition({
        id: flags.id ?? randomUUID(),
        agent: flags.agent,
        schedule: flags.cron,
        prompt: flags.prompt,
        timezone: flags.timezone,
        runtime: flags.runtime,
        model: flags.model,
        sessionMode: flags["session-mode"],
        maxRuns: flags["max-runs"],
        // `--enabled false` 是字符串，原样传下去会被 validate 当成非 false（= 启用）。
        // 和 update 用同一条换算，两个写入口才不会各有各的理解。
        enabled: flags.enabled === undefined ? undefined : flags.enabled !== "false",
      });
      if (!result.ok) return `error: ${result.reason}`;
      try {
        await deps.store.create(result.task);
      } catch (error) {
        return `error: ${error instanceof Error ? error.message : String(error)}`;
      }
      return JSON.stringify(result.task, null, 2);
    }

    case "update": {
      if (!positional) return `error: update needs an id\n${USAGE}`;
      const found = await resolveId(deps.store, positional);
      if (!found.ok) return `error: ${found.reason}`;
      const existing = await deps.store.get(found.id);
      if (!existing) return `error: schedule not found: ${found.id}`;

      const merged: Record<string, unknown> = { ...existing };
      const touched: string[] = [];

      // `--cron` is the documented flag and matches `add`; `--schedule` is the definition's own field
      // name, kept as a legacy alias (it used to be the only accepted one).
      const cron = flags.cron ?? flags.schedule;
      if (typeof cron === "string") {
        merged.schedule = cron;
        touched.push("--cron");
      }
      for (const key of ["agent", "prompt", "timezone", "runtime", "model"] as const) {
        if (typeof flags[key] === "string") {
          merged[key] = flags[key];
          touched.push(`--${key}`);
        }
      }
      if (typeof flags["session-mode"] === "string") {
        merged.sessionMode = flags["session-mode"];
        touched.push("--session-mode");
      }
      // `--max-runs 0` = 取消限制（validate 会把 0/空归成「无上限」）。
      if (typeof flags["max-runs"] === "string") {
        merged.maxRuns = flags["max-runs"];
        touched.push("--max-runs");
      }
      if (typeof flags.enabled === "string") {
        merged.enabled = flags.enabled !== "false";
        touched.push("--enabled");
      }

      // Without this, a typo'd or unknown flag (e.g. the old help text said `--cron` while the code
      // only read `--schedule`) returns success while changing nothing.
      if (touched.length === 0) {
        return `error: update needs at least one field to change (--cron, --prompt, --timezone, --runtime, --model, --session-mode, --max-runs, --enabled)\n${USAGE}`;
      }

      const result = validateDefinition(merged);
      if (!result.ok) return `error: ${result.reason}`;
      await deps.store.update(result.task);
      return JSON.stringify(result.task, null, 2);
    }

    case "reset-count": {
      if (!positional) return `error: reset-count needs an id\n${USAGE}`;
      const found = await resolveId(deps.store, positional);
      if (!found.ok) return `error: ${found.reason}`;
      const def = await deps.store.get(found.id);
      if (!def) return `error: schedule not found: ${found.id}`;
      await deps.state.set(found.id, { ...(await deps.state.get(found.id)), runCount: 0 });
      return JSON.stringify({ ...def, ...(await deps.state.get(found.id)) }, null, 2);
    }

    case "remove": {
      if (!positional) return `error: remove needs an id\n${USAGE}`;
      const found = await resolveId(deps.store, positional);
      if (!found.ok) return `error: ${found.reason}`;
      try {
        await deps.store.remove(found.id);
      } catch (error) {
        return `error: ${error instanceof Error ? error.message : String(error)}`;
      }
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
  // 见 job.ts 同一处：先说明读的是哪一份数据，别让「no schedules」被当成真的没有。
  process.stderr.write(`${dataRootNotice(layout).join("\n")}\n`);
  const store = new FileScheduleStore(layout.runtimeRoot);
  const state = new FileScheduleStateStore(layout.runtimeRoot);
  const text = await runScheduleCli(process.argv.slice(2), { store, state });
  // 见 output.ts：process.exit() 不等 stdout 刷完，管道下 64KB 之外的内容会被砍掉。
  printAndExit(text, text.startsWith("error:") ? 1 : 0);
}

// 只有作为入口直接运行时才连进程 I/O；被 import（测试）时什么都不做。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

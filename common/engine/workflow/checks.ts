import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { platform } from "../../../platforms/index.js";
import { AgentWorkspace } from "../agent/workspace.js";
import { GitRepository } from "../storage/git.js";

/**
 * 平台自带的检查器（工作流 v3.1 §5）：`platform check <name>`。
 *
 * 这些是平台**唯一**能自己出证据的判定来源——退出码归平台所有，模型伪造不了。以前它们是流程里
 * 拼错的魔法字符串（`check: asset_valid`），写错一个字母就被悄悄降级成「模型自己判」，所以现在
 * 统一收成一条真命令：名字不认识就报错，不会静默换成 AI 判定。
 *
 * 全部用 Node 实现、不拼 shell 字符串，Windows 上也能跑（设计 §6）。
 */

export interface CheckContext {
  /** 这一步的 Git 根：Agent 工作区，或平台自开发 run 的平台检出。 */
  gitRoot: string;
  /** 接受检查的 Agent 工作区（资产校验读的是它）。 */
  agentRoot: string;
  /** run 开始时的提交，`revision_created` 拿它比对。 */
  baseRevision: string;
  /** 本步落盘产出的绝对路径（`step_artifact` 读它）。 */
  stepArtifact?: string;
  /** 本步声明的 outputs，相对 `artifactDir`。 */
  outputs?: string[];
  /** outputs 的解析根（本次 run 的产出目录）。 */
  artifactDir?: string;
}

export interface CheckOutcome {
  ok: boolean;
  output: string;
}

export type PlatformCheck = (context: CheckContext) => Promise<CheckOutcome>;

const pass = (output: string): CheckOutcome => ({ ok: true, output });
const fail = (output: string): CheckOutcome => ({ ok: false, output });

/** 平台自己跑一次验证给的时间上限：够一次全量测试，又不至于让一个挂死的命令占住整轮。 */
const VERIFY_TIMEOUT_MS = 900_000;

export const PLATFORM_CHECKS: Record<string, PlatformCheck> = {
  async agent_assets_changed(context) {
    const { clean, output } = await new GitRepository(context.gitRoot).status();
    if (clean) return fail("agent workspace has no changes");
    return pass(`${output.trim().split("\n").length} path(s) changed`);
  },
  /**
   * 同一个检查，为「跑的是平台检出而不是 Agent 工作区」命名：平台自开发 run 里
   * `agent_assets_changed` 会说「agent workspace has no changes」，而改的明明是平台源码。
   */
  async repo_changed(context) {
    const { clean, output } = await new GitRepository(context.gitRoot).status();
    if (clean) return fail("the run's repository has no changes");
    return pass(`${output.trim().split("\n").length} path(s) changed`);
  },
  /**
   * 开跑前的门槛：工作报告必须是干净的。
   *
   * 以前这里是流程里的一个命令节点（`git status --porcelain`），脏树上它也退 0，于是这条
   * 「前置检查」永远 PASS——一条假检查比没有更贵，它让人以为有人拦过。同理
   * `test -z "$(git status --porcelain)"` 在 Windows 上根本跑不起来，所以做成平台侧检查。
   */
  async repo_clean(context) {
    const { clean, output } = await new GitRepository(context.gitRoot).status();
    if (clean) return pass("工作区干净");
    const shown = output.trim().split("\n").slice(0, 10).join(" | ");
    return fail(`工作区有未提交改动，本轮不启动（先交给人类处理）：${shown}`);
  },
  /** 「用 Skill 的步骤必须交出文件」：平台自己读那个文件，不问模型。 */
  async step_artifact(context) {
    const file = context.stepArtifact;
    if (!file) return fail("这一步没有可读的产出文件路径（run 没有 artifactDir）");
    const text = await readFile(file, "utf8").catch(() => "");
    if (!text.trim()) return fail(`这一步没有落盘结构化产出：${file}`);
    return pass(`${file}（${text.trim().length} 字符）`);
  },
  async asset_valid(context) {
    try {
      await new AgentWorkspace(context.agentRoot).validate();
      return pass("agent workspace valid");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
  /**
   * 真跑这个仓库自己的验证命令（typecheck / test），由平台执行、平台判读退出码。
   *
   * 别的检查都是读 Agent 自己写的工件，一个跑不过的改动也能写出漂亮的记录；这一条是唯一
   * 由平台自己出证据的绿灯，也是「验证」这一步存在的意义。没有 `package.json` 的仓库
   * （Agent 资产工作区）退化成资产校验——那里本来也没有测试可跑。
   */
  async tests_pass(context) {
    return runVerification(context);
  },
  async revision_created(context) {
    const current = await new GitRepository(context.gitRoot).currentRevision();
    if (current === context.baseRevision) return fail(`revision unchanged (${current.slice(0, 7)})`);
    return pass(current.slice(0, 7));
  },
};

/** 平台检查器的名字清单，报错时用来提示「你到底能写哪些」。 */
export function platformCheckNames(): string[] {
  return Object.keys(PLATFORM_CHECKS).sort();
}

/** 跑一个平台检查器。名字不认识就是失败——绝不退化成「让模型判一下」。 */
export async function runPlatformCheck(name: string, context: CheckContext): Promise<CheckOutcome> {
  const check = PLATFORM_CHECKS[name];
  if (!check) return fail(`未知的平台检查器：platform check ${name}（可用：${platformCheckNames().join(", ")}）`);
  try {
    const outcome = await check(context);
    return { ok: outcome.ok, output: outcome.output };
  } catch (error) {
    return fail(`platform check ${name} 出错：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 哪些 package.json 脚本算「验证」。纯函数，Workflow 想加自己的验证只要在同名脚本里实现。
 */
export function verificationScripts(scripts: Record<string, unknown> | undefined): string[] {
  return ["typecheck", "test"].filter((name) => typeof scripts?.[name] === "string" && String(scripts[name]).trim().length > 0);
}

/**
 * `tests_pass` 的实现：按顺序跑 typecheck → test，任一失败就带着尾部输出 FAIL。
 *
 * PATH 里先放当前进程的 node 目录：这台机器上 `/usr/bin/node` 是旧的，`npm run` 会用错版本把
 * 一个本来绿的类型检查跑成红的——那是最难排查的一类假失败。
 */
async function runVerification(context: CheckContext): Promise<CheckOutcome> {
  const raw = await readFile(path.join(context.gitRoot, "package.json"), "utf8").catch(() => "");
  if (!raw.trim()) {
    try {
      await new AgentWorkspace(context.agentRoot).validate();
      return pass("仓库没有 package.json：Agent 资产校验通过");
    } catch (error) {
      return fail(`仓库没有 package.json，且资产校验失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let scripts: Record<string, unknown> | undefined;
  try {
    scripts = (JSON.parse(raw) as { scripts?: Record<string, unknown> }).scripts;
  } catch (error) {
    return fail(`package.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  const names = verificationScripts(scripts);
  if (!names.length) return fail("package.json 没有 typecheck / test 脚本，这一步无法验证");
  const done: string[] = [];
  for (const name of names) {
    const run = await runNpmScript(context.gitRoot, name);
    if (!run.ok) return fail(`npm run ${name} 失败 — ${run.output.slice(-1200)}`);
    done.push(name);
  }
  return pass(`${done.join(" + ")} 通过`);
}

async function runNpmScript(cwd: string, name: string): Promise<{ ok: boolean; output: string }> {
  // 脚本名来自仓库 `package.json`，仍按平台规则加引号：引号规则只在平台层有一份。
  const shell = platform.shellCommand(`npm run ${platform.quoteShellArg(name)}`);
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` };
  return new Promise((resolve) => {
    const child = spawn(shell.command, shell.args, { cwd, ...platform.childSpawnOptions(), env });
    let output = "";
    const timer = setTimeout(() => {
      platform.killTree(child, "SIGKILL");
      resolve({ ok: false, output: `超时（${VERIFY_TIMEOUT_MS / 1000}s）\n${output}` });
    }, VERIFY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.once("error", (error) => { clearTimeout(timer); resolve({ ok: false, output: error.message }); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, output }); });
  });
}

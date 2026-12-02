import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { platform, type CliInvocation } from "../../platforms/index.js";
import { probeVersion } from "../engine/runtime/claude-diagnose.js";
import { RuntimeCommandStore, commandScanDirs, findExecutableOnPath, locateRuntimeCommand, type RuntimeCommandOverrides } from "../engine/runtime/commands.js";
import { SDK_SCRIPT_EXTENSIONS, resolveSdkExecutable } from "../engine/runtime/sdk-executable.js";
import { findInstalledCommand, getInstallSpec, installDirectory, type RuntimeInstallSpec } from "../engine/runtime/provider-factory.js";

/**
 * 运行时的**按需安装**状态（目前只有 `claude-acp`）。
 *
 * 设计口径：标准安装包**不预装** `@agentclientprotocol/claude-agent-acp`（约 70MB），安装包里也不带它。
 * 用户点「接入」时，这里把包下载到 `<runtimeRoot>/deps/<directory>`；装完 `findInstalledCommand()`
 * 立刻能查到，适配器下一次 `healthCheck()` 就变绿——**不需要重启平台**。
 *
 * 例外：Windows 精简包可以用 `--with-claude-acp` 把同一个包装进 `<安装目录>/deps`（见
 * common/desktop/lite/build.mjs）；那种包开箱就有驱动，用户不需要再点「接入」。
 *
 * 状态只活在进程内：一次失败不会永久拦住用户（重启后可重试），也不会假装装好了——真正的
 * "装没装"以磁盘上的可执行文件为准，状态只负责回答"现在在干什么 / 上次为什么失败"。
 */
export interface RuntimeInstallStatus {
  /** npm 包名。 */
  package: string;
  version: string;
  /**
   * `available` = 前置条件齐、可以装；`installing` = 正在装；`failed` = 试过了、失败了（`error` 说明原因）；
   * `blocked` = **现在点也一定失败**：前置条件不在（本机没有 npm，或没装它驱动的那个 CLI）。
   *
   * `blocked` 与 `failed` 必须分开：把 "本机没有 claude" 也显示成「安装失败 + 重试接入」，用户就会
   * 反复点一个注定失败的按钮（这正是 0.1.41 在 Windows 精简包上的实际表现）。
   */
  state: "available" | "installing" | "failed" | "blocked";
  error?: string;
  /** `state = "blocked"` 时：缺的是哪一样、为什么、下一步该怎么办。 */
  blockedBy?: RuntimeInstallBlocker;
  /**
   * 平台扫到的前置命令（`claude`）在哪里。**扫不到时 `path` 缺省**——界面在这一项上说“没扫到”，
   * 而不是装作没有这个运行时（设置页要能回答“用户到底装了没装”）。
   */
  prerequisite?: RuntimePrerequisiteInfo;
}

/** 「接入」前置命令（驱动背后那个用户自己的 CLI）的定位结果。 */
export interface RuntimePrerequisiteInfo {
  /** 前置命令名（`claude`）。 */
  command: string;
  /** 平台认到的那个文件；没扫到就是 `undefined`。 */
  path?: string;
}

export interface RuntimeInstallBlocker {
  /** 缺的那条命令（`npm` / `claude`）。 */
  missing: string;
  /** 给用户看的完整原因与下一步。 */
  message: string;
}

type RunInstall = (name: string, spec: RuntimeInstallSpec, directory: string) => Promise<void>;

export interface InstallerOptions {
  runtimeRoot: string;
  onChange?: () => void;
  run?: RunInstall;
  /** 前置命令怎么解析（测试可注入）；缺省 = 设置里的路径 → `RUNTIME_*_COMMAND` → PATH。 */
  resolveCommand?: (command: string, envVar?: string) => string | undefined;
  /** npm 在哪（测试可注入）；缺省见 {@link resolveNpm}。 */
  resolveNpm?: () => string | undefined;
}

export class RuntimeInstaller {
  private readonly states = new Map<string, { state: "installing" } | { state: "failed"; error: string }>();
  private readonly run: RunInstall;
  private readonly resolveCommand: (command: string, envVar?: string) => string | undefined;
  private readonly resolveNpm: () => string | undefined;

  constructor(private readonly options: InstallerOptions) {
    this.run = options.run ?? ((name, spec, directory) => this.runNpm(name, spec, directory));
    this.resolveCommand = options.resolveCommand ?? ((command, envVar) => resolvePrerequisite(options.runtimeRoot, command, envVar));
    this.resolveNpm = options.resolveNpm ?? resolveNpm;
  }

  /**
   * 注册「安装最终失败」的监听器（路由工厂用它把现场交给元智能体）。
   *
   * 失败已经是定论（已经重试过、且没有可点的下一步）：这时最贵的不是那次 npm，而是用户盯着
   * 「接入失败」四个字不知道该干什么。写成可注册而不是只在构造参数里，是因为**接线的人不一定是
   * 创建它的人**（路由工厂可能拿到一个注入的 installer）；监听器里的异常一律吞掉——
   * 它不能把一个已经失败的安装变成崩溃。
   */
  onFailure(listener: (name: string, error: string) => void): void {
    this.failureListener = listener;
  }

  private failureListener?: (name: string, error: string) => void;

  /** 这个运行时能不能由平台安装；不能则 `undefined`。 */
  status(name: string): RuntimeInstallStatus | undefined {
    const spec = getInstallSpec(name);
    if (!spec) return undefined;
    const base = this.describe(spec);
    const current = this.states.get(name);
    if (current?.state === "installing") return { ...base, state: "installing" };
    // 前置条件优先于「上次失败」：用户把 claude 卸载了、或换到另一台机器上，"失败记录 + 重试"
    // 只会误导他再点一次。真话是"现在装不了"。
    const blocker = this.blocker(spec);
    if (blocker) return { ...base, state: "blocked", blockedBy: blocker };
    if (current?.state === "failed") return { ...base, state: "failed", error: current.error };
    return { ...base, state: "available" };
  }

  /**
   * 开始安装。**立即返回**：HTTP 请求不该被一次 npm install 拖住，界面靠轮询 `status()` 看进度。
   * 重复点击不会起第二个 npm——已经在装就直接返回当前状态；前置条件不满足时不跑 npm，直接回 `blocked`。
   */
  install(name: string): RuntimeInstallStatus | undefined {
    const spec = getInstallSpec(name);
    if (!spec) return undefined;
    if (this.states.get(name)?.state === "installing") return this.status(name);
    const blocker = this.blocker(spec);
    if (blocker) return { ...this.describe(spec), state: "blocked", blockedBy: blocker };
    this.states.set(name, { state: "installing" });
    const directory = installDirectory(this.options.runtimeRoot, name, spec);
    void this.run(name, spec, directory)
      .then(() => {
        // 退出码 0 还不够：没有可执行文件的“成功”等于没装。以磁盘为准。
        const command = findInstalledCommand(this.options.runtimeRoot, name, spec);
        if (!command) throw new Error(`安装完成但找不到可执行文件：${path.join(directory, "node_modules", ".bin", spec.bin)}`);
        this.states.delete(name);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.states.set(name, { state: "failed", error: message });
        // 交出去之前先把状态写好：元智能体那边可能立刻回查 `/runtimes`，它该看到的是失败现场。
        try { this.failureListener?.(name, message); } catch { /* 钩子不能把失败变成崩溃 */ }
      })
      .finally(() => this.options.onChange?.());
    return this.status(name);
  }

  /** 状态里那几项不随安装进度变化的东西（包名/版本/前置命令定位）。 */
  private describe(spec: RuntimeInstallSpec): Pick<RuntimeInstallStatus, "package" | "version" | "prerequisite"> {
    return {
      package: spec.package,
      version: spec.version,
      ...(spec.requires ? { prerequisite: { command: spec.requires.command, path: this.resolveCommand(spec.requires.command, spec.requires.envVar) } } : {}),
    };
  }

  /** 前置条件是否齐（齐则 `undefined`）；不跑任何子进程，所以可以随便问。 */
  private blocker(spec: RuntimeInstallSpec): RuntimeInstallBlocker | undefined {
    const requires = spec.requires;
    if (requires && !this.resolveCommand(requires.command, requires.envVar)) {
      return {
        missing: requires.command,
        message: `${requires.message}：本机没有找到 \`${requires.command}\`。先把它装好（装好后再回来点「接入」），或者在「设置 → 运行时」填它的绝对路径。`,
      };
    }
    if (!this.resolveNpm()) {
      return {
        missing: "npm",
        message: `本机没有 npm，平台没法下载 ${spec.package}。装一个 Node.js（含 npm）后重试；也可以自己装好 ${spec.package} 后把它填进「设置 → 运行时」。`,
      };
    }
    return undefined;
  }

  private async runNpm(name: string, spec: RuntimeInstallSpec, directory: string): Promise<void> {
    if (!this.options.runtimeRoot) throw new Error("这个实例没有数据根信息，无法确定安装到哪里");
    const npm = this.resolveNpm();
    if (!npm) throw new Error("找不到 npm：请先安装 Node.js（含 npm）后重试；也可以手动装好 " + spec.package + " 并在「设置 → 运行时」填入可执行文件的绝对路径。");
    mkdirSync(directory, { recursive: true });
    const invocation = platform.cliInvocation(npm);
    // `--omit=optional` 是体积的关键：这个包的可选依赖里带着 Anthropic 的 255MB 平台专用 CLI；
    // 平台用 `CLAUDE_CODE_EXECUTABLE` 指回用户已经装好的那份 `claude`，不需要它。
    const args = [
      ...invocation.prefixArgs,
      "install",
      "--prefix", directory,
      "--omit=optional",
      "--no-audit",
      "--no-fund",
      `${spec.package}@${spec.version}`,
    ];
    // ACP 包用 `CLAUDE_CODE_EXECUTABLE` 指回用户自己装好的那份 `claude`：它不需要那 255MB 的平台专用 CLI。
    const claude = spec.requires ? this.resolveCommand(spec.requires.command, spec.requires.envVar) : undefined;
    // 下 70MB **之前**先验一次：`blocker()` 只判"文件存在"（它不跑子进程，为了能随便问），Windows 上那种
    // `.cmd` 垫片一律放行 —— 装完照样什么都没传进去，会话仍然 "Internal error"。
    if (claude) await preflightClaudeCommand(claude);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(invocation.command, args, {
        cwd: directory,
        env: platform.childEnv({ ...process.env, npm_config_loglevel: "error", ...(claude ? { CLAUDE_CODE_EXECUTABLE: claude } : {}) }),
        stdio: ["ignore", "pipe", "pipe"],
        ...platform.childSpawnOptions(),
      });
      let output = "";
      const append = (chunk: Buffer | string): void => { output = (output + chunk.toString()).slice(-4000); };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`npm install 失败（退出码 ${code}）：${output.trim() || "没有输出"}`));
      });
    });
  }
}

/**
 * 装驱动**之前**先验一次「用户那份 `claude` 真的起得来」。
 *
 * 判据与「设置 → 运行时 → 诊断」逐条相同（先问平台会交给 SDK 的形态，再真跑一次 `--version`），
 * 否则就会出现"诊断说坏、接入却放行"的分叉。失败时把原因说清并**不下载**：用户要的是一句
 * 可执行的修法，不是一次 70MB 的无效下载。
 *
 * 注入点：`parse` / `probe`（Linux 上测 Windows 垫片、且测试不真的起进程）。
 */
export async function preflightClaudeCommand(
  command: string,
  parse: (candidate: string) => CliInvocation = (candidate) => platform.cliInvocation(candidate),
  probe: (target: CliInvocation) => Promise<{ ok: boolean; detail: string }> = (target) => probeVersion(target),
): Promise<void> {
  const sdk = resolveSdkExecutable(command, parse);
  if (!sdk.executable) {
    throw new Error(`本机的 claude（${command}）解不出驱动能启动的形态：它是 .cmd/.bat 垫片，但既没转发给原生 exe、也没指向脚本。先把它修好再点「接入」——在「设置 → 运行时」填真实的 claude.exe，或点「诊断修复」。`);
  }
  const executable = sdk.executable;
  const isScript = SDK_SCRIPT_EXTENSIONS.some((ext) => executable.endsWith(ext));
  const target: CliInvocation = isScript ? { command: "node", prefixArgs: [executable] } : { command: executable, prefixArgs: [] };
  const probed = await probe(target);
  if (!probed.ok) {
    throw new Error(`本机的 claude（${command}）起不来：${probed.detail}。平台只装驱动、不替你装 Claude Code——先把这个命令修好（同一条命令手工跑一次就能看到报错），再回来点「接入」。`);
  }
}

/** npm 在哪：PATH 优先，其次与当前 node 同目录（桌面壳只带 node、不带 npm 时能给出明确失败）。
 *
 * 第二条不是兑底而是一条真实通路：Windows 精简包现在会把 npm 跟 node.exe 一起装进安装目录
 * （见 common/desktop/lite/build.mjs），而用户机器上的 PATH 里往往没有它。
 */
function resolveNpm(): string | undefined {
  const onPath = findExecutableOnPath("npm");
  if (onPath) return onPath;
  const directory = path.dirname(process.execPath);
  const names = platform.id === "win32" ? ["npm.cmd", "npm.exe", "npm"] : ["npm"];
  for (const name of names) {
    const candidate = path.join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 解析一条**前置命令**（如 `claude`）：设置里的路径 → `RUNTIME_*_COMMAND` → PATH → 常见安装目录。
 *
 * 与诊断、运行时创建走**同一条**定位（见 `commands.ts`）：分开写就会出现“诊断说扫到了、
 * 接入却说前置不齐”这种自相矛盾的结论。路径写了但不存在时必须回去报 blocked，
 * 而不是拿一个裸名字去 spawn——那是 `locateRuntimeCommand` 的语义（带分隔符就不回退）。
 */
function resolvePrerequisite(runtimeRoot: string, command: string, envVar?: string): string | undefined {
  let overrides: RuntimeCommandOverrides = {};
  if (runtimeRoot) {
    try { overrides = new RuntimeCommandStore(runtimeRoot).read(); } catch { overrides = {}; }
  }
  return locateRuntimeCommand(overrides, command, envVar ?? "", command, existsSync, commandScanDirs())?.command;
}

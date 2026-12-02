import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../agent/atomic-write.js";
import { platform } from "../../../platforms/index.js";

/**
 * 运行时二进制路径的设置（「设置 → 运行时」里填，**下一次启动生效**）。
 *
 * 为什么需要第二条路：这些命令过去只能靠 `RUNTIME_*_COMMAND` 启动变量给，而桌面图标 / 开机自启
 * 拉起的平台，它的进程 PATH 往往不含用户自己装的 node、nvm、bun 目录 —— 于是走该运行时的智能体
 * 整批起不来，界面只显示「agent 报错」，用户看不出是路径没配。存下一个绝对路径就没有这个窗口。
 *
 * 解析顺序：**设置 → `RUNTIME_*_COMMAND` → PATH**（各自适配器的默认值兜底）。
 * 生效时机：下一次启动。适配器只在构造时拿一次命令，运行中换二进制等于给在跑的会话换壳。
 *
 * 存 `runtime/runtime-commands.json`；文件不存在或坏了都当作"没设过"，回退到启动变量与 PATH。
 */
export type RuntimeCommandOverrides = Record<string, string>;

const trim = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** 文件版运行时命令设置：`runtime/runtime-commands.json`，形状 `{ "<runtime>": "<绝对路径>" }`。 */
export class RuntimeCommandStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "runtime-commands.json");
  }

  /** 同步读，理由同 `defaults/store.ts`：装配是同步的，而这文件只有几十字节。坏文件不抛。 */
  read(): RuntimeCommandOverrides {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const overrides: RuntimeCommandOverrides = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      const command = trim(value);
      if (name.trim() && command) overrides[name.trim()] = command;
    }
    return overrides;
  }

  async save(next: RuntimeCommandOverrides): Promise<RuntimeCommandOverrides> {
    const saved: RuntimeCommandOverrides = {};
    for (const name of Object.keys(next).sort()) {
      const command = trim(next[name]);
      if (command) saved[name] = command;
    }
    await writeFileAtomic(this.file, `${JSON.stringify(saved, null, 2)}\n`);
    return saved;
  }
}

/**
 * 成功返回命令（设置 → 启动变量 → 调用方给的默认值）；三者皆空返回 `undefined`。
 *
 * 留 `undefined` 而不是空串，是因为有的适配器把"没配"当成一种有意义的默认（如 codex 自己找
 * 二进制），空串会被当成一条真的命令去 spawn，报出的错误反而更难懂。
 */
export function resolveRuntimeCommand(overrides: RuntimeCommandOverrides | undefined, runtime: string, envVar: string, fallback?: string): string | undefined {
  return trim(overrides?.[runtime]) || trim(process.env[envVar]) || fallback;
}

/**
 * 「这条命令到底解析到了哪个文件、这个值是哪儿来的」。
 *
 * 为什么要把 `source` 一起带回来：`claude-acp` 这类"驱动 + 用户自己的 CLI"的组合出问题时，用户
 * 第一个要问的就是**平台认的是哪个 `claude`**（设置里填的？启动变量？还是 PATH 上那个 npm 垫片？）。
 * 只回一个路径，这句话就得靠人猜；带上来源，失败文案才能直接写出"你填的那条路径不存在"和
 * "我从 PATH 上认到了这个垫片"这两种完全不同的处境。
 */
export interface LocatedCommand { command: string; source: "settings" | "env" | "path" | "scan"; }

/**
 * 按「设置 → 启动变量 → PATH → 常见安装目录」找到一条命令。
 *
 * `scanDirs` 是最后一道：Windows 上 npm 全局装的东西在 `%APPDATA%\npm`，各家安装器又爱往
 * `%LOCALAPPDATA%\Programs` 里落——这些目录**不在** PATH 上很常见（桌面图标拉起的平台尤其如此，
 * 它的 PATH 往往只有系统那几项）。只认 PATH 的结果就是「用户明明装了，界面上什么都没有」。
 */
export function locateRuntimeCommand(overrides: RuntimeCommandOverrides | undefined, runtime: string, envVar: string, fallback?: string, exists: (candidate: string) => boolean = existsSync, scanDirs: readonly string[] = []): LocatedCommand | undefined {
  const configured = trim(overrides?.[runtime]);
  const fromEnv = trim(process.env[envVar]);
  const raw = configured || fromEnv || fallback;
  if (!raw) return undefined;
  const source: LocatedCommand["source"] = configured ? "settings" : fromEnv ? "env" : "path";
  // 带路径分隔符就别再按名字猜：那个文件不存在就是“没装 / 填错了”，不能让 PATH 上另一个同名文件顶上。
  if (path.isAbsolute(raw) || /[\\/]/.test(raw)) return exists(raw) ? { command: raw, source } : undefined;
  const onPath = findExecutableOnPath(raw);
  if (onPath) return { command: onPath, source };
  // 名字不在 PATH 上、但在常见安装目录里找到了：来源要如实写成 `scan`，否则报错文案会说
  // “PATH 上认到了这个垫片”，而实际上用户根本没把那个目录放进 PATH。
  const scanned = findExecutableIn(raw, scanDirs);
  return scanned ? { command: scanned, source: "scan" } : undefined;
}

/**
 * 「这个值是从哪儿来的」的人读标签（设置页 / 启动变量 / PATH / 常见安装目录）。
 *
 * 与 `LocateCommand` 的 `source` 一一对应：报错与诊断里写「设置 → 运行时」比写 `settings` 有用得多。
 */
export function sourceLabel(source: LocatedCommand["source"]): string {
  return source === "settings" ? "设置 → 运行时"
    : source === "env" ? "启动变量"
    : source === "scan" ? `常见安装目录（${commandScanDirs().join("、")}）`
    : "PATH";
}

/**
 * 「平台会怎么起这条命令」：认到哪个文件、从哪来、文件在不在、实际 spawn 成什么形态。
 *
 * 为什么要写进报错里：Windows 上选 DSH 后只得到一句裸的 `spawn EFTYPE`，它既不说是**哪个文件**，
 * 也不说这条路径是用户填的还是平台扫到的（真实 issue：填的是 `bin\dsh`——一个无扩展名的 node
 * 脚本，`CreateProcess` 只认 PE）。垫片、脚本、原生 exe 三种形态各有各的坏法，说清形态才能说清
 * 下一步该改哪里（换成 `.cmd` 垫片 / 换成 `lib\bin.js` / 重装）。
 *
 * 只读文件头与目录判定，不起子进程：调用点在失败路径上，必须便宜且绝不能再抛。
 */
export function describeCommandStart(command: string, options: { source?: LocatedCommand["source"]; exists?: (file: string) => boolean; invocation?: { command: string; prefixArgs: readonly string[] } } = {}): string {
  const exists = options.exists ?? existsSync;
  const invocation = options.invocation ?? platform.cliInvocation(command);
  const from = options.source ? `，来源：${sourceLabel(options.source)}` : "";
  const present = exists(command) ? "文件存在" : "文件不存在";
  const how = invocation.command === command
    ? "直接 spawn（当原生可执行文件）"
    : /(^|[\\/])node(\.exe)?$/i.test(invocation.command)
      ? `用 node 起 ${invocation.prefixArgs.join(" ")}`
      : `经 ${invocation.command} 起 ${invocation.prefixArgs.join(" ")}`;
  return `${command}（${present}${from}；起法：${how}）`;
}

/**
 * `claude` 的定位：三处共用**同一个**函数（诊断、运行时创建、安装前置条件），否则就会出现
 * “诊断说扫不到、接入却放行”这种分叉。
 */
export function locateClaudeCommand(overrides?: RuntimeCommandOverrides, exists: (candidate: string) => boolean = existsSync): LocatedCommand | undefined {
  return locateRuntimeCommand(overrides, "claude", "RUNTIME_CLAUDE_COMMAND", "claude", exists, commandScanDirs());
}

/**
 * 常见 CLI 安装目录（**不含** PATH 上的目录，那些由 `findExecutableOnPath` 负责）。
 *
 * 只列一级目录（不再往下递归）：这里每次打开设置页都会跑一遍，深扫会让页面变成一次磁盘遍历。
 */
export function commandScanDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const kept = (value: string | undefined): value is string => Boolean(value && value.trim());
  const home = env.HOME ?? env.USERPROFILE ?? "";
  if (platform.id === "win32") {
    return [
      env.APPDATA && path.join(env.APPDATA, "npm"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "npm"),
      env.ProgramFiles && path.join(env.ProgramFiles, "nodejs"),
      env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "nodejs"),
      home && path.join(home, "AppData", "Roaming", "npm"),
    ].filter(kept);
  }
  return [
    "/usr/local/bin",
    "/opt/homebrew/bin",
    home && path.join(home, ".local", "bin"),
    home && path.join(home, ".npm-global", "bin"),
    home && path.join(home, ".bun", "bin"),
  ].filter(kept);
}

/**
 * 在 `PATH` 上找一个可执行文件，返回它**解析过符号链接的绝对路径**；找不到返回 `undefined`。
 *
 * 为什么需要它：`spawn("dsh", ...)` 靠的是 OS 自己按 PATH 查，可有的运行时拿到的不是命令行而是
 * 一个「交给 node 执行的 JS 入口」（DSH 就是这样），必须自己把路径算出来。
 *
 * `statSync` 与 `accessSync(X_OK)` 都不能省：PATH 上有同名目录、有不可执行的文件都很常见，
 * 而这两类东西当成命令交给 `spawn` 只会得到一个更看不懂的错误。
 * Windows 的 `PATHEXT` 默认值与 node 自己用的一致；`X_OK` 在 Windows 上按 `F_OK` 处理。
 */
export function findExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  // Windows 上 PATH 常以 `Path` 的大小写出现，两种都认。
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  return findExecutableIn(name, dirs, env);
}

/** 在**指定目录**里找一条命令（不读 PATH）。规则与 {@link findExecutableOnPath} 相同。 */
export function findExecutableIn(name: string, dirs: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const extensions = platform.id === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  // 名字本身带扩展名（`claude.exe`）时不要再拼一遍：`claude.exe.EXE` 永远不存在。
  const suffixes = path.extname(name) ? [""] : extensions;
  for (const dir of dirs) {
    for (const extension of suffixes) {
      const candidate = path.join(dir, `${name}${extension}`);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return realpathSync(candidate);
      } catch { /* 这不是一个能用的命令，继续找 */ }
    }
  }
  return undefined;
}

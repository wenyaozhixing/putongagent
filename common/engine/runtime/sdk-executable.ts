/**
 * 把「用户自己装的 `claude`」翻译成 `@anthropic-ai/claude-agent-sdk` 能启动的形态。
 *
 * 为什么需要这层：`claude-acp` 不装 Anthropic 那份 255MB 的平台专用 CLI（`--omit=optional`），
 * 而是把用户已装好的 `claude` 通过 `CLAUDE_CODE_EXECUTABLE` 交给 SDK。问题是 **SDK 只接受"一个
 * 路径"，且自己决定怎么起它**：
 *
 * - 后缀是脚本（见 {@link SDK_SCRIPT_EXTENSIONS}）→ 用 `node <path>` 起（命令是**裸名** `node`）；
 * - 其它一律当原生二进制 → 直接 `spawn(path, args)`，`shell: false`。
 *
 * 而 Windows 上 npm 全局装的东西 PATH 上只有 `foo.cmd` 垫片：原样塞给 SDK 就是"把 `.cmd` 当二进制
 * spawn"，Node ≥18.20.2 会 `EINVAL`，再被 SDK 映射成「native binary … failed to launch」——一句
 * 完全指错方向的文案（用户会以为二进制坏了）。所以这里做两件事：解开垫片、拿真入口；并把它要用的
 * `node` 目录一并补进 PATH（精简包只带 `node.exe`，不写 PATH）。
 *
 * 第三类更简单：垫片可能直接转发给一个**原生 exe**（`bin` 是二进制的包，如 `@anthropic-ai/claude-code`
 * 2.x 的 `bin/claude.exe`）。那时不需要 node、也不需要 PATH 补丁，把这个 exe 原样交给 SDK 就行。
 */

import path from "node:path";
import type { CliInvocation } from "../../../platforms/index.js";

/**
 * **必须与 SDK 内部判定逐字一致**：`claude-agent-sdk@0.3.300` 的 `core.mjs` 里
 *
 * ```js
 * function ti(s){ return ![".js",".mjs",".tsx",".ts",".jsx"].some((d)=>s.endsWith(d)); }
 * ```
 *
 * 它认为**不是**这些后缀的一律是原生二进制。这里多认一个后缀、或改成大小写不敏感，都会让两边
 * 判断不一致：我们以为给的是脚本，SDK 却仍然去 `spawn` 它。
 */
export const SDK_SCRIPT_EXTENSIONS = [".js", ".mjs", ".tsx", ".ts", ".jsx"] as const;

export interface SdkExecutable {
  /** 交给 `CLAUDE_CODE_EXECUTABLE` 的值；`undefined` = 不设（让 SDK 自己报"缺可选依赖"）。 */
  executable?: string;
  /** 必须补进子进程 PATH 的目录：脚本入口要靠裸名 `node` 起。 */
  pathPrefix?: string;
}

/**
 * @param resolved 已经定位到的 `claude`（绝对路径，或 PATH 上找到的那份）。
 * @param invocation 平台层的"生成可直接 spawn 的形态"（`platform.cliInvocation`）；注入是为了在
 *   Linux 上也能测 Windows 的垫片分支。
 */
export function resolveSdkExecutable(
  resolved: string | undefined,
  invocation: (command: string) => CliInvocation,
  nodeBinary: string = process.execPath,
): SdkExecutable {
  if (!resolved) return {};
  let parsed: CliInvocation | undefined;
  try {
    parsed = invocation(resolved);
  } catch {
    // 解析失败（垫片读不出来、PATH 上查不到）不该让整个运行时创建失败：退回"不设"，让 SDK 自己的
    // 报错把人指向真正的修法。
    parsed = undefined;
  }
  const entry = parsed && parsed.prefixArgs.length === 1 ? parsed.prefixArgs[0] : undefined;
  if (entry !== undefined && path.isAbsolute(entry) && SDK_SCRIPT_EXTENSIONS.some((ext) => entry.endsWith(ext))) {
    return { executable: entry, pathPrefix: path.dirname(parsed?.command || nodeBinary) };
  }
  // 垫片指向的是**原生可执行**：`cmd-shim` 只在入口有 shebang 时才写 `"%_prog%" …js`，入口是二进制就退化
  // 成 `"%dp0%\node_modules\…\bin\claude.exe" %*`（`@anthropic-ai/claude-code` 2.x 就是这种）。平台层已把
  // 这个垫片解成"直接 spawn 那个 exe"，SDK 也只接受一个路径、自己当二进制起——正好对上。
  if (parsed && parsed.prefixArgs.length === 0 && !/\.(cmd|bat)$/i.test(parsed.command || "") && path.isAbsolute(parsed.command || "")) {
    return { executable: parsed.command };
  }
  // 解不开的 `.cmd` / `.bat`：交出去只会在 Windows 上变成 EINVAL + 误导性文案，宁可不设。
  if (/\.(cmd|bat)$/i.test(resolved)) return {};
  return { executable: resolved };
}

/** `dir` 前插进 PATH（已经在里面就不动，避免每轮会话把 PATH 越拉越长）。 */
export function prependPath(dir: string, existing: string | undefined): string {
  const parts = (existing ?? "").split(path.delimiter).filter(Boolean);
  if (parts.includes(dir)) return existing ?? "";
  return [dir, ...parts].join(path.delimiter);
}

/**
 * 只含 PATH 的环境补丁。
 *
 * 键名跟着**宿主已有的大小写**走：Windows 上 `process.env` 里通常是 `Path`，另起一个 `PATH` 会在
 * 环境块里留下两个只差大小写的同名变量，谁生效取决于 libuv 的写入顺序。
 */
export function pathEnvPatch(prefix: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === "PATH");
  const targets = keys.length > 0 ? keys : ["PATH"];
  const patch: Record<string, string> = {};
  for (const key of targets) patch[key] = prependPath(prefix, env[key]);
  return patch;
}

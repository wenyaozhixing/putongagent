import path from "node:path";
import type { PlatformLayer } from "../types.js";
import { posixCliInvocation, posixFileNamePolicy, posixKillTree, posixQuoteShellArg, posixShellCommand, unavailableSecretProtector } from "../_posix.js";

/** macOS：进程 / shell 同 POSIX；数据目录走 Application Support；默认文件系统大小写不敏感。 */
export const platform: PlatformLayer = {
  id: "darwin",

  killTree: posixKillTree,

  resolveExecutable(command: string): string {
    return command;
  },

  cliInvocation: posixCliInvocation,

  childSpawnOptions() {
    return { detached: true };
  },

  childEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...(base ?? process.env) };
  },

  decodeOutput(buffer: Buffer): string {
    return buffer.toString("utf8");
  },

  dataHome(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(env.HOME ?? ".", "Library", "Application Support", "ProtoAgent");
  },

  fileNamePolicy: posixFileNamePolicy,

  shellCommand: posixShellCommand,

  quoteShellArg: posixQuoteShellArg,

  // pi 的 bash 工具在这里不会遇到"找不到 shell"：没有第二条通道可言。
  piShell: { providePowerShell: false },

  secretProtector: unavailableSecretProtector,
};

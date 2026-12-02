import path from "node:path";
import type { PlatformLayer } from "../types.js";
import { posixCliInvocation, posixFileNamePolicy, posixKillTree, posixQuoteShellArg, posixShellCommand, unavailableSecretProtector } from "../_posix.js";

/** Linux：一条薄实现，差异全在 dataHome 的落点。 */
export const platform: PlatformLayer = {
  id: "linux",

  killTree: posixKillTree,

  resolveExecutable(command: string): string {
    // PATH 查找交给 spawn；命令名无需改写。
    return command;
  },

  cliInvocation: posixCliInvocation,

  childSpawnOptions() {
    // detached 让子进程自成进程组，killTree 才能一次杀掉整棵树。
    return { detached: true };
  },

  childEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...(base ?? process.env) };
  },

  decodeOutput(buffer: Buffer): string {
    return buffer.toString("utf8");
  },

  dataHome(env: NodeJS.ProcessEnv = process.env): string {
    const xdg = env.XDG_DATA_HOME;
    const base = xdg && xdg.trim() !== "" ? xdg : path.join(env.HOME ?? ".", ".local", "share");
    return path.join(base, "proto-agent");
  },

  fileNamePolicy: posixFileNamePolicy,

  shellCommand: posixShellCommand,

  quoteShellArg: posixQuoteShellArg,

  // pi 的 bash 工具在这里不会遇到"找不到 shell"：没有第二条通道可言。
  piShell: { providePowerShell: false },

  secretProtector: unavailableSecretProtector,
};

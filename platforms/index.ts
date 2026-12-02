import type { PlatformId, PlatformLayer } from "./types.js";
import { platform as linux } from "./linux/os.js";
import { platform as macos } from "./macos/os.js";
import { platform as windows } from "./windows/os.js";

export type { PlatformId, PlatformLayer, FileNamePolicy, SpawnFlags, ShellInvocation, CliInvocation, PiShellFacts, SecretProtector } from "./types.js";

/**
 * 「会破坏一行/一段结构」的字符集（口径见 `platforms/types.ts`）。
 * 核心层要它只能走这里（边界测试：core 只许 import `platforms/index.js`）。
 */
export { BREAKING_TEXT_RE } from "./types.js";

const BY_ID: Partial<Record<NodeJS.Platform, PlatformLayer>> = {
  linux,
  darwin: macos,
  win32: windows,
};

/** 唯一的平台判断处。其余任何文件出现 `process.platform` 都算越界（见边界测试）。 */
export const platform: PlatformLayer = BY_ID[process.platform] ?? linux;

/** 按 id 取实现，供测试注入——这样 macOS / Windows 那两支也能在 Linux 上跑单测。 */
export function platformFor(id: PlatformId): PlatformLayer {
  return BY_ID[id] ?? linux;
}

/**
 * 源码目录名 ≠ PlatformId：目录按 OS 名（`windows` / `macos` / `linux`），id 是 Node 风格
 * （`win32` / `darwin` / `linux`）——两者只在 `linux` 上恰好相同。
 *
 * 任何"用 id 拼平台目录"的地方都必须走这张表。过去的桌面壳拿它拼 `dist/platforms/<dir>/shell.js`；
 * 直接拼 `platform.id` 的话，Linux 上是对的，Windows / macOS 上会找不到文件——打包后表现为
 * **应用起不来、没有窗口、也没有任何日志**（未处理的 rejection 发生在建窗口之前）。壳已退役，
 * 但这张表仍是"目录名 ≠ id"的唯一出处。
 */
export const platformDir: Record<PlatformId, string> = { linux: "linux", darwin: "macos", win32: "windows" };

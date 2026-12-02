import type { PermissionPreset } from "./types.js";

/**
 * Session permission presets in escalation order: each grants strictly more than the one before,
 * which is what lets a caller be held to a ceiling rather than merely compared for equality.
 */
export const PERMISSION_PRESETS: readonly PermissionPreset[] = ["read-only", "workspace-write", "danger-full-access"];

/**
 * The preset a Session gets when nobody chose one.
 *
 * `danger-full-access`, because a Session exists to do work: it must reach files and run commands
 * outside its own workspace. A `workspace-write` default reads as "safely confined" but is not — for
 * runtimes without a path sandbox it *is* full access, and for those with one it silently blocks the
 * Agent from the project it was pointed at. The UI offers a deliberate `read-only` for the cases that
 * actually want containment.
 */
export const DEFAULT_PERMISSION_PRESET: PermissionPreset = "danger-full-access";

export function isPermissionPreset(value: unknown): value is PermissionPreset {
  return typeof value === "string" && (PERMISSION_PRESETS as readonly string[]).includes(value);
}

/**
 * `requested`, unless it asks for more access than `ceiling` — then `ceiling`.
 *
 * A caller may narrow a Session but never widen it. The request arrives over the same
 * unauthenticated loopback API the Agent can reach from its own shell, so honouring a raise would
 * hand an Agent a way to give a new Session more access than the one it is already running in.
 */
export function clampPermissionPreset(requested: PermissionPreset, ceiling: PermissionPreset): PermissionPreset {
  return PERMISSION_PRESETS.indexOf(requested) <= PERMISSION_PRESETS.indexOf(ceiling) ? requested : ceiling;
}

/**
 * The active built-in tool set a Pi SDK session starts with, for a Session permission preset.
 *
 * Pi SDK has no path sandbox: its only lever is WHICH built-in tools are active. The SDK default is
 * `read, bash, edit, write`, so `read-only` is expressed by dropping the three mutating tools and
 * keeping the search tools — which a read-only session needs precisely because it cannot shell out.
 *
 * `workspace-write` and `danger-full-access` therefore map to the same thing here: telling "confined
 * to the workspace" apart from "unrestricted" needs a shell sandbox Pi SDK does not provide, so both
 * leave the default set untouched. `undefined` means "use the SDK default".
 *
 * MCP tools (`mcp__<server>__<tool>`) reach a server through codemode or tool_search, neither of
 * which is in the read-only list: an MCP server is an outside process the platform cannot bound, so
 * read-only keeps it unreachable rather than trusting the server's own claims to be read-only.
 *
 * `options.powershell` 是"这台机器没有 bash"时的退路（见 `PiShellFacts`）：追加 pi 的 Windows 专属
 * `powershell` 工具，并把 `bash` 从默认集里摘掉。
 *
 * 为什么要摘掉 bash，而不是留着当装饰：没有 bash 的机器上，`bash` 工具每次调用都必然抛
 * `No bash shell found`，而模型看见 `bash` 就会先用它——于是每次会话都先白撞一次墙，用户看到的就是
 * "不能执行 shell"。摘掉之后系统提示里只剩 PowerShell 这一条命令通道，模型不会再选错。
 *
 * 一个 `read-only` 会话永远不给它：PowerShell 写盘，正是那个 preset 禁止的事。
 */
export function piToolsForPreset(preset: PermissionPreset | undefined, options: { powershell?: boolean } = {}): string[] | undefined {
  if (preset === "read-only") return ["read", "grep", "find", "ls"];
  // `-bash` 修饰符移除默认集里的 bash，`+powershell` 追加 PowerShell（见 pi 的 resolveDefaultTools）。
  return options.powershell ? ["-bash", "+powershell"] : undefined;
}

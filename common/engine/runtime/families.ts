/**
 * 运行时的「同一家人」：界面上合成一条，执行时只用其中一个通道。
 *
 * 为什么需要这层：`claude` 与 `claude-acp`、`dsh` 与 `dsh-acp` 驱动的是**同一个用户装好的 CLI**，
 * 区别只是平台跟它说话的协议（契约 CLI / ACP）。让用户在目录里看到四条几乎同名的选项，是在要求他
 * 先理解平台内部实现细节；而模型是否可指定、身份怎么注入，又恰恰取决于走哪条通道。
 *
 * 所以：**目录按 family 合并成一条**，`preferred` 是默认通道——点一下就用它。
 * 非 preferred 的通道仍然注册着，老会话绑在它上面照样能跑（见 `covers`）。
 *
 * 判据（按此顺序挑 preferred）：
 * - 能力更全：ACP 通道能把模型/思考强度下发到会话里，CLI 契约通道要靠参数拼；
 * - 提示词不进 argv：ACP 走首轮提示前缀，CLI 走 `--append-system-prompt-file`——两者都满足，
 *   但 ACP 少一层「参数由接入时探测生成」的不确定性。
 */
export interface RuntimeFamily {
  /** family 的稳定 id（= preferred 通道的名字去掉 `-acp` 之后的那截，界面用它做 label 兜底）。 */
  id: string;
  /** 成员通道，按「默认优先」排序；`members[0]` 必须等于 `preferred`。 */
  members: string[];
  /** 默认通道：目录里代表这家人的那个运行时 id。 */
  preferred: string;
}

export const RUNTIME_FAMILIES: readonly RuntimeFamily[] = [
  { id: "claude", members: ["claude-acp", "claude"], preferred: "claude-acp" },
  { id: "dsh", members: ["dsh-acp", "dsh"], preferred: "dsh-acp" },
];

export function familyOf(runtime: string): RuntimeFamily | undefined {
  return RUNTIME_FAMILIES.find((family) => family.members.includes(runtime));
}

/** 一个运行时所属的 family id；不属于任何 family 时就是它自己。 */
export function familyIdOf(runtime: string): string {
  return familyOf(runtime)?.id ?? runtime;
}

/** 这条运行时能被哪些 id 代表（family 合并后，老会话绑的可能是非默认通道）。 */
export function familyMembers(runtime: string): string[] {
  return familyOf(runtime)?.members ?? [runtime];
}

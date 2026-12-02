import { createContext, useContext } from "react";
import type { ReactNode } from "react";

/**
 * 「精简包」标记：这一包的**发行物里只内置两个运行时**（pi-sdk + 随包 dsh，都不依赖外部 CLI）。
 *
 * 当目录里确实只有一个可用运行时，用户视角下「运行时」这一层根本不存在——他只有一个执行引擎，
 * 摆一个只有一个选项的选择器，甚至只是列一行「运行时：Pi SDK」，都是在解释一件与他无关的事。
 * 所以这几处一律不渲染：会话头部的运行时选择器、新建智能体弹窗的运行时字段、设置页的「运行时」段、
 * 总览页的运行时行、定时任务的运行时下拉。
 *
 * 值来自 `/api/platform` 的 `lite`（后端由 `PROTO_AGENT_LITE` 决定，见 engine/runtime/profile.ts），
 * 但 **不是直接用它**：`app.tsx` 把它与「目录里是不是真的只有一个可用运行时」取与（`effectiveLite`）。
 * 用户自己装了 claude/dsh/codex，目录就会多出条目，这一层必须回来，否则他装了也选不到。
 * 默认 **false（完整包）**：取不到时的两种错法里，「多显示一个选择器」远好于「让用户在只有一个运行时
 * 的包里去选另一个」。App 挂载时抓一次，整个界面共用。
 */
const LiteContext = createContext(false);

export function LiteProvider({ value, children }: { value: boolean; children: ReactNode }) {
  return <LiteContext.Provider value={value}>{children}</LiteContext.Provider>;
}

/** 当前是不是精简包。取不到平台信息时按完整包（false）处理。 */
export function useLite(): boolean {
  return useContext(LiteContext);
}

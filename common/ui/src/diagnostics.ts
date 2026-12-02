/**
 * 「诊断信息」的唯一格式。
 *
 * 设置页、帮助页、崩溃面板三处都要给用户一段能贴出来的东西。三处各写一份的下场是：
 * 用户贴来的那段缺一半、或者格式各不相同，排障时还得反过来猜它来自哪一页。
 *
 * 内容纪律：**只放本机事实**（版本、端口、路径、运行时），不放对话内容、不放凭据。
 * 路径里可能带用户名，所以界面在给复制按钮之前会明说"发出前自己看一眼"。
 */

import { api } from "./api";
import { currentLocale, translate, type Locale, type MsgKey } from "./i18n";
import { useEffect, useState } from "react";
import { displayModelId } from "./catalog";
import type { ActiveRuntime, PlatformInfo, RuntimeInfo } from "./types";

let pending: Promise<PlatformInfo> | null = null;

/**
 * 平台信息的**一次**请求，页面间共享。
 *
 * 这些字段全部是只读、随进程不变的（版本/端口/目录），每次进「关于」都重新请求一次没有意义；
 * 但也不能硬编码——精简包、桌面版、源码检出的答案不一样。
 */
export function platformInfo(): Promise<PlatformInfo> {
  pending ??= api.platform().catch((error: unknown) => {
    // 失败不要缓存住：下次进页面还能再试一次（后端重启期间失败是常态）。
    pending = null;
    throw error;
  });
  return pending;
}

export function usePlatformInfo(): PlatformInfo | null {
  const [info, setInfo] = useState<PlatformInfo | null>(null);
  useEffect(() => {
    let alive = true;
    void platformInfo().then((next) => { if (alive) setInfo(next); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  return info;
}

/**
 * 最近一次在界面里打开的智能体。**只**为了诊断文本：概览页以前把 `当前 Revision 58467d82e89b`
 * 摆在用户脸上，那是排障用的提交号；现在界面不显示，复制诊断信息时带上它——排障时仍然拿得到。
 */
let recentAgent: { name: string; revision: string } | null = null;

/** 概览页打开时记一下（只记，不清：用户从概览走到帮助页时还要用它）。 */
export function rememberAgent(agent: { name: string; revision: string } | null): void {
  recentAgent = agent;
}

/** 后端日志的绝对路径（设置页、崩溃面板、帮助页共用一句话）。 */
export function logPathOf(info: PlatformInfo | null): string | null {
  return info?.dataRoot ? `${info.dataRoot}/backend.log` : null;
}

/**
 * 一段能直接贴进工单的纯文本。`extra` 用于崩溃面板附上错误本身。
 *
 * 这里**故意是全量、不脱敏**的：界面上把进程信息、安装目录、内部连接串、提交号都收了起来
 * （见 `path-display.ts` 与 `views/settings.tsx`），但排障时它们必须还在——用户点一次
 * 「复制诊断信息」就把这些一起交出去，不需要再教他去哪找。
 */
export function diagnosticsText(
  info: PlatformInfo | null,
  active: ActiveRuntime | null,
  extra?: { title: string; body: string },
  options: { runtimes?: RuntimeInfo[] | null; agent?: { name: string; revision: string } | null } = {},
  locale: Locale = currentLocale(),
): string {
  // 默认带上最近看过的那个智能体的提交号（见 `rememberAgent`）：界面上不印，排障时要拿得到。
  const agent = options.agent === undefined ? recentAgent : options.agent;
  const tr = (key: MsgKey, vars?: Record<string, string | number>): string => translate(locale, key, vars);
  const lines = [
    tr("diagnostics.product", {
      version: info?.version ? `v${info.version}` : "—",
      build: info?.buildId ? tr("diagnostics.build", { build: info.buildId }) : "",
    }),
    tr("diagnostics.env", { node: info?.node ?? "—", os: info?.os ?? "—", port: info?.port ?? "—", pid: info?.pid ?? "—" }),
    // 界面上的模型名去掉了路由前缀与 `connection:` 包装（用户看着像 bug），原文在这里：
    // `%2F` 一类的编码也一并解开，贴出来是人能读的样子。
    tr("diagnostics.active", { runtime: active ? `${active.runtime}${active.model ? ` · ${displayModelId(active.model)}` : ""}` : "—" }),
  ];
  if (agent) lines.push(tr("diagnostics.agent", { name: agent.name, revision: agent.revision.slice(0, 12) }));
  lines.push(tr("diagnostics.installDir", { path: info?.repoRoot ?? "—" }));
  lines.push(tr("diagnostics.dataDir", { path: info?.dataRoot ?? "—" }));
  lines.push(tr("diagnostics.log", { path: logPathOf(info) ?? "—" }));
  if (options.runtimes?.length) {
    lines.push(tr("diagnostics.runtimes", {
      list: options.runtimes.map((item) => tr("diagnostics.runtimeItem", {
        runtime: item.runtime,
        state: tr(item.healthy ? "diagnostics.runtimeOk" : "diagnostics.runtimeDown"),
        note: item.install?.prerequisite?.path ? tr("diagnostics.runtimeNote", { path: item.install.prerequisite.path }) : "",
      })).join(" · "),
    }));
    lines.push(tr("diagnostics.runtimeConfig"));
  }
  if (extra) lines.push("", `--- ${extra.title} ---`, extra.body);
  return lines.join("\n");
}

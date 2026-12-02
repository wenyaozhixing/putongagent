/**
 * Groups CLI — 「我在哪个分组、组里还有谁」的自查入口，**不走 HTTP、不碰端口**。
 *
 * 为什么要它：分组是**平台 UI 的元数据**（`runtime/agent-ui.json`），不在 Agent 工作区里——不写进
 * manifest、也不随 fork/导出走，所以 Agent 自己翻自己的文件永远查不到。真要把「我是谁家的」写进提示词，
 * 就得为一条会变的展示元数据反复改 Agent 资产（还会让提示词缓存整段失效），所以给它一条只读命令。
 *
 * 只读：加组/退组走平台接口（`POST /api/agent-ui/membership`）或界面卡片菜单，CLI 不写——
 * 写文件会绕过 Agent 锁定校验（`server/agent-lock.ts`）。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentUiData } from "../../engine/agent/ui-store.js";
import { AgentUiStore } from "../../engine/agent/ui-store.js";
import { dataRootNotice, resolveDataLayout } from "../data-home.js";
import { resolveRepoRoot } from "../platform.js";
import { printAndExit } from "./output.js";

const USAGE = `Usage:
  node dist/common/server/cli/groups.js [--agent <name>]            # 我在哪些组 + 同组成员
  node dist/common/server/cli/groups.js --group <name|id> [--agent <name>]  # 某个组里有谁
  node dist/common/server/cli/groups.js --json

--agent 缺省取 PROTO_AGENT_NAME，再缺省取当前目录名（在 Agent 工作区里跑就是它自己）。
一个 Agent 可以同时在多个组。只读：加组/退组请走界面或 POST /api/agent-ui/membership。`;

interface Flags { [key: string]: string }

function parseFlags(argv: string[]): Flags {
  const out: Flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const next = argv[i + 1];
    out[arg.slice(2)] = next && !next.startsWith("--") ? argv[(i += 1)]! : "true";
  }
  return out;
}

/** 组引用：精确 id / 精确名字 / 唯一 id 前缀。 */
function resolveGroup(data: AgentUiData, ref: string): { ok: true; id: string } | { ok: false; reason: string } {
  if (data.groups.some((group) => group.id === ref)) return { ok: true, id: ref };
  const byName = data.groups.filter((group) => group.name === ref);
  if (byName.length === 1) return { ok: true, id: byName[0]!.id };
  const byPrefix = data.groups.filter((group) => group.id.startsWith(ref));
  if (byPrefix.length === 1) return { ok: true, id: byPrefix[0]!.id };
  if (byPrefix.length > 1) return { ok: false, reason: `ambiguous group id prefix "${ref}" (${byPrefix.length} matches)` };
  return { ok: false, reason: `no such group: ${ref}` };
}

export interface GroupsCliDeps { ui: Pick<AgentUiStore, "read"> }

/**
 * 命令体与进程/argv 解耦（测试用内存数据驱动）。返回要打印的文本；
 * `error:` 开头的文本即退出码 1。
 */
export async function runGroupsCli(argv: string[], deps: GroupsCliDeps, defaultAgent: string): Promise<string> {
  const flags = parseFlags(argv);
  if (flags.help === "true") return USAGE;
  const unknown = Object.keys(flags).filter((key) => !["agent", "group", "json", "help"].includes(key));
  if (unknown.length) return `error: unknown flag(s): ${unknown.map((key) => `--${key}`).join(", ")}\n${USAGE}`;

  const data = await deps.ui.read();
  const nameOf = (groupId: string) => data.groups.find((group) => group.id === groupId)?.name ?? groupId;
  /** 隐藏组仍在数据里（只是界面不占页签）；自查输出要标出来，否则「明存在却看不见」会被当成没生效。 */
  const hiddenOf = (groupId: string) => data.groups.find((group) => group.id === groupId)?.hidden === true;
  const membersOf = (groupId: string) => Object.entries(data.membership)
    .filter(([, ids]) => ids.includes(groupId))
    .map(([member]) => member)
    .sort((a, b) => a.localeCompare(b));

  if (typeof flags.group === "string") {
    const found = resolveGroup(data, flags.group);
    if (!found.ok) return `error: ${found.reason}`;
    const members = membersOf(found.id);
    const hidden = hiddenOf(found.id);
    if (flags.json === "true") return JSON.stringify({ group: { id: found.id, name: nameOf(found.id), ...(hidden ? { hidden: true } : {}), members } }, null, 2);
    return `${nameOf(found.id)}（${found.id}）${hidden ? "已隐藏，" : ""}有 ${members.length} 个成员：${members.join("、") || "（空组）"}`;
  }

  const agent = typeof flags.agent === "string" && flags.agent !== "true" ? flags.agent.trim() : defaultAgent.trim();
  if (!agent) return `error: agent is required (--agent <name>)\n${USAGE}`;
  const ids = data.membership[agent] ?? [];
  const groups = data.groups
    .filter((group) => ids.includes(group.id))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map((group) => ({ id: group.id, name: group.name, ...(group.hidden ? { hidden: true } : {}), members: membersOf(group.id) }));

  if (flags.json === "true") return JSON.stringify({ agent, groups }, null, 2);
  if (!groups.length) return `${agent} 未分组（不属于任何组；加入分组在界面卡片菜单或 POST /api/agent-ui/membership）`;
  const lines = [`${agent} 在 ${groups.length} 个组：${groups.map((group) => group.name).join("、")}`];
  for (const group of groups) {
    lines.push(`- ${group.name}（${group.id}）${group.hidden ? "已隐藏 · " : ""}${group.members.length} 人：${group.members.join("、")}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const layout = resolveDataLayout(process.env, resolveRepoRoot(here));
  // 见 job.ts / schedule.ts 同一处：先说清读的是哪一份数据，别让「未分组」被当成真的。
  process.stderr.write(`${dataRootNotice(layout).join("\n")}\n`);
  const ui = new AgentUiStore(layout.runtimeRoot);
  const defaultAgent = process.env.PROTO_AGENT_NAME?.trim() || path.basename(process.cwd());
  const text = await runGroupsCli(process.argv.slice(2), { ui }, defaultAgent);
  printAndExit(text, text.startsWith("error:") ? 1 : 0);
}

// 只有作为入口直接运行时才连进程 I/O；被 import（测试）时什么都不做。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

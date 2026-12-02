import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../agent/atomic-write.js";

/**
 * 智能体自己的**机器本地**设置：`.agent/local.json`。
 *
 * 为什么不是 `runtime.yaml`（那是版本化的资产，跟着 fork / 导出走）：这里存的是**调参**，
 * 而且指向本机资源。一个 fork 到另一台机器的智能体，带着"本机 connection id"只会变成悬空引用
 * —— `transfer.ts` 现在就要专门清洗 `runtime.yaml` 里悬空的 connection（`importAgentPack`），
 * 不该再多一份要清洗的东西。
 *
 * 它也不进导出包、不进 fork（被 gitignore，fork 走 `git archive` 只取提交内容）。
 * 归类见 `agent/workspace.ts` 的 `MACHINE_LOCAL`。
 *
 * 读**永不抛**：一个半截文件不能让设置突然回到默认（那比"这一项没配"更难排查）。
 * 写用 `writeFileAtomic`（tmp + rename）：`writeFile` 是截断再写，中间有 0 字节窗口。
 */
export const AGENT_LOCAL_FILE = path.join(".agent", "local.json");

export interface AgentLocalSettings {
  memory?: { hot?: number; index?: number };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** 只认认识的键；不认识的键**原样保留**，否则一次升级前的旧版本读写就能把新版本写的设置抹掉。 */
export async function readAgentLocalRaw(agentRoot: string): Promise<Record<string, unknown>> {
  const text = await readFile(path.join(agentRoot, AGENT_LOCAL_FILE), "utf8").catch(() => null);
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : {};
  } catch {
    // 坏文件当作"没配过"：设置读不出来时退回全局默认，比让设置页 500 更有用。
    console.warn(`[settings] ${path.join(agentRoot, AGENT_LOCAL_FILE)} 不是合法 JSON，已按"未配置"处理`);
    return {};
  }
}

export async function readAgentLocal(agentRoot: string): Promise<AgentLocalSettings> {
  const raw = await readAgentLocalRaw(agentRoot);
  const memory = isObject(raw.memory) ? raw.memory : {};
  const pick = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const hot = pick(memory.hot);
  const index = pick(memory.index);
  return { ...(hot !== undefined || index !== undefined ? { memory: { ...(hot !== undefined ? { hot } : {}), ...(index !== undefined ? { index } : {}) } } : {}) };
}

/**
 * 写回（`patch` 为 `undefined` 的键 = **删掉**，即回到继承）。
 *
 * 「回到全局默认」的语义是**键不存在**，不是写空值：写 `null`/`0` 会让"全局改小了，智能体还是旧值"
 * 这种幽灵状态出现一次，而且没有任何界面解释它。
 *
 * 全部键都删掉时直接删文件：留着 `{}` 只会让工作区里多一个没人看得懂的空文件。
 */
export async function patchAgentLocal(agentRoot: string, patch: { memory?: { hot?: number | null; index?: number | null } }): Promise<AgentLocalSettings> {
  const raw = await readAgentLocalRaw(agentRoot);
  const memory = isObject(raw.memory) ? { ...raw.memory } : {};
  for (const key of ["hot", "index"] as const) {
    const next = patch.memory?.[key];
    if (next === undefined) continue;
    if (next === null) delete memory[key];
    else memory[key] = next;
  }
  const next: Record<string, unknown> = { ...raw };
  if (Object.keys(memory).length) next.memory = memory;
  else delete next.memory;
  const file = path.join(agentRoot, AGENT_LOCAL_FILE);
  if (!Object.keys(next).length) {
    await rm(file, { force: true });
    return {};
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return readAgentLocal(agentRoot);
}

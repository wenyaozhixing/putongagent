import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { MEMORY_DIR, MEMORY_HOT_FILE, MEMORY_INDEX_FILE } from "../agent/memory.js";
import { AgentWorkspace } from "../agent/workspace.js";
import { readReference } from "../agent/reference.js";
import { poolExists, poolInjectionSignature, sharedPoolRoot } from "../agent/shared-pool.js";
import { readGeneSections } from "./injection.js";

/**
 * The assets a Runtime bakes into a session when it is *created*: `agent.md` becomes the
 * system prompt, the gene (the platform one in the shared pool, plus the optional `gene.local.md`)
 * is prefixed to every turn, and `skills/` is loaded as injectable capability. Everything else an
 * Agent owns — `knowledge/`, `workflows/`, `memory/` — is read on demand by the model during a
 * turn, so a change there is already live and must not force a rebuild.
 *
 * 基因不在这个清单里：它的真源是共享池（`<数据根>/shared-pool/gene.md`），不在工作区，所以按路径
 * 采样不到。它按**解析后的注入正文**进指纹（见 {@link fingerprintInjectedAssets}）：平台改一条公理，
 * 所有 Agent 的 Runtime 会话都该重建。
 */
export const INJECTED_ASSETS = ["agent.md", "gene.local.md", "skills"] as const;

/**
 * Deterministic content hash of the injected assets. A changed hash means the Runtime
 * session's baked-in prompt/skills are stale and the session must be rebuilt for the
 * change (typically an Evolution commit) to take effect in the running conversation.
 */
export async function fingerprintInjectedAssets(agentRoot: string): Promise<string> {
  const entries: string[] = [];
  for (const asset of INJECTED_ASSETS) await collect(path.join(agentRoot, asset), asset, entries);
  // 基因的真源在共享池，按路径采样不到，所以哈希**解析后的注入正文**：平台基因 / 遗留副本 / 旧格式
  // 三者哪一种变了（包括 `pool upgrade` 把新版基因落到数据根），指纹都跟着变，会话才重建。
  const gene = await readGeneSections(agentRoot);
  if (gene) entries.push(`gene\u0000${createHash("sha256").update(gene).digest("hex")}`);
  // 资产引用本身也决定注入内容（能力清单会变成「元资产引用」那一段）：换引用源/改掉引用组要能重建。
  // 被引用的 Skill **正文**不在指纹里：它不进提示（只进名字），每轮注入还会按需重发，所以不必为此
  // 重建 Runtime 会话。
  const manifest = await new AgentWorkspace(agentRoot).readManifest().catch(() => null);
  const reference = readReference(manifest);
  if (reference) entries.push(`asset_ref\u0000${reference.pool}\u0000${reference.groups.join(",")}`);
  // 池是**每个** Agent 的引用源（缺省生效，见 `agent/reference.ts` 的 `effectiveReference`）：池改了哪个
  // 技能的正文、加了哪个流程、「池里这些已经更新」多了一条，能力清单下一轮就该重发。不把池内容算进
  // 指纹，池一变模型最长要等一个稳定周期才知道。
  const poolRoot = sharedPoolRoot(agentRoot);
  if (await poolExists(poolRoot)) entries.push(`pool\u0000${await poolInjectionSignature(poolRoot).catch(() => "")}`);
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

/**
 * Content hash of what memory puts into the turn. A changed hash means the block the Agent saw last
 * turn is stale — an Agent that just wrote "记住 X" must read it back on the very next turn, even
 * though nothing it changed is an injectable *asset* (memory is edited during a turn, not committed).
 *
 * Only the injected layers are hashed: L2 bodies under `memory/entries/` are read on demand, so
 * editing one must not force a re-injection.
 */
export async function fingerprintInjectedMemory(agentRoot: string): Promise<string> {
  const entries: string[] = [];
  for (const file of [MEMORY_HOT_FILE, MEMORY_INDEX_FILE]) {
    const label = `${MEMORY_DIR}/${file}`;
    await collect(path.join(agentRoot, label), label, entries);
  }
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

/** Walk one asset path, hashing each file's content under its workspace-relative label. */
async function collect(target: string, label: string, out: string[]): Promise<void> {
  const info = await stat(target).catch(() => undefined);
  if (!info) return;
  if (info.isDirectory()) {
    const children = (await readdir(target, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) await collect(path.join(target, child.name), `${label}/${child.name}`, out);
    return;
  }
  if (!info.isFile()) return;
  const digest = createHash("sha256").update(await readFile(target)).digest("hex");
  out.push(`${label}\u0000${digest}`);
}

import type { AgentUiStore } from "./ui-store.js";
import type { AgentRepository } from "./repository.js";

/**
 * 把老版本存在平台侧的显示名（`runtime/agent-ui.json` 的 `agents[x].displayName`）搬进 Agent 资产。
 *
 * 为什么要搬：显示名要随 fork/导出/换机走，平台侧那份搬家就丢；更糟的是**查重读不到它**
 * （`nameEntries` 只读 manifest），于是「界面叫小助手」的 Agent 与「新建一个叫小助手的 Agent」
 * 可以同时存在——两张同名卡，而命名空间以为自己是干净的。
 *
 * 只搬「唯一且不冲突」的那一份：
 * - manifest 里已经有显示名 → 平台侧旧值就是过期副本，直接删；
 * - 旧值非法（超长/带换行）或被别人占着 → 删掉并记一条警告，界面回退身份名（可预期，不静默顶旧值）；
 * - 没有对应 Agent 的残留条目 → 删。
 *
 * 幂等：跑完 store 里就没有 `displayName` 了，第二次启动什么都不做。
 */
export async function migrateLegacyDisplayNames(
  agents: AgentRepository,
  store: AgentUiStore,
  log: (message: string) => void = (message) => console.log(message),
): Promise<{ migrated: string[]; dropped: string[] }> {
  const migrated: string[] = [];
  const dropped: string[] = [];
  const data = await store.read().catch(() => undefined);
  if (!data) return { migrated, dropped };
  for (const [key, entry] of Object.entries(data.agents)) {
    const legacy = entry.displayName?.trim();
    if (!legacy) continue;
    let identity = key;
    try {
      const agent = await agents.load(key);
      identity = agent.name;
      // manifest 已有显示名：资产是唯一事实来源，平台侧那份删掉即可。
      if (!agent.displayName) {
        try {
          await agents.setDisplayName(identity, legacy);
          migrated.push(identity);
          log(`[migrate] 显示名「${legacy}」已写入 ${identity} 的 manifest.yaml`);
        } catch (error) {
          dropped.push(identity);
          log(`[migrate] 显示名「${legacy}」（${identity}）无法迁入资产：${error instanceof Error ? error.message : String(error)}——已删除，回退身份名`);
        }
      }
    } catch {
      // 没有这个 Agent 了：旧条目属于已经删掉的 Agent，删掉它，别让同名重建继承旧名字。
      dropped.push(key);
    }
    await store.clearDisplayName(identity).catch(() => undefined);
    if (identity !== key) await store.clearDisplayName(key).catch(() => undefined);
  }
  return { migrated, dropped };
}

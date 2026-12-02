/**
 * Agents CLI —— 元智能体管**下游 agent 升级**的入口（**不走 HTTP、不碰端口**）。
 *
 *   node "$ROOT/dist/common/server/cli/agents.js" audit   [name...]
 *   node "$ROOT/dist/common/server/cli/agents.js" upgrade <name...> | --all
 *   node "$ROOT/dist/common/server/cli/agents.js" merge   <name> [--path <文件>] [--apply]
 *
 * 判据、范围与边界见 docs/详细设计/18。本命令做三件事：
 *   audit   —— 纯读盘点（读 git + 读模板），告诉它谁落后、落了什么、哪些是对方自己改的
 *   upgrade —— 第一步，按判据应用：只覆盖/新增【先天】那部分，绝不删，绝不动对方的后天
 *   merge   —— 第二步，对「它改过、模板也变了」的文件做三方合并（默认预览，--apply 才写）
 *
 * 为什么要有它：让 agent 自己逐个仓库去翻 = "想很久"（上次的教训）。一条命令出表。
 */
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyUpgrade, auditAll, mergeUpgrade, templateFiles } from "../../engine/agent/upgrade.js";
import { exportAgent, importAgentPack } from "../../engine/agent/transfer.js";
import { adoptSharedPool, describeReference, followSharedPool, readReference, referenceRoot } from "../../engine/agent/reference.js";
import { listPool, poolExists, poolFingerprint, poolRevision, readPoolVersion, sharedPoolRoot, sharedPoolSource, SHARED_POOL_NAME, upgradeSharedPool } from "../../engine/agent/shared-pool.js";
import { listUpgradeGuides, markGuideApplied, pendingUpgradeGuides, readGuideLedger, readUpgradeGuide, upgradeGuideDir, GUIDE_EXECUTOR } from "../../engine/agent/upgrade-guide.js";
import { AgentWorkspace } from "../../engine/agent/workspace.js";
import { namingDate } from "../../engine/time/naming.js";
import { ModelConnectionStore } from "../../engine/model-connections/store.js";
import { platform } from "../../../platforms/index.js";
import { resolveDataLayout } from "../data-home.js";
import { resolveRepoRoot } from "../platform.js";
import { printAndExit } from "./output.js";

const USAGE = `Usage:
  node dist/common/server/cli/agents.js audit   [name...]         # 纯读盘点：谁落后、哪些是它自己改的
  node dist/common/server/cli/agents.js upgrade <name...> | --all # 第一步：只升【先天】那部分（自动覆盖）
  node dist/common/server/cli/agents.js merge   <name> [--path <文件>] [--apply] [--json]
                                                                  # 第二步：它改过、模板也变了的，做三方合并
                                                                  # 默认只预览；--apply 才落盘并提交
  node dist/common/server/cli/agents.js export <name> [--out <file>] [--no-state] [--with-history]
                                      [--no-assets] [--no-sessions] [--no-attachments] [--no-memory]
  node dist/common/server/cli/agents.js import <file.zip> [--name <new>] [--on-conflict abort|replace|rename] [--no-state]

  node dist/common/server/cli/agents.js pool              # 共享池长什么样（位置、版本、条目）
  node dist/common/server/cli/agents.js pool upgrade [--dry-run]  # 安装包里的新版池升到数据根（元智能体用）
  node dist/common/server/cli/agents.js pool follow <agent> [name...]  # 让某个 Agent 的本地副本跟随池
  node dist/common/server/cli/agents.js pool adopt <agent> | --all [--dry-run]  # 把复制型 Agent 收回成引用型：与池一致的副本删掉、改从池继承

  node dist/common/server/cli/agents.js guide [show <版本>] [done <版本> --note "..."]
                                                                  # 这一版要求本机做的迁移（未做完 = 没升完）

升级分两步：第一步 upgrade 只作用于四类资产（agent.md / skills / knowledge / workflows；gene.local.md 是本 agent 的后天资产，不在升级范围；平台核心 gene.md 在共享池里，随平台发版与 pool upgrade 走，不属于逐 Agent 的升级），只覆盖"那个 agent 从没动过"的文件；
第二步 merge 对"它自己改过、模板也变了"的文件做三方合并（基线 = 这条路径最后一次上游写入的版本）：干净的直接合，有冲突的只摊出来不写盘。
它自己删过的不复活（见 docs/详细设计/18）。

export 把整个 Agent 打成一个 .zip 文件：资产是**单提交快照**（不含历史；artifacts/ 等产物一律不进包），
默认额外带会话（sessions/ 顶层的 *.json、*.ndjson 对话文本）、附件（sessions/attachments/）与记忆（memory/）
—— git 带不走它们。sessions/ 下的目录（env/ 依赖、workflow-runs/ 运行记录）不是对话，任何情况下都不进包。
import 把它装回来；旧的裸 bundle（.agentpack）与旧的全历史包也能 import。
「--no-state」= 三样运行时数据全不带（等价于 --no-sessions --no-attachments --no-memory）；也可以单独关其中一样，
附件往往是几百 MB 的大头，--no-attachments 只搬会话。--no-assets 只备份数据（这个包导入不回来）。
「--with-history」把全部 git 历史打进包（整机迁移用），体积会随历史增长。
默认拒绝同名覆盖。`;

export interface AgentsCliDeps {
  agentsRoot: string;
  templateRoot: string;
  /** 数据根：import 要用它读本机的模型连接 id，才能丢掉别机的悬空模型。缺省按 agentsRoot 的上级推断。 */
  dataRoot?: string;
  /** 程序目录（安装包 = 自带 `shared-pool/` 的那一层）。缺省按 templateRoot 的上级推断。 */
  programRoot?: string;
}

/** `--flag value`；没有 value（或 next 是另一个 --flag）时返回 undefined。 */
function flagValue(argv: string[], key: string): string | undefined {
  const index = argv.indexOf(`--${key}`);
  if (index < 0) return undefined;
  const next = argv[index + 1];
  return next && !next.startsWith("--") ? next : undefined;
}

function brief(paths: string[], max = 3): string {
  return paths.length <= max ? paths.join(", ") : `${paths.slice(0, max).join(", ")} 等 ${paths.length} 个`;
}

/**
 * 把三方合并结果里的冲突块摘出来 —— 用户要做的是「这处留谁的」，所以必须把两边摆出来。
 * 单边超过 `maxLines` 行就截断（冲突块里往往夹着一大段没变的上下文，全打印会把真正的分歧冲淡）。
 */
function conflictHunks(text: string, maxLines = 12): string[] {
  const lines = text.split("\n");
  const side = (part: string[]): string[] => (part.length <= maxLines
    ? part
    : [...part.slice(0, maxLines), `…（省略 ${part.length - maxLines} 行）`]);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("<<<<<<<")) continue;
    const block: string[] = [];
    for (; i < lines.length; i++) {
      block.push(lines[i]);
      if (lines[i].startsWith(">>>>>>>")) break;
    }
    const cut = block.findIndex((line) => line.startsWith("======="));
    const mine = cut < 0 ? block : block.slice(1, cut);
    const theirs = cut < 0 ? [] : block.slice(cut + 1, -1);
    out.push(["<<<<<<< 它自己写的", ...side(mine), "=======", ...side(theirs), ">>>>>>> 模板"].join("\n"));
  }
  return out;
}

export async function runAgentsCli(argv: string[], deps: AgentsCliDeps): Promise<string> {
  const command = argv[0] ?? "";
  const rest = argv.slice(1);
  const all = rest.includes("--all");
  const names = rest.filter((a) => !a.startsWith("--"));

  switch (command) {
    case "audit": {
      const audits = await auditAll(deps.agentsRoot, deps.templateRoot, names.length ? names : undefined);
      const interesting = audits.filter((a) => a.upgradable.length || a.blocked.length || a.conflicted.length || a.deleted.length);
      if (!interesting.length) return `所有 agent 都是最新的（盘点了 ${audits.length} 个）`;
      return interesting.map((a) => {
        const bits: string[] = [];
        if (a.upgradable.length) bits.push(`可升 ${a.upgradable.length}：${brief(a.upgradable.map((i) => `${i.path}${i.verdict === "add" ? "（新增）" : ""}`))}`);
        if (a.blocked.length) bits.push(`被本地改动挡住 ${a.blocked.length}：${brief(a.blocked)}（先落盘/提交）`);
        if (a.conflicted.length) bits.push(`待合并 ${a.conflicted.length}：${brief(a.conflicted)}（它改过 → 不动）`);
        if (a.deleted.length) bits.push(`它删过 ${a.deleted.length}：${brief(a.deleted)}（不复活）`);
        return `${a.name} — ${bits.join(" · ")}`;
      }).join("\n");
    }

    case "upgrade": {
      // 没点名就什么也不升 —— 除非显式 --all。误敲一次不该动所有人的资产。
      let targets = names;
      if (!targets.length && all) {
        targets = (await auditAll(deps.agentsRoot, deps.templateRoot))
          .filter((a) => a.upgradable.length > 0) // 只挑真有先天可升的；无关脏文件已不挡（逐文件判定）
          .map((a) => a.name);
      }
      if (!targets.length) return `没有指定要升的 agent。用法：agents.js upgrade <name...> 或 --all\n${USAGE}`;

      const lines: string[] = [];
      for (const name of targets) {
        const result = await applyUpgrade(path.join(deps.agentsRoot, name), deps.templateRoot, name);
        const blocked = result.blocked?.length ? `（另有 ${result.blocked.length} 个被本地改动挡住）` : "";
        lines.push(result.skipped
          ? `${name}: 跳过（${result.reason}）${blocked}`
          : `${name}: 升了 ${result.applied.length} 个（${brief(result.applied)}）${blocked}`);
      }
      return lines.join("\n");
    }

    case "merge": {
      const name = names[0];
      if (!name) return `用法：agents.js merge <agent> [--path <文件>] [--apply]\n${USAGE}`;
      const only = flagValue(rest, "path");
      if (only && !(await templateFiles(deps.templateRoot)).includes(only)) {
        return `${only} 不是可升级资产（只认 agent.md / skills/ / knowledge/ / workflows/ 下的文件）`;
      }
      const apply = rest.includes("--apply");
      const report = await mergeUpgrade(path.join(deps.agentsRoot, name), deps.templateRoot, name, {
        paths: only ? [only] : undefined,
        apply,
      });
      if (!report.items.length) {
        return report.blocked.length
          ? `${name}: 没有可合并的（${brief(report.blocked)} 自身有未提交改动，先落盘或提交）`
          : `${name}: 没有待合并的文件`;
      }

      const clean = report.items.filter((item) => item.outcome === "clean");
      const conflicts = report.items.filter((item) => item.outcome === "conflict");
      const noBase = report.items.filter((item) => item.outcome === "no-base");
      const lines: string[] = [`${name} —— 待合并 ${report.items.length} 个${apply ? "" : "（预览：只算不写，加 --apply 才落盘并提交）"}`];

      if (clean.length) {
        const changed = clean.filter((item) => !item.unchanged);
        const same = clean.length - changed.length;
        const what = apply
          ? (report.applied.length ? `已合并并已提交：${brief(report.applied)}` : "未写入（被下方原因挡住）")
          : "可自动合并（两边改动不重叠）";
        lines.push(`  ✔ ${what} ${clean.length} 个：${brief(clean.map((item) => item.path))}${same ? `（其中 ${same} 个合并后与现状一致，不用改）` : ""}`);
      }
      if (conflicts.length) {
        lines.push(`  ! 有冲突 ${conflicts.length} 个（**未写入**，需人工取舍）：${conflicts.map((item) => `${item.path} ${item.conflicts} 处`).join("、")}`);
        for (const item of conflicts) {
          lines.push(`--- ${item.path} ---`);
          for (const hunk of conflictHunks(item.text ?? "")) lines.push(hunk);
        }
      }
      if (noBase.length) {
        lines.push(`  ? 无共同基线 ${noBase.length} 个（两边各自新增同一路径，只能人工比对）：${brief(noBase.map((item) => item.path))}`);
      }
      if (report.blocked.length) lines.push(`  被本地改动挡住：${brief(report.blocked)}（先落盘或提交再合）`);
      return lines.join("\n");
    }

    case "export": {
      const name = names[0];
      if (!name) return `用法：agents.js export <name> [--out <file>] [--no-state] [--with-history] [--no-assets] [--no-sessions] [--no-attachments] [--no-memory]`;
      // 文件名里的日期是给人看的（用户在桌面/下载夹里按日期找），用命名时区而不是 UTC；
      // 否则北京时间 0–8 点导出的包会带上昨天的日期。
      const out = flagValue(rest, "out") ?? path.join(process.cwd(), `${name}-${namingDate(new Date())}.zip`);
      const result = await exportAgent(path.join(deps.agentsRoot, name), path.resolve(out), {
        includeAssets: !rest.includes("--no-assets"),
        includeSessions: !rest.includes("--no-sessions"),
        includeAttachments: !rest.includes("--no-attachments"),
        includeMemory: !rest.includes("--no-memory"),
        includeState: !rest.includes("--no-state"),
        withHistory: rest.includes("--with-history"),
      });
      return [`导出 ${name}@${result.revision.slice(0, 7)} → ${result.file}（${Math.max(1, Math.round(result.bytes / 1024))}KB）`, ...result.warnings].join("\n");
    }

    case "import": {
      const file = names[0];
      if (!file) return `用法：agents.js import <file.zip> [--name <new>] [--on-conflict abort|replace|rename|merge] [--no-state]`;
      const onConflict = flagValue(rest, "on-conflict") as "abort" | "replace" | "rename" | "merge" | undefined;
      // `merge` = 更新（保留本机新增的会话与记忆）；`replace` 会把旧目录整份挪到 `.replaced-*`。
      if (onConflict && !["abort", "replace", "rename", "merge"].includes(onConflict)) return `--on-conflict 只能是 abort / replace / rename / merge`;
      const knownConnectionIds = new Set((await new ModelConnectionStore(deps.dataRoot ?? path.dirname(deps.agentsRoot), platform.secretProtector).list()).map((connection) => connection.id));
      const result = await importAgentPack(deps.agentsRoot, path.resolve(file), { name: flagValue(rest, "name"), onConflict, knownConnectionIds, restoreState: !rest.includes("--no-state") });
      const notes = [result.renamed ? `已改名` : "", result.replaced ? `旧的挪到 ${path.basename(result.replaced)}` : "", ...result.warnings].filter(Boolean);
      return `导入 ${result.name}@${result.revision.slice(0, 7)} → ${path.join(deps.agentsRoot, result.name)}（工作区干净、可 fork）${notes.length ? `\n${notes.join("\n")}` : ""}`;
    }

    case "pool": {
      // 池是**只读**的：真源在平台仓库的 `shared-pool/`（跟代码一起提交、发布），安装时拷到数据根。
      // 这里没有任何写入入口——运行时能写池，就会出现「机器上的池」与「仓库里的池」两个真相。
      const [sub = "show", target, ...others] = names;
      const dataRoot = deps.dataRoot ?? path.dirname(deps.agentsRoot);
      const poolRoot = path.join(dataRoot, SHARED_POOL_NAME);

      // 安装包里那份池（真源）与数据根那份的版本对比，是「要不要升级」的唯一依据。
      const programRoot = deps.programRoot ?? path.dirname(deps.templateRoot);
      const shippedRoot = sharedPoolSource(programRoot);
      const shippedVersion = (await poolExists(shippedRoot)) ? await readPoolVersion(shippedRoot) : null;

      if (sub === "show") {
        if (!(await poolExists(poolRoot))) return `共享池不在（${poolRoot}）：安装包应自带 shared-pool/，重装，或从平台仓库拷一份到该目录。`;
        const listed = await listPool(poolRoot);
        const local = await readPoolVersion(poolRoot);
        const revision = await poolRevision(poolRoot);
        const localFingerprint = await poolFingerprint(poolRoot);
        // 版本号只用于显示；「要不要升」看内容——版本号写忘了也不至于永远不落地。
        const shippedFingerprint = shippedVersion === null ? null : await poolFingerprint(shippedRoot);
        const drift = shippedFingerprint === null
          ? `安装包：找不到（${shippedRoot}）`
          : shippedFingerprint === localFingerprint
            ? `安装包：v${shippedVersion}（与本机一致）`
            : shippedVersion === null || shippedVersion > local
              ? `安装包：v${shippedVersion}　❗本机落后，由元智能体升级：pool upgrade`
              : shippedVersion === local
                ? `安装包：v${shippedVersion}　⚠ 版本号相同但内容不同（改池的人忘了 +1）；pool upgrade 仍会按内容升`
                : `安装包：v${shippedVersion}　⚠ 本机版本号更高但内容不同，仍以安装包为准；pool upgrade`;
        return [
          `共享池：${poolRoot}`,
          `本机：v${local} · 内容 ${revision} · skills ${listed.skills.length} 个 · workflows ${listed.workflows.length} 个`,
          drift,
          `规则：真源是平台仓库的 shared-pool/；安装时只在缺失时拷，升级由元智能体判断（pool upgrade，可 --dry-run）`,
          `skills：${listed.skills.join("、")}`,
          `workflows：${listed.workflows.join("、")}`,
        ].join("\n");
      }

      if (sub === "upgrade") {
        const dryRun = rest.includes("--dry-run");
        // `--theirs`：本机没有基线时，别再「拿不准就保留」，以安装包为准（用户确认过本机没手改）。
        const preferShipped = rest.includes("--theirs");
        const report = await upgradeSharedPool(programRoot, dataRoot, { dryRun, preferShipped });
        const dryNote = dryRun ? "（dry run：一个文件都没动）" : "";
        const head = report.mode === "up-to-date"
          ? report.samePath
            ? `池就是仓库里那份（${shippedRoot}），无需升级。`
            : `共享池已是最新（v${report.to}），没有要升级的。`
          : report.mode === "seeded"
            ? `本机原来没有池，${dryRun ? "将从安装包装 v" : "已从安装包装好 v"}${report.to}。`
            : report.mode === "conflicts-only"
              ? `共享池 v${report.from} → v${report.to}：没有可自动合的文件，只剩冲突等你决定${dryNote}`
              : `共享池 v${report.from} → v${report.to}${dryNote}`;
        const parts = [
          report.versionDrift && report.mode !== "up-to-date" && report.mode !== "seeded"
            ? `⚠ 版本号还是 v${report.to}，但内容变了（忘了 +1）；已按内容处理`
            : "",
          report.baselineMissing
            ? `⚠ 本机池没有基线（状态文件丢了）：分不清哪些是用户自己加的，与新版不同的文件一律保留`
            : "",
          report.added.length ? `新增 ${report.added.length}：${brief(report.added)}` : "",
          report.updated.length ? `更新 ${report.updated.length}：${brief(report.updated)}` : "",
          report.deleted.length ? `删除 ${report.deleted.length}：${brief(report.deleted)}` : "",
          // 冲突一次列全：被截成「等 N 个」时人只能去反编译 dist 猜剩下的是哪些（2026-11-20 实测慢在这）。
          report.kept.length
            ? `冲突 ${report.kept.length}（本机改过或本机独有，已原样保留；要留哪份由你定，新版对照 ${path.join(shippedRoot, "<同名文件>")}）：${report.kept.join("、")}`
            : "",
          report.backup ? `旧池已备份（回滚 = 整份盖回）：${report.backup}` : "",
        ].filter(Boolean);
        return [head, ...parts].join("\n");
      }

      if (sub === "publish") {
        return "共享池不再由运行时发布：改平台仓库的 shared-pool/ 目录（记得升 shared-pool.yaml 的 version），提交发布后随安装包更新。";
      }

      if (sub === "follow") {
        if (!target) return `用法：agents.js pool follow <agent> [name...]`;
        const agentRoot = path.join(deps.agentsRoot, target);
        const manifest = await new AgentWorkspace(agentRoot).readManifest();
        // 引用是**缺省生效**的（池在就是每个 Agent 的引用源，见 `effectiveReference`），所以「跟随」对任何
        // Agent 都成立：它就是把本地同名副本删掉、让池那份接上。
        const poolRoot = await referenceRoot(agentRoot, manifest);
        if (!manifest || !poolRoot) return `${target} 没有可跟随的池（${sharedPoolRoot(agentRoot)} 不在）。`;
        // 没点名 = 只跟随已经过期的那些；点名 = 强制用池版本覆盖本地同名副本。
        const names = others.length
          ? others
          : (await describeReference(agentRoot, manifest))?.outdated ?? [];
        if (!names.length) return `${target} 的本地副本都和池一致，没有要跟随的。`;
        const followed = await followSharedPool(agentRoot, manifest, names);
        return followed.length
          ? `已让 ${target} 跟随池：${followed.join("、")}（改动在工作区未提交，看一眼再提交）`
          : `池里没有这些名字，什么都没做。`;
      }

      if (sub === "adopt") {
        const dryRun = rest.includes("--dry-run");
        // `--all` 只认「当前还是复制型」的那些：已经是引用型的不重复跑（重跑也不会错，只是徒劳）。
        // `names` 里第 1 个是子命令本身（adopt），真正的目标是它后面的那些。
        let targets = target ? [target, ...others] : [];
        if (!targets.length && all) {
          const entries = await readdir(deps.agentsRoot, { withFileTypes: true });
          const candidates: string[] = [];
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const manifest = await new AgentWorkspace(path.join(deps.agentsRoot, entry.name)).readManifest().catch(() => null);
            // 每个 Agent 同一条规则（含 meta-agent）：池是所有人的底座，留下与池逐字节相同的副本只是遮蔽。
            if (manifest && !readReference(manifest)) candidates.push(entry.name);
          }
          targets = candidates.sort();
        }
        if (!targets.length) return `用法：agents.js pool adopt <agent> | --all [--dry-run]`;
        const lines: string[] = [];
        let total = 0;
        for (const name of targets) {
          const agentRoot = path.join(deps.agentsRoot, name);
          const manifest = await new AgentWorkspace(agentRoot).readManifest().catch(() => null);
          if (!manifest) { lines.push(`${name}: 读不到 manifest，跳过`); continue; }
          const report = await adoptSharedPool(agentRoot, manifest, { dryRun });
          const count = (group: "skills" | "knowledge" | "workflows" | "scripts") => report.removed[group].length;
          total += count("skills") + count("knowledge") + count("workflows") + count("scripts");
          const keptSkills = report.kept.skills;
          lines.push([
            `${name}: ${dryRun ? "将删" : "已删"} skills ${count("skills")} · workflows ${count("workflows")} · knowledge ${count("knowledge")} · scripts ${count("scripts")}`,
            keptSkills.length ? `　本地覆盖（与池不同，留着）：${brief(keptSkills)}` : "",
            report.stale.length ? `　❗池里可能是新版（要跟就跟：pool follow ${name} ${report.stale.join(" ")}）：${brief(report.stale)}` : "",
          ].filter(Boolean).join("\n"));
        }
        lines.push(dryRun
          ? `（dry run：一个文件都没删。去掉 --dry-run 才真改；改完要自己提交，这是资产变更）`
          : `共收回 ${total} 条副本 → 引用 ${SHARED_POOL_NAME}（改动在工作区未提交，git revert 可回退）`);
        return lines.join("\n");
      }

      return `error: unknown pool subcommand: ${sub}\n${USAGE}`;
    }

    case "guide": {
      // 升级指南：**每一版要本机自己动手做的迁移**，随安装包发（`<payload>/upgrade-guides/<版本>.md`），
      // 安装时拷进数据根。这里只做三件事：列清单、看正文、记一条做完了。
      // 不在这里执行动作：指南里的每一步都要判断（哪些副本能删、要不要问人），把判断写进脚本只会把它藏起来。
      const [sub = "list", arg] = names;
      const agentRoot = deps.agentsRoot;
      const executor = path.join(agentRoot, GUIDE_EXECUTOR);

      if (sub === "list" || sub === "") {
        const [guides, ledger] = await Promise.all([listUpgradeGuides(executor), readGuideLedger(executor)]);
        if (!guides.length) {
          return [
            `本机没有任何升级指南（${upgradeGuideDir(executor)}）。`,
            `指南随安装包发：装的是新版却没有这个目录，说明那次安装没装全。`,
          ].join("\n");
        }
        const lines = [`升级指南：${upgradeGuideDir(executor)}`, ""];
        for (const guide of guides) {
          const applied = ledger.applied[guide.version];
          const state = applied ? `已做（${applied.at}${applied.note ? ` · ${applied.note}` : ""}）` : "❗未做";
          lines.push(`${applied ? "✔" : "✗"} ${guide.version} — ${guide.title}\n　${state} · 正文：agents.js guide show ${guide.version}`);
        }
        const pending = guides.filter((guide) => !ledger.applied[guide.version]).length;
        lines.push("", pending ? `${pending} 条未做：按指南逐步执行，做完记账 guide done <版本> --note "<做了什么>"` : "全部做完。");
        return lines.join("\n");
      }

      if (sub === "show") {
        if (!arg) return `用法：agents.js guide show <版本>`;
        const body = await readUpgradeGuide(executor, arg);
        return body ?? `没有 ${arg} 这一版的指南（见 agents.js guide 列清单）`;
      }

      if (sub === "done") {
        if (!arg) return `用法：agents.js guide done <版本> --note "<做了什么>"`;
        const note = flagValue(rest, "note");
        await markGuideApplied(executor, arg, note);
        const remaining = (await pendingUpgradeGuides(executor)).map((guide) => guide.version);
        return [`已记账：${arg} 做完了${note ? `（${note}）` : ""}`, remaining.length ? `还剩未做：${remaining.join("、")}` : "升级指南全部做完。"].join("\n");
      }

      return `error: unknown guide subcommand: ${sub}\n${USAGE}`;
    }

    default: {
      // 与 job.js / schedule.js 同一口径：问用法退 0，认不出的子命令退非零。
      if (!command || command === "--help" || command === "-h") return USAGE;
      return `error: unknown command: ${command}\n${USAGE}`;
    }
  }
}

async function main(): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolveRepoRoot(here);
  const layout = resolveDataLayout(process.env, repoRoot);
  const text = await runAgentsCli(process.argv.slice(2), { agentsRoot: layout.agentsRoot, templateRoot: path.join(repoRoot, "meta-agent"), dataRoot: layout.dataRoot });
  // 与 job.js / schedule.js 一致：以 error: 开头即失败；退出时机见 output.ts（等 stdout 刷完）。
  printAndExit(text, text.startsWith("error:") ? 1 : 0);
}

// 只有作为入口直接运行时才连进程 I/O；被 import（测试）时什么都不做。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

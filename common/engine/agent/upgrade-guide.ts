/**
 * 平台升级指南（upgrade guides）：**每一版要本机自己动手做的迁移**，写成可执行的文档。
 *
 * 为什么需要它（2026-11-03）：平台能自己升级的只有代码与共享资产，剩下的动作**装完自己不会发生** ——
 * 典型的就是「0.1.113 把基因收到共享池后，各工作区遗留的 `gene.md` 副本要删掉」「复制型 Agent 要
 * 收回引用型」。这些动作当天是靠人临时想起来才做的，没有地方告诉元智能体去做，所以它的标准结局
 * 是：某一版漏了迁移，下一版踩在半迁移状态上，症状要很久以后才冒出来。
 *
 * 三条设计取舍：
 *
 * 1. **跟版本走，不跟池走**。指南放在 payload 根（`<payloadRoot>/upgrade-guides/<版本>.md`），随
 *    安装包一起发；安装/启动时拷进 `<数据根>/upgrade-guides/`。不放进 `shared-pool/` 是因为它得在
 *    **池升级之前**就被读到——池里那份要池升级完才在，指着它指导池升级是死结。
 * 2. **指南是文档，执行的是 Agent**。动作里有判断（哪些副本能删、要不要问人），写成 shell 脚本
 *    只会把判断藏进脚本；这里只负责「分发 + 记账 + 每轮提醒还有几条没做」。
 * 3. **记账一次，永久生效**。执行状态写在 `<数据根>/runtime/upgrade-guides.json`（不在 git 里），
 *    判定只看「这条记录的版本」，不猜动作有没有做过——幂等由指南自己写清（每步给出「做过」的判据）。
 *
 * 逐 Agent 的模板升级（`agents.js upgrade` / `merge`）与它不是一回事：那个是「把模板搬给一个 Agent」，
 * 这里是「这一版要求整台机器做一次的迁移」。
 */
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { AgentWorkspace } from "./workspace.js";

/** 指南目录名（payload 根与数据根下同名）。 */
export const UPGRADE_GUIDE_DIR = "upgrade-guides";

/** 记账文件名（`<数据根>/runtime/` 下）。 */
export const UPGRADE_GUIDE_LEDGER = "upgrade-guides.json";

/** 指南文件名 = `<版本>.md`；`README.md` 之类不是指南（给发版人看的格式说明）。 */
const GUIDE_FILE = /^(\d+\.\d+\.\d+)\.md$/;

/** 唯一会执行指南的 Agent：元智能体（别的 Agent 看到只会重复执行同一件事）。 */
export const GUIDE_EXECUTOR = "meta-agent";

export interface UpgradeGuide {
  version: string;
  /** 一级标题的正文，取不到时用 `<版本>` 顶替——标题缺失不该让这条指南消失。 */
  title: string;
  /** 绝对路径：读数、报给人都用它，别再让调用方自己拼。 */
  file: string;
}

export interface GuideLedgerEntry {
  /** 记账时间（ISO，UTC）。 */
  at: string;
  /** 做了什么的一句话；给人看的对账依据。 */
  note?: string;
}

export interface GuideLedger {
  applied: Record<string, GuideLedgerEntry>;
}

/** 工作区 → 数据根（`<数据根>/agents/<名字>` 往上两级，与共享池同一推导）。 */
function dataRootOf(agentRoot: string): string {
  return path.dirname(path.dirname(path.resolve(agentRoot)));
}

/** 本机指南目录：`<数据根>/upgrade-guides/`。 */
export function upgradeGuideDir(agentRoot: string): string {
  return path.join(dataRootOf(agentRoot), UPGRADE_GUIDE_DIR);
}

/** 安装包里的指南目录（发版人写的那份，真源）。 */
export function upgradeGuideSourceDir(programRoot: string): string {
  return path.join(programRoot, UPGRADE_GUIDE_DIR);
}

/** 记账文件路径：`<数据根>/runtime/upgrade-guides.json`。 */
export function upgradeGuideLedgerPath(agentRoot: string): string {
  return path.join(dataRootOf(agentRoot), "runtime", UPGRADE_GUIDE_LEDGER);
}

/** 数字段比较（`2.1.3` > `2.1.2`），拿不准返回 0。导出给市场用：别再写第三份。 */
export function compareVersion(a: string, b: string): number {
  const parse = (value: string): number[] | null => {
    const parts = value.split(".");
    return parts.length && parts.every((part) => /^\d+$/.test(part)) ? parts.map(Number) : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return 0;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/** 一级标题（`# ...`），取第一条。 */
function titleOf(body: string): string | null {
  for (const line of body.split(/\r?\n/)) {
    const match = /^#\s+(.+?)\s*$/.exec(line);
    if (match) return match[1];
  }
  return null;
}

/** 读一个目录里的指南，按版本从旧到新。目录不存在 = 没有指南（老版本装的机器就是这样）。 */
async function guidesIn(dir: string): Promise<UpgradeGuide[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const guides: UpgradeGuide[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = GUIDE_FILE.exec(entry.name);
    if (!match) continue;
    const file = path.join(dir, entry.name);
    const body = await readFile(file, "utf8").catch(() => null);
    if (body === null) continue;
    guides.push({ version: match[1], title: titleOf(body) ?? match[1], file });
  }
  return guides.sort((a, b) => compareVersion(a.version, b.version));
}

/** 本机已有的全部指南（安装时拷进来的那些）。 */
export async function listUpgradeGuides(agentRoot: string): Promise<UpgradeGuide[]> {
  return guidesIn(upgradeGuideDir(agentRoot));
}

/** 一条指南的正文。 */
export async function readUpgradeGuide(agentRoot: string, version: string): Promise<string | null> {
  const file = path.join(upgradeGuideDir(agentRoot), `${version}.md`);
  return readFile(file, "utf8").catch(() => null);
}

/** 记账（坏文件当空的读：一份写坏的 JSON 不该让升级永久卡住，也不该被静默当成「都做完了」）。 */
export async function readGuideLedger(agentRoot: string): Promise<GuideLedger> {
  const raw = await readFile(upgradeGuideLedgerPath(agentRoot), "utf8").catch(() => "");
  if (!raw.trim()) return { applied: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<GuideLedger>;
    return { applied: parsed.applied && typeof parsed.applied === "object" ? parsed.applied : {} };
  } catch {
    return { applied: {} };
  }
}

/**
 * 记一条「这个版本做完了」。
 *
 * 只记事实，不校验指南是否存在：指南目录可能被清掉（卸载重装），而这件事做过了。
 */
export async function markGuideApplied(agentRoot: string, version: string, note?: string): Promise<GuideLedger> {
  const ledger = await readGuideLedger(agentRoot);
  ledger.applied[version] = { at: new Date().toISOString(), ...(note?.trim() ? { note: note.trim() } : {}) };
  const file = upgradeGuideLedgerPath(agentRoot);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  return ledger;
}

/** 还没做的指南（按版本由旧到新——顺序有意义：迁移是叠着的）。 */
export async function pendingUpgradeGuides(agentRoot: string): Promise<UpgradeGuide[]> {
  const [guides, ledger] = await Promise.all([listUpgradeGuides(agentRoot), readGuideLedger(agentRoot)]);
  return guides.filter((guide) => !ledger.applied[guide.version]);
}

/**
 * 安装/启动时把 payload 里的指南拷进数据根。
 *
 * 只增不删、同名覆盖：指南是平台自己的文件（没有用户手改这一说），而**旧的必须留着** ——
 * 一台落后好几个版本才升级的机器，要能一次看到全部未做的迁移。用户的文件（README 之类之外的一切）
 * 一律不碰。
 */
export async function installUpgradeGuides(programRoot: string, dataRoot: string, log: (message: string) => void = () => {}): Promise<string[]> {
  const source = upgradeGuideSourceDir(programRoot);
  const guides = await guidesIn(source);
  if (!guides.length) return [];
  const target = path.join(dataRoot, UPGRADE_GUIDE_DIR);
  await mkdir(target, { recursive: true });
  const copied: string[] = [];
  for (const guide of guides) {
    const destination = path.join(target, `${guide.version}.md`);
    const current = await readFile(destination, "utf8").catch(() => null);
    const body = await readFile(guide.file, "utf8");
    if (current === body) continue;
    await copyFile(guide.file, destination);
    copied.push(guide.version);
  }
  if (copied.length) log(`升级指南已更新：${copied.join("、")}（未执行的在 <数据根>/upgrade-guides/，元智能体会被提醒）`);
  return copied;
}

/** 工作区是不是元智能体（目录名或 manifest 身份名）。 */
export async function isGuideExecutor(agentRoot: string): Promise<boolean> {
  if (path.basename(path.resolve(agentRoot)) === GUIDE_EXECUTOR) return true;
  const manifest = await new AgentWorkspace(agentRoot).readManifest().catch(() => null);
  return manifest?.name === GUIDE_EXECUTOR;
}

/** `agents.js` 的绝对路径文案：指南里要让人/Agent 能直接抄命令，不猜路径。 */
function cliCommand(): string {
  return 'node "$ROOT/dist/common/server/cli/agents.js"';
}

/**
 * 每轮注入给元智能体的那一段：还有几条没做、在哪、做完怎么记账。
 *
 * 只在**有未执行指南**时出现，且只给元智能体：别的 Agent 拿去执行会变成两台机器同时删同一批文件。
 * 这里是「提醒」而不是「内容」——正文留在 md 里，因为一份指南通常几屏长，每轮塞进上下文等于
 * 用 §9 的钱买一次读过的内容。
 */
export async function upgradeGuideSection(agentRoot: string): Promise<string | null> {
  if (!(await isGuideExecutor(agentRoot))) return null;
  const pending = await pendingUpgradeGuides(agentRoot);
  if (!pending.length) return null;
  const dir = upgradeGuideDir(agentRoot);
  const lines = [
    `## 平台升级指南（本机有 ${pending.length} 条未执行）`,
    "",
    "平台每一版要本机自己动手做的迁移，写在指南里。**不做 = 没升完**：下一版踩在半迁移状态上，故障会很久以后才冒出来。",
    "",
    `- 目录：\`${dir}\`（每条一个 \`<版本>.md\`）`,
    `- 未执行：${pending.map((guide) => `\`${guide.version}\`（${guide.title}）`).join("、")}`,
    `- 看清单与正文：\`${cliCommand()} guide\` / \`${cliCommand()} guide show <版本>\``,
    `- 按指南做，做完记账：\`${cliCommand()} guide done <版本> --note "<做了什么>"\``,
    "- 指南里要删文件、迁移他人资产的步骤：先把 dry-run 结果给用户看，点头再动（硬边界）。",
  ];
  return lines.join("\n");
}

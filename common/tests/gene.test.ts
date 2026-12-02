import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  GENE_BUDGET,
  GENE_LOCAL_BUDGET,
  GENE_LOCAL_FILE,
  GENE_TASK_LEAD,
  buildTurnPrefix,
  injectCore,
  platformGenePath,
  readGeneLocal,
  readGeneSections,
} from "../engine/session/injection.js";
import { INJECTED_ASSETS, fingerprintInjectedAssets } from "../engine/session/assets.js";
import { UPGRADE_ROOTS } from "../engine/agent/upgrade.js";

/**
 * 基因内容断言用的前缀读取：基因现在默认贴在任务正文前（见 `GENE_TASK_LEAD`），所以这里用
 * `genePlacement: "head"` 把它放回前缀，块本身与位置无关——换位置、改形状都不该让这些「内容」断言失效。
 * 默认路径的「形状」由「基因贴在任务正文前」与「`genePlacement: "head"`」两条测试钔住。
 */
const geneInjected = async (agentRoot: string, options: { stable?: boolean } = {}): Promise<string> => (await buildTurnPrefix(agentRoot, undefined, { genePlacement: "head", ...options })) ?? "";

const roots: string[] = [];

/** 仓库里那份平台基因（真源）：`shared-pool/gene.md`。 */
const REPO_GENE = fileURLToPath(new URL("../../shared-pool/gene.md", import.meta.url));

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * 一个临时**数据根**：`<base>/agents/<name>` + `<base>/shared-pool/`。
 *
 * 工作区根不能直接放 `mkdtemp()` 那一层：平台基因的位置是从工作区往上两级推出来的，放平了就会落到
 * `/shared-pool`（机器上真有这个目录的场合，测试会读到它而不是测试自己造的那份）。
 */
async function dataHome(options: { poolGene?: string | null; poolInstalled?: boolean; agent?: Record<string, string | null> } = {}): Promise<{ agentRoot: string; poolRoot: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "gene-test-"));
  roots.push(base);
  const agentRoot = path.join(base, "agents", "demo");
  const poolRoot = path.join(base, "shared-pool");
  await mkdir(agentRoot, { recursive: true });
  await mkdir(poolRoot, { recursive: true });
  // 池就位看标记文件（`shared-pool.yaml`）：没有它就等于安装不完整，池里的东西一律不认。
  if (options.poolInstalled !== false) await writeFile(path.join(poolRoot, "shared-pool.yaml"), "version: 1\n", "utf8");
  if (options.poolGene) await writeFile(path.join(poolRoot, "gene.md"), options.poolGene, "utf8");
  for (const [name, body] of Object.entries(options.agent ?? {})) {
    if (body === null) continue;
    await mkdir(path.dirname(path.join(agentRoot, name)), { recursive: true });
    await writeFile(path.join(agentRoot, name), body, "utf8");
  }
  return { agentRoot, poolRoot };
}

/** Re-read the repo's own platform gene (the shipped one), so the assertions below pin the real file. */
async function shippedGene(): Promise<{ body: string; agentRoot: string }> {
  const { readFile } = await import("node:fs/promises");
  const body = await readFile(REPO_GENE, "utf8");
  const { agentRoot } = await dataHome({ poolGene: body });
  return { body, agentRoot };
}

/** 数字与阈值：比较符，或「数字 + 单位」。枚举编号（`1 `）与中文数字（`两次`）不算，`事实 > 目标` 这种让位链也不算。 */
function numericHits(body: string): string[] {
  return body
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#")) // 标题行是元信息（版本、预算），不是规则
    .filter((line) => /[≤≥]|\d+\s*[<>]|[<>]\s*\d+|\d+\s*(秒|毫秒|分钟|小时|次|轮|条|个|字符|%|GB|MB|KB)/i.test(line));
}

describe("gene injection", () => {
  it("把共享池里那份平台基因注入进来，工作区里那份遗留副本不再参与", async () => {
    // 这条是整个改动的判据：基因是平台级的，一个 Agent 读到哪一版不该由它自己目录里的副本决定。
    const { agentRoot } = await dataHome({ poolGene: "PLATFORM-CORE\n", agent: { "gene.md": "LEGACY-CORE\n" } });
    expect(await readGeneSections(agentRoot)).toBe("PLATFORM-CORE");
    const prefix = (await geneInjected(agentRoot)) as string;
    expect(prefix).toContain("PLATFORM-CORE");
    expect(prefix).not.toContain("LEGACY-CORE");
  });

  it("池里还没有基因时退回工作区那份，老安装不会一夜之间没有公理", async () => {
    // 迁移兼容：已经装出去的机器要等 `pool upgrade` 才会拿到池里的基因，那之前不能空着。
    const { agentRoot } = await dataHome({ agent: { "gene.md": "LEGACY-CORE\n" } });
    expect(await readGeneSections(agentRoot)).toBe("LEGACY-CORE");
  });

  it("池没装全（连标记文件都没有）就不认池里的基因，免得读到半残的目录", async () => {
    const { agentRoot, poolRoot } = await dataHome({ poolGene: "HALF-INSTALLED\n", poolInstalled: false, agent: { "gene.md": "LEGACY-CORE\n" } });
    expect(await readGeneSections(agentRoot)).toBe("LEGACY-CORE");
    expect(platformGenePath(agentRoot)).toBe(path.join(poolRoot, "gene.md"));
  });

  it("两处都没有时退回 agent.md 里的旧格式标记区", async () => {
    const { agentRoot } = await dataHome({ agent: { "agent.md": "# x\n\n<!-- gene:start -->\nANCIENT-CORE\n<!-- gene:end -->\n" } });
    expect(await readGeneSections(agentRoot)).toBe("ANCIENT-CORE");
  });

  it("keeps the shipped platform gene inside its budget, counted on the injected body", async () => {
    const { agentRoot } = await shippedGene();
    const core = await readGeneSections(agentRoot);
    expect(core).toBeTruthy();
    // Markers and any notes around them never reach the model, so they must not count either.
    expect([...(core as string)].length).toBeLessThanOrEqual(GENE_BUDGET);
  });

  it("injects the core alone, byte for byte, when the Agent has no local layer", async () => {
    const { agentRoot } = await dataHome({ poolGene: "CORE-ONE\nCORE-TWO\n" });
    expect(await readGeneLocal(agentRoot)).toBeNull();
    const prefix = await geneInjected(agentRoot);
    expect(prefix).toContain("[Self-Evolution Gene]\n\nCORE-ONE\nCORE-TWO");
    expect(prefix).not.toContain(GENE_LOCAL_FILE);
  });

  it("injects the local layer after the core, and says the core wins", async () => {
    const { agentRoot } = await dataHome({ poolGene: "CORE-LINE\n", agent: { [GENE_LOCAL_FILE]: "LOCAL-LINE\n" } });
    const prefix = (await geneInjected(agentRoot)) as string;
    expect(prefix.indexOf("CORE-LINE")).toBeGreaterThan(-1);
    expect(prefix.indexOf("CORE-LINE")).toBeLessThan(prefix.indexOf("LOCAL-LINE"));
    expect(prefix).toContain(GENE_LOCAL_FILE);
    expect(prefix).toContain("与核心冲突时一律以核心为准");
  });

  it("drops a local layer that has no core to specialise", async () => {
    const { agentRoot } = await dataHome({ agent: { [GENE_LOCAL_FILE]: "LOCAL-LINE\n" } });
    expect(await geneInjected(agentRoot)).not.toContain("LOCAL-LINE");
  });

  it("reports an over-budget body instead of truncating it", async () => {
    const body = "y".repeat(GENE_LOCAL_BUDGET + 20);
    const { agentRoot } = await dataHome({ poolGene: "CORE\n", agent: { [GENE_LOCAL_FILE]: body } });
    const prefix = (await geneInjected(agentRoot)) as string;
    expect(prefix).toContain(body); // nothing is silently dropped
    expect(prefix).toContain(`本地层 ${GENE_LOCAL_BUDGET + 20}/${GENE_LOCAL_BUDGET}`);
  });

  it("ships only the marked region of the local layer, so it can carry its own notes", async () => {
    const { agentRoot } = await dataHome({
      poolGene: "CORE\n",
      agent: { [GENE_LOCAL_FILE]: "# 本地层说明\n\n<!-- gene:start -->\nLOCAL-LINE\n<!-- gene:end -->\n\n维护记录：2026-10-24 起\n" },
    });
    const local = await readGeneLocal(agentRoot);
    expect(local).toBe("LOCAL-LINE");
  });

  it("reports an over-budget core too, even when there is no local layer", async () => {
    // 无本地层时并不「逐字不变」：核心超 700 会多一行提示。这是故意的（静默超预算更坏），用测试钉住。
    const { agentRoot } = await dataHome({ poolGene: "z".repeat(GENE_BUDGET + 5) });
    const prefix = (await geneInjected(agentRoot)) as string;
    expect(prefix).toContain(`核心 ${GENE_BUDGET + 5}/${GENE_BUDGET}`);
    expect(prefix).not.toContain(GENE_LOCAL_FILE);
  });

  it("keeps the gene a set of principles: no numbers, thresholds or tool parameters", async () => {
    // 基因规定判断，参数由领域资产携带：阈值写进 agent.md / skill，改它才不会动摇公理。
    const { agentRoot } = await shippedGene();
    expect(numericHits((await readGeneSections(agentRoot)) as string)).toEqual([]);
    // 各 Agent 的本地层不在仓库里，测试扫不到；只能把禁令写进逐轮注入的标题，让它自己看见。
    const { agentRoot: withLocal } = await dataHome({ poolGene: "CORE\n", agent: { [GENE_LOCAL_FILE]: "LOCAL\n" } });
    expect(await geneInjected(withLocal)).toContain("不写数字");
  });

  it("keeps every clause of the efficiency rule (第 1、6 条) inside the injected body", async () => {
    // 效率规则 2026-11-20 起分两处：请求次数与并行在第 1 条，读写与工具选择在第 6 条。
    // 按分句钉住：删掉任一分句，注入了也等于没生效，测试先红。
    const { agentRoot } = await shippedGene();
    const core = (await readGeneSections(agentRoot)) as string;
    const line = (n: string): string | undefined => core.split("\n").find((l) => l.trimStart().startsWith(n + " "));
    const first = line("1");
    expect(first, "第 1 条（效率与轮次）不在注入核心中").toBeTruthy();
    // 用户 2026-11-20 定稿的 9 条原文，一个字不许改（第 10 条已并入第 1 条）。
    expect(first).toBe("1 效率与轮次：高效高效高效， 最少 LLM 请求、轮内并行、批量采集、不要重复劳动不要重复劳动。");
    const rule = line("6");
    expect(rule, "第 6 条（读取与工具纪律）不在注入核心中").toBeTruthy();
    // 2026-11-24 用户要求：原来那句「按内容找命中用检索，按行号取整段用读取」太抽象，改成可执行的工具名与动作；
    // 同日第二轮：平台已给 `read` 加 `pattern`（按内容直接取命中段），所以把「先 rg 再 read」也钉成禁止动作。
    for (const clause of ["跨文件找在哪用 rg/grep", "按内容找就用 read 带 pattern", "不先 rg/grep 再 read 取段", "整段读用 read 带 offset/limit", "不用 sed/awk/head/tail 代替 read 切片", "不重复读", "已确认的不再确认", "大输出只取命中片段", "专用工具优先"]) expect(rule as string).toContain(clause);
    // 分句用「→」串，不是口号行：至少要有 3 个可执行步骤。
    expect((rule as string).split(/[；。→]/).filter((s) => s.trim()).length).toBeGreaterThanOrEqual(3);
  });

  it("keeps the reply-shape rule (第 8 条) asking for conclusion-first, no process log", async () => {
    // 2026-11-12 用户实测反馈：回复整段无换行、「一坨」。当时靠第 6 条的「分段排版」压着；
    // 2026-11-20 用户定稿 9 条原文没有这句（原本要求一字不动地替换），所以这里只钉它确实还要求
    // 「首句结论 / 不写流水账」；分段排版改由各 Agent 的 agent.md `## Reply Style` 承载。
    const { agentRoot } = await shippedGene();
    const core = (await readGeneSections(agentRoot)) as string;
    const rule = core.split("\n").find((l) => l.trimStart().startsWith("8 "));
    expect(rule, "第 8 条（改动与输出纪律）不在注入核心中").toBeTruthy();
    for (const clause of ["最小改动", "可回退", "首句结论", "不写流水账", "未要求不新建文件"]) expect(rule as string).toContain(clause);
  });

  it("钉住用户 2026-11-20 定稿的 9 条原文（一个字不许改）", async () => {
    // 改基因要人批准，且这版是用户逐条给的原文；谁再「优化措辞」就直接红。
    // 原第 10 条（「高效高效高效， 不要做重复工作不要做重复工作。」）按用户 2026-11-20 要求并入第 1 条，
    // 原话保留在第 1 条里，不再单列。
    const { agentRoot } = await shippedGene();
    const core = (await readGeneSections(agentRoot)) as string;
    const numbered = core.split("\n").filter((l) => /^\d+ /.test(l));
    expect(numbered).toEqual([
      "1 效率与轮次：高效高效高效， 最少 LLM 请求、轮内并行、批量采集、不要重复劳动不要重复劳动。",
      "2 验收与计划：开工定目标/判据/验收人，复杂先给计划",
      "3 目标稳定：缺项才问，不缺带假设做；执行中不改目标，只改实现",
      "4 溯源：结论标 文件:行/命令输出/「推断」「未知」",
      "5 验证：成功≠生效，涉及“改没改成”必复验，未验证推断不用于不可逆动作",
      "6 读取与工具纪律：跨文件找在哪用 rg/grep；单个文件里按内容找就用 read 带 pattern 直接取命中段，不先 rg/grep 再 read 取段；整段读用 read 带 offset/limit，不用 sed/awk/head/tail 代替 read 切片；读到的不重复读、已确认的不再确认、大输出只取命中片段、专用工具优先。",
      "7 失败处理：先定位原因，不原样重试；同一路径再失败即换法或上报",
      "8 改动与输出纪律：最小改动、可回退、一步一验证、等待不空转；首句结论、不写流水账、未要求不新建文件",
      "9 自进化与边界：重复失败/重复劳动/持续缺口/更好方法时改自身资产，先基线后复测、退化回滚、改 gene 与 agent.md 须批准；默认执行，硬边界才拒绝并给后果与替代",
    ]);
  });

  it("平台改一条公理，所有 Agent 的注入指纹都跟着变（否则运行中的会话读不到新版）", async () => {
    const { agentRoot, poolRoot } = await dataHome({ poolGene: "CORE-V1\n" });
    const before = await fingerprintInjectedAssets(agentRoot);
    await writeFile(path.join(poolRoot, "gene.md"), "CORE-V2\n", "utf8");
    expect(await fingerprintInjectedAssets(agentRoot)).not.toBe(before);
  });

  it("never lets self-upgrade touch the gene: 核心归平台池，本地层归 Agent 自己", () => {
    // 基因改了归属：核心在共享池里、随平台发版（`pool upgrade`），逐 Agent 的升级不该碰它——
    // 碰了就会把每个工作区里那份遗留副本改成模板内容，双真源就此坐实。
    expect(UPGRADE_ROOTS).not.toContain("gene.md");
    expect(UPGRADE_ROOTS).not.toContain(GENE_LOCAL_FILE);
    // 本地层必须在注入资产里，否则改了它不会触发会话重建，等于不生效。
    expect([...INJECTED_ASSETS]).toContain(GENE_LOCAL_FILE);
  });

  it("基因贴在任务正文前，作为本任务的规则（2026-11-04 用户要求）", async () => {
    // 用户要求「把基因变成任务要求」：注入形状是 前缀 → [Current Task Context] → 引导语 → 基因 → 任务正文。
    // 依据：同一句话放在整段前缀里实测是 WEAK（118→103），作为任务开场的前缀却 EFFECTIVE（93→82）；
    // 差别在它是不是这个任务的规格，所以位置跟着改。
    const { agentRoot } = await shippedGene();
    const injected = await injectCore(agentRoot, "TASK-BODY");
    const title = injected.indexOf("[Current Task Context]");
    expect(title).toBeGreaterThan(-1);
    expect(injected.indexOf(GENE_TASK_LEAD)).toBeGreaterThan(title);
    expect(injected.indexOf(GENE_TASK_LEAD)).toBeLessThan(injected.indexOf("[Self-Evolution Gene]"));
    expect(injected.indexOf("[Self-Evolution Gene]")).toBeLessThan(injected.indexOf("TASK-BODY"));
    // 平台不再往消息前拼那句话（2026-11-05）：规则在基因第 1 条，消息就是用户原话。
    expect(injected).not.toContain("用最少的llm请求次数");
    // 基因只发一份：前缀里不能再出现第二块（否则同一段规则每轮付两遍）。
    expect(injected.indexOf("[Self-Evolution Gene]")).toBe(injected.lastIndexOf("[Self-Evolution Gene]"));
    const core = (await readGeneSections(agentRoot)) as string;
    expect(core).toContain("1 效率与轮次：高效高效高效， 最少 LLM 请求");
    // 只有第 1 条谈请求次数（同一句话只在一处）。
    expect(core.split("\n").filter((l) => l.includes("LLM 请求"))).toHaveLength(1);
  });

  it("`genePlacement: \"head\"` 把基因放回整段前缀的最前面（A/B 对照臂用）", async () => {
    const { agentRoot } = await shippedGene();
    const head = await injectCore(agentRoot, "TASK-BODY", [], undefined, { genePlacement: "head" });
    expect(head.indexOf("[Self-Evolution Gene]")).toBeLessThan(head.indexOf("[Current Task Context]"));
    expect(head).not.toContain(GENE_TASK_LEAD);
  });

  it("用户消息原样注入，前面不再拼任何平台话（2026-11-05 用户要求：规则归基因第 1 条）", async () => {
    const { agentRoot } = await shippedGene();
    const injected = await injectCore(agentRoot, "TASK-BODY");
    expect(injected).toContain("TASK-BODY");
    expect(injected).not.toContain("用最少的llm请求次数：");
  });

  it("工具使用规则只在基因里出现一次，注入里不再单开一段（2026-11-04 用户要求）", async () => {
    // 为什么钉这条：这段文字原本是代码常量、单独插在任务正文正前方，后来搬进基因。用户要求「都放 gene 里，
    // 重复的去掉」，因为同一句话在上下文里出现两遍只白烧 token。钉两个方向：基因里有、注入里没有第二份。
    const { agentRoot } = await dataHome({ poolGene: "CORE\n" });
    const every = await injectCore(agentRoot, "TASK-BODY");
    const lean = await injectCore(agentRoot, "TASK-BODY", [], undefined, { stable: false });
    // 结构：前缀 → 标题 → 规则引导语 → 正文，中间不再夹别的段落。
    for (const injected of [every, lean]) {
      expect(injected).toContain("[Current Task Context]\n\n" + GENE_TASK_LEAD);
      expect(injected).not.toContain("## 工具使用");
    }
    // 规则本身仍要每轮读得到，且来源是平台基因（不是 agent.md、不是代码常量）。
    const { agentRoot: shipped } = await shippedGene();
    const core = (await readGeneSections(shipped)) as string;
    const prefix = (await geneInjected(shipped, { stable: false })) as string;
    for (const clause of ["最少 LLM 请求", "专用工具优先"]) expect(core).toContain(clause);
    expect(prefix).toContain("专用工具优先");
  });
});

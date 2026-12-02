import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GUIDE_EXECUTOR,
  installUpgradeGuides,
  listUpgradeGuides,
  markGuideApplied,
  pendingUpgradeGuides,
  readGuideLedger,
  readUpgradeGuide,
  upgradeGuideDir,
  upgradeGuideLedgerPath,
  upgradeGuideSection,
} from "../engine/agent/upgrade-guide.js";
import { buildTurnPrefix } from "../engine/session/injection.js";
import { runAgentsCli } from "../server/cli/agents.js";

/**
 * 升级指南：**每一版要本机自己动手做的迁移**。
 *
 * 这里守四件事：分发（安装时拷进数据根、只增不删）、解析（文件名即版本、README 不算）、
 * 记账（做过的不再提醒）、注入（只在有未做时、只给元智能体）。
 *
 * 最容易退化的两处：`README.md` 被当成指南（多一条永远做不完的待办），以及**给所有 Agent 注入**
 * （两台机器会同时删同一批文件）。
 */
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** 临时数据根：`<base>/agents/<name>` + `<base>/upgrade-guides/` + 可选的 payload 根。 */
async function layout(name = GUIDE_EXECUTOR): Promise<{ base: string; agentRoot: string; programRoot: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "guide-test-"));
  roots.push(base);
  const agentRoot = path.join(base, "agents", name);
  const programRoot = path.join(base, "payload");
  await mkdir(agentRoot, { recursive: true });
  await mkdir(programRoot, { recursive: true });
  return { base, agentRoot, programRoot };
}

async function writeManifest(agentRoot: string, name: string): Promise<void> {
  await mkdir(path.join(agentRoot, ".agent"), { recursive: true });
  await writeFile(path.join(agentRoot, ".agent", "manifest.yaml"), `name: ${name}\n`);
}

async function writeGuide(dir: string, version: string, title: string, body = "步骤"): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${version}.md`), `# ${title}\n\n${body}\n`, "utf8");
}

describe("升级指南 · 解析", () => {
  it("文件名即版本，标题取一级标题，README 与其它文件都不算", async () => {
    const { agentRoot } = await layout();
    const dir = upgradeGuideDir(agentRoot);
    await writeGuide(dir, "0.1.113", "基因归共享池");
    await writeGuide(dir, "0.1.120", "更晚的一版");
    await writeFile(path.join(dir, "README.md"), "# 怎么写指南\n", "utf8");
    await writeFile(path.join(dir, "notes.txt"), "x", "utf8");

    const guides = await listUpgradeGuides(agentRoot);
    expect(guides.map((guide) => guide.version)).toEqual(["0.1.113", "0.1.120"]);
    expect(guides[0].title).toBe("基因归共享池");
  });

  it("按版本号数值排序，不是按字符串（0.1.99 < 0.1.113）", async () => {
    const { agentRoot } = await layout();
    const dir = upgradeGuideDir(agentRoot);
    await writeGuide(dir, "0.1.113", "新");
    await writeGuide(dir, "0.1.99", "旧");

    expect((await listUpgradeGuides(agentRoot)).map((guide) => guide.version)).toEqual(["0.1.99", "0.1.113"]);
  });

  it("没有标题的指南仍然存在（标题缺失不该让这条迁移消失）", async () => {
    const { agentRoot } = await layout();
    const dir = upgradeGuideDir(agentRoot);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "0.1.113.md"), "直接写步骤\n", "utf8");

    const [guide] = await listUpgradeGuides(agentRoot);
    expect(guide.title).toBe("0.1.113");
  });

  it("目录不存在 = 没有指南（老版本装的机器就是这样），不抛错", async () => {
    const { agentRoot } = await layout();
    expect(await listUpgradeGuides(agentRoot)).toEqual([]);
    expect(await pendingUpgradeGuides(agentRoot)).toEqual([]);
    expect(await readUpgradeGuide(agentRoot, "0.1.113")).toBeNull();
  });
});

describe("升级指南 · 记账", () => {
  it("记过的版本从待办里消失，正文照样读得到", async () => {
    const { agentRoot } = await layout();
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "迁移");
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.120", "再迁移");

    expect((await pendingUpgradeGuides(agentRoot)).map((guide) => guide.version)).toEqual(["0.1.113", "0.1.120"]);
    await markGuideApplied(agentRoot, "0.1.113", "删了 16 份副本");

    const ledger = await readGuideLedger(agentRoot);
    expect(ledger.applied["0.1.113"].note).toBe("删了 16 份副本");
    expect((await pendingUpgradeGuides(agentRoot)).map((guide) => guide.version)).toEqual(["0.1.120"]);
    expect(await readUpgradeGuide(agentRoot, "0.1.113")).toContain("迁移");
  });

  it("记账文件写坏时当空的读：既不让升级永久卡住，也不假装都做完了", async () => {
    const { agentRoot } = await layout();
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "迁移");
    await mkdir(path.dirname(upgradeGuideLedgerPath(agentRoot)), { recursive: true });
    await writeFile(upgradeGuideLedgerPath(agentRoot), "{ 不是 json", "utf8");

    expect(await readGuideLedger(agentRoot)).toEqual({ applied: {} });
    expect(await pendingUpgradeGuides(agentRoot)).toHaveLength(1);
  });

  it("记账落在 runtime/ 下，不在任何 Agent 工作区里", async () => {
    const { base, agentRoot } = await layout();
    await markGuideApplied(agentRoot, "0.1.113");
    expect(upgradeGuideLedgerPath(agentRoot)).toBe(path.join(base, "runtime", "upgrade-guides.json"));
    expect(JSON.parse(await readFile(upgradeGuideLedgerPath(agentRoot), "utf8")).applied["0.1.113"].at).toBeTruthy();
  });
});

describe("升级指南 · 分发", () => {
  it("安装时把 payload 里的指南拷进数据根，只增不删、同名覆盖", async () => {
    const { base, programRoot } = await layout();
    const source = path.join(programRoot, "upgrade-guides");
    await writeGuide(source, "0.1.113", "第一版", "旧正文");
    await writeGuide(source, "0.1.120", "第二版");
    const target = path.join(base, "upgrade-guides");
    // 本机已有的、payload 里已没有的旧指南必须留住：落后好几个版本的机器要能一次看到全部欠账。
    await writeGuide(target, "0.1.100", "很久以前的");

    const messages: string[] = [];
    const copied = await installUpgradeGuides(programRoot, base, (message) => messages.push(message));

    expect(copied).toEqual(["0.1.113", "0.1.120"]);
    expect((await listUpgradeGuides(path.join(base, "agents", "x"))).map((guide) => guide.version)).toEqual(["0.1.100", "0.1.113", "0.1.120"]);
    expect(messages[0]).toContain("升级指南已更新");
  });

  it("内容没变就不重写、不打日志（每次启动都会调它）", async () => {
    const { base, programRoot } = await layout();
    await writeGuide(path.join(programRoot, "upgrade-guides"), "0.1.113", "第一版");
    await installUpgradeGuides(programRoot, base);

    const messages: string[] = [];
    expect(await installUpgradeGuides(programRoot, base, (message) => messages.push(message))).toEqual([]);
    expect(messages).toEqual([]);
  });

  it("payload 里没有指南目录时什么都不做（源码检出、测试环境）", async () => {
    const { base, programRoot } = await layout();
    expect(await installUpgradeGuides(programRoot, base)).toEqual([]);
  });
});

describe("升级指南 · 注入", () => {
  it("元智能体有未做时会看到提醒，含目录、版本与记账命令", async () => {
    const { agentRoot } = await layout();
    await writeManifest(agentRoot, GUIDE_EXECUTOR);
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "基因归共享池");

    const section = await upgradeGuideSection(agentRoot);
    expect(section).toContain("平台升级指南（本机有 1 条未执行）");
    expect(section).toContain("`0.1.113`（基因归共享池）");
    expect(section).toContain(upgradeGuideDir(agentRoot));
    expect(section).toContain("guide done <版本>");
  });

  it("做完再注入就看不到（提醒随记账消失，不用等稳定块过期）", async () => {
    const { agentRoot } = await layout();
    await writeManifest(agentRoot, GUIDE_EXECUTOR);
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "迁移");
    await markGuideApplied(agentRoot, "0.1.113");

    expect(await upgradeGuideSection(agentRoot)).toBeNull();
  });

  it("别的 Agent 看不到——两台 Agent 同时删同一批文件是事故", async () => {
    const { agentRoot } = await layout("设计");
    await writeManifest(agentRoot, "设计");
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "迁移");

    expect(await upgradeGuideSection(agentRoot)).toBeNull();
    // 目录名不是 meta-agent 但身份名是（改名/迁移过的机器）也要认。
    const renamed = await layout("meta-agent-copy");
    await writeManifest(renamed.agentRoot, GUIDE_EXECUTOR);
    await writeGuide(upgradeGuideDir(renamed.agentRoot), "0.1.113", "迁移");
    expect(await upgradeGuideSection(renamed.agentRoot)).toContain("未执行");
  });

  it("不再进每轮前缀——改由元智能体的 agent.md 引用 + `guide` 现查（2026-11-05）", async () => {
    const { agentRoot } = await layout();
    await writeManifest(agentRoot, GUIDE_EXECUTOR);
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "迁移");

    const prefix = (await buildTurnPrefix(agentRoot)) ?? "";
    expect(prefix).not.toContain("平台升级指南");
    // 内容仍可取到（CLI 与单测靠它），只是不再每轮带进上下文。
    expect(await upgradeGuideSection(agentRoot)).toContain("未执行");
  });
});

describe("升级指南 · CLI", () => {
  async function cli(agentRoot: string, args: string[]): Promise<string> {
    return runAgentsCli(args, { agentsRoot: path.dirname(agentRoot), templateRoot: path.join(path.dirname(agentRoot), "..", "meta-agent") });
  }

  it("guide 列清单：未做标 ✗、做过的标 ✔ 并带记账时间", async () => {
    const { agentRoot } = await layout();
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "基因归共享池");
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.120", "更晚的一版");
    await markGuideApplied(agentRoot, "0.1.113", "删了 16 份副本");

    const text = await cli(agentRoot, ["guide"]);
    expect(text).toContain("✔ 0.1.113 — 基因归共享池");
    expect(text).toContain("已做");
    expect(text).toContain("✗ 0.1.120 — 更晚的一版");
    expect(text).toContain("1 条未做");
  });

  it("guide show 出正文；不存在的版本说明白而不是静默空串", async () => {
    const { agentRoot } = await layout();
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "标题", "第 1 步 · 删副本");

    expect(await cli(agentRoot, ["guide", "show", "0.1.113"])).toContain("第 1 步 · 删副本");
    expect(await cli(agentRoot, ["guide", "show", "9.9.9"])).toContain("没有 9.9.9");
  });

  it("guide done 记账并报还剩几条 —— 没有它，提醒永不消失", async () => {
    const { agentRoot } = await layout();
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.113", "迁移");
    await writeGuide(upgradeGuideDir(agentRoot), "0.1.120", "再迁移");

    expect(await cli(agentRoot, ["guide", "done", "0.1.113", "--note", "删了 16 份 gene.md"])).toContain("还剩未做：0.1.120");
    expect((await readGuideLedger(agentRoot)).applied["0.1.113"].note).toBe("删了 16 份 gene.md");
    expect(await cli(agentRoot, ["guide", "done", "0.1.120"])).toContain("全部做完");
  });

  it("本机没有任何指南时说清楚（装不全才会这样），不是空表", async () => {
    const { agentRoot } = await layout();
    expect(await cli(agentRoot, ["guide"])).toContain("没有任何升级指南");
  });
});

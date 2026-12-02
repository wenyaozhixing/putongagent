import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentRepository, AgentWorkspace } from "../engine/agent/index.js";
import { listKnowledge, listSkillSummaries, listSkills, listWorkflows, readSkill, readWorkflow } from "../engine/agent/skill-runner.js";
import { describeReference, followSharedPool, readReference } from "../engine/agent/reference.js";
import { listPool, poolExists, poolRevision } from "../engine/agent/shared-pool.js";
import { fingerprintInjectedAssets } from "../engine/session/assets.js";
import { applyUpgrade } from "../engine/agent/upgrade.js";
import { buildCapabilityList, readGeneSections } from "../engine/session/injection.js";
import { GitRepository } from "../engine/storage/git.js";
import { exportAgent, importAgentPack } from "../engine/agent/transfer.js";
import { runAgentsCli } from "../server/cli/agents.js";

/**
 * 资产引用（`manifest.asset_ref`）：新建的 Agent 不复制资产，引用**平台共享池**
 * （`<数据根>/shared-pool/`）。
 *
 * 这些用例守的是引用模型的边界：只有一层、本地优先、memory 不共享、白名单生效、导出必须能独立打开，
 * 以及「池发布后引用型 Agent 下一轮就是新版」。
 */

const tempRoots: string[] = [];
const gitEnv = {
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
};

beforeAll(() => {
  process.env.GIT_AUTHOR_NAME = "self-improve-agents-test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
  process.env.GIT_COMMITTER_NAME = "self-improve-agents-test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";
});

afterAll(() => {
  for (const [key, value] of Object.entries(gitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("资产引用（平台共享池）", () => {
  it("新建 Agent 只留一条 `meta-assets` Skill 和一条引用，其余资产一行都不复制", async () => {
    const { repo, metaRoot, poolRoot } = await scratch();
    const agent = await repo.create({ name: "fresh", description: "新 agent" });

    expect(agent.manifest.asset_ref).toMatchObject({ pool: "shared-pool", groups: ["skills", "knowledge", "workflows", "scripts"] });
    // 本地只剩那条说明用的 Skill：`skills/` 里没有共享技能的任何副本。
    await expect(readFile(path.join(agent.root, "skills", "meta-assets", "SKILL.md"), "utf8")).resolves.toContain("shared-pool");
    await expect(readFile(path.join(agent.root, "skills", "self-improve", "SKILL.md"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(agent.root, "knowledge", "wiki", "shared.yaml"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(agent.root, "workflows", "self-evolve", "workflow.yaml"), "utf8")).rejects.toThrow();

    // 但清单里它「有」这些能力：解析层把共享池补了进来，共享来的标 `inherited`。
    expect((await listSkills(agent)).sort()).toEqual(["meta-assets", "self-improve", "verify"]);
    const summaries = await listSkillSummaries(agent);
    expect(summaries.find((item) => item.name === "self-improve")?.inherited).toBe(true);
    expect(summaries.find((item) => item.name === "meta-assets")?.inherited).toBeUndefined(); // 本地那份不标 inherited
    expect(await readSkill(agent, "self-improve")).toContain("name: self-improve");
    expect((await listWorkflows(agent)).map((item) => `${item.id}:${item.inherited ?? false}`)).toEqual(["self-evolve:true"]);
    expect(await readWorkflow(agent, "self-evolve")).toContain("id: self-evolve");
    // 知识同理：本地一开始没有，全部从池里来，所以界面默认藏起来时要靠这个标记。
    const knowledge = await listKnowledge(agent);
    expect(knowledge.length).toBeGreaterThan(0);
    expect(knowledge.some((item) => item.inherited === true)).toBe(true);

    // 池来自发行包（安装时拷到数据根），新建 Agent 只引用它。
    expect(await poolExists(poolRoot)).toBe(true);
    expect(await poolRevision(poolRoot)).toMatch(/^[0-9a-f]{12}$/);
    expect(metaRoot).toBe(path.join(path.dirname(agent.root), "meta-agent"));

    // 记忆不共享：引用只覆盖 skills/knowledge/workflows/scripts。
    const memory = await readFile(path.join(agent.root, "memory", "MEMORY.md"), "utf8");
    expect(memory).toContain("【用法】");
    expect(memory).not.toContain("元智能体的用户偏好");
    expect((await new GitRepository(agent.root).status()).clean).toBe(true);
    // 身份是它自己的一份；基因则相反——平台级、来自池，工作区里不该再有一份（2026-11-03 改）。
    expect(await readFile(path.join(agent.root, "agent.md"), "utf8")).toContain("共享资产");
    await expect(readFile(path.join(agent.root, "gene.md"), "utf8")).rejects.toThrow();
    expect(await readGeneSections(agent.root)).toContain("平台基因");
  });

  it("池是一份内容，不是一套生成逻辑：池里有什么，引用型 Agent 下一轮就读到什么", async () => {
    const { repo, poolRoot } = await scratch();
    const agent = await repo.create({ name: "fresh", description: "" });
    expect((await listPool(poolRoot)).skills).toEqual(["self-improve", "verify"]);
    expect(await readSkill(agent, "verify")).toContain("# 共享池版");

    // 往池里加一条（真源是仓库里的 shared-pool/，这里直接改那份目录），不用发布、不用重启。
    await mkdir(path.join(poolRoot, "skills", "peer-collab"), { recursive: true });
    await writeFile(path.join(poolRoot, "skills", "peer-collab", "SKILL.md"), "---\nname: peer-collab\n---\n# 新能力\n", "utf8");
    expect((await listPool(poolRoot)).skills).toEqual(["peer-collab", "self-improve", "verify"]);
    expect(await readSkill(agent, "peer-collab")).toContain("# 新能力");

    // 池里删一条，引用型 Agent 也就没有了——同样的单向关系。
    await rm(path.join(poolRoot, "skills", "peer-collab"), { recursive: true, force: true });
    expect(await listSkills(agent)).not.toContain("peer-collab");
  });

  it("池缺失（安装不完整）时新建 Agent 直接失败，不建一个什么能力都没有的 Agent", async () => {
    const { repo, base } = await scratch();
    await rm(path.join(base, "shared-pool"), { recursive: true, force: true });

    await expect(repo.create({ name: "fresh", description: "" })).rejects.toThrow(/共享池缺失/);
    await expect(new AgentWorkspace(path.join(base, "agents", "fresh")).exists()).resolves.toBe(false);
  });

  it("本地同名优先：放一个同名 Skill/流程就只读本地那份，池不覆盖它", async () => {
    const { repo, poolRoot } = await scratch();
    const agent = await repo.create({ name: "fresh", description: "" });
    await mkdir(path.join(agent.root, "skills", "verify"), { recursive: true });
    await writeFile(path.join(agent.root, "skills", "verify", "SKILL.md"), "---\nname: verify\n---\n本地版\n", "utf8");
    await mkdir(path.join(agent.root, "workflows", "self-evolve"), { recursive: true });
    await writeFile(path.join(agent.root, "workflows", "self-evolve", "workflow.yaml"), localFlow, "utf8");

    expect(await readSkill(agent, "verify")).toContain("本地版");
    expect(await readWorkflow(agent, "self-evolve")).toContain("本地版");
    // 同一个名字只出现一次（本地优先），不会因为两边都有就列两遍。
    expect((await listSkills(agent)).filter((name) => name === "verify")).toHaveLength(1);

    // 本地那份和池已经不同：注入里要说出来，不能让它以为自己用的就是池的版本。
    const injected = await buildCapabilityList(agent.root);
    expect(injected).toContain("池里这些已经更新");
    expect(injected).toContain("`verify`");

    // 跟随是一个显式动作：整目录换成池那一版（调用方负责提交）。
    expect(await followSharedPool(agent.root, agent.manifest, ["verify"])).toEqual(["verify"]);
    expect(await readSkill(agent, "verify")).toContain("# 共享池版");
    expect(poolRoot).toBeTruthy();
  });

  it("继承（fork）把引用落地成真副本，副本里不留引用——引用永远只有一层", async () => {
    const { repo } = await scratch();
    const source = await repo.create({ name: "source", description: "" });
    const child = await repo.fork("source", { name: "child" });

    expect(child.manifest.asset_ref).toBeUndefined();
    await expect(readFile(path.join(child.root, "skills", "self-improve", "SKILL.md"), "utf8")).resolves.toContain("name: self-improve");
    // 白名单外的领域 skill 没进池，所以也不会被继承出来。
    expect((await listSkillSummaries(child)).every((item) => item.inherited !== true)).toBe(true);
  });

  it("池不在（包搬到别的机器）时，本地那份照常工作，不抛错也不写盘", async () => {
    const { repo, poolRoot } = await scratch();
    const agent = await repo.create({ name: "fresh", description: "" });
    await rm(poolRoot, { recursive: true, force: true });

    expect(await listSkills(agent)).toEqual(["meta-assets"]);
    expect(await listWorkflows(agent)).toEqual([]);
    const injected = await buildCapabilityList(agent.root);
    expect(injected).toContain("meta-assets");
    expect(injected).not.toContain("元资产引用");
    // 读路径不初始化池：读一个 Agent 不该改这台机器的数据。
    await expect(readFile(path.join(poolRoot, "shared-pool.yaml"), "utf8")).rejects.toThrow();
  });

  it("每轮注入只给共享资产的**名字与真实路径**，不给正文，也不把模型指向不存在的本地文件", async () => {
    const { repo, poolRoot } = await scratch();
    const agent = await repo.create({ name: "fresh", description: "" });
    const injected = (await buildCapabilityList(agent.root)) as string;

    expect(injected).toContain("元资产引用");
    expect(injected).toContain(path.join(poolRoot, "skills"));
    expect(injected).toContain("self-improve");
    // 共享技能的正文不注入（模型要知道做法自己去读），否则「减少提示词」这个目的就落空了。
    expect(injected).not.toContain("name: self-improve");
    // 只给名字等于白注入（`peer-collab` 看不出干什么）：每条要带 20 字以内摘要，切了就带省略号。
    const poolLine = injected.split("\n").find((row) => row.startsWith("- skills（")) ?? "";
    const briefs = [...poolLine.matchAll(/`([^`]+)`（([^）]*)）/g)];
    expect(briefs.length).toBeGreaterThan(0);
    for (const [, , text] of briefs) expect(text.length).toBeLessThanOrEqual(21);
    // 池路径模板必须自带「仅池技能」：实测（会话 03eb8144）模型把这一行的 `<池>/skills/…` 照改到
    // **本地**技能上，去读不存在的池文件。本地那一行在末尾单独写着 `skills/<name>/SKILL.md`。
    expect(poolLine).toContain("仅池技能");
  });

  it("注入里给出跑池脚本的绝对路径写法（相对工作区的 `node skills/…` 必失败）", async () => {
    // 2026-11-12：池技能的 SKILL.md 里常写 `node skills/<name>/scripts/x.mjs`，那是相对**工作区**解析的；
    // 池技能没有副本在工作区 → 照抄一次 MODULE_NOT_FOUND，再一次 `cd` 改正，白花两次往返。
    const { repo, poolRoot } = await scratch();
    const agent = await repo.create({ name: "fresh", description: "" });
    const injected = (await buildCapabilityList(agent.root)) as string;

    const rule = injected.split("\n").find((row) => row.includes("池根绝对路径")) ?? "";
    expect(rule).not.toBe("");
    expect(rule).toContain(`${path.join(poolRoot, "skills")}/<name>/scripts/`);
    // 反面也要写上，否则模型会以为两种写法等价。
    expect(rule).toContain("必失败");
  });

  it("引用型 Agent：技能/知识/流程随池，升级只同步 agent.md", async () => {
    // 2026-11-04 改：以前整份拒绝，模板改了公共段（Reply Style 等）引用型永远拿不到。现在只把
    // 四类资产里的另外三组排除在外——它们随池发版，逐文件覆盖只会盖掉本地覆盖。
    const { repo, metaRoot } = await scratch();
    const agent = await repo.create({ name: "fresh", description: "" });
    const result = await applyUpgrade(agent.root, metaRoot, "fresh");
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain("共享池");
    expect(result.reason).toContain("agent.md");
  });

  it("CLI 说清楚池在哪、怎么改、跟随对任何 Agent 都成立（引用是缺省生效的）", async () => {
    const { repo, base, root, metaRoot } = await scratch();
    const deps = { agentsRoot: root, templateRoot: metaRoot, dataRoot: base };
    const agent = await repo.create({ name: "fresh", description: "" });

    const shown = await runAgentsCli(["pool"], deps);
    expect(shown).toContain(path.join(base, "shared-pool"));
    expect(shown).toContain("skills");
    expect(shown).toContain("平台仓库的 shared-pool/");

    // 运行时不再发布：真源在仓库里，写池等于造第二个真相。
    expect(await runAgentsCli(["pool", "publish"], deps)).toContain("不再由运行时发布");

    // 本地改过之后跟随：显式动作，不是自动同步。
    await mkdir(path.join(agent.root, "skills", "verify"), { recursive: true });
    await writeFile(path.join(agent.root, "skills", "verify", "SKILL.md"), "---\nname: verify\n---\n本地版\n", "utf8");
    expect(await runAgentsCli(["pool", "follow", "fresh"], deps)).toContain("跟随池");
    expect(await readSkill(agent, "verify")).toContain("# 共享池版");

    // 复制型 Agent（没有 `asset_ref`）也有「跟随」：池是每个 Agent 的引用源，跟随就是把本地副本删掉。
    expect(await runAgentsCli(["pool", "follow", "meta-agent", "verify"], deps)).toContain("跟随池");
  });

  it("导出勾「共享资源」才自带被引用的资产：不勾时包里只有它自己的资产", async () => {
    const { repo, base } = await scratch();
    const agent = await repo.create({ name: "traveler", description: "" });
    // 默认不勾（2026-11-05 用户要求）：池里那些本地没有的资产不进包。
    const plain = path.join(base, "traveler-plain.zip");
    const plainResult = await exportAgent(agent.root, plain, { includeState: false });
    expect(plainResult.warnings.join("")).toContain("没有带上共享池");

    const pack = path.join(base, "traveler.zip");
    const exported = await exportAgent(agent.root, pack, { includeState: false, includeSystemAssets: true });
    expect(exported.warnings.join("")).toContain("共享池里本地没有的");

    const otherBase = await mkdtemp(path.join(os.tmpdir(), "self-improve-agents-"));
    tempRoots.push(otherBase);
    const result = await importAgentPack(otherBase, pack, {});
    const imported = path.join(otherBase, result.name);
    // 目录里是真副本（不是一条指向不存在的共享池的引用），自进化入口也在。
    await expect(readFile(path.join(imported, "skills", "self-improve", "SKILL.md"), "utf8")).resolves.toContain("name: self-improve");
    // 引用**留着**：它记的是「这个 Agent 引用了哪个池、打包时池是什么版本」，落地行为不受影响
    // （引用本来缺省生效，见 `effectiveReference`）。
    expect(await readFile(path.join(imported, ".agent", "manifest.yaml"), "utf8")).toContain("asset_ref");
    expect(await readReference(await new AgentWorkspace(imported).readManifest())).not.toBeNull();
  });
});

/**
 * `pool adopt`：把**复制型** Agent 收回成引用型。
 *
 * 判据是「与池逐文件同字节才删」——删了不丢信息。不一样的一律留着当本地覆盖，只报名字，不替人做
 * 「本地改过还是本地就旧版」这个判断（实测同一个版本号两边内容也能不同）。
 */
describe("收回引用（pool adopt）", () => {
  it("与池一致的副本删掉改从池继承，本地改过的留着当覆盖", async () => {
    const { repo, root, base } = await scratch();
    const deps = { agentsRoot: root, templateRoot: path.join(root, "meta-agent"), dataRoot: base };
    // 先建出池（引用型新建 Agent 时自动建），再 fork 一份**复制型**出来模拟存量 Agent。
    await repo.create({ name: "fresh", description: "" });
    const copy = await repo.fork("meta-agent", { name: "old-copy", assets: ["skills", "knowledge", "workflows"] });
    expect(readReference(copy.manifest)).toBeNull();
    // 本地改过但没升版本：不该被删。
    const verify = path.join(copy.root, "skills", "verify", "SKILL.md");
    await writeFile(verify, "---\nname: verify\nversion: 1.0.0\n---\n# 我自己改的\n", "utf8");
    // 本地独有的 Skill：池里没有，当然留着。
    await mkdir(path.join(copy.root, "skills", "my-domain"), { recursive: true });
    await writeFile(path.join(copy.root, "skills", "my-domain", "SKILL.md"), "---\nname: my-domain\n---\n领域\n", "utf8");

    const output = await runAgentsCli(["pool", "adopt", "old-copy"], deps);
    expect(output).toContain("已删 skills");
    expect(output).toContain("本地覆盖");
    // 与池一致的选手被删：self-improve 读到的商务是池里那份（虽然本地已无文件）。
    await expect(readFile(path.join(copy.root, "skills", "self-improve", "SKILL.md"), "utf8")).rejects.toThrow();
    expect(await readSkill(await repo.load("old-copy"), "self-improve")).toContain("name: self-improve");
    // 改过的与独有的都还在本地。
    expect(await readFile(verify, "utf8")).toContain("我自己改的");
    await expect(readFile(path.join(copy.root, "skills", "my-domain", "SKILL.md"), "utf8")).resolves.toContain("领域");
    // knowledge / workflows 按文件粒度收：一致的那个文件消了，目录不会留下空壳。
    await expect(readFile(path.join(copy.root, "knowledge", "wiki", "shared.yaml"), "utf8")).rejects.toThrow();
    expect((await listKnowledge(await repo.load("old-copy"))).length).toBeGreaterThan(0);
    await expect(readFile(path.join(copy.root, "workflows", "self-evolve", "workflow.yaml"), "utf8")).rejects.toThrow();
    expect(await readWorkflow(await repo.load("old-copy"), "self-evolve")).toContain("id: self-evolve");

    // 引用写进去了，下一轮注入就能看见「元资产引用」。
    const adopted = await repo.load("old-copy");
    expect(readReference(adopted.manifest)).toMatchObject({ pool: "shared-pool" });
    await expect(readFile(path.join(copy.root, "skills", "meta-assets", "SKILL.md"), "utf8")).resolves.toContain("shared-pool");
    const injected = await buildCapabilityList(copy.root);
    expect(injected).toContain("元资产引用");
    expect(await describeReference(copy.root, adopted.manifest)).toMatchObject({ pool: "shared-pool" });
  });

  it("dry run 一个文件不动、也不写引用", async () => {
    const { repo, root, base } = await scratch();
    const deps = { agentsRoot: root, templateRoot: path.join(root, "meta-agent"), dataRoot: base };
    await repo.create({ name: "fresh", description: "" });
    const copy = await repo.fork("meta-agent", { name: "old-copy", assets: ["skills"] });

    const output = await runAgentsCli(["pool", "adopt", "old-copy", "--dry-run"], deps);
    expect(output).toContain("将删");
    await expect(readFile(path.join(copy.root, "skills", "self-improve", "SKILL.md"), "utf8")).resolves.toContain("name: self-improve");
    expect(readReference((await repo.load("old-copy")).manifest)).toBeNull();
  });

  it("--all 只挑复制型：已经是引用型的不会被再跑一遍", async () => {
    const { repo, root, base } = await scratch();
    const deps = { agentsRoot: root, templateRoot: path.join(root, "meta-agent"), dataRoot: base };
    await repo.create({ name: "fresh", description: "" });
    await repo.fork("meta-agent", { name: "old-copy", assets: ["skills"] });

    const output = await runAgentsCli(["pool", "adopt", "--all", "--dry-run"], deps);
    expect(output).toContain("old-copy");
    expect(output).not.toContain("fresh:");
    // meta-agent 同一条规则（2026-11-04）：池是所有人的底座，留下与池逐字节相同的副本只是遮蔽池的更新。
    expect(output).toContain("meta-agent:");
  });

  it("复制型 Agent（没写 asset_ref）也吃池：池里新增的 Skill 直接出现在能力清单与注入里", async () => {
    const { repo, poolRoot } = await scratch();
    // meta-agent 是复制型（本地就有那份 `self-improve`），模拟存量 Agent。
    const meta = await repo.load("meta-agent");
    expect(readReference(meta.manifest)).toBeNull();

    // 往池里加一条：不动任何 Agent 的工作区、不跑任何迁移命令。
    await mkdir(path.join(poolRoot, "skills", "peer-collab"), { recursive: true });
    await writeFile(path.join(poolRoot, "skills", "peer-collab", "SKILL.md"), "---\nname: peer-collab\ndescription: 和其他 Agent 对话\n---\n# 新能力\n", "utf8");

    // 解析层：本地没有的就从池里拿，并标 `inherited`。
    const summaries = await listSkillSummaries(meta);
    expect(summaries.find((item) => item.name === "peer-collab")?.inherited).toBe(true);
    expect(await readSkill(meta, "peer-collab")).toContain("# 新能力");

    // 注入层：能力清单里有这一条，且附带池的真实路径（写回时不用再猜）。
    const injected = (await buildCapabilityList(meta.root)) as string;
    expect(injected).toContain("平台共享池");
    expect(injected).toContain(path.join(poolRoot, "skills"));
    expect(injected).toContain("peer-collab");
    const view = await describeReference(meta.root, meta.manifest);
    expect(view).toMatchObject({ implicit: true, pool: "shared-pool" });
    expect(view?.skills).toContain("peer-collab");

    // 池里改一条已有的，本地那份是旧版 → 注入要报出来（不替它决定跟不跟）。
    await writeFile(path.join(poolRoot, "skills", "verify", "SKILL.md"), "---\nname: verify\nversion: 1.0.1\n---\n# 池新版\n", "utf8");
    expect(await buildCapabilityList(meta.root)).toContain("池里这些已经更新");
  });

  it("池一改，注入指纹就变：不用重开会话，下一轮就能看到新的能力清单", async () => {
    const { repo, poolRoot } = await scratch();
    const meta = await repo.load("meta-agent");
    const before = await fingerprintInjectedAssets(meta.root);
    // 只加一条池技能，Agent 工作区一个字节都不动。
    await mkdir(path.join(poolRoot, "skills", "pool-new"), { recursive: true });
    await writeFile(path.join(poolRoot, "skills", "pool-new", "SKILL.md"), "---\nname: pool-new\n---\n# 新的\n", "utf8");
    expect(await fingerprintInjectedAssets(meta.root)).not.toBe(before);

    // 改池里已有那个 Skill 的正文也算（注入里的「池里这些已经更新」跟着它变）。
    const afterAdd = await fingerprintInjectedAssets(meta.root);
    await writeFile(path.join(poolRoot, "skills", "verify", "SKILL.md"), "---\nname: verify\n---\n# 改过\n", "utf8");
    expect(await fingerprintInjectedAssets(meta.root)).not.toBe(afterAdd);
  });
});

const localFlow = [
  "id: self-evolve",
  "name: 本地版",
  "version: 1",
  "description: 本地覆盖的流程",
  "steps:",
  "  - id: only",
  "    type: action",
  "    action: platform.typecheck",
  "",
].join("\n");

/**
 * 一个临时平台数据根：`<base>/agents/meta-agent`（种子）+ `<base>/shared-pool`（池）。
 *
 * 结构必须和正式布局一致——池的位置是从「Agent 工作区往上两级」推导出来的，测试若把 agents 根
 * 直接当数据根，池就会落到 tmpdir 的父目录上，几个用例互相污染。
 */
async function scratch(): Promise<{ repo: AgentRepository; base: string; root: string; metaRoot: string; poolRoot: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "self-improve-agents-"));
  tempRoots.push(base);
  const root = path.join(base, "agents");
  await mkdir(root, { recursive: true });
  const metaRoot = path.join(root, "meta-agent");
  // 元智能体的 foundation revision 从它的**父仓库**读，所以在 agents 根上先做一个平台提交。
  const parentGit = new GitRepository(root);
  await parentGit.init();
  await writeFile(path.join(root, "agent.md"), "platform\n", "utf8");
  await parentGit.addAll();
  await parentGit.commit("seed platform root");

  const workspace = new AgentWorkspace(metaRoot);
  await workspace.ensure();
  await workspace.writeManifest({ name: "meta-agent", description: "共享资产" });
  await writeFile(path.join(metaRoot, "agent.md"), "# meta-agent\n\n共享资产\n", "utf8");
  for (const [name, body] of [
    ["self-improve", "---\nname: self-improve\nversion: 1.0.0\n---\n# 自进化\n"],
    ["verify", "---\nname: verify\nversion: 1.0.0\ndescription: 校验技能\n---\n# 共享池版\n"],
  ] as const) {
    await mkdir(path.join(metaRoot, "skills", name), { recursive: true });
    await writeFile(path.join(metaRoot, "skills", name, "SKILL.md"), body, "utf8");
  }
  await mkdir(path.join(metaRoot, "knowledge", "wiki"), { recursive: true });
  await writeFile(path.join(metaRoot, "knowledge", "wiki", "shared.yaml"), "id: shared\ntitle: 共享知识\n", "utf8");
  await mkdir(path.join(metaRoot, "workflows", "self-evolve"), { recursive: true });
  await writeFile(path.join(metaRoot, "workflows", "self-evolve", "workflow.yaml"), localFlow.replace("本地版", "共享流程"), "utf8");
  // memory 是共享池里最不该跟着走的东西：这里故意写一条元智能体的用户偏好，验「不共享」。
  await writeFile(path.join(metaRoot, "memory", "MEMORY.md"), "- 元智能体的用户偏好\n", "utf8");
  const metaGit = new GitRepository(metaRoot);
  await metaGit.init();
  await metaGit.addAll();
  await metaGit.commit("seed meta-agent");

  // 共享池：正式安装时由发行包里那份 `shared-pool/` 拷过来（`data-home.syncSharedPool`），
  // 测试里直接造一份等价的内容——内容就是唯一真相，没有别的生成步骤。
  const poolRoot = path.join(base, "shared-pool");
  await mkdir(poolRoot, { recursive: true });
  await writeFile(path.join(poolRoot, "shared-pool.yaml"), "version: 1\n", "utf8");
  await writeFile(path.join(poolRoot, "README.md"), "# 共享池\n", "utf8");
  // 平台基因也在池根：全平台一份，不再写进任何 Agent 工作区。
  await writeFile(path.join(poolRoot, "gene.md"), "# Gene\n\n平台基因\n", "utf8");
  await mkdir(path.join(poolRoot, "skills", "self-improve"), { recursive: true });
  await writeFile(path.join(poolRoot, "skills", "self-improve", "SKILL.md"), "---\nname: self-improve\nversion: 1.0.0\n---\n# 自进化\n", "utf8");
  await mkdir(path.join(poolRoot, "skills", "verify"), { recursive: true });
  await writeFile(path.join(poolRoot, "skills", "verify", "SKILL.md"), "---\nname: verify\nversion: 1.0.0\ndescription: 校验技能\n---\n# 共享池版\n", "utf8");
  await mkdir(path.join(poolRoot, "knowledge", "wiki"), { recursive: true });
  await writeFile(path.join(poolRoot, "knowledge", "wiki", "shared.yaml"), "id: shared\ntitle: 共享知识\n", "utf8");
  await mkdir(path.join(poolRoot, "workflows", "self-evolve"), { recursive: true });
  await writeFile(path.join(poolRoot, "workflows", "self-evolve", "workflow.yaml"), localFlow.replace("本地版", "共享流程"), "utf8");

  return { repo: new AgentRepository(root, metaRoot), base, root, metaRoot, poolRoot };
}

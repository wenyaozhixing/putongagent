import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyUpgrade, auditAll, auditAgent, classifyFile, isUpstreamCommit, mergeAgentMarkdown, mergeUpgrade, REFERENCE_UPGRADE_ROOTS, templateFiles,
} from "../engine/agent/upgrade.js";
import { AgentWorkspace } from "../engine/agent/workspace.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd });

let tmp: string;
let template: string;
let agents: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "agent-upgrade-"));
  template = path.join(tmp, "template");
  agents = path.join(tmp, "agents");
  await mkdir(agents, { recursive: true });
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

/** 造一个"上游 fork 出来的"agent 仓库。默认主题就是**平台真正会落的那种**（`commitInitialAgent` 带 `agent: ` 前缀）——
 *  夹具用了不带前缀的写法，正是这个 bug 之前没被测出来的原因。 */
async function makeAgent(name: string, files: Record<string, string>, subject = "agent: fork child from meta-agent@1234567"): Promise<string> {
  const root = path.join(agents, name);
  await writeFiles(root, files);
  await git(root, ["init"]);
  await git(root, ["add", "-A"]);
  await git(root, ["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", subject]);
  return root;
}

/** 以"这个 agent 自己"的身份提交一次改动。 */
async function ownCommit(root: string, subject = "self-improve: 我自己改的"): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["-c", "user.name=agent", "-c", "user.email=a@x", "commit", "-m", subject]);
}

const TEMPLATE_V1 = {
  "agent.md": "# 元智能体\n\n## Identity\n\n你是一个通用的元智能体。\n\n## Principles\n\n1. 老原则\n",
  "skills/a/SKILL.md": "a v1\n",
  "skills/kept-by-nobody/SKILL.md": "will be deleted by the agent\n",
  "knowledge/wiki/x.md": "x v1\n",
  "workflows/w/workflow.yaml": "w v1\n",
  "memory/notes.md": "template memory — 不属于四类资产，不该被升级管\n",
  "scripts/legacy.sh": "platform-only\n",
};

describe("isUpstreamCommit", () => {
  it("认得上游写的提交", () => {
    for (const s of ["agent: fork child from meta-agent@1234567", "fork child from meta-agent@1234567", "seed meta-agent", "update meta-agent from template", "adopt legacy meta-agent", "upgrade: 从模板同步 skills/a/SKILL.md"]) {
      expect(isUpstreamCommit(s), s).toBe(true);
    }
  });
  it("别的提交都算「这个 agent 自己动的」", () => {
    for (const s of ["self-improve: 改了自己", "fix: 手改一处", "feat(agent): x", "upgrade 我自己"]) {
      expect(isUpstreamCommit(s), s).toBe(false);
    }
  });
});

describe("mergeAgentMarkdown（agent.md 是 fork 的对称操作）", () => {
  const mine = "# foo\n\n## Identity\n\n我是 foo，专做图片。\n\n## Principles\n\n1. 老原则\n\n## My Rules\n\n1. 我自己加的规矩\n";
  const theirs = "# 元智能体\n\n## Identity\n\n你是一个通用的元智能体。\n\n## Principles\n\n1. 老原则\n2. **新原则**\n\n## Reply Style\n\n结论优先。\n";

  it("H1 与 ## Identity 一字不变", () => {
    const out = mergeAgentMarkdown(mine, theirs);
    expect(out.startsWith("# foo\n\n## Identity\n\n我是 foo，专做图片。")).toBe(true);
    expect(out).not.toContain("通用的元智能体");
  });
  it("模板里的段换成模板的版本（新增的原则进来了）", () => {
    expect(mergeAgentMarkdown(mine, theirs)).toContain("2. **新原则**");
  });
  it("它自己加的段保留；模板新增的段补上", () => {
    const out = mergeAgentMarkdown(mine, theirs);
    expect(out).toContain("## My Rules");
    expect(out).toContain("我自己加的规矩");
    expect(out).toContain("## Reply Style");
  });
  it("没有 ## Identity 时保守：只保 H1（宁可不升，也不动身份）", () => {
    const out = mergeAgentMarkdown("# foo\n\n## Principles\n\n1. 我的\n", theirs);
    expect(out.startsWith("# foo")).toBe(true);
  });
});

describe("审计与升级", () => {
  it("模板里的文件 = 四类资产之下；memory/ scripts/ 不进范围", async () => {
    await writeFiles(template, TEMPLATE_V1);
    const files = await templateFiles(template);
    expect(files).toContain("agent.md");
    expect(files).toContain("skills/a/SKILL.md");
    expect(files).toContain("knowledge/wiki/x.md");
    expect(files).toContain("workflows/w/workflow.yaml");
    expect(files.some((f) => f.startsWith("memory/"))).toBe(false);
    expect(files.some((f) => f.startsWith("scripts/"))).toBe(false);
  });

  it("不再把 gene.md 当资产：核心基因是平台级（共享池），逐 Agent 升级不碰它", async () => {
    // 2026-11-03：基因改成全平台一份（`<数据根>/shared-pool/gene.md`）。工作区里那份只剩「迁移前
    // 遗留副本」一种身份，模板覆盖它只会坐实双真源——所以它彻底退出升级范围。
    await writeFiles(template, { "gene.md": "1 模板基因\n" });
    expect(await templateFiles(template)).not.toContain("gene.md");
    const root = await makeAgent("foo", { "agent.md": "# foo\n\n## Identity\n\n我是 foo。\n", "gene.md": "1 老基因\n" });
    const audit = await auditAgent(root, template);
    expect([...audit.upgradable, ...audit.conflicted].map((item) => (typeof item === "string" ? item : item.path))).not.toContain("gene.md");
    expect(await readFile(path.join(root, "gene.md"), "utf8")).toBe("1 老基因\n");
  });

  it("判据：内容与模板逐字一致就不算「待合并」，哪怕它自己提交过", async () => {
    await writeFiles(template, { "skills/b/SKILL.md": "b 新版\n" });
    const root = await makeAgent("foo", { "skills/b/SKILL.md": "b 旧版\n" });
    // 它自己补了同一条规则、模板后来也收了同一条 → 两边逐字相同
    await writeFile(path.join(root, "skills/b/SKILL.md"), "b 新版\n", "utf8");
    await ownCommit(root);
    const audit = await auditAgent(root, template);
    expect(audit.conflicted).not.toContain("skills/b/SKILL.md");
    expect(audit.upgradable.map((item) => item.path)).not.toContain("skills/b/SKILL.md");
    // 内容不同 + 它提交过 → 仍然是后天，不碰
    await writeFile(path.join(root, "skills/b/SKILL.md"), "b 我自己的版本\n", "utf8");
    await ownCommit(root);
    expect((await auditAgent(root, template)).conflicted).toContain("skills/b/SKILL.md");
  });

  it("判据：先天可升 / 后天不碰 / 它删过不复活 / 模板新加可补", async () => {
    await writeFiles(template, TEMPLATE_V1);
    // agent 从 v1 fork 出来
    const root = await makeAgent("foo", {
      "agent.md": "# foo\n\n## Identity\n\n我是 foo。\n\n## Principles\n\n1. 老原则\n",
      "skills/a/SKILL.md": "a v1\n",
      "skills/kept-by-nobody/SKILL.md": "will be deleted by the agent\n",
      "knowledge/wiki/x.md": "x v1\n",
      "workflows/w/workflow.yaml": "w v1\n",
    });
    // 它自己动过 knowledge/wiki/x.md；自己删了 skills/kept-by-nobody
    await writeFile(path.join(root, "knowledge/wiki/x.md"), "x v1\n我自己补了一段\n", "utf8");
    await rm(path.join(root, "skills/kept-by-nobody"), { recursive: true, force: true });
    await ownCommit(root);
    // 模板发新版：a 改了、加了个新技能 d
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");
    await writeFiles(template, { "skills/d/SKILL.md": "d v1\n" });

    expect(await classifyFile(root, template, "skills/a/SKILL.md")).toBe("update");
    expect(await classifyFile(root, template, "knowledge/wiki/x.md")).toBe("local");
    expect(await classifyFile(root, template, "skills/kept-by-nobody/SKILL.md")).toBe("deleted");
    expect(await classifyFile(root, template, "skills/d/SKILL.md")).toBe("add");
    expect(await classifyFile(root, template, "workflows/w/workflow.yaml")).toBe("current");

    const audit = await auditAgent(root, template, "foo");
    expect(audit.clean).toBe(true);
    expect(audit.upgradable.map((i) => i.path)).toEqual(["skills/a/SKILL.md", "skills/d/SKILL.md"]);
    expect(audit.conflicted).toEqual(["knowledge/wiki/x.md"]);
    expect(audit.deleted).toEqual(["skills/kept-by-nobody/SKILL.md"]);
  });

  it("应用：只覆盖/新增先天那部分，绝不删、不碰后天", async () => {
    await writeFiles(template, TEMPLATE_V1);
    const root = await makeAgent("foo", {
      "agent.md": "# foo\n\n## Identity\n\n我是 foo。\n\n## Principles\n\n1. 老原则\n\n## My Rules\n\n我的规矩\n",
      "skills/a/SKILL.md": "a v1\n",
      "knowledge/wiki/x.md": "x v1\n",
    });
    // 它自己往后补了一段（以它自己的身份提交）
    await writeFile(path.join(root, "knowledge/wiki/x.md"), "x v1\n我自己补的一段\n", "utf8");
    await ownCommit(root, "self-improve: 补了 x");
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");
    await mkdir(path.join(template, "skills", "d"), { recursive: true });
    await writeFile(path.join(template, "skills/d/SKILL.md"), "d v1\n", "utf8");
    await writeFile(path.join(template, "agent.md"), `${TEMPLATE_V1["agent.md"]}2. **新原则**\n`, "utf8");

    const result = await applyUpgrade(root, template, "foo");
    expect(result.skipped).toBe(false);

    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toBe("a v2\n"); // 先天 → 升
    expect(await readFile(path.join(root, "skills/d/SKILL.md"), "utf8")).toBe("d v1\n"); // 新加 → 补上
    expect(await readFile(path.join(root, "knowledge/wiki/x.md"), "utf8")).toContain("我自己补的一段"); // 后天 → 不动
    const md = await readFile(path.join(root, "agent.md"), "utf8");
    expect(md.startsWith("# foo\n\n## Identity\n\n我是 foo。")).toBe(true); // 身份没动
    expect(md).toContain("2. **新原则**"); // 模板的新原则进来了
    expect(md).toContain("## My Rules"); // 它自己加的段还在
    // 提交是"上游"写的（重跑时不该被当成它动过）
    const subjects = (await git(root, ["log", "--format=%s"])).stdout;
    expect(subjects).toMatch(/^upgrade: 从模板同步 /m);
  });

  it("引用型 Agent：技能/知识/流程随池，只有 agent.md 参与逐 Agent 升级", async () => {
    // 2026-11-04：以前对引用型整份拒绕，代价是模板改了 Reply Style 这种公共段，引用型永远拿不到；
    // 而技能 / 知识 / 流程本来就在池里，逐文件覆盖只会盖掉本地覆盖（那是它的后天资产）。
    await writeFiles(template, TEMPLATE_V1);
    const root = await makeAgent("foo", {
      "agent.md": "# foo\n\n## Identity\n\n我是 foo。\n\n## Reply Style\n\n1. 旧规则\n",
      "skills/a/SKILL.md": "a v1\n",
    });
    await new AgentWorkspace(root).writeManifest({ name: "foo", asset_ref: { pool: "shared-pool", groups: ["skills"] } });
    await ownCommit(root, "pool adopt: 收回引用");
    await writeFile(path.join(template, "agent.md"), `${TEMPLATE_V1["agent.md"]}\n## Reply Style\n\n2. 新规则\n`, "utf8");
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");

    const audit = await auditAgent(root, template, "foo", { roots: REFERENCE_UPGRADE_ROOTS });
    expect(audit.upgradable.map((item) => item.path)).toEqual(["agent.md"]);
    expect((await auditAll(agents, template, ["foo"]))[0]?.referenced).toBe(true);

    const result = await applyUpgrade(root, template, "foo");
    expect(result.skipped).toBe(false);
    expect(result.applied).toEqual(["agent.md"]);
    const md = await readFile(path.join(root, "agent.md"), "utf8");
    expect(md.startsWith("# foo\n\n## Identity\n\n我是 foo。")).toBe(true); // 身份依旧不动
    expect(md).toContain("2. 新规则"); // 模板的公共段进来了
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toBe("a v1\n"); // 技能不走逐文件升级
  });

  it("幂等：再升一次没有可升的", async () => {
    await writeFiles(template, TEMPLATE_V1);
    const root = await makeAgent("foo", { "skills/a/SKILL.md": "a v2\n" });
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");
    await mkdir(path.join(template, "skills", "d"), { recursive: true });
    await writeFile(path.join(template, "skills/d/SKILL.md"), "d v1\n", "utf8");

    expect((await applyUpgrade(root, template, "foo")).skipped).toBe(false);
    const again = await applyUpgrade(root, template, "foo");
    expect(again.skipped).toBe(true);
    expect(again.reason).toMatch(/没有可升的/);
    expect((await git(root, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });

  it("目标文件自身有未提交改动 → 不覆盖它（只挡它一个，不连坐）", async () => {
    await writeFiles(template, { "skills/a/SKILL.md": "a v1\n" });
    const root = await makeAgent("foo", { "skills/a/SKILL.md": "a v1\n" });
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");
    await writeFile(path.join(root, "skills/a/SKILL.md"), "我自己正在改的半成品\n", "utf8"); // 未提交

    const result = await applyUpgrade(root, template, "foo");
    expect(result.skipped).toBe(true);
    expect(result.reason).toMatch(/未提交改动/);
    expect(result.blocked).toContain("skills/a/SKILL.md");
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toBe("我自己正在改的半成品\n");
  });

  it("无关文件脏不连坐 —— 先天照样升，只跳过目标文件自身脏的那些", async () => {
    await writeFiles(template, TEMPLATE_V1);
    const root = await makeAgent("foo", { "skills/a/SKILL.md": "a v1\n" });
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");
    await mkdir(path.join(template, "skills", "d"), { recursive: true });
    await writeFile(path.join(template, "skills/d/SKILL.md"), "d v1\n", "utf8");
    // 无关文件脏（四类资产之外，+ 一个待升目标也脏）
    await mkdir(path.join(root, ".agent"), { recursive: true });
    await writeFile(path.join(root, ".agent", "runtime.yaml"), "provider: pi-sdk\n", "utf8");
    await writeFile(path.join(root, "skills/a/SKILL.md"), "半成品\n", "utf8");

    const audit = await auditAgent(root, template, "foo");
    expect(audit.clean).toBe(false); // 整仓不干净
    expect(audit.blocked).toContain("skills/a/SKILL.md"); // 只挡它
    expect(audit.upgradable.map((i) => i.path)).toContain("skills/d/SKILL.md"); // 先天照样升

    const result = await applyUpgrade(root, template, "foo");
    expect(result.skipped).toBe(false);
    expect(result.applied).toContain("skills/d/SKILL.md");
    expect(result.applied).not.toContain("skills/a/SKILL.md");
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toBe("半成品\n"); // 它的半成品没被动
    expect(await readFile(path.join(root, "skills/d/SKILL.md"), "utf8")).toBe("d v1\n");
    // 无关脏文件仍留在工作区：我们只 add 自己的路径，绝不动它
    expect((await git(root, ["status", "--porcelain"])).stdout).toMatch(/\.agent\//);
  });

  it("升级保留可执行位（模板 755 脚本不会降级成 644）", async () => {
    await writeFiles(template, { "skills/s/scripts/run.sh": "#!/usr/bin/env bash\necho hi\n" });
    await chmod(path.join(template, "skills/s/scripts/run.sh"), 0o755);
    const root = await makeAgent("foo", { "skills/s/SKILL.md": "s v1\n" });

    const result = await applyUpgrade(root, template, "foo");
    expect(result.skipped).toBe(false);
    expect(result.applied).toContain("skills/s/scripts/run.sh");
    const mode = (await stat(path.join(root, "skills/s/scripts/run.sh"))).mode & 0o777;
    expect(mode & 0o111).not.toBe(0); // 至少保留一个可执行位
  });

  it("提交信息带版本（frontmatter version 有的话）", async () => {
    await writeFiles(template, { "skills/a/SKILL.md": "---\nname: a\nversion: 2.1.0\n---\n\nbody\n" });
    const root = await makeAgent("foo", { "skills/a/SKILL.md": "---\nname: a\nversion: 2.0.0\n---\n\nbody\n" });
    const result = await applyUpgrade(root, template, "foo");
    expect(result.skipped).toBe(false);
    const subject = (await git(root, ["log", "-1", "--format=%s"])).stdout.trim();
    expect(subject).toBe("upgrade: 从模板同步 skills/a/SKILL.md 2.0.0→2.1.0");
  });

  it("auditAll 列出所有 agent，并可按名字筛", async () => {
    await writeFiles(template, TEMPLATE_V1);
    await makeAgent("a1", { "skills/a/SKILL.md": "a v1\n" });
    await makeAgent("a2", { "skills/a/SKILL.md": "a v1\n" });
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");

    expect((await auditAll(agents, template)).map((x) => x.name)).toEqual(["a1", "a2"]);
    const only = await auditAll(agents, template, ["a2"]);
    expect(only.map((x) => x.name)).toEqual(["a2"]);
    // 这两个 agent 只有 skills/a —— 模板里其余的（agent.md / knowledge / workflows / 新技能）都算"补上"
    expect(only[0]!.upgradable.map((i) => i.path)).toContain("skills/a/SKILL.md");
  });

  // 审计改成 8 路并行之后，结果必须与串行版逐项一致：顺序按名字、内容不串到别人身上。
  it("auditAll 并行审计多个 agent：顺序按名、结果不串", async () => {
    await writeFiles(template, TEMPLATE_V1);
    const names = Array.from({ length: 12 }, (_, i) => `n${String(i).padStart(2, "0")}`);
    for (const name of names) await makeAgent(name, { "skills/a/SKILL.md": `a ${name}\n` });
    await writeFile(path.join(template, "skills/a/SKILL.md"), "a v2\n", "utf8");

    const audits = await auditAll(agents, template);
    expect(audits.map((x) => x.name)).toEqual(names);
    for (const audit of audits) expect(audit.upgradable.map((i) => i.path)).toContain("skills/a/SKILL.md");
    expect((await auditAll(agents, template, ["n03"])).map((x) => x.name)).toEqual(["n03"]);
  });

  it("auditAll 跳过隐藏目录（如 .platform 密钥仓库）", async () => {
    await writeFiles(template, TEMPLATE_V1);
    await makeAgent("a1", { "skills/a/SKILL.md": "a v1\n" });
    await writeFiles(path.join(agents, ".platform"), { "passwords.json": "{}\n" });

    expect((await auditAll(agents, template)).map((x) => x.name)).toEqual(["a1"]);
  });
});

describe("合并（升级第二步：它改过的文件）", () => {
  const V1 = "---\nname: a\nversion: 1.0.0\n---\n\n第一段\n\n保持不变的中间段\n\n最后一段\n";

  it("两边改的不是同一处 → 三方合并干净；预览不写，apply 落盘并提交", async () => {
    await writeFiles(template, { "skills/a/SKILL.md": V1 });
    const root = await makeAgent("foo", { "skills/a/SKILL.md": V1 });
    // 它自己加了一段（后天）
    await writeFile(path.join(root, "skills/a/SKILL.md"), `${V1}\n## 我加的\n\n自己的内容\n`, "utf8");
    await ownCommit(root, "self-improve: 加一段");
    // 模板改的是前半段与版本号 —— 和它的改动不重叠
    await writeFile(path.join(template, "skills/a/SKILL.md"), "---\nname: a\nversion: 2.0.0\n---\n\n第一段改了\n\n保持不变的中间段\n\n最后一段\n", "utf8");
    expect((await auditAgent(root, template)).conflicted).toContain("skills/a/SKILL.md");

    const target = path.join(root, "skills/a/SKILL.md");
    const preview = await mergeUpgrade(root, template, "foo");
    expect(preview.items[0]).toMatchObject({ path: "skills/a/SKILL.md", outcome: "clean", conflicts: 0 });
    expect(preview.applied).toEqual([]); // 预览一个字节都不写
    expect(await readFile(target, "utf8")).not.toContain("第一段改了");

    const applied = await mergeUpgrade(root, template, "foo", { apply: true });
    expect(applied.applied).toEqual(["skills/a/SKILL.md"]);
    const merged = await readFile(target, "utf8");
    expect(merged).toContain("第一段改了"); // 模板的改动进来了
    expect(merged).toContain("自己的内容"); // 它自己的东西还在
    expect((await git(root, ["log", "-1", "--format=%s"])).stdout.trim()).toBe("merge: 合并模板更新 skills/a/SKILL.md 1.0.0→2.0.0");

    // 再合一次：模板的改动已经吸收完 → 报"与现状一致"，不重复写
    const again = await mergeUpgrade(root, template, "foo", { apply: true });
    expect(again.items[0]!.unchanged).toBe(true);
    expect(again.applied).toEqual([]);
  });

  it("同一处两边都改了 → 报冲突，一个字节都不写、不提交", async () => {
    await writeFiles(template, { "skills/a/SKILL.md": "共同的一行\n" });
    const root = await makeAgent("foo", { "skills/a/SKILL.md": "共同的一行\n" });
    await writeFile(path.join(root, "skills/a/SKILL.md"), "它自己写的\n", "utf8");
    await ownCommit(root);
    await writeFile(path.join(template, "skills/a/SKILL.md"), "模板写的\n", "utf8");

    const report = await mergeUpgrade(root, template, "foo", { apply: true });
    expect(report.items[0]).toMatchObject({ outcome: "conflict", conflicts: 1 });
    expect(report.items[0]!.text).toContain("<<<<<<<");
    expect(report.items[0]!.text).toContain("它自己写的");
    expect(report.items[0]!.text).toContain("模板写的");
    expect(report.applied).toEqual([]);
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toBe("它自己写的\n");
    expect((await git(root, ["log", "-1", "--format=%s"])).stdout.trim()).toBe("self-improve: 我自己改的");
  });

  it("双方各自新增同一条路径 → 没有共同基线，不猜、不写", async () => {
    await writeFiles(template, { "skills/b/SKILL.md": "模板的 b\n" });
    const root = await makeAgent("foo", { "skills/a/SKILL.md": "a\n" });
    await writeFiles(root, { "skills/b/SKILL.md": "我自己写的 b\n" });
    await ownCommit(root, "self-improve: 自己建了 b");

    const report = await mergeUpgrade(root, template, "foo", { apply: true });
    expect(report.items[0]).toMatchObject({ path: "skills/b/SKILL.md", outcome: "no-base" });
    expect(report.applied).toEqual([]);
    expect(await readFile(path.join(root, "skills/b/SKILL.md"), "utf8")).toBe("我自己写的 b\n");
  });

  it("目标文件自身有未提交改动 → 不合并（合了就分不清谁写的、没法逐路径提交）", async () => {
    await writeFiles(template, { "skills/a/SKILL.md": "第一段\n" });
    const root = await makeAgent("foo", { "skills/a/SKILL.md": "第一段\n" });
    await writeFile(path.join(root, "skills/a/SKILL.md"), "第一段\n它加的\n", "utf8");
    await ownCommit(root);
    await writeFile(path.join(template, "skills/a/SKILL.md"), "第一段\n模板加的\n", "utf8");
    await writeFile(path.join(root, "skills/a/SKILL.md"), "第一段\n它加的\n还有没提交的改动\n", "utf8");

    const report = await mergeUpgrade(root, template, "foo", { apply: true });
    expect(report.blocked).toContain("skills/a/SKILL.md");
    expect(report.applied).toEqual([]);
    expect(await readFile(path.join(root, "skills/a/SKILL.md"), "utf8")).toContain("还有没提交的改动");
  });
});

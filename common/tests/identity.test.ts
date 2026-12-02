import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTurnPrefix, identitySection } from "../engine/session/injection.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "identity-test-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body, "utf8");
  }
  return root;
}

/**
 * 这条注入存在的唯一理由是：身份不能只活在模板资产里。
 *
 * 2026-10-28 的真实事故——平台建好 A 后，A 继承到的 `agent.md` 仍写着「创建 Agent 是我的本职 → 调
 * fork 接口建工作区」，于是「把名字改一下」被执行成「再 fork 一个」，一次创建意图留下两个工作区。
 * 所以这里测的不是文案，是三件事实是否每轮都在：我是谁 / 我在哪个工作区 / 改名走哪条通道。
 */
describe("身份事实注入", () => {
  it("继承来的工作区知道自己的名字、路径和来源", async () => {
    const root = await workspace({
      ".agent/manifest.yaml": "name: 示例\ndescription: 一句话说明\nfoundation:\n  source: meta-agent\n  source_revision: cb6266b0000000000\n",
    });
    const block = (await identitySection(root)) as string;
    expect(block).toContain("## 你是谁");
    expect(block).toContain("`示例`");
    expect(block).toContain(path.resolve(root));
    expect(block).toContain("一句话说明");
    // 来源可验证：谁建的、哪个提交。
    expect(block).toContain("meta-agent");
    expect(block).toContain("cb6266b");
    // 核心事实：已经在里面了，落地 = 改这个工作区，不是再造一个。
    expect(block).toContain("你已经站在里面");
  });

  it("改名给出一条真实通道（显示名），而不是让模型自己想办法", async () => {
    const root = await workspace({ ".agent/manifest.yaml": "name: 示例\n" });
    const block = (await identitySection(root)) as string;
    // 身份名允许空格等字符，裸插进 URL 会让模型照抄的 curl 直接失败——所以必须是可复制的编码形式。
    expect(block).toContain(`POST /api/agent-ui/agents/${encodeURIComponent("示例")}`);
    expect(block).toContain("目录名 = 身份");
  });

  it("meta-agent 得到的是相反的事实：它本来就是创建源", async () => {
    const root = await workspace({ ".agent/manifest.yaml": "name: meta-agent\n" });
    const block = (await identitySection(root)) as string;
    expect(block).toContain("创建源");
    expect(block).toContain("本职");
    expect(block).not.toContain("你已经站在里面");
  });

  it("没有 manifest 就不编造身份", async () => {
    const root = await workspace({ "agent.md": "# 空工作区\n" });
    expect(await identitySection(root)).toBeNull();
  });

  it("每轮都在：stable 关掉也不丢身份（仅次于公理）", async () => {
    const root = await workspace({
      ".agent/manifest.yaml": "name: 示例\n",
      "gene.md": "CORE\n",
      "memory/MEMORY.md": "HOT-LINE\n",
    });
    const prefix = (await buildTurnPrefix(root, undefined, { stable: false, genePlacement: "head" })) as string;
    expect(prefix).toContain("CORE");
    expect(prefix).toContain("## 你是谁");
    expect(prefix).not.toContain("HOT-LINE");
  });

  it("排在公理之后、环境之前", async () => {
    const root = await workspace({
      ".agent/manifest.yaml": "name: 示例\n",
      "gene.md": "CORE\n",
    });
    // 基因默认贴到任务正文前（`GENE_TASK_LEAD`），这里按 head 模式比位置：它的块顺序本身没变。
    const prefix = (await buildTurnPrefix(root, undefined, { genePlacement: "head" })) as string;
    expect(prefix.indexOf("CORE")).toBeLessThan(prefix.indexOf("## 你是谁"));
    expect(prefix.indexOf("## 你是谁")).toBeLessThan(prefix.indexOf("## 环境（每轮）"));
  });
});

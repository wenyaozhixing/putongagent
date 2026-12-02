import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentWorkspace } from "../engine/agent/workspace.js";
import { buildMemorySection, buildTurnPrefix, MEMORY_HOT_BUDGET } from "../engine/session/injection.js";
import { listMemoryEntries, readMemory, readMemoryEntry } from "../engine/agent/memory.js";

const roots: string[] = [];

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "memory-"));
  roots.push(root);
  await mkdir(path.join(root, "memory", "entries"), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("long-term memory injection", () => {
  it("always teaches the mechanism, even before anything is remembered", async () => {
    const root = await workspace();
    const section = await buildMemorySection(root);
    // The Agent can only start remembering if it is told the mechanism exists.
    expect(section).toContain("长期记忆");
    expect(section).toContain("暂无记忆");
  });

  it("injects L1 and the L2 index, but never the L2 bodies", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "memory", "MEMORY.md"), "# 用户记忆\n- 不吃辣\n");
    await writeFile(path.join(root, "memory", "INDEX.md"), "- 项目双实例 — 源码 A、运行态 B — entries/双实例.md\n");
    await writeFile(path.join(root, "memory", "entries", "双实例.md"), "SECRET_BODY_SHOULD_NOT_BE_INJECTED");

    const section = await buildMemorySection(root);

    expect(section).toContain("- 不吃辣");
    expect(section).toContain("entries/双实例.md");
    expect(section).not.toContain("SECRET_BODY_SHOULD_NOT_BE_INJECTED");
  });

  it("truncates an over-budget hot file instead of letting it crowd out the task", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "memory", "MEMORY.md"), "x".repeat(MEMORY_HOT_BUDGET + 500));

    const section = (await buildMemorySection(root))!;

    // 超限**说出来**（静默截断会让人以为记忆都在，模型也会以为它读到了全部规则）。
    expect(section).toContain("未**进入本轮对话");
    expect(section).toContain(String(500));
    expect(section.length).toBeLessThan(MEMORY_HOT_BUDGET + 800);
  });

  it("cuts on a line boundary so a truncated bullet is never half a sentence", async () => {
    const root = await workspace();
    // 每行 40 字符；上限 200 正好落在第 5 行中间 → 只能保住完整的前 4 行之外的整行。
    const lines = Array.from({ length: 10 }, (_, index) => `- 规则 ${index} ${"y".repeat(30)}`);
    await writeFile(path.join(root, "memory", "MEMORY.md"), lines.join("\n") + "\n");

    const section = (await buildMemorySection(root, { hot: 200, index: 2000 }))!;

    expect(section).toContain(`- 规则 0 `);
    // 不允许出现半行：被切在中间的那条规则一个字都不该留下。
    const kept = section.split("\n").filter((line) => line.startsWith("- 规则 "));
    for (const line of kept) expect(lines).toContain(line);
  });

  it("reports the file's real length in the truncation note (kept < budget at a line boundary)", async () => {
    const root = await workspace();
    // 多行 fixture：上限 200 落在第 5 行中间 → kept 只有 189，budget + omitted 会虚报 11 个字符。
    const lines = Array.from({ length: 10 }, (_, index) => `- 规则 ${index} ${"y".repeat(30)}`);
    const body = lines.join("\n") + "\n";
    await writeFile(path.join(root, "memory", "MEMORY.md"), body);
    await writeFile(path.join(root, "memory", "INDEX.md"), body);

    const section = (await buildMemorySection(root, { hot: 200, index: 200 }))!;

    // 两处提示（L1 / L2 索引）都要报文件的真实长度，不能是 budget + omitted。
    const said = [...section.matchAll(/现有 (\d+) 字符/g)].map((match) => Number(match[1]));
    expect(said).toHaveLength(2);
    for (const value of said) expect(value).toBe(body.trim().length);
    const omitted = Number(section.match(/末尾 (\d+) 字符/)![1]);
    for (const value of said) expect(value).not.toBe(200 + omitted);
  });

  it("respects a caller-supplied budget (the settings layer owns the number)", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "memory", "MEMORY.md"), "- 短记忆\n");

    const raised = (await buildMemorySection(root, { hot: 5000, index: 5000 }))!;
    expect(raised).not.toContain("未**进入本轮对话");

    const tiny = (await buildMemorySection(root, { hot: 200, index: 2000 }))!;
    // 短内容在 200 以内就不该报截断。
    expect(tiny).not.toContain("未**进入本轮对话");
  });

  it("rides along in the every-turn prefix", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "memory", "MEMORY.md"), "- 我的名字是小李\n");

    const prefix = (await buildTurnPrefix(root))!;

    expect(prefix).toContain("长期记忆");
    expect(prefix).toContain("我的名字是小李");
  });
});

describe("memory browsing (the Overview tab reads through these)", () => {
  it("reports an untouched memory as empty rather than throwing", async () => {
    const root = await workspace();

    expect(await readMemory(root)).toEqual({ hot: null, index: null, entries: [], count: 0 });
  });

  it("returns both injected layers and the entry names, never the bodies", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "memory", "MEMORY.md"), "- 不吃辣\n");
    await writeFile(path.join(root, "memory", "INDEX.md"), "- 项目双实例 — entries/双实例.md\n");
    await writeFile(path.join(root, "memory", "entries", "双实例.md"), "正文");
    await writeFile(path.join(root, "memory", "entries", "readme.txt"), "不是条目");

    const memory = await readMemory(root);

    expect(memory.hot).toBe("- 不吃辣");
    expect(memory.index).toContain("entries/双实例.md");
    // `.md` 后缀去掉（名字即 API 参数）；非 .md 文件不出现。
    expect(memory.entries).toEqual(["双实例"]);
    // L1 一条 + 索引一条 + 正文一条。
    expect(memory.count).toBe(3);
  });

  it("counts an L1 with no L2 at all, so the tab badge matches what it shows", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "memory", "MEMORY.md"), "## 开发环境\n\n- 源码 A\n- 运行态 B\n\n无条目的散句。\n");

    expect((await readMemory(root)).count).toBe(2);
  });

  it("reads one entry by the name the listing gave", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "memory", "entries", "双实例.md"), "SECRET_BODY");

    expect(await listMemoryEntries(root)).toEqual(["双实例"]);
    expect(await readMemoryEntry(root, "双实例")).toBe("SECRET_BODY");
  });
});

describe("workspace ignored state", () => {
  it("keeps both transcripts and memory out of git, idempotently", async () => {
    const root = await workspace();
    await new AgentWorkspace(root).ensure();
    await new AgentWorkspace(root).ensure();

    const ignore = await readFile(path.join(root, ".gitignore"), "utf8");
    expect(ignore.split(/\r?\n/).filter((line) => line === "sessions/")).toHaveLength(1);
    expect(ignore.split(/\r?\n/).filter((line) => line === "memory/")).toHaveLength(1);
  });

  it("appends to a pre-existing .gitignore without dropping its lines", async () => {
    const root = await workspace();
    await writeFile(path.join(root, ".gitignore"), "sessions/\nnode_modules/\n");

    await new AgentWorkspace(root).ensure();

    const lines = (await readFile(path.join(root, ".gitignore"), "utf8")).split(/\r?\n/);
    expect(lines).toContain("sessions/");
    expect(lines).toContain("node_modules/");
    expect(lines).toContain("memory/");
  });

  it("repairs a workspace built before an entry existed — ensure() alone never runs again", async () => {
    const root = await workspace();
    // 这个工作区是「memory/ 之前」建的：ensure() 只在建/fork 时跑，它从此再也拿不到新条目。
    await writeFile(path.join(root, ".gitignore"), "sessions/\n");

    expect(await new AgentWorkspace(root).ensureStateIgnored()).toBe(true);
    expect((await readFile(path.join(root, ".gitignore"), "utf8"))).toBe("sessions/\nmemory/\nartifacts/\ntasks/\ntmp/\n.agent/local.json\nnode_modules/\n.venv/\n__pycache__/\n");
    // 齐了就只读不写，也不重复追加。
    expect(await new AgentWorkspace(root).ensureStateIgnored()).toBe(false);
  });
});

describe("memory seed (the usage line existing Agents were missing)", () => {
  it("seeds a blank MEMORY.md, keeps anything already written, and never duplicates the line", async () => {
    const root = await workspace();
    const file = path.join(root, "memory", "MEMORY.md");
    // 空文件 = 没有任何记忆，正是要补的状态（既有 Agent 实测就是这样）。
    await writeFile(file, "\n", "utf8");

    expect(await new AgentWorkspace(root).ensureMemorySeed()).toBe(true);
    const seeded = await readFile(file, "utf8");
    expect(seeded).toContain("【用法】");
    expect(seeded).toContain("收尾前自检");

    // 幂等：已经写过就不再动。
    expect(await new AgentWorkspace(root).ensureMemorySeed()).toBe(false);
    expect(await readFile(file, "utf8")).toBe(seeded);

    // 有内容的记忆一律不覆盖（那是用户的事实）。
    await writeFile(file, "- 用户喜欢简洁\n", "utf8");
    expect(await new AgentWorkspace(root).ensureMemorySeed()).toBe(false);
    expect(await readFile(file, "utf8")).toBe("- 用户喜欢简洁\n");
  });

  it("creates the memory dir when it is missing entirely", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "memory-bare-"));
    roots.push(root);

    expect(await new AgentWorkspace(root).ensureMemorySeed()).toBe(true);
    expect(await readFile(path.join(root, "memory", "MEMORY.md"), "utf8")).toContain("【用法】");
  });
});

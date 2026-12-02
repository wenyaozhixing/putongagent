import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCapabilityList } from "../engine/session/injection.js";
import { clearFrontmatterCache, frontmatterCacheStats, readSkillFrontmatter } from "../engine/session/skill-frontmatter.js";

/**
 * SKILL.md frontmatter 缓存（`engine/session/skill-frontmatter.ts`）。
 *
 * 守两条线：
 * 1. 没变就不重读——否则缓存等于白加，每轮还是 65 次 readFile；
 * 2. 变了就必须重读——缓存命中却拿到旧描述，是模型对能力判断错了，比慢几十毫秒贵得多。
 */

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "frontmatter-"));
  clearFrontmatterCache();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  clearFrontmatterCache();
});

async function skillFile(relative: string, body: string): Promise<string> {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
  return file;
}

const doc = (description: string): string => `---\nname: demo\nversion: 1.0.0\ndescription: ${description}\n---\n\n# Demo\n`;

describe("readSkillFrontmatter 缓存", () => {
  it("同一份文件第二次只 stat 不重读，结论一致", async () => {
    const file = await skillFile("skills/demo/SKILL.md", doc("做 demo 的事"));

    expect(await readSkillFrontmatter(file)).toEqual({ present: true, description: "做 demo 的事" });
    expect(frontmatterCacheStats()).toMatchObject({ hits: 0, misses: 1, entries: 1 });

    expect(await readSkillFrontmatter(file)).toEqual({ present: true, description: "做 demo 的事" });
    expect(frontmatterCacheStats()).toMatchObject({ hits: 1, misses: 1, entries: 1 });
  });

  it("内容被改写（大小相同、只有 mtime 变）就重新读", async () => {
    const file = await skillFile("skills/demo/SKILL.md", doc("做 a 的事"));
    expect((await readSkillFrontmatter(file)).description).toBe("做 a 的事");

    await writeFile(file, doc("做 b 的事"), "utf8"); // 等长，只有内容变
    await utimes(file, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));

    expect((await readSkillFrontmatter(file)).description).toBe("做 b 的事");
    expect(frontmatterCacheStats().misses).toBe(2);
  });

  it("原子替换（rename 换 inode、时间戳可能撞车）也算变", async () => {
    const file = await skillFile("skills/demo/SKILL.md", doc("旧描述"));
    expect((await readSkillFrontmatter(file)).description).toBe("旧描述");

    const next = await skillFile("skills/demo/SKILL.md.next", doc("新描述"));
    const stamp = new Date(Date.now() + 4_000);
    await utimes(next, stamp, stamp);
    await rename(next, file);
    // 让 mtime/size 看起来一模一样，只有 inode 变了——只看时间戳的实现会在这里复述「旧描述」。
    await utimes(file, stamp, stamp);

    expect((await readSkillFrontmatter(file)).description).toBe("新描述");
  });

  it("文件里没有 description：present 为真、结论是可缓存的 null", async () => {
    const file = await skillFile("skills/demo/SKILL.md", "# 没有 frontmatter\n");

    expect(await readSkillFrontmatter(file)).toEqual({ present: true, description: null });
    expect(await readSkillFrontmatter(file)).toEqual({ present: true, description: null });
    expect(frontmatterCacheStats()).toMatchObject({ hits: 1, misses: 1 });
  });

  it("没有 SKILL.md 的目录不缓存缺失（文件补上后立刻可见）", async () => {
    const file = path.join(root, "skills", "demo", "SKILL.md");

    expect(await readSkillFrontmatter(file)).toEqual({ present: false, description: null });
    expect(frontmatterCacheStats()).toMatchObject({ misses: 1, entries: 0 });

    await skillFile("skills/demo/SKILL.md", doc("后来补上的"));
    expect(await readSkillFrontmatter(file)).toEqual({ present: true, description: "后来补上的" });
    expect(frontmatterCacheStats()).toMatchObject({ hits: 0, misses: 2, entries: 1 });
  });

  it("buildCapabilityList 第二轮命中缓存，清单内容一模一样", async () => {
    const agentRoot = path.join(root, "demo");
    await skillFile("demo/skills/alpha/SKILL.md", doc("做 alpha 的事"));
    await skillFile("demo/skills/beta/SKILL.md", "# 没有 frontmatter\n");

    const first = await buildCapabilityList(agentRoot);
    const afterFirst = frontmatterCacheStats();
    const second = await buildCapabilityList(agentRoot);

    expect(second).toContain("`alpha` — 做 alpha 的事");
    expect(second).toContain("`beta`");
    expect(first).toBe(second);
    expect(afterFirst.hits).toBe(0); // 第一轮全是冷读
    expect(frontmatterCacheStats().hits).toBe(2); // 第二轮两条都命中
  });
});

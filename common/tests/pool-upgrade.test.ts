import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installSharedPool,
  poolFingerprint,
  readPoolState,
  readPoolVersion,
  upgradeSharedPool,
} from "../engine/agent/shared-pool.js";
import { runAgentsCli } from "../server/cli/agents.js";

/**
 * 共享池的「装」与「升」分开：
 *
 * - **装**（{@link installSharedPool}）：只在数据根还没有池的时候整份拷一份，别的什么都不做。
 * - **升**（{@link upgradeSharedPool}）：元智能体触发，**merge 而不是覆盖**——池里可能有用户自己加的
 *   能力，那份必须留住，冲突列出来让用户决定留哪份。
 *
 * 基线记的是「最后一次出厂内容」（不是磁盘现状），所以用户改过的文件**每一轮**都会被认出来；
 * 判断按内容不按版本号（版本号是人手写的，忘了 +1 也不能让更新永远不落地）。
 */

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch(): Promise<{ program: string; data: string; shipped: string; pool: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "pool-upgrade-"));
  tempRoots.push(base);
  const program = path.join(base, "program");
  const data = path.join(base, "data");
  const shipped = path.join(program, "shared-pool");
  await mkdir(shipped, { recursive: true });
  return { program, data, shipped, pool: path.join(data, "shared-pool") };
}

/** 造一份发行包里的池：`version` + 若干 `<group>/<name>/<file>` 内容。 */
async function ship(root: string, version: number, files: Record<string, string>): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "shared-pool.yaml"), `version: ${version}\n`, "utf8");
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

async function read(file: string): Promise<string> {
  return readFile(file, "utf8");
}

async function backups(data: string): Promise<string[]> {
  return (await readdir(path.join(data, "runtime", "pool-backups")).catch(() => [])).sort();
}

const V1 = {
  "skills/verify/SKILL.md": "verify v1\n",
  "skills/plan/SKILL.md": "plan v1\n",
  "skills/gone/SKILL.md": "gone v1\n",
  "knowledge/wiki/note.md": "note v1\n",
};

describe("安装：只在没有池的时候拷，不判断版本", () => {
  it("装一份，并把发行包内容记成基线", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 3, V1);

    expect(await installSharedPool(program, data)).toBe("seeded");
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify v1\n");
    expect(await readPoolVersion(pool)).toBe(3);
    // 基线跟着池走：池目录里那份 `.pool-state.json`，不会再和池各写一次而脱钩。
    const state = await readPoolState(pool);
    expect(state?.version).toBe(3);
    // 清单只装版本号，不进基线（否则「版本号白涨」会被当成内容变了）。
    expect(Object.keys(state?.files ?? {}).sort()).toEqual(Object.keys(V1).sort());
  });

  it("已经有池就一个字节都不动，哪怕发行包版本更高", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    const before = await poolFingerprint(pool);

    await ship(shipped, 2, { "skills/verify/SKILL.md": "verify v2\n" });
    expect(await installSharedPool(program, data)).toBe("kept");
    expect(await poolFingerprint(pool)).toBe(before);
    expect(await readPoolVersion(pool)).toBe(1);
  });

  it("不搬老池残留的 .git（那份历史指向旧内容，回滚会把池拉回旧版）", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await mkdir(path.join(shipped, ".git"), { recursive: true });
    await writeFile(path.join(shipped, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    expect(await installSharedPool(program, data)).toBe("seeded");
    await expect(read(path.join(pool, ".git", "HEAD"))).rejects.toThrow();
    expect((await readdir(pool)).includes("shared-pool.yaml")).toBe(true);
  });
});

describe("升级：merge 而不是覆盖", () => {
  it("本地没改过：新增、更新、删除各归各位，旧池留备份，空目录清掉", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);

    await ship(shipped, 2, {
      "skills/verify/SKILL.md": "verify v2\n",
      "skills/plan/SKILL.md": "plan v1\n",
      "knowledge/wiki/note.md": "note v1\n",
      "skills/fresh/SKILL.md": "fresh v2\n",
    });
    const report = await upgradeSharedPool(program, data);

    expect(report).toMatchObject({ mode: "upgraded", from: 1, to: 2, kept: [] });
    expect(report.updated).toEqual(["skills/verify/SKILL.md"]);
    expect(report.added).toEqual(["skills/fresh/SKILL.md"]);
    expect(report.deleted).toEqual(["skills/gone/SKILL.md"]);
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify v2\n");
    expect(await read(path.join(pool, "skills", "fresh", "SKILL.md"))).toBe("fresh v2\n");
    await expect(read(path.join(pool, "skills", "gone", "SKILL.md"))).rejects.toThrow();
    // 删完不留空壳。
    expect((await readdir(path.join(pool, "skills"))).includes("gone")).toBe(false);
    expect(await readPoolVersion(pool)).toBe(2);

    // 备份是升级前的样子：回滚 = 整份盖回。
    expect(await read(path.join(report.backup ?? "", "skills", "verify", "SKILL.md"))).toBe("verify v1\n");
    expect((await readPoolState(pool))?.version).toBe(2);
  });

  it("本机内容已经等于新版、只是基线旧（池停在老版本）→ 不报冲突，也不动盘", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    // 出厂升到 v2，本机手动同步成了同一份内容（2026-11-20 的现场：池停 v33、出厂 v36）。
    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    await writeFile(path.join(pool, "skills", "verify", "SKILL.md"), "verify v2\n", "utf8");

    const report = await upgradeSharedPool(program, data);
    expect(report).toMatchObject({ mode: "up-to-date", kept: [] });
    expect(report.backup).toBeUndefined();
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify v2\n");
  });

  it("用户改过的文件每一轮都保住（基线上记出厂内容，不是记磁盘现状）", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await writeFile(path.join(pool, "skills", "plan", "SKILL.md"), "plan 用户改过\n", "utf8");

    // v2 同时改了 verify 和 plan：verify 照升（于是基线前进到 v2），plan 留着。
    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n", "skills/plan/SKILL.md": "plan v2\n" });
    const first = await upgradeSharedPool(program, data);
    expect(first.kept).toEqual(["skills/plan/SKILL.md"]);
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify v2\n");

    // 基线记的是 v2 的**出厂** plan，不是用户那份——所以 v3 仍认得出这是冲突。
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const baseline = (await readPoolState(pool))?.files["skills/plan/SKILL.md"];
    expect(baseline).toBe(sha("plan v2\n"));
    expect(baseline).not.toBe(sha("plan 用户改过\n"));

    await ship(shipped, 3, { ...V1, "skills/verify/SKILL.md": "verify v2\n", "skills/plan/SKILL.md": "plan v3\n" });
    const second = await upgradeSharedPool(program, data);
    expect(second).toMatchObject({ mode: "conflicts-only", kept: ["skills/plan/SKILL.md"] });
    expect(await read(path.join(pool, "skills", "plan", "SKILL.md"))).toBe("plan 用户改过\n");
  });

  it("用户自己加的资产、以及上游删掉但本地改过的文件，都保留", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    // 用户自己往池里加了一条能力、并改了 gone。
    await mkdir(path.join(pool, "skills", "mine"), { recursive: true });
    await writeFile(path.join(pool, "skills", "mine", "SKILL.md"), "我自己加的\n", "utf8");
    await writeFile(path.join(pool, "skills", "gone", "SKILL.md"), "gone 用户改过\n", "utf8");

    await ship(shipped, 2, {
      "skills/verify/SKILL.md": "verify v2\n",
      "skills/plan/SKILL.md": "plan v1\n",
      "knowledge/wiki/note.md": "note v1\n",
    });
    const report = await upgradeSharedPool(program, data);

    expect(report.kept).toContain("skills/mine/SKILL.md");
    expect(report.kept).toContain("skills/gone/SKILL.md");
    expect(report.deleted).toEqual([]);
    expect(await read(path.join(pool, "skills", "mine", "SKILL.md"))).toBe("我自己加的\n");
    expect(await read(path.join(pool, "skills", "gone", "SKILL.md"))).toBe("gone 用户改过\n");
  });

  it("只有冲突、没有可自动合的：不备份、不动盘", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await writeFile(path.join(pool, "skills", "plan", "SKILL.md"), "plan 用户改过\n", "utf8");
    const before = await poolFingerprint(pool);

    // 新版只改了 plan 这一个文件——而它正是用户改过的，于是没有可自动合的。
    await ship(shipped, 2, { ...V1, "skills/plan/SKILL.md": "plan v2\n" });
    const report = await upgradeSharedPool(program, data);

    expect(report).toMatchObject({ mode: "conflicts-only", kept: ["skills/plan/SKILL.md"] });
    expect(report.backup).toBeUndefined();
    expect(await poolFingerprint(pool)).toBe(before);
    expect(await backups(data)).toEqual([]);
  });

  it("没有基线（状态文件丢了）：与新版不同的文件一律保留，不猜也不吞", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await writeFile(path.join(pool, "skills", "plan", "SKILL.md"), "plan 用户改过\n", "utf8");
    await rm(path.join(pool, ".pool-state.json"), { force: true });

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    const report = await upgradeSharedPool(program, data);

    expect(report.baselineMissing).toBe(true);
    // 分不清哪些是用户加的，就一条都不覆盖：plan 保留，verify 也当冲突保留。
    expect(report.kept).toEqual(["skills/plan/SKILL.md", "skills/verify/SKILL.md"]);
    expect(await read(path.join(pool, "skills", "plan", "SKILL.md"))).toBe("plan 用户改过\n");
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify v1\n");
  });

  it("没有基线时用 --theirs 显式选择以新版为准（用户确认过本机没手改）", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await rm(path.join(pool, ".pool-state.json"), { force: true });

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    const report = await upgradeSharedPool(program, data, { preferShipped: true });

    expect(report.kept).toEqual([]);
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify v2\n");
    // 这回基线也建起来了，下一次升级不再拿不准。
    expect((await readPoolState(pool))?.version).toBe(2);
  });

  it("状态文件损坏 = 没有基线，不崩", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await writeFile(path.join(pool, ".pool-state.json"), "{ 坏掉的 json", "utf8");

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    const report = await upgradeSharedPool(program, data);
    expect(report.baselineMissing).toBe(true);
    // 拿不准就保留，绝不因为状态坏了就把本机内容覆盖掉。
    expect(report.kept).toEqual(["skills/verify/SKILL.md"]);
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify v1\n");
  });

  it("忘 +1：版本号没变但内容变了，照样按内容升，并标出版本漂移", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);

    await ship(shipped, 1, { ...V1, "skills/verify/SKILL.md": "verify 忘了升版本\n" });
    const report = await upgradeSharedPool(program, data);

    expect(report).toMatchObject({ mode: "upgraded", from: 1, to: 1, versionDrift: true });
    expect(await read(path.join(pool, "skills", "verify", "SKILL.md"))).toBe("verify 忘了升版本\n");
  });

  it("内容没变就什么都不做（版本号白涨也一样）", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    const before = await poolFingerprint(pool);

    await ship(shipped, 9, V1);
    const report = await upgradeSharedPool(program, data);
    expect(report.mode).toBe("up-to-date");
    expect(report.backup).toBeUndefined();
    expect(await poolFingerprint(pool)).toBe(before);
  });

  it("--dry-run 只算不写：报告一样，磁盘一个字节都不变", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    const before = await poolFingerprint(pool);

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    const report = await upgradeSharedPool(program, data, { dryRun: true });

    expect(report).toMatchObject({ mode: "upgraded", from: 1, to: 2, dryRun: true });
    expect(report.updated).toEqual(["skills/verify/SKILL.md"]);
    expect(report.backup).toBeUndefined();
    expect(await poolFingerprint(pool)).toBe(before);
    expect(await readPoolVersion(pool)).toBe(1);
  });

  it("没有池时 --dry-run 也不落盘", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);

    const report = await upgradeSharedPool(program, data, { dryRun: true });
    expect(report).toMatchObject({ mode: "seeded", dryRun: true });
    await expect(read(path.join(pool, "shared-pool.yaml"))).rejects.toThrow();
  });

  it("源码检出（数据根就是程序目录）：池就是仓库那份，直接报最新、不备份不崩", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "pool-same-"));
    tempRoots.push(base);
    await ship(path.join(base, "shared-pool"), 1, V1);

    const report = await upgradeSharedPool(base, base);
    expect(report).toMatchObject({ mode: "up-to-date", samePath: true });
    expect(report.backup).toBeUndefined();
    expect((await readdir(base)).sort()).toEqual(["shared-pool"]);
    await expect(read(path.join(base, "shared-pool", "skills", "verify", "SKILL.md"))).resolves.toBe("verify v1\n");
  });

  it("备份只留最近 3 份", async () => {
    const { program, data, shipped } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    for (const version of [2, 3, 4, 5, 6]) {
      await ship(shipped, version, { ...V1, "skills/verify/SKILL.md": `verify v${version}\n` });
      await upgradeSharedPool(program, data);
    }
    expect(await backups(data)).toHaveLength(3);
  });

  it("有别的升级在跑就直接报错，不交错写", async () => {
    const { program, data, shipped } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await mkdir(path.join(data, "runtime"), { recursive: true });
    await writeFile(path.join(data, "runtime", "shared-pool.lock"), "1234", "utf8");

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    await expect(upgradeSharedPool(program, data)).rejects.toThrow(/另一个共享池升级正在进行/);
  });

  it("升级不留临时目录，老的 .git 从池里消失但留在备份里", async () => {
    const { program, data, shipped, pool } = await scratch();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await mkdir(path.join(pool, ".git"), { recursive: true });
    await writeFile(path.join(pool, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    const report = await upgradeSharedPool(program, data);

    expect((await readdir(data)).filter((name) => name.includes("staging"))).toEqual([]);
    await expect(read(path.join(pool, ".git", "HEAD"))).rejects.toThrow();
    expect(await read(path.join(report.backup ?? "", ".git", "HEAD"))).toBe("ref: refs/heads/main\n");
  });

  it("安装包里没有池就直接报错，不假装升级成功", async () => {
    const { program, data } = await scratch();
    await expect(upgradeSharedPool(program, data)).rejects.toThrow(/安装包里没有共享池/);
  });
});

describe("CLI：池的命令行文案", () => {
  async function deps() {
    const { program, data, shipped } = await scratch();
    const agentsRoot = path.join(data, "agents");
    await mkdir(agentsRoot, { recursive: true });
    return { program, data, shipped, value: { agentsRoot, templateRoot: path.join(program, "meta-agent"), dataRoot: data, programRoot: program } };
  }

  it("pool 报版本与内容；版本号没变内容变了要指出来", async () => {
    const { program, data, shipped, value } = await deps();
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);

    expect(await runAgentsCli(["pool"], value)).toMatch(/安装包：v1（与本机一致）/);

    await ship(shipped, 1, { ...V1, "skills/verify/SKILL.md": "verify 忘了升版本\n" });
    expect(await runAgentsCli(["pool"], value)).toMatch(/版本号相同但内容不同/);

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    expect(await runAgentsCli(["pool"], value)).toMatch(/本机落后，由元智能体升级/);
    expect(await runAgentsCli(["pool", "upgrade", "--dry-run"], value)).toMatch(/dry run：一个文件都没动/);
  });

  it("pool upgrade 说清升了什么、哪些冲突留着等用户决定", async () => {
    const { program, data, shipped, value } = await deps();
    const pool = path.join(data, "shared-pool");
    await ship(shipped, 1, V1);
    await installSharedPool(program, data);
    await writeFile(path.join(pool, "skills", "plan", "SKILL.md"), "plan 用户改过\n", "utf8");

    await ship(shipped, 2, { ...V1, "skills/verify/SKILL.md": "verify v2\n" });
    const output = await runAgentsCli(["pool", "upgrade"], value);
    expect(output).toMatch(/共享池 v1 → v2/);
    expect(output).toMatch(/更新 1/);
    expect(output).toMatch(/冲突 1（本机改过或本机独有，已原样保留/);
    expect(await runAgentsCli(["pool"], value)).toMatch(/本机：v2 /);
  });
});

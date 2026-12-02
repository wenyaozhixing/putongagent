import { isNeverAssetSegment } from "../engine/agent/workspace.js";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ASSET_PATHS, MAX_ASSET_BYTES, assetViolation, isAssetPath, isTextualContent } from "../engine/agent/assets.js";
import { GitRepository } from "../engine/storage/git.js";

const execFileAsync = promisify(execFile);

/**
 * 资产白名单（`engine/agent/assets.ts`）。
 *
 * 这一组用例守的是一条产品语义：**只有白名单里的东西能进 git**。以前靠 `.gitignore`，
 * 而黑名单天生滞后（`代码动画` 的 98M 历史：成片进 `artifacts/` 时 ignore 里还没这一条），
 * 且对已跟踪文件无效（`memory/README.md` 至今在 HEAD 里）。
 */

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "assets-"));
  const git = new GitRepository(root);
  await git.init();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(relative: string, content: string | Buffer): Promise<string> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return relative;
}

async function tracked(): Promise<string[]> {
  const { stdout } = await execFileAsync("git", ["ls-files"], { cwd: root });
  return stdout.split("\n").filter(Boolean);
}

describe("白名单判定", () => {
  it("身份文件与资产目录是资产，平台级的 gene.md 不是", () => {
    for (const entry of ["agent.md", "upgrade.md", ".gitignore"]) expect(isAssetPath(entry), entry).toBe(true);
    // 核心基因已改成平台级（`shared-pool/gene.md`）：工作区里那份不再是资产——否则 Agent 会
    // 一本正经地提交一份永远不会被读到的基因。领域落地层 `gene.local.md` 仍随 Agent 走。
    expect(isAssetPath("gene.md")).toBe(false);
    expect(isAssetPath("gene.local.md")).toBe(true);
    for (const entry of ["skills/a/SKILL.md", "knowledge/wiki/x.md", "workflows/w/workflow.yaml", "scripts/run.sh", "evaluation/asset-integrity/check.mjs", "evolution/e.md", "experience/x.md"]) {
      expect(isAssetPath(entry), entry).toBe(true);
    }
    // `tasks/` 已移出白名单（2026-11-12）：它是任务台账与过程件，不是资产——曾经一支宣传片把它
    // 灌到 114MB，而被算进「资产」体积。
    expect(isAssetPath("tasks/TASK-0001.md")).toBe(false);
    expect(isAssetPath(".agent/manifest.yaml")).toBe(true);
    expect(isAssetPath(".agent/runtime.yaml")).toBe(true);
  });

  it("状态类与产物进不去：sessions/ memory/ artifacts/ tasks/ 机器本地设置，以及任何没点名的路径", () => {
    for (const entry of ["sessions/s1.json", "memory/MEMORY.md", "artifacts/demos/a.mp4", "tasks/TASK-0001.md", "tasks/2026-11-09-reel/render-frames/frame-00001.png", ".agent/local.json", "node_modules/x/index.js", "random.txt", "skillsx/a.md"]) {
      expect(isAssetPath(entry), entry).toBe(false);
    }
  });

  it("依赖 / 虚拟环境 / 浏览器临时目录：换个名字也认出来（不再靠枚举目录名）", () => {
    // 实测泄漏：`语音工作室/tools/chatterbox-venv` 是完整的 Python venv，387MB，只因为不叫 `.venv/`
    // 就被算成资产；`宣传运营/tasks/<任务>/.chrome-render` 是渲染用的 Chrome 用户目录，48MB。
    for (const segment of ["node_modules", ".venv", "__pycache__", "chatterbox-venv", "venv", "env", "virtualenv", ".chrome-render", ".chrome-profile", "puppeteer-cache", "playwright-user-data"]) {
      expect(isNeverAssetSegment(segment), segment).toBe(true);
    }
    // 别误伤：五档目录本身，以及「像但不等价」的名字（`environment-notes` 是文档，不是环境）。
    for (const segment of ["skills", "knowledge", "artifacts", "tmp", "tasks", "environment-notes", "envelope", "chrome-notes", "envoy"]) {
      expect(isNeverAssetSegment(segment), segment).toBe(false);
    }
  });

  it("路径穿越和绝对路径一律不算资产", () => {
    for (const entry of ["/etc/passwd", "skills/../../etc/passwd", "skills/../memory/MEMORY.md"]) expect(isAssetPath(entry), entry).toBe(false);
  });
});

describe("提交守卫（GitRepository.addPaths / commitPaths / addAll）", () => {
  it("非资产路径直接拒绝，并说清该往哪放", async () => {
    await write("artifacts/demos/a.mp4", "x");
    await expect(new GitRepository(root).addPaths(["artifacts/demos/a.mp4"])).rejects.toThrow(/不是资产.*artifacts\//s);
  });

  it("资产目录里的产物被拦下（二进制），违规路径不会留在索引里", async () => {
    await write("skills/demo/SKILL.md", "---\nname: demo\n---\n");
    await write("skills/demo/out/render.mp4", Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00]));
    const git = new GitRepository(root);
    await expect(git.commitPaths("add skill", ["skills/"])).rejects.toThrow(/二进制文件.*render\.mp4/s);
    // SKILL.md 合法，留在索引里；render.mp4 被 `git reset` 摘出去，绝不会跟着这次提交进去。
    expect(await tracked()).toEqual(["skills/demo/SKILL.md"]);
  });

  it("文本类不看扩展名：第三方 skill 的 .kt/.xml 能进，二进制和产物不能", async () => {
    // 实测过的真实诉求：android-skills 的 16 个 SKILL.md 直接引用 references/*.kt，
    // 靠扩展名清单必然遗漏，所以判据是内容。
    await write("skills/android/references/Sample.kt", "class Sample\n");
    await write("skills/android/references/layout.xml", "<layout/>\n");
    await write("skills/android/assets/shot.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    await write("skills/android/build/run.log", "2026-10-30 boot\n");
    const git = new GitRepository(root);
    await expect(git.commitPaths("text assets", ["skills/"])).rejects.toThrow(/shot\.jpg|run\.log/);
    expect((await tracked()).sort()).toEqual(["skills/android/references/Sample.kt", "skills/android/references/layout.xml"]);
  });

  it("超过 1MB 的资产文件被拒", async () => {
    await write("skills/big/data.md", Buffer.alloc(MAX_ASSET_BYTES + 1, 0x61));
    await expect(new GitRepository(root).commitPaths("big", ["skills/big/data.md"]))
      .rejects.toThrow(/超过 1MB/);
  });

  it("addAll 只收资产：工作区里的产物、会话、机器本地设置都进不去", async () => {
    await write("agent.md", "# a\n");
    await write("skills/x/SKILL.md", "---\nname: x\n---\n");
    await write("artifacts/out.mp4", "x");
    await write("sessions/s1.json", "{}");
    await write("memory/MEMORY.md", "- 记住\n");
    await write(".agent/local.json", "{}");
    await write("scratch.txt", "tmp");
    const git = new GitRepository(root);
    await git.addAll();
    await git.commit("assets only");
    expect((await tracked()).sort()).toEqual(["agent.md", "skills/x/SKILL.md"]);
  });

  it("删除已跟踪的非资产可以提交（导入时清掉历史遗留的 .agent/local.json 就靠这条）", async () => {
    // 先手工把它提交进去，复刻存量工作区的历史。
    await write("agent.md", "# a\n");
    await write(".agent/local.json", "{}");
    await execFileAsync("git", ["add", "-f", "--", "agent.md", ".agent/local.json"], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", "legacy"], { cwd: root });

    const git = new GitRepository(root);
    await rm(path.join(root, ".agent/local.json"));
    await git.removeFromIndex([".agent/local.json"]);
    await git.commit("drop machine-local settings");
    expect(await tracked()).toEqual(["agent.md"]);
  });
});

describe("assetViolation 的人话", () => {
  it("没有理由就说没有（目录本身也放行，里面逐文件判）", () => {
    expect(assetViolation("skills/")).toBeUndefined();
    expect(assetViolation("skills/a/SKILL.md", { size: 1024 })).toBeUndefined();
    expect(assetViolation(".gitignore")).toBeUndefined();
    // 后天层基因：模板里没有，但它随 Agent 走，漏掉它会让整次提交被拒。
    expect(assetViolation("gene.local.md")).toBeUndefined();
    // 目录路径没有末尾斜杠也得放行：批准范围常以目录形式给出，拒掉会让整个 commit gate 失败。
    expect(assetViolation("skills/a")).toBeUndefined();
  });

  it("拒绝时给出路径、允许清单与去处", () => {
    const message = assetViolation("skills/a/x.mp4") ?? "";
    expect(message).toContain("skills/a/x.mp4");
    expect(message).toContain("artifacts/");
    // 白名单条目数：`gene.md` 与 `tasks/` 移出后是 13，2026-11-16 加 `panels/`（设计 32）后是 14。
    // 这不是仪式——白名单少一条，对应资产就整批进不了 git；多一条，多出来的那个名字就能被提交。
    // 数量变了必须有人确认一次。
    expect(ASSET_PATHS.length).toBe(14);
    // 面板是 Agent 写的界面，和 skills/ 同级：少了它，Agent 提交面板会被整单拒收。
    expect(assetViolation("panels/article-list/index.html")).toBeUndefined();
  });

  it("文本/二进制的判据：NUL、UTF-8、控制字符；截断在多字节字符中间不算二进制", () => {
    expect(isTextualContent(Buffer.from("class A {}\n"))).toBe(true);
    expect(isTextualContent(Buffer.from(""))).toBe(true);
    expect(isTextualContent(Buffer.from([0x00, 0x41]))).toBe(false);
    expect(isTextualContent(Buffer.from([0x41, 0x1b, 0x42]))).toBe(false); // ESC 控制字符
    expect(isTextualContent(Buffer.from([0xff, 0xfe, 0x41]))).toBe(false); // 非法 UTF-8
    const cut = Buffer.from("中文");
    expect(isTextualContent(cut.subarray(0, cut.length - 1))).toBe(true); // 尾巴被切掉半个字
  });
});

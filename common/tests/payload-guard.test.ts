import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertHasSharedPool, assertNoOrphanDist, assertNoPrivateData, assertNotACheckout, ensurePoolVersionBumped, CHECKOUT_MARKERS } from "../scripts/payload-guard.mjs";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } } });
function tmpDir(): string {
  const d = path.join(os.tmpdir(), `payload-guard-${process.pid}-${dirs.length}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}

/**
 * 这条不变量护的是"安装态的数据根"：`data-home.ts` 的 `isSourceCheckout` 一看有没有 `tsconfig.json` 就
 * 决定数据根 —— payload 一旦带上它，装出来的 app 会把**安装目录**当数据根（不可写、升级被覆盖），
 * 而且不报任何错。所以守卫必须既"对"又"接上了"。
 */
describe("payload 守卫（安装态数据根安全）", () => {
  it("放行：payload 形态的目录（只有编译产物）", () => {
    const d = tmpDir();
    writeFileSync(path.join(d, "package.json"), "{}\n");
    mkdirSync(path.join(d, "dist"), { recursive: true });
    expect(() => assertNotACheckout(d, "payload")).not.toThrow();
  });

  it("拦下：带了 tsconfig.json（会被判成源码检出）", () => {
    const d = tmpDir();
    writeFileSync(path.join(d, "tsconfig.json"), "{}\n");
    expect(() => assertNotACheckout(d, "payload")).toThrow(/tsconfig\.json/);
  });

  it("拦下：带了 .git", () => {
    const d = tmpDir();
    mkdirSync(path.join(d, ".git"), { recursive: true });
    expect(() => assertNotACheckout(d, "payload")).toThrow(/\.git/);
  });

  it("标志物就是数据根判据看的东西（与 data-home.ts 的 isSourceCheckout 对齐）", () => {
    expect(CHECKOUT_MARKERS).toContain("tsconfig.json");
    const dataHome = readFileSync(path.join(import.meta.dirname, "..", "server", "data-home.ts"), "utf8");
    expect(dataHome).toMatch(/tsconfig\.json/); // 判据本身也得看同一个文件，否则守卫护错了东西
  });

  it("两个打包脚本都真的接上了守卫（不然它只是一个没人调的函数）", () => {
    for (const script of ["package.mjs", "release.mjs"]) {
      const src = readFileSync(path.join(import.meta.dirname, "..", "scripts", script), "utf8");
      expect(src, `${script} 应 import 守卫`).toMatch(/from "\.\/payload-guard\.mjs"/);
      expect(src, `${script} 应调用守卫`).toMatch(/assertNotACheckout\(/);
    }
  });

  /**
   * `website/` 是官网源码（产品 agent 在维护），不是平台发行包的一部分。它今天不进包靠的是
   * 「COPY 白名单」这个结构（白名单外的一律不拷），不是靠排除。这条把结构钉住：
   * 哪天有人把 website 加进白名单，或把打包改成全树拷贝，这里会红。
   */
  it("payload 走白名单，且官网源码 website/ 不在白名单里", () => {
    for (const script of ["package.mjs", "release.mjs"]) {
      const src = readFileSync(path.join(import.meta.dirname, "..", "scripts", script), "utf8");
      const copy = src.match(/const COPY = \[([^\]]*)\]/)?.[1] ?? "";
      expect(copy, `${script} 应有 COPY 白名单`).toBeTruthy();
      expect(src, `${script} 应按白名单逐个拷`).toMatch(/for \(const rel of COPY\)/);
      expect(copy, `${script} 的白名单不应含 website`).not.toMatch(/website/);
    }
  });
});

/**
 * 共享池守卫：池随发行包走（`engine/agent/shared-pool.ts`），包里没有池，装出来的 app 能启动、
 * 能开界面，但用户点「创建智能体」才看到「共享池缺失」——0.1.118 的 Windows 安装包就是这样
 * （Windows 精简线与 macOS 精简线的 payload 是手写清单，漏了 `shared-pool/`；Linux 那条一直带着）。
 * 这条把结构钉住：三条线都必须**打进去**并且**验到**，不能只验不拷。
 */
describe("payload 守卫（共享池随包走）", () => {
  it("放行：包里有 shared-pool/shared-pool.yaml", () => {
    const d = tmpDir();
    mkdirSync(path.join(d, "shared-pool"), { recursive: true });
    writeFileSync(path.join(d, "shared-pool", "shared-pool.yaml"), "version: 1\n");
    expect(() => assertHasSharedPool(d, "payload")).not.toThrow();
  });

  it("拦下：没有池 / 池只有目录没有标记文件（半残也算没有）", () => {
    const d = tmpDir();
    expect(() => assertHasSharedPool(d, "payload")).toThrow(/shared-pool/);
    mkdirSync(path.join(d, "shared-pool", "skills", "x"), { recursive: true });
    writeFileSync(path.join(d, "shared-pool", "skills", "x", "SKILL.md"), "# skill\n");
    expect(() => assertHasSharedPool(d, "payload")).toThrow(/shared-pool/);
  });

  it("四条打包线都接上了守卫（拷贝 + 验证，缺一边就是死守卫）", () => {
    const scripts = [
      path.join(import.meta.dirname, "..", "scripts", "package.mjs"),
      path.join(import.meta.dirname, "..", "scripts", "release.mjs"),
      path.join(import.meta.dirname, "..", "desktop", "lite", "build.mjs"),
      path.join(import.meta.dirname, "..", "desktop", "lite-macos", "build.mjs"),
    ];
    for (const script of scripts) {
      const src = readFileSync(script, "utf8");
      const name = path.relative(path.join(import.meta.dirname, "..", ".."), script);
      expect(src, `${name} 应 import 共享池守卫`).toMatch(/assertHasSharedPool/);
      expect(src, `${name} 应调用共享池守卫`).toMatch(/assertHasSharedPool\(/);
      // 唯一真要自己拷的两处：Windows 精简线（payload 手写）与两道 COPY 白名单（Linux / macOS）。
      // macOS 精简线自己只「验」不「拷」（payload 由 package.mjs 组装），所以不要求它有字面量。
      if (name.endsWith("desktop/lite/build.mjs")) expect(src, `${name} 应把 shared-pool 拷进 payload`).toMatch(/"shared-pool"/);
      if (name.includes("scripts")) expect(src, `${name} 的 COPY 白名单应含 shared-pool`).toMatch(/COPY = \[[^\]]*"shared-pool"/);
    }
  });
});

/**
 * 私有数据守卫：模板 `meta-agent/` 在开发态可能被当成数据根，`sessions/` 里会有真实会话/附件。
 * 0.1.30–0.1.38 的 Windows 精简包把它们带出去过；这条守卫就是防止再发生。
 */
describe("payload 守卫（私有数据不进包）", () => {
  it("放行：模板只有资产，examples 只有 README", () => {
    const d = fixture({
      "meta-agent/agent.md": "# agent\n",
      "meta-agent/skills/x/SKILL.md": "# skill\n",
      "examples/README.md": "# examples\n",
      "dist/a.js": "export const a = 1;\n",
    });
    expect(() => assertNoPrivateData(d, "payload")).not.toThrow();
  });

  it("拦下：meta-agent/sessions 里有真实会话", () => {
    const d = fixture({ "meta-agent/sessions/abc.json": "{\"messages\":[]}\n" });
    expect(() => assertNoPrivateData(d, "payload")).toThrow(/meta-agent\/sessions/);
    expect(() => assertNoPrivateData(d, "payload")).toThrow(/1 个文件/);
  });

  it("拦下：带上了 agents/ 数据根", () => {
    const d = fixture({ "agents/meta-agent/sessions/a.json": "{}\n" });
    expect(() => assertNoPrivateData(d, "payload")).toThrow(/agents\//);
  });

  it("拦下：examples 里还有 .ts 示例源码", () => {
    const d = fixture({ "examples/sdk/tool.ts": "export const x = 1;\n" });
    expect(() => assertNoPrivateData(d, "payload")).toThrow(/examples\//);
  });

  it("三条打包线都接上了守卫，且 lite 拷贝 meta-agent 时排除了 sessions", () => {
    for (const script of ["package.mjs", "release.mjs"]) {
      const src = readFileSync(path.join(import.meta.dirname, "..", "scripts", script), "utf8");
      expect(src, `${script} 应 import assertNoPrivateData`).toMatch(/assertNoPrivateData/);
      expect(src, `${script} 应调用 assertNoPrivateData`).toMatch(/assertNoPrivateData\((OUT|STAGE)/);
    }
    const lite = readFileSync(path.join(import.meta.dirname, "..", "desktop", "lite", "build.mjs"), "utf8");
    expect(lite).toMatch(/assertNoPrivateData\(PAYLOAD/);
    expect(lite).toMatch(/EXCLUDE_META_AGENT[\s\S]*sessions/);
  });

  it("Windows 安装包覆盖安装时清掉旧版遗留的 sessions / examples", () => {
    const nsi = readFileSync(path.join(import.meta.dirname, "..", "desktop", "lite", "installer.nsi"), "utf8");
    expect(nsi).toMatch(/RMDir \/r "\$INSTDIR\\meta-agent\\sessions"/);
    expect(nsi).toMatch(/RMDir \/r "\$INSTDIR\\examples"/);
  });
});

/** 按「仓库根 → 内容」的映射造一个临时检出（dist 是仓库根的镜像，与 tsconfig 的 rootDir=仓库根一致）。 */
function fixture(files: Record<string, string>): string {
  const d = tmpDir();
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(d, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return d;
}

/**
 * 这条不变量护的是**发行包与源码一致**：`tsc` 只写不删输出目录，删掉 `.ts` 后 `dist/` 里的旧 `.js`
 * 会一直留着，还会被 `COPY = ["dist", ...]` 原样打进包里（曾经的 adapters.js / optional-deps.js /
 * adapters/claude-sdk.js 就是这样出厂的）。build 编译前清空 dist 是根治，打包前的断言是安全带 ——
 * 两者都必须真的接上，否则“已删除的东西还在”会再次静静地发货。
 */
describe("dist 守卫（源码删了、编译产物不许还在）", () => {
  it("放行：每个 .js 都有对应的 .ts", () => {
    const d = fixture({
      "common/engine/runtime/adapters.ts": "export const a = 1;\n",
      "dist/common/engine/runtime/adapters.js": "export const a = 1;\n",
    });
    expect(() => assertNoOrphanDist(d, "dist")).not.toThrow();
  });

  it("放行：.mjs ← .mts；.json / .d.ts / .js.map 不是一源码一产物，不参与判定", () => {
    const d = fixture({
      "x.mts": "\n",
      "dist/x.mjs": "\n",
      "dist/data.json": "{}\n",
      "dist/types.d.ts": "\n",
      "dist/a.js.map": "{}\n",
    });
    expect(() => assertNoOrphanDist(d, "dist")).not.toThrow();
  });

  it("拦下：源码已删、dist 里还留着旧的 .js", () => {
    const d = fixture({ "dist/common/engine/runtime/adapters.js": "\n", "dist/common/engine/runtime/adapters/claude-sdk.js": "\n" });
    expect(() => assertNoOrphanDist(d, "dist")).toThrow(/adapters\.js/);
    expect(() => assertNoOrphanDist(d, "dist")).toThrow(/claude-sdk\.js/);
  });

  it("拦下：同名源在错误的位置（dist/ 里自带 .ts 不算数）", () => {
    const d = fixture({ "dist/a.ts": "\n", "dist/a.js": "\n" });
    expect(() => assertNoOrphanDist(d, "dist")).toThrow(/dist\/a\.js/);
  });

  it("没有 dist（还没构建）时什么都不查", () => {
    expect(() => assertNoOrphanDist(fixture({ "package.json": "{}\n" }), "dist")).not.toThrow();
  });

  it("两个打包脚本都真的接上了 dist 守卫（不然它只是一个没人调的函数）", () => {
    for (const script of ["package.mjs", "release.mjs"]) {
      const src = readFileSync(path.join(import.meta.dirname, "..", "scripts", script), "utf8");
      expect(src, `${script} 应从 payload-guard 引入 assertNoOrphanDist`).toMatch(/import \{[^}]*assertNoOrphanDist[^}]*\} from "\.\/payload-guard\.mjs"/);
      expect(src, `${script} 应调用 assertNoOrphanDist(ROOT, ...)`).toMatch(/assertNoOrphanDist\(ROOT/);
    }
  });

  /**
   * 安全带只是兜底：根治是 build 编译前清空 dist。这条把 build 的结构钉住 ——
   * 哪天有人把清理删掉（或挪到 tsc 之后），这里就红，而不是等下一个孤儿产物发到用户手里。
   */
  it("build 命令在编译前清空 dist", () => {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
    const build = pkg.scripts.build;
    const cleanAt = build.search(/rmSync\(\s*['"]dist['"]|rm -rf\s+dist|rimraf\s+dist/);
    expect(cleanAt, `build 应先清空 dist，实际：${build}`).toBeGreaterThanOrEqual(0);
    expect(cleanAt, `清空 dist 必须发生在编译之前，实际：${build}`).toBeLessThan(build.indexOf("tsc"));
  });
});

/**
 * 池版本号：护的是「已装机器的升级判据」。漏 +1 = 那台机器静默收不到新池，徽标不亮、
 * 没人执行 merge，也不报错（历史上 28 次动池有 8 次漏，全是「改」和「删」）。
 *
 * 2026-11-20 用户定：**不报错拦下，自动 +1**，并把「改了哪几处」说给打包的智能体看。
 * 下面用一个真 git 仓库把这几种情形钉住。
 */
describe("池版本号（内容变了就自动 +1）", () => {
  const git = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const manifestOf = (root: string) => readFileSync(path.join(root, "shared-pool", "shared-pool.yaml"), "utf8");
  const bump = (root: string, n: number) => writeFileSync(path.join(root, "shared-pool/shared-pool.yaml"), `version: ${n}\n`);

  function gitRepo(): string {
    const root = tmpDir();
    const run = (...args: string[]) => {
      const r = git(root, ...args);
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    run("init", "-q");
    run("config", "user.email", "t@example.com");
    run("config", "user.name", "t");
    const write = (rel: string, body: string) => {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), body);
    };
    write("shared-pool/shared-pool.yaml", "# 池\nversion: 1\n");
    write("shared-pool/skills/a/SKILL.md", "# a\n");
    run("add", ".");
    run("commit", "-qm", "池 v1");
    return root;
  }

  function commitCount(root: string): number {
    return Number(git(root, "rev-list", "--count", "HEAD").stdout.trim());
  }

  it("自动 +1：改了内容、没加号 → 变成 v2，并提交这一行（打包照常继续，不报错）", () => {
    const root = gitRepo();
    writeFileSync(path.join(root, "shared-pool/skills/a/SKILL.md"), "# a v2\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "改技能忘了加号");

    const result = ensurePoolVersionBumped(root, "打包");
    expect(result).toMatchObject({ bumped: true, from: 1, to: 2, committed: true });
    expect(manifestOf(root)).toMatch(/^version: 2$/m);
    // 清单里除版本号以外的注释一字不能动
    expect(manifestOf(root)).toMatch(/^# 池$/m);
    // 提交只带这一个路径，且已经是干净的工作树
    expect(git(root, "show", "--name-only", "--format=", "HEAD").stdout.trim()).toBe("shared-pool/shared-pool.yaml");
    expect(git(root, "status", "--porcelain", "--", "shared-pool").stdout.trim()).toBe("");
  });

  it("幂等：连跑两次不会加到 v3（重打包不加号）", () => {
    const root = gitRepo();
    writeFileSync(path.join(root, "shared-pool/skills/a/SKILL.md"), "# a v2\n");
    ensurePoolVersionBumped(root, "打包");
    const before = commitCount(root);
    const again = ensurePoolVersionBumped(root, "打包");
    expect(again.bumped).toBe(false);
    expect(manifestOf(root)).toMatch(/^version: 2$/m);
    expect(commitCount(root)).toBe(before);
  });

  it("放行：内容没变就一个字节都不碰（不 +1、不提交）", () => {
    const root = gitRepo();
    const before = manifestOf(root);
    const result = ensurePoolVersionBumped(root, "打包");
    expect(result.bumped).toBe(false);
    expect(manifestOf(root)).toBe(before);
  });

  it("只删、只改一个字也算改内容（历史上漏的都是这种）", () => {
    const root = gitRepo();
    rmSync(path.join(root, "shared-pool/skills/a"), { recursive: true, force: true });
    const result = ensurePoolVersionBumped(root, "打包");
    expect(result).toMatchObject({ bumped: true, to: 2 });
  });

  it("未提交的池改动：只加号、不提交（别把别人的半成品一起卷进提交）", () => {
    const root = gitRepo();
    writeFileSync(path.join(root, "shared-pool/skills/a/SKILL.md"), "# a v2\n");
    const before = commitCount(root);
    const result = ensurePoolVersionBumped(root, "打包");
    expect(result).toMatchObject({ bumped: true, to: 2, committed: false });
    expect(commitCount(root)).toBe(before);
    expect(git(root, "status", "--porcelain", "--", "shared-pool").stdout).toMatch(/shared-pool\.yaml/);
  });

  it("放行：已 +1 但还没提交（不能逼人先提交才让打包，也不能重复加）", () => {
    const root = gitRepo();
    writeFileSync(path.join(root, "shared-pool/skills/a/SKILL.md"), "# a v2\n");
    bump(root, 2);
    expect(ensurePoolVersionBumped(root, "打包").bumped).toBe(false);
    expect(manifestOf(root)).toMatch(/^version: 2$/m);
  });

  it("放行：不是 git 检出（源码压缩包/构建机副本）时跳过，不因查不了就拦人", () => {
    const d = tmpDir();
    mkdirSync(path.join(d, "shared-pool"), { recursive: true });
    writeFileSync(path.join(d, "shared-pool", "shared-pool.yaml"), "version: 1\n");
    expect(ensurePoolVersionBumped(d, "打包").bumped).toBe(false);
    expect(readFileSync(path.join(d, "shared-pool", "shared-pool.yaml"), "utf8")).toBe("version: 1\n");
  });

  it("三个打包入口 + 宿主侧自查入口都真的接上了（不然它只是没人调的函数）", () => {
    for (const script of ["common/scripts/package.mjs", "common/scripts/release.mjs", "common/desktop/lite/build.mjs", "common/scripts/pool-version-check.mjs"]) {
      const src = readFileSync(path.join(import.meta.dirname, "..", "..", script), "utf8");
      expect(src, `${script} 应调用池版本号入口`).toMatch(/ensurePoolVersionBumped\(/);
    }
  });
});

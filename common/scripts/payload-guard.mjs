import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * 会被"判成源码检出"的标志物。
 * **`tsconfig.json` 这一条必须与 `common/server/data-home.ts` 的 `isSourceCheckout` 保持一致** ——
 * 它就是"数据根用检出本身"的判据。
 */
export const CHECKOUT_MARKERS = ["tsconfig.json", ".git"];

/**
 * 组装完 payload / 发行包后的**硬断言**：里面绝不能出现"会被判成源码检出"的东西。
 *
 * 为什么这是硬前提，而不是风格问题：
 *
 * ```
 * 数据根怎么选（server/data-home.ts）
 *   有 tsconfig.json → 源码检出 → 数据根 = 检出目录本身
 *   没有            → 安装态   → 数据根 = PROTO_AGENT_HOME / 平台数据目录
 * ```
 *
 * 所以 payload 一旦带上 `tsconfig.json`，装出来的 app 会把**【安装目录】当成数据根** ——
 * 那里不可写（`Program Files` / `/Applications`）、升级还会被整个覆盖；而且**不报任何错**，
 * 只是数据默默写不进去、或在下次升级时消失。
 *
 * `.git` 顺带一起查：把仓库打进发行包既没意义，又是几百 MB。
 *
 * **宁可让打包失败，也不要发一个"看起来能跑"的包。**
 */
export function assertNotACheckout(dir, label) {
  for (const marker of CHECKOUT_MARKERS) {
    if (existsSync(path.join(dir, marker))) {
      throw new Error(
        `${label} 里出现了 ${marker}：安装态会把【安装目录】当成数据根（不可写、升级被覆盖）。`
        + `见 common/server/data-home.ts 的 isSourceCheckout`,
      );
    }
  }
}

/**
 * 发行包里**绝不能出现**的私有数据。与 {@link assertNotACheckout} 同级，都是硬门。
 *
 * 为什么需要它：模板目录 `meta-agent/` 在开发态会被当成数据根使用，`meta-agent/sessions/` 里可能
 * 躺着真实会话记录和附件（合同、报表、图片）。这些文件在 `.gitignore` 里，`git archive` 不会带走，
 * 但**任何一条从工作树直接 `cp` 的打包路径**都可能把它们装进安装包。0.1.30–0.1.38 的 Windows
 * 精简包就是这样带出了 23 个会话/附件文件；用户升级后旧文件还会留在安装目录里。
 *
 * 所以这里不看"打包脚本有没有记得排除"，而是**组装完直接验尸**：只要出现就失败。
 */
export function assertNoPrivateData(dir, label = "payload") {
  const problems = [];
  const metaSessions = path.join(dir, "meta-agent", "sessions");
  if (existsSync(metaSessions)) {
    const files = countFiles(metaSessions);
    if (files > 0) problems.push(`meta-agent/sessions/ 有 ${files} 个文件（真实会话记录 / 附件）`);
  }
  if (existsSync(path.join(dir, "agents"))) {
    problems.push("agents/ 目录（用户 Agent 数据根，不属于安装包）");
  }
  const examples = path.join(dir, "examples");
  if (existsSync(examples)) {
    const sources = countFiles(examples, (name) => name.endsWith(".ts") || name.endsWith(".tsx"));
    if (sources > 0) problems.push(`examples/ 有 ${sources} 个 .ts/.tsx 示例源码`);
  }
  if (!problems.length) return;
  throw new Error(
    `${label} 含私有/不该发布的数据：\n`
    + problems.map((item) => `  - ${item}`).join("\n")
    + "\n打包脚本必须排除这些；见 build/code-hardening.md。",
  );
}

/**
 * 组装完 payload / 发行包后的**硬断言**：共享池（`shared-pool/`）必须在包里。
 *
 * 为什么（2026-11-06，0.1.118 的 Windows 安装包实测）：Windows 精简线与 macOS 精简线的 payload 都是
 * 手写清单（`common/desktop/lite/build.mjs`、`common/scripts/package.mjs` 的 `COPY`），Linux 那条
 * （`release.mjs`）带池，这两条**漏了**。装出来的 app 启动时 `installSharedPool` 只能返回 `missing`
 * （池随发行包走，不从别处生成，见 `engine/agent/shared-pool.ts`），于是用户点「创建智能体」才看到
 * 「共享池缺失」——安装、启动、其它页面全都正常，问题只在最后一次点击时暴露，且看不出是包漏了文件。
 *
 * 所以不看「打包脚本有没有记得加」，而是**组装完直接验尸**：没有池就让打包失败。
 */
export function assertHasSharedPool(dir, label = "payload") {
  const manifest = path.join(dir, "shared-pool", "shared-pool.yaml");
  if (existsSync(manifest)) return;
  throw new Error(
    `${label} 里没有共享池（缺 shared-pool/shared-pool.yaml）：装出来的 app 建不了 Agent，`
    + `点「创建智能体」才报「共享池缺失」。`
    + `打包清单必须带上仓库根的 shared-pool/（它是能力资产，跟平台一起发版）。见 common/engine/agent/shared-pool.ts`,
  );
}

/** 共享池目录与它的清单文件（清单里只有 `version` 是机械可读的）。 */
const POOL_DIR = "shared-pool";
const POOL_MANIFEST = `${POOL_DIR}/shared-pool.yaml`;

/** 从清单文本里取 `version`；读不到（老池、写错）当 null。 */
function manifestVersion(text) {
  const matched = /^version:\s*(\d+)/m.exec(text);
  return matched ? Number(matched[1]) : null;
}

/** 把清单里的 `version: N` 换成 N（没有这一行就补在末尾），其余内容一字不动。 */
function withManifestVersion(text, version) {
  const line = `version: ${version}`;
  if (!/^version:.*$/m.test(text)) return `${text.replace(/\s*$/, "")}\n${line}\n`;
  return text.replace(/^version:.*$/m, line);
}

/**
 * 打包前的**硬断言**：共享池内容变了，`shared-pool.yaml` 的 `version` 就必须已经 +1。
 *
 * 为什么必须有它（2026-11-20 实测历史）：最近 28 次动池的提交里有 8 次改了内容却没 +1
 * （改 `gene.md` 两行、改 `create-agent/SKILL.md` 几行……全是「改」和「删」，不是「新增」）。
 * 版本号一旦成为「要不要升级」的唯一判据，漏 +1 就不再只是显示错，而是**那台已装的机器静默地
 * 收不到新池**：徽标不亮、没人去执行 merge、新技能永不生效，而且不报任何错。
 *
 * 判据不靠人记，直接问 git：
 *   1. 最后一次改 `version:` 行的提交；
 *   2. 它之后有没有提交/未提交改动碰过 `shared-pool/` 里别的东西（清单本身除外）；
 *   3. 有 → **自动把 version +1**（不再拦住打包），并把「改了哪几处」讲给打包的智能体看。
 *
 * 为什么是自动 +1 而不是报错拦下（2026-11-20 用户定）："要能自动加1，不要失败告诉我，告诉打包的智能体。"
 * 拦住等于让每个打包的人手工算一次号；而这个号本身没有任何判断价值——它只是「内容变过」的计数器。
 *
 * 提交策略（这棵源码树是多人共用的）：
 *   - 漂移全部来自**已提交**的池改动 → 顺手把清单这一行提交掉，按 HEAD 同步的线（macOS 的
 *     `git archive HEAD`）打出来的包才带得上新号；只提交这一个路径，不碰别人 staged 的东西。
 *   - 工作树里还有池的**未提交**改动 → 只改不提交（提交会把别人的半成品一起卷进来），
 *     并在输出里让打包的智能体把内容与版本号一起提交。这种情况下再跑一次不会重复 +1。
 *
 * 豁免：不是 git 检出（源码压缩包、构建机上的副本）时跳过——那里没有提交可查，
 * 不能因为查不了就拦住所有人的打包。`PROTO_AGENT_POOL_BUMP_NO_COMMIT=1` 可关掉自动提交。
 */
export function ensurePoolVersionBumped(root, label = "打包") {
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const unchanged = { bumped: false, from: null, to: null, committed: false };
  if (git("rev-parse", "--is-inside-work-tree").status !== 0) return unchanged;

  const manifest = path.join(root, POOL_MANIFEST);
  if (!existsSync(manifest)) return unchanged; // 缺池由 assertHasSharedPool 负责报，这里不重复
  const text = readFileSync(manifest, "utf8");
  const current = manifestVersion(text);

  const bump = git("log", "-1", "--format=%h", "-G", "^version:", "--", POOL_MANIFEST);
  const bumpHash = bump.stdout.trim();
  if (bump.status !== 0 || !bumpHash) return unchanged; // 没有可比的历史（新仓库/浅克隆）：交给评审

  // 已 +1 但还没提交：清单有改动、且版本号比 HEAD 里的大 → 加过了（再跑一次不会重复加）。
  const manifestDirty = git("status", "--porcelain", "--", POOL_MANIFEST).stdout.trim();
  if (manifestDirty) {
    const head = manifestVersion(git("show", `HEAD:${POOL_MANIFEST}`).stdout);
    if (current !== null && head !== null && current > head) return unchanged;
  }

  const exclude = `:(exclude)${POOL_MANIFEST}`;
  const commits = git("log", "--format=%h %s", `${bumpHash}..HEAD`, "--", POOL_DIR, exclude)
    .stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const pending = git("status", "--porcelain", "--", POOL_DIR, exclude)
    .stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!commits.length && !pending.length) return unchanged;

  const from = current ?? 0;
  const to = from + 1;
  writeFileSync(manifest, withManifestVersion(text, to), "utf8");

  let committed = false;
  let commitError = "";
  if (!pending.length && process.env.PROTO_AGENT_POOL_BUMP_NO_COMMIT?.trim() !== "1") {
    const done = git("commit", "-q", "-m", `chore(pool): 内容变了自动 +1（v${from} → v${to}）`, "--", POOL_MANIFEST);
    committed = done.status === 0;
    if (!committed) commitError = (done.stderr || done.stdout || "").trim().split("\n")[0] ?? "";
  }

  const shown = [...commits, ...pending].slice(0, 8);
  console.log([
    `${label}：共享池内容变了，${POOL_MANIFEST} 的 version 已自动 +1：v${from} → v${to}`
      + `（上一次 +1 是 ${bumpHash}）`,
    ...shown.map((line) => `  - ${line}`),
    shown.length < commits.length + pending.length ? `  ...（共 ${commits.length + pending.length} 项）` : "",
    committed
      ? `  已提交这一行（commit 只含 ${POOL_MANIFEST}）：打包照常进行，发版说明里写一句「池升到 v${to}」。`
      : pending.length
        ? `  未提交：工作树里还有池的未提交改动，打包的智能体把内容和 version 一起提交掉（别只提交版本号）。`
        : `  未提交：自动提交失败${commitError ? `（${commitError}）` : ""}——请手动 git commit -- ${POOL_MANIFEST} 后重跑。`,
    `  按 HEAD 同步的线（macOS 的 git archive HEAD）只打已提交内容：版本号没进 HEAD 时，这个号不会随包发出去。`,
  ].filter(Boolean).join("\n"));

  return { bumped: true, from, to, committed, commits, pending };
}

function countFiles(dir, match = () => true) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countFiles(full, match);
    else if (entry.isFile() && match(entry.name)) count += 1;
  }
  return count;
}

/** 编译产物后缀 → 它可能来自的 TS 源后缀。tsconfig 的 rootDir 是仓库根，所以 dist 是仓库的镜像。 */
const SOURCE_SUFFIXES = {
  ".js": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/**
 * 组装 payload / 发行包前的**硬断言**：`dist/` 里每个编译产物都必须有对应的 TS 源。
 *
 * 为什么需要它：`tsc` 是**增量**编译器——它只写、不删输出目录。删掉一个 `.ts` 之后，
 * `dist/` 里那份旧的 `.js` 会一直留着，而 `COPY = ["dist", ...]` 会把它原样打进发行包。
 * 结果就是：源码里早已没有 `claude-sdk.ts`，用户拿到的包里却还躺着一个 `claude-sdk.js`
 * ——而且**不报任何错**。这类「已删除的东西还在」只能靠结构挡住：build 编译前清空 dist（根治），
 * 打包前再断言一次（万一有人用旧 dist 或改回 build，就在发出去之前失败）。
 *
 * 只检查 `.js/.mjs/.cjs`：`.json`/`.d.ts`/`.js.map` 等不是「一源码一产物」的关系，跳过；
 * dist 内嵌的 `node_modules` 也不是本仓库源码的产物，跳过。
 *
 * **宁可让打包失败，也不要发一个“看起来能跑”的包。**
 */
export function assertNoOrphanDist(root, label = "dist") {
  const dist = path.join(root, "dist");
  if (!existsSync(dist)) return; // 还没构建 → 没有可检查的产物
  const orphans = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
        continue;
      }
      const ext = path.extname(entry.name);
      const sources = SOURCE_SUFFIXES[ext];
      if (!sources) continue;
      // dist 是仓库根的镜像：dist/a/b.js ←→ <root>/a/b.ts
      const rel = path.relative(dist, path.join(dir, entry.name.slice(0, -ext.length)));
      const sourceBase = path.join(root, rel);
      if (sources.some((suffix) => existsSync(sourceBase + suffix))) continue;
      orphans.push(`dist/${rel}${ext}`);
    }
  };
  walk(dist);
  if (!orphans.length) return;
  const shown = orphans.slice(0, 20);
  throw new Error(
    `${label} 里有 ${orphans.length} 个找不到对应 TS 源的编译产物（tsc 只写不删，源码删掉后旧的 .js 会一直留在 dist/）:\n`
    + shown.map((f) => `  - ${f}`).join("\n")
    + (orphans.length > shown.length ? `\n  ...（共 ${orphans.length} 个）` : "")
    + `\n先跑 \`npm run build\`（它编译前会清空 dist）再打包——\`--skip-build\` 用旧 dist 也会在这里失败。`,
  );
}

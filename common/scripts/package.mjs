#!/usr/bin/env node
// 组装一个可直接运行的 payload（"同一份代码 + 不同的二进制"里的那份代码）。
//
//   node common/scripts/package.mjs [--out DIR] [--link-node-modules] [--lite]
//
// 产物布局与仓库一致，所以所有默认路径都不用改：
//   <out>/dist/（后端）  <out>/common/ui/dist/（前端）  <out>/node_modules/  <out/meta-agent/>  ...
// 跑：  node <out>/dist/common/server/main.js
//
// --link-node-modules 用符号链接代替复制，本地验证快很多（发布用复制）。
import { chmod, cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertHasSharedPool, assertNoOrphanDist, assertNoPrivateData, assertNotACheckout, ensurePoolVersionBumped } from "./payload-guard.mjs";
import { bundleNpm } from "./bundle-npm.mjs";
import { copyNodeLicense, writeNotices } from "./compliance.mjs";
import { formatStats, hardenEnabled, hardenTree, stripSourceMaps } from "./harden.mjs";
import { bundledDshBinPath, vendorDsh } from "./vendor-dsh.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
// 产物统一落在仓库根的 release/<os>/ 下：payload 是**逐平台**的（捆绑的 node 与原生件不可互换）。
const OS_DIR = { win32: "windows", darwin: "macos" }[process.platform] ?? "linux";
const OUT = path.resolve(outIndex >= 0 ? args[outIndex + 1] : path.join(ROOT, "release", OS_DIR, "payload"));
const linkNodeModules = args.includes("--link-node-modules");
/**
 * 精简包（Windows 精简安装包）：**只内置 pi-sdk 一个运行时**，其余运行时（claude / dsh / codex /
 * opencode / pi）一律扫用户本机自己装的——装了就能用，没装就不出现。
 *
 * payload 里没有任何第三方 Agent SDK：claude 与 dsh 都由平台直接 spawn 用户自己那份二进制
 * （dsh 走 `--profile headless --json` + 每 session 的 `--patch`），所以不需要再按名字裁
 * `@deepseek-ai/*`（它们已经不在依赖树里，`npm prune` 会清掉）。`PROTO_AGENT_LITE` 只影响默认
 * 运行时与界面是否展示「运行时」这一层（装了两个以上外部 CLI 时仍会展示），见 engine/runtime/profile.ts。
 */
const lite = args.includes("--lite");

// 只发**编译产物**，不发 TS 源码；`common/scripts` 只带运行期真正用到的 server.mjs（构建脚本不进包）；
// `start.sh` 是根目录的跨落点快速启动器（源码检出 / payload 通用），payload 里也带上它。
// `common/webcli` 是平台内置的浏览器搜索/读网页工具（零依赖）：pi 的 MCP 配置加载器把它作为
// 内置 server `webcli` 注入每个 Agent（`engine/runtime/pi-mcp-config.ts`）。60KB 的源码目录，
// 不进包就等于每个 Agent 少了 web_search。
const COPY = ["dist", "common/ui/dist", "common/webcli", path.join("common", "scripts", "server.mjs"), "meta-agent", "shared-pool", "upgrade-guides", "vendor/dsh", "package.json", "package-lock.json", "start.sh"];

// 绝不算上 `.git`（版本库）与 `sessions/`（对话记录 + 附件，本机运行痕迹，不是资产）。
// `dist/common/tests/` 是 tsc 编译测试用例的副产物，运行期没人 import，绝不进包。
const EXCLUDE = new Set([".git", "sessions"]);
const DIST_TESTS = path.join("dist", "common", "tests");
const keep = (from) => (src) => {
  const rel = path.relative(ROOT, src);
  if (rel === DIST_TESTS || rel.startsWith(DIST_TESTS + path.sep)) return false;
  return !path.relative(from, src).split(path.sep).some((part) => EXCLUDE.has(part));
};

async function main() {
  console.log("Building...");
  const build = spawnSync("npm run build", { cwd: ROOT, stdio: "inherit", shell: true });
  if (build.status !== 0) throw new Error("构建失败");

  // 硬前提：dist 里不能有「源码已删掉、编译产物还在」的孤儿（tsc 只写不删）。见 payload-guard.mjs。
  assertNoOrphanDist(ROOT, "payload dist");

  // 池内容变了就自动 +1：漏 +1 会让已装的机器静默收不到新池（历史上 28 次动池有 8 次漏）。
  ensurePoolVersionBumped(ROOT, "payload");

  console.log(`Assembling payload → ${OUT}`);
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  // 随包 dsh（`vendor/dsh`）：Electron 包里同样要有，否则桌面上「没装 dsh 就能用」只成立一半。
  // `--no-vendor-dsh` 是**合法模式**（macOS 精简包走它：只带 pi-sdk，其余运行时用用户本机装的），
  // 所以下面的“必须有随包 dsh”的硬门只在真要求随包时才成立——写成无条件检查会让精简线在
  // 没装 dsh 的构建机上直接打不出包（2026-10-23 在 Mac 上实测撞上）。
  const vendorDshWanted = !args.includes("--no-vendor-dsh");
  if (vendorDshWanted) {
    const vendored = await vendorDsh();
    console.log(`  + vendor/dsh (dsh ${vendored.version}, ${vendored.packages} 个包)`);
  }

  for (const rel of COPY) {
    const from = path.join(ROOT, rel);
    if (!existsSync(from)) { console.warn(`  skip (missing): ${rel}`); continue; }
    const to = path.join(OUT, rel);
    await mkdir(path.dirname(to), { recursive: true });
    await cp(from, to, { recursive: true, filter: keep(from) });
    console.log(`  + ${rel}`);
  }

  // 启动器：与 release.mjs 同一落点 bin/proto-agent（payload 里的 start.sh 依赖它）。
  if (vendorDshWanted && !existsSync(bundledDshBinPath(OUT))) throw new Error(`payload 里没有随包 dsh（缺 ${path.relative(OUT, bundledDshBinPath(OUT))}）`);

  const launcher = path.join(ROOT, "common", "bin", "proto-agent");
  await mkdir(path.join(OUT, "bin"), { recursive: true });
  await cp(launcher, path.join(OUT, "bin", "proto-agent"));
  await chmod(path.join(OUT, "bin", "proto-agent"), 0o755);
  console.log("  + bin/proto-agent");

  // start.sh 是 payload 的快速启动入口，别让它丢了可执行位。
  const startSh = path.join(OUT, "start.sh");
  if (existsSync(startSh)) await chmod(startSh, 0o755);

  const modulesFrom = path.join(ROOT, "node_modules");
  const modulesTo = path.join(OUT, "node_modules");
  if (linkNodeModules) {
    await symlink(modulesFrom, modulesTo, "dir").catch(() => undefined);
    console.log("  ~ node_modules (symlink)");
  } else {
    await cp(modulesFrom, modulesTo, { recursive: true });
    console.log("  + node_modules (copy)");
    await pruneDeps();
    console.log(lite ? "  + node_modules pruned to pi-sdk only（精简包）" : "  + node_modules pruned to pi-sdk (dev 与 optional 都不进包)");
  }

  await bundleNode();
  console.log(`  + node/${process.platform === "win32" ? "node.exe" : "node"} (${process.version})`);

  // 壳据此判断「这是精简包」（`<resources>/LITE` 存在即成立），再把 `PROTO_AGENT_LITE=1` 传给后端，
  // 后端就只默认启用 pi-sdk、并在只有一个运行时可用时收起「运行时」这一层（见 engine/runtime/profile.ts）。
  if (lite) {
    await writeFile(path.join(OUT, "LITE"), `lite\n`, "utf8");
    console.log("  + LITE（精简包标记：单运行时 pi-sdk）");
  }

  // 合规产物：捆绑运行时的许可 + 第三方组件清单。
  // 放在这里而不是"发布时再补"——缺这两样就不能对外分发，让打包阶段直接失败比发布前才发现好。
  const nodeLicense = await copyNodeLicense(OUT);
  console.log(`  + node/LICENSE (来自 ${nodeLicense.from}, ${nodeLicense.bytes} bytes)`);

  const notice = await writeNotices(OUT, { nodeVersion: process.version, extraModulesDirs: [path.join(OUT, "vendor", "dsh", "node_modules")] });
  console.log(`  + NOTICE (${notice.packages} 个第三方组件, ${notice.licenseTexts} 份许可文本, ${notice.bytes} bytes)`);
  if (notice.incomplete.length) {
    for (const p of notice.incomplete) {
      console.warn(`  ! 待人工补充许可文本: ${p.name}@${p.version} (${p.license ?? "未声明"})`);
    }
  }

  // 代码加固：压缩自己的 JS（dist + 运行期 server.mjs），类型声明/映射不进包；
  // sourcemap 落到包外 release/symbols/<version>/，线上堆栈靠它符号化。
  // 关掉：--no-harden 或 PROTO_AGENT_NO_HARDEN=1（排查打包问题时用）。
  if (hardenEnabled(args)) {
    const { version } = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
    const symbolsDir = path.join(ROOT, "release", "symbols", version, `${OS_DIR}-${lite ? "electron-lite" : "electron"}`);
    const stats = await hardenTree(OUT, { symbolsDir });
    console.log(`  ✓ ${formatStats(stats)}`);
    console.log(`  ✓ sourcemap（私有，勿发布）→ ${path.relative(ROOT, symbolsDir)}/`);
    if (linkNodeModules) {
      // payload 的 node_modules 是链回源码树的符号链接：清 map 会删到仓库里。
      console.log("  ! node_modules 是符号链接，跳过第三方 sourcemap 清理（--link-node-modules）");
    } else {
      const vendorMaps = await stripSourceMaps(OUT);
      console.log(`  ✓ 移除第三方 sourcemap ${vendorMaps.files} 个（${(vendorMaps.bytes / 1024 / 1024).toFixed(1)} MB）`);
    }
  } else {
    console.log("  ! 跳过代码加固（--no-harden / PROTO_AGENT_NO_HARDEN=1）");
  }

  // 硬前提：payload **不能**被判成"源码检出"，否则安装态的数据根会变成【安装目录】本身。见 payload-guard.mjs。
  assertNoPrivateData(OUT, "payload");
  console.log("  ✓ payload 不含真实会话 / 附件 / examples 源码");
  assertNotACheckout(OUT, "payload");
  console.log("  ✓ payload 不含 tsconfig.json / .git（安装态数据根安全）");
  // 硬前提：共享池必须随包走，否则装出来的 app 能启动、能看界面，但建不了 Agent（2026-11-06 实测）。
  assertHasSharedPool(OUT, "payload");
  console.log("  ✓ payload 带 shared-pool/（建 Agent 与资产引用都靠它）");

  console.log(`\nPayload ready. Run it with:\n  ${path.join(OUT, "start.sh")}\n  （等价：node ${path.join(OUT, "dist", "common", "server", "main.js")}）`);
}

/**
 * node 与原生件必须同架构、同 ABI —— 用跑这个脚本的 node，天然一致（与 release.mjs 同款）。
 * 桌面壳从 payload 的 `node/node` 起 sidecar（macOS 精简包走这条路；Windows 精简包由 esbuild
 * 单文件 + 自己的 node.exe 组成），所以这个文件必须在，否则装出来的应用连不上后端。
 */
async function bundleNode() {
  const file = process.platform === "win32" ? "node.exe" : "node";
  const target = path.join(OUT, "node", file);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(process.execPath, target);
  if (process.platform !== "win32") await chmod(target, 0o755);
  // npm 与 node 同级：后端进程的可执行文件就是这个 sidecar，`resolveNpm()` 会先看
  // 它所在目录（见 server/runtime-install.ts），所以「点接入下载驱动包」在装好的应用里能走通。
  const npm = await bundleNpm(path.join(OUT, "node"));
  if (npm) console.log(`  + node/npm（${npm.files} 个文件，接入时下载驱动包用）`);
  else if (process.platform === "win32") console.warn("  ! 打包机的 node 里没有 npm：装好的应用无法按需下载运行时驱动包（接入会报缺 npm）");
}

/**
 * 裁依赖：**只裁 dev，不能带上 `--omit=optional`**。
 *
 * `sharp` 与 `koffi` 的平台二进制本身就发布成 optionalDependencies（`@img/sharp-win32-x64`、
 * `@koromix/koffi-win32-x64` …），一刀切会把它们一起剪掉；而 dsh 的插件树里有三个插件要它们
 * （`dsh-attachment-local` 用 sharp，`dsh-subprocess-local` / `dsh-sandbox-local` 用 koffi）——
 * 任一插件 import 失败都会让**整棵插件树**加载失败，对外只报一句
 * `no adapter registered for provider "…"`，极难定位。
 *
 * 真正要排除的东西一条也不用再手写：`npm prune --omit=dev` 会把不在依赖树里的包清掉——claude 的
 * Agent SDK 与 dsh 的 `@deepseek-ai/*` 都不再是平台的依赖（两个运行时都直接驱动用户自己装的
 * 二进制），所以这两个 scope 会一起被清掉。与 release.mjs 同一口径。
 */
async function pruneDeps() {
  const prune = spawnSync("npm prune --omit=dev --no-audit --no-fund", { cwd: OUT, stdio: "inherit", shell: true });
  if (prune.status !== 0) console.warn("warn: npm prune 失败，payload 会带上多余的依赖");
}

await main();

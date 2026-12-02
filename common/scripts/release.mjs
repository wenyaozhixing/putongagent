#!/usr/bin/env node
// 打 Linux 发行包（17 §五）：
//   组装 payload（只含**编译产物**，无 TS 源码）→ 捆绑 node → bin/proto-agent → VERSION
//   → tar.gz + sha256。
//
//   node common/scripts/release.mjs [--out DIR] [--skip-build]
//
// 必须在 Linux 上跑：原生模块与 claude SDK 的平台二进制逐平台不可互换（17 §九）。
import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertHasSharedPool, assertNoOrphanDist, assertNoPrivateData, assertNotACheckout, ensurePoolVersionBumped } from "./payload-guard.mjs";
import { copyNodeLicense, writeNotices } from "./compliance.mjs";
import { formatStats, hardenEnabled, hardenTree, stripSourceMaps } from "./harden.mjs";
import { bundledDshBinPath, vendorDsh } from "./vendor-dsh.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
// 与其它平台同一套布局：release/linux/（本脚本只能在 Linux 上跑）。
const OUT_DIR = path.resolve(outIndex >= 0 ? args[outIndex + 1] : path.join(ROOT, "release", "linux"));

const { version } = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
const NAME = `proto-agent-${version}-linux-${process.arch}`;
const STAGE = path.join(OUT_DIR, NAME);

// 只发编译产物与按原样发布的资产；`common/desktop/`（两条精简包的构建脚本与资源）不进 Linux payload。
// `website/`（官网源码，由产品 agent 维护）不在白名单里，因此不进任何 payload —— 真要加它请先问人类。
// `start.sh` 是根目录的跨落点快速启动器（源码检出 / 发行包通用），发行包里也带上它。
//
// `vendor/dsh` 是随包 dsh（`common/scripts/vendor-dsh.mjs` 产出，约 27MB）：用户没装 dsh 也能用。
// 它自带一层 `node_modules`，所以 NOTICE 要把那层也扫上，否则随包发出去的第三方代码不在清单里。
//
// `common/scripts` 只带**运行期真正用到的** server.mjs 与 install-service.mjs：release/package/publish
// 这些是构建工具，不该跟着发行包走（既是无用的攻击面，也会把打包流程本身暴露给用户）。
// `common/deploy/` 是 systemd 单元的渲染模板 —— 不发的话，装出来的单元永远停在旧渲染上
// （2026-11-01 评审实测：模板里加了 `Environment=API_PORT`，现场单元里没有，因为包里根本没有这个模板）。
// `common/webcli/` 是平台内置的浏览器搜索/读网页工具（零依赖，约 110KB）：pi 的 MCP 配置加载器把它
// 作为内置 server `webcli` 注入每个 Agent（`engine/runtime/pi-mcp-config.ts`）。不进包 = 每个 Agent 少了
// `web_search`，而且构建日志里只是一行普通的 `+ ...`，不报错（2026-11-08 就这么漏发过一版）。
// 三个打包入口（release.mjs / package.mjs / desktop/lite/build.mjs）的清单必须同步，见
// `common/tests/webcli-packaging.test.ts`。
const COPY = ["dist", "common/ui/dist", "common/webcli", path.join("common", "scripts", "server.mjs"), path.join("common", "scripts", "install-service.mjs"), path.join("common", "deploy"), "meta-agent", "shared-pool", "upgrade-guides", "vendor/dsh", "package.json", "package-lock.json", "start.sh"];

// 绝不带上：`.git`（版本库）与 `sessions/`（对话记录 + 附件，本机运行痕迹，不是资产）。
// `dist/common/tests/` 是 tsc 编译测试用例的副产物（约 1.1MB），运行期没人 import，绝不进包。
const EXCLUDE = new Set([".git", "sessions"]);
const DIST_TESTS = path.join("dist", "common", "tests");
const keep = (from) => (src) => {
  const rel = path.relative(ROOT, src);
  if (rel === DIST_TESTS || rel.startsWith(DIST_TESTS + path.sep)) return false;
  return !path.relative(from, src).split(path.sep).some((part) => EXCLUDE.has(part));
};

/** node 与原生件必须同架构、同 ABI —— 直接用跑这个脚本的 node，天然一致。 */
async function bundleNode() {
  const target = path.join(STAGE, "node", "node");
  await mkdir(path.dirname(target), { recursive: true });
  await cp(process.execPath, target);
  await chmod(target, 0o755);
}

async function writeVersion() {
  const info = [
    `version: ${version}`,
    `arch: ${process.arch}`,
    `node: ${process.version}`,
    `built: ${new Date().toISOString()}`,
    `payload: 编译产物（dist/ + common/ui/dist），无 TS 源码`,
  ].join("\n");
  await writeFile(path.join(STAGE, "VERSION"), `${info}\n`, "utf8");
}

async function pruneDeps() {
  // 发行版**只内置 pi-sdk**，其余运行时都靠「扫这台机器上用户自己装的 CLI」。
  // **不能**用 `--omit=optional`：`sharp` / `koffi` 的平台二进制本身就是 optionalDependencies
  // （`@img/sharp-*`、`@koromix/koffi-*`），一刀切会让 pi 的工具链加载不起来。所以按名字删。
  // 与 package.mjs 同一口径。
  //
  // 以前这里还要按名字删 `@anthropic-ai/claude-agent-sdk*`（claude 走官方 SDK 时那条 250MB 的路），
  // 再单独裁 `@deepseek-ai/*`（dsh 走自家 SDK 时留下的 stdio 客户端）。现在两个运行时都直接驱动用户
  // 自己装的二进制，平台**一个第三方 Agent SDK 都不依赖**，所以 `npm prune` 一条就够：不在依赖树里的
  // 东西（包括这两个 scope）自己会被清掉。
  await cp(path.join(ROOT, "node_modules"), path.join(STAGE, "node_modules"), { recursive: true });
  const prune = spawnSync("npm prune --omit=dev --no-audit --no-fund", { cwd: STAGE, stdio: "inherit", shell: true });
  if (prune.status !== 0) console.warn("warn: npm prune 失败，发行包会带上多余的依赖");
}

async function main() {
  if (!args.includes("--skip-build")) {
    console.log("Building (tsc + vite)...");
    const build = spawnSync("npm run build", { cwd: ROOT, stdio: "inherit", shell: true });
    if (build.status !== 0) throw new Error("构建失败");
  }

  // 硬前提：dist 里不能有「源码已删掉、编译产物还在」的孤儿（tsc 只写不删）。见 payload-guard.mjs。
  assertNoOrphanDist(ROOT, "发行包 dist");

  // 池内容变了就自动 +1：漏 +1 会让已装的机器静默收不到新池（历史上 28 次动池有 8 次漏）。
  ensurePoolVersionBumped(ROOT, "发行包");

  console.log(`Staging ${STAGE}`);
  await rm(STAGE, { recursive: true, force: true });
  await mkdir(STAGE, { recursive: true });

  // 随包 dsh（`vendor/dsh`）：用户没装 dsh 也能用。**每次重建**（几秒），免得拿上一次的陈旧目录
  // 冒充——它是由清单 + 源安装派生的产物，不是要提交的源码。`--no-vendor-dsh` 只给排查用。
  if (!args.includes("--no-vendor-dsh")) {
    const vendored = await vendorDsh();
    console.log(`  + vendor/dsh (dsh ${vendored.version}, ${vendored.packages} 个包)`);
  }

  for (const rel of COPY) {
    const from = path.join(ROOT, rel);
    if (!existsSync(from)) { console.warn(`  skip (missing): ${rel}`); continue; }
    const to = path.join(STAGE, rel);
    await mkdir(path.dirname(to), { recursive: true });
    await cp(from, to, { recursive: true, filter: keep(from) });
    console.log(`  + ${rel}`);
  }

  // 硬前提：随包 dsh 真的进包了。清单/脚本改动最容易的失败形态是「静默少一个目录」，
  // 装到用户机器上才发现 dsh 不可用——所以这里当门禁，不是警告项。
  if (!existsSync(bundledDshBinPath(STAGE))) {
    throw new Error(`发行包里没有随包 dsh（缺 ${path.relative(STAGE, bundledDshBinPath(STAGE))}）；别用 --no-vendor-dsh 出正式包`);
  }

  // 同类门禁：内置浏览器搜索真的进包了。缺了不报错、只是每个 Agent 少一个工具，最难在装机后才发现。
  if (!existsSync(path.join(STAGE, "common", "webcli", "mcp.mjs"))) {
    throw new Error("发行包里没有 common/webcli/mcp.mjs：内置 web_search 工具会缺失（检查 COPY 清单）");
  }

  const launcher = path.join(ROOT, "common", "bin", "proto-agent");
  await mkdir(path.join(STAGE, "bin"), { recursive: true });
  await cp(launcher, path.join(STAGE, "bin", "proto-agent"));
  await chmod(path.join(STAGE, "bin", "proto-agent"), 0o755);
  console.log("  + bin/proto-agent");

  // COPY 已带上 start.sh（cp 通常保留了可执行位），这里显式 chmod，免得哪天它丢了可执行位就起不来。
  const startSh = path.join(STAGE, "start.sh");
  if (existsSync(startSh)) await chmod(startSh, 0o755);

  await bundleNode();
  console.log(`  + node/node (${process.version})`);

  await pruneDeps();
  console.log("  + node_modules (只有 pi-sdk 及其依赖；claude / dsh 的第三方 SDK 都不在树里)");

  await writeVersion();
  console.log("  + VERSION");

  // 合规产物：捆绑运行时的许可 + 第三方组件清单（界面「帮助 → 开源许可」读的就是这份 NOTICE）。
  // 与 Electron/精简包走同一个生成器（`compliance.mjs`）：清单必须从**实际进包的依赖**现算，
  // 手写必然过期，而过期的 NOTICE 在法律上等于没有。缺 Node 许可直接失败，不是警告项。
  const nodeLicense = await copyNodeLicense(STAGE);
  console.log(`  + node/LICENSE (来自 ${nodeLicense.from}, ${nodeLicense.bytes} bytes)`);
  const notice = await writeNotices(STAGE, { nodeVersion: process.version, extraModulesDirs: [path.join(STAGE, "vendor", "dsh", "node_modules")] });
  console.log(`  + NOTICE (${notice.packages} 个第三方组件, ${notice.licenseTexts} 份许可文本, ${notice.bytes} bytes)`);

  // 代码加固：压缩自己的 JS（dist + 运行期 server.mjs），类型声明/映射不进包；
  // sourcemap 落到包外 release/symbols/<version>/，线上堆栈靠它符号化。
  // 关掉：--no-harden 或 PROTO_AGENT_NO_HARDEN=1（排查打包问题时用）。
  if (hardenEnabled(args)) {
    const symbolsDir = path.join(ROOT, "release", "symbols", version, `linux-${process.arch}`);
    const stats = await hardenTree(STAGE, { symbolsDir });
    console.log(`  ✓ ${formatStats(stats)}`);
    console.log(`  ✓ sourcemap（私有，勿发布）→ ${path.relative(ROOT, symbolsDir)}/`);
    const vendorMaps = await stripSourceMaps(STAGE);
    console.log(`  ✓ 移除第三方 sourcemap ${vendorMaps.files} 个（${(vendorMaps.bytes / 1024 / 1024).toFixed(1)} MB）`);
  } else {
    console.log("  ! 跳过代码加固（--no-harden / PROTO_AGENT_NO_HARDEN=1）");
  }

  // 硬前提：发行包 **不能**被判成"源码检出"，否则安装态的数据根会变成【解包目录】本身。见 payload-guard.mjs。
  assertNoPrivateData(STAGE, "stage");
  console.log("  ✓ stage 不含真实会话 / 附件 / examples 源码");
  assertNotACheckout(STAGE, "stage");
  console.log("  ✓ stage 不含 tsconfig.json / .git（安装态数据根安全）");
  assertHasSharedPool(STAGE, "stage");
  console.log("  ✓ stage 带 shared-pool/（建 Agent 与资产引用都靠它）");

  // 打包：tar 在构建机上有；这是**构建期**用，不是运行期依赖（运行期的 tar 已被 JS 解包替掉）。
  console.log("Packing...");
  const tar = spawnSync(`tar -czf ${NAME}.tar.gz ${NAME}`, { cwd: OUT_DIR, stdio: "inherit", shell: true });
  if (tar.status !== 0) throw new Error("tar 失败");
  const sum = spawnSync(`sha256sum ${NAME}.tar.gz > ${NAME}.tar.gz.sha256`, { cwd: OUT_DIR, stdio: "inherit", shell: true });
  if (sum.status !== 0) throw new Error("sha256sum 失败");

  console.log(`\n发行包：`);
  console.log(`  ${path.join(OUT_DIR, `${NAME}.tar.gz`)}`);
  console.log(`  ${path.join(OUT_DIR, `${NAME}.tar.gz.sha256`)}`);
  console.log(`\n用户侧：tar -xzf ${NAME}.tar.gz && ./${NAME}/start.sh`);
  console.log(`       （等价入口：./${NAME}/bin/proto-agent）`);
}

await main();

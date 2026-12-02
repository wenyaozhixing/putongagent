// 把 `dsh` 打进随包运行时：`vendor/dsh/`（随发行包走，用户不必自己装 dsh）。
//
// 为什么不是「照抄 npm 包的 node_modules」：完整安装 509MB（libreoffice-kit-wasm 一个就 148MB），
// 装进发行包不可接受。这里只拷 `dsh-vendor-packages.txt` 里那张清单——它是拿 strace 追一轮**真实回合**
// 得出的实际加载集（208 个包），删掉源码映射/类型声明/文档/测试后约 40MB（压缩后 ~6MB）。
//
// 用法：
//   node common/scripts/vendor-dsh.mjs                 # 从本仓依赖 / 全局安装里找 dsh，产出 vendor/dsh
//   node common/scripts/vendor-dsh.mjs --from /path/to/@deepseek-ai/dsh
//   node common/scripts/vendor-dsh.mjs --out /tmp/x    # 换个落点（试打包时用）
//
// 产物形态（与「用户自己装的 dsh」同构，平台侧不用为它写特例）：
//   vendor/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js   ← 入口（平台按 .js 用本机 node 跑）
//   vendor/dsh/node_modules/@deepseek-ai/dsh/node_modules/<208 个包>
//
// 清单过期风险：dsh 升级后如果新增了运行期依赖，这里不会自动知道。所以脚本会核对清单里每个包是否
// 真的存在于源安装、并打印源安装里「没进清单」的包数量（信息项）。**升级 dsh 时请重跑一轮真实回合
// 重新生成清单**，别凭猜。
import { cp, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const MANIFEST = path.join(HERE, "dsh-vendor-packages.txt");
const DEFAULT_OUT = path.join(ROOT, "vendor", "dsh");
/** 原生包按通配补：包名带平台名（linux-x64 / darwin-arm64 / win32-x64），写进清单就跨不了平台。 */
const NATIVE_GLOB = /^node-addon-system(-|$)/;
/** dsh 自家的包（`@deepseek-ai/*`）整个带上，**只有这几个明显不进 headless 的大件除外**：
 *  libreoffice 的 wasm（152MB）、桌面客户端 UI 与 web 前端（只有 dsh 自己的 UI 用，平台不用）。
 *  为什么不能靠清单点名：这些包是按名字从 `dsh-base/cordis.patch.yml` 加载、还夹着动态 import，
 *  **不在 import 图上、strace 也看不见**——按清单手工维护必然漏，而漏了不报错，症状是「工具全丢」
 *  （Windows 上 `dsh-tool-pwsh` / `dsh-pwsh-sandbox` / `dsh-pwsh-local` 就这么丢掉过）。 */
const DSH_FAMILY_EXCLUDE = /^(libreoffice-kit(-wasm)?|dsh-client-ui-|dsh-web-frontend)/;
/** 清单里「按平台发的包」（koffi 的 `@koromix/koffi-<os>-<arch>`、`node-addon-require-builtin-<os>-<arch>-<libc>`）。
 *  清单是在一台 Linux 机器上实测出来的，所以里面必然钉着 linux 那一项——拿到 Windows / macOS 上打包时
 *  它**当然不存在**，这不是「清单过期」。但如果直接跳过又可能漏掉当前平台真正要被加载的那一项
 *  （如 Windows 上是 `node-addon-require-builtin-win32-x64-msvc`，清单里根本没有它），
 *  而这类缺失的症状是「dsh 能起、模型能回话、工具全丢」——最难查的那种。
 *  所以按「族」处理：同名去掉平台段的部分（`node-addon-require-builtin`）算一族，源安装里同族
 *  实际存在的成员全部带上（`-linux-x64-gnu` / `-win32-x64-msvc` 各带自己的那一项）。 */
const PLATFORM_SCOPED = /-(linux|darwin|win32)-(x64|arm64|ia32|armv7l|arm64e)(-|$)/;
/** 族前缀：`node-addon-require-builtin-linux-x64-gnu` → `node-addon-require-builtin`。 */
const familyOf = (name) => name.slice(0, name.search(PLATFORM_SCOPED));
/** 只删「肯定不是运行期资产」的东西：映射、类型、文档、测试目录。 */
const PRUNE_FILES = /\.(map|d\.ts|d\.mts|d\.cts|md|markdown)$/i;
const PRUNE_DIRS = new Set(["test", "tests", "__tests__", "docs", "examples", "example", ".github", "coverage"]);

/** 随包 dsh 的入口路径（`<root>/vendor/dsh/...`）；release / package 用它做「接上了」的断言。 */
export function bundledDshBinPath(root = ROOT) {
  return path.join(root, "vendor", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
}

/** 源安装：显式 `--from` > 本仓依赖 > 全局安装（`npm root -g`）> 几个已知的全局目录。 */
/** 本机 nvm 各版本下的全局 node_modules（按版本号从新到旧）。找不到就返回空数组，不影响主流程。 */
async function nvmRoots() {
  const base = path.join(homedir(), ".nvm", "versions", "node");
  try {
    const versions = (await readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return versions.map((version) => path.join(base, version, "lib", "node_modules"));
  } catch {
    return [];
  }
}

async function resolveSource(explicit) {
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!existsSync(path.join(dir, "lib", "bin.js"))) throw new Error(`--from 指向的目录不像 dsh 安装：${dir}（缺 lib/bin.js）`);
    return dir;
  }
  try {
    const require = createRequire(import.meta.url);
    return path.dirname(require.resolve("@deepseek-ai/dsh/package.json"));
  } catch { /* 落到全局 */ }
  // 全局安装：**不要直接 execFile("npm.cmd")**——Node 18.20+/20.12+ 出于 CVE-2024-27980 拒绝把
  // .cmd 当可执行文件 spawn（报 EINVAL），而这里吞掉异常后只会得到一句「找不到 dsh」，看着像没装。
  // 走 `cmd.exe /c npm root -g`：既绕过那条限制，也不触发 shell:true + args 的 DEP0190。
  const roots = [];
  try {
    const [file, args] = process.platform === "win32" ? ["cmd.exe", ["/c", "npm root -g"]] : ["npm", ["root", "-g"]];
    const { stdout } = await promisify(execFile)(file, args, { env: process.env });
    roots.push(stdout.trim());
  } catch { /* 用下面的兜底 */ }
  // 兜底：Windows 上 npm 的全局目录就在 %APPDATA%\npm\node_modules（SYSTEM 账户即 systemprofile 那份），
  // 而 POSIX 上常在 node 安装目录同级。两者都试一遍，省得 npm 不在 PATH 时整条随包流程断掉。
  if (process.platform === "win32") {
    if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, "npm", "node_modules"));
    roots.push(path.join(path.dirname(process.execPath), "node_modules"));
  } else {
    roots.push(path.join(path.dirname(process.execPath), "..", "lib", "node_modules"));
    // nvm：`npm root -g` 会跟着当前 node 的 prefix 走。在打包机上 node 可能来自别的安装（例如
    // `-dev` 发行包自带的 node，它的 prefix 是 `-dev` 自己），那份 `lib/node_modules` 里没有 dsh；
    // 真正 `npm i -g` 的那份在 nvm 的版本目录下。不补这条，打包会以「找不到 dsh 安装」告终。
    roots.push(...await nvmRoots());
  }
  for (const root of roots.filter(Boolean)) {
    const dir = path.join(root, "@deepseek-ai", "dsh");
    if (existsSync(path.join(dir, "lib", "bin.js"))) return dir;
  }
  throw new Error(`找不到 dsh 安装：请先 \`npm i -g @deepseek-ai/dsh\`，或用 --from 指定安装目录。（找过：${roots.join(" / ") || "无"}）`);
}

/** 清单里的包名（跳过注释与空行）。 */
async function readManifest() {
  const text = await readFile(MANIFEST, "utf8");
  return text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

/** 包名 -> 它在 node_modules 里的目录名（`@scope/name` 保持两级）。 */
function layout(name) {
  const parts = name.split("/");
  return parts.length === 2 && parts[0].startsWith("@") ? parts : [name];
}

async function prune(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (PRUNE_DIRS.has(entry.name)) { await rm(full, { recursive: true, force: true }); continue; }
      await prune(full);
      continue;
    }
    // 许可文件一律留着（有些包把许可证写成 `LICENSE.md`）：NOTICE 要从这里取全文。
    if (/^(licen[cs]e|copying)/i.test(entry.name)) continue;
    if (PRUNE_FILES.test(entry.name) || /^CHANGELOG/i.test(entry.name) || entry.name === ".npmignore") await rm(full, { force: true });
  }
}

async function sizeOf(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { total += await sizeOf(full); continue; }
    total += (await stat(full)).size;
  }
  return total;
}

/**
 * 插件清单点名、但**不在 import 图**上的包，逐个核对是否真的被打进了包里。
 *
 * 为什么必须查：`dsh-base/cordis.patch.yml` 会按平台换插件（Windows 上 `tool-pwsh` 顶掉 `tool-bash`、
 * `pwsh-sandbox` 顶掉 `bash-sandbox`）。这些名字既不在 import 图上，strace 一轮真实回合也看不见
 * （Linux 上那条分支根本没走到），漏了**不会报错**——症状只是会话里少几个工具，模型自己说「我没有
 * 执行命令的工具」，文件/网页工具却都在。这类缺口靠人肉发现的成本极高，所以让打包在这一步就失败。
 */
async function assertPluginsPresent(target) {
  const patchFiles = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (!entry.isDirectory()) continue;
      if (entry.name === "dsh-base") patchFiles.push(path.join(full, "cordis.patch.yml"));
      else if (!PRUNE_DIRS.has(entry.name)) await walk(full);
    }
  };
  await walk(target);
  const patch = patchFiles.find((file) => existsSync(file));
  if (!patch) return;
  const text = await readFile(patch, "utf8");
  const names = new Set([...text.matchAll(/'(@deepseek-ai\/[a-z0-9-]+)'/g)].map((match) => match[1]));
  const present = new Set();
  const collect = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith("@")) { for (const child of await readdir(path.join(dir, entry.name), { withFileTypes: true })) if (child.isDirectory()) present.add(`${entry.name}/${child.name}`); continue; }
      present.add(entry.name);
    }
  };
  await collect(path.join(target, "node_modules"));
  // 嵌套 node_modules 里的也算：npm 会把 dsh 自己的依赖装在它下面（随包树就是这种形态）。
  const nested = path.join(target, "node_modules", "@deepseek-ai", "dsh", "node_modules");
  if (existsSync(nested)) await collect(nested);
  const missing = [...names].filter((name) => !present.has(name));
  if (missing.length) {
    throw new Error(`插件清单里有 ${missing.length} 个包没进包（运行时会「少几个工具」而不报错）：\n  ${missing.join("\n  ")}\n把它们加进 dsh-vendor-packages.txt。`);
  }
}

export async function vendorDsh({ from, out: outDir } = {}) {
  const source = await resolveSource(from);
  const out = outDir ? path.resolve(outDir) : DEFAULT_OUT;
  const target = path.join(out, "node_modules", "@deepseek-ai", "dsh");
  const sourceModules = path.join(source, "node_modules");

  const manifest = await readManifest();
  // dsh 自家的包：整个家族都带上（见 DSH_FAMILY_EXCLUDE）。它们按名字加载，清单管不住。
  const familyRoot = path.join(sourceModules, "@deepseek-ai");
  const family = (existsSync(familyRoot) ? await readdir(familyRoot, { withFileTypes: true }) : [])
    .filter((entry) => entry.isDirectory() && !DSH_FAMILY_EXCLUDE.test(entry.name))
    .map((entry) => `@deepseek-ai/${entry.name}`);
  const wantedNames = [];
  const notes = [];
  const missing = [];
  for (const name of manifest) {
    if (existsSync(path.join(sourceModules, ...layout(name)))) { wantedNames.push(name); continue; }
    const family = PLATFORM_SCOPED.test(name) ? familyOf(name) : null;
    if (!family) { missing.push(name); continue; }
    // 同族里当前平台（或它依赖的任一平台）实际存在的成员：清单是别的平台生成的，这里按实际产物补齐。
    const [scope, bare] = family.startsWith("@") ? family.split("/") : [null, family];
    const dir = scope ? path.join(sourceModules, scope) : sourceModules;
    const prefix = `${bare}-`;
    const siblings = existsSync(dir)
      ? (await readdir(dir)).filter((entry) => entry.startsWith(prefix) && PLATFORM_SCOPED.test(`${prefix}${entry}`)).map((entry) => (scope ? `${scope}/${entry}` : entry))
      : [];
    if (siblings.length) {
      for (const sibling of siblings) wantedNames.push(sibling);
      notes.push(`${name} → ${siblings.join(", ")}（按平台换）`);
    } else {
      notes.push(`${name} → 跳过（本平台没有这一项）`);
    }
  }
  if (missing.length) {
    throw new Error(`清单里有 ${missing.length} 个包在源安装里找不到（dsh 升级了？请重新生成清单）：\n  ${missing.join("\n  ")}`);
  }

  console.log(`源安装：${source}`);
  await rm(out, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const rel of ["lib", "package.json", "LICENSE"]) {
    if (existsSync(path.join(source, rel))) await cp(path.join(source, rel), path.join(target, rel), { recursive: true, dereference: true });
  }

  const native = (await readdir(familyRoot)).filter((name) => NATIVE_GLOB.test(name)).map((name) => `@deepseek-ai/${name}`);
  const wanted = [...new Set([...wantedNames, ...family, ...native])];
  for (const note of notes) console.log(`  · ${note}`);
  for (const name of wanted) {
    const from = path.join(sourceModules, ...layout(name));
    const to = path.join(target, "node_modules", ...layout(name));
    await mkdir(path.dirname(to), { recursive: true });
    await cp(from, to, { recursive: true, dereference: true });
  }

  await prune(target);
  await assertPluginsPresent(target);
  const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  const { version } = JSON.parse(await readFile(path.join(source, "package.json"), "utf8"));
  const installed = (await readdir(sourceModules)).length;
  console.log(`dsh ${version} → ${path.relative(ROOT, target) || target}`);
  console.log(`  ${wanted.length} 个包（第三方清单 ${manifest.length} 项 + dsh 家族 ${family.length} + 原生 ${native.length}，按平台换/跳过 ${notes.length} 项），${mb(await sizeOf(target))}`);
  console.log(`  源安装顶层 ${installed} 项，未进包的都是插件清单/文档类，不进运行期加载路径（见清单头注释）。`);
  return { version, packages: wanted.length, bin: bundledDshBinPath(path.dirname(out)) };
}

// 直接跑（`node common/scripts/vendor-dsh.mjs`）才执行；被 release/package import 时只取函数。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  await vendorDsh({ from: flag("--from"), out: flag("--out") });
}

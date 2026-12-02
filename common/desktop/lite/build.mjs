#!/usr/bin/env node
// Windows 精简版：**一条命令**从源码到可发布的安装包（NSIS + 系统 Edge + 自带的 MinGit）。
//
//   node common/desktop/lite/build.mjs [--update-url <url>] [--release-notes <md 文件>] [--skip-build] [--keep-work]
//                                      [--mingit <zip|解压目录>] [--mingit-cache <目录>] [--mingit-url <url>]
//                                      [--with-claude-acp]
//
// 干了什么（每一步都在这一个文件里，别再有"只躺在某台机器 C:\dev 下的手工步骤"）：
//   1. 构建前端与后端（`npm run build`，即 tsc + vite）
//   2. esbuild 把后端打成**单文件** server.mjs —— 包里那 340MB 的 node_modules 有 95% 是没人用的，
//      真正被 import 到的只有十几 MB；打成单文件之后安装包里基本没有 node_modules（只有下文的
//      quickjs-wasi/quickjs.wasm 一处例外，见第 3 步）
//   3. 组装 payload：server.mjs + node.exe + npm + 前端产物 + meta-agent + 启动器 + LITE 标记 + 更新源
//      + 两份会被运行时**按路径找**的数据文件（photon 的 wasm、quickjs 的 wasm）+ pi 的文档
//      + **MinGit**（自带的 git，见下面第 3.5 步与 mingit.json）
//   4. 自检：用包里那份 node.exe 真跑一次图片缩放与 codemode 沙箱（QuickJS），失败就不出包
//   5. 合规产物：node 的 LICENSE（必带）+ NOTICE（第三方清单，只统计**真的被打进 bundle**的包）
//   6. makensis 两次：先出启动器 exe，再出安装包（名字里不带 "lite"，见 installer.nsi）
//   7. 生成升级源用的 latest.yml（版本 / 文件名 / sha512 / 大小），与 publish-win.mjs 对得上
//
// **必须在 Windows 上跑**：要 Windows 的 node.exe（逐平台不可互换）与 makensis。
// 产物默认落 release/windows/lite/（精简线独占的目录——同一版本号下 lite / lite-dsh / lite-acp 的安装包
// 同名，混在一个目录里会静默互相覆盖；三条线的目录定义在 common/scripts/release-dirs.mjs）。
import { createHash } from "node:crypto";
import os from "node:os";
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from "node:fs";
import { appendFile, cp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeNotices, copyNodeLicense } from "../../scripts/compliance.mjs";
import { assertHasSharedPool, assertNoPrivateData, assertNotACheckout, ensurePoolVersionBumped } from "../../scripts/payload-guard.mjs";
import { hasTrailingSourceMappingURL, stripSourceMaps, stripSourceMappingURL } from "../../scripts/harden.mjs";
import { bundleNpm } from "../../scripts/bundle-npm.mjs";
import { bundledDshBinPath, vendorDsh } from "../../scripts/vendor-dsh.mjs";
import { releaseDir } from "../../scripts/release-dirs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");
const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };

// 「运行时」这一层显不显示：auto（缺省，按目录里可用运行时数量自动判）/ show（始终显示）/ hide（始终隐藏）。
// 同一个包打两版只差这一行标记（runtime-picker.txt），启动器读它给界面的 URL 加一个参数。
const PICKER = (flag("--runtime-picker") ?? "auto").trim().toLowerCase();
if (!["auto", "show", "hide"].includes(PICKER)) fail(`--runtime-picker 只能是 auto / show / hide，收到：${PICKER}`);

// 预装 `claude-acp`（Claude Code 的 ACP 驱动）：标准包**不预装**（约 20MB 压缩体积，多数人用不到），
// 这个开关给需要开箱即用的发行变体。装法与运行时「接入」完全一致：npm install --omit=optional 到
// `<安装目录>\deps\<directory>`，再由启动器经 PROTO_AGENT_BUNDLED_DEPS 交给后端（见 launcher.js）。
const WITH_CLAUDE_ACP = args.includes("--with-claude-acp");
const CLAUDE_ACP = { package: "@agentclientprotocol/claude-agent-acp", version: "0.93.0", directory: "claude-agent-acp", bin: "claude-agent-acp" };

// 随包 dsh（`vendor/dsh`，约 27MB 未压缩）：打开后**用户没装 dsh 也能用**，平台侧不用为它写特例
// （适配器按 `resolveDshBin` 找二进制，随包那份只是它最后一个落点，见 adapters/dsh-cli.ts）。
// 默认关：精简包的默认形态是「只有 pi-sdk」——单个运行时时界面根本不渲染「运行时」这一层，
// 用户装完直接用，不用先理解什么叫运行时。要「开箱就有两个运行时可选」的发行变体才开它。
// 原生包按平台打（`@deepseek-ai/node-addon-system-win32-x64`），所以必须在目标平台上现产出，
// 不能从别的平台的产物拷过去。
const WITH_DSH = args.includes("--with-dsh");

// 产物目录按变体分开：同一个版本号下 `lite` / `lite-dsh` / `lite-acp` 三个包互不覆盖
// （同名同格式的 exe 混在一个目录里，回传与发版都容易拿错上一次的产物）。
const VARIANT = WITH_CLAUDE_ACP ? "lite-acp" : WITH_DSH ? "lite-dsh" : "lite";
const OUT = path.resolve(flag("--out") ?? releaseDir(ROOT, "windows", VARIANT));
const RELEASE_DIR = path.resolve(ROOT, "release", "windows");
// 代码加固：默认压缩（minify + keepNames），sourcemap 只写到这里（包外，绝不发布）。
// `--no-minify` / `PROTO_AGENT_NO_HARDEN=1` 可退回可读产物（排查打包/线上问题用）。
const MINIFY = !args.includes("--no-minify") && process.env.PROTO_AGENT_NO_HARDEN?.trim() !== "1";
// pi 的文档/示例：系统提示词会指向 README.md / docs / examples。默认只带文档，不带 102 个 .ts 示例
// （它们对产品代码没有加固价值，但会让安装包多 1.4MB 且把 pi 的 SDK 用法摊开）；`--pi-docs full` 恢复、
// `--pi-docs none` 全不带（不建议：提示词里的路径会变成死链）。
const PI_DOCS = (flag("--pi-docs") ?? "docs").trim().toLowerCase();
if (!["full", "docs", "none"].includes(PI_DOCS)) fail(`--pi-docs 只能是 full / docs / none，收到：${PI_DOCS}`);
// 中间产物（单文件后端、组装中的 payload）放一边，默认收工就删：它们是**过程**，不是产物。
// 每次构建用一个只属于本次的目录：上一次的 payload 可能还被别人占着（VM 里实测过 ——
// 装完样机没退干净、或者杀完进程后系统还在扫那 130MB 新文件），删除会 EBUSY，而构建
// 用在「删掉上次产物」这一步上失败是最没道理的失败。旧目录尽力删，删不掉就算了。
//
// **放在系统临时目录、不放在仓库里**：NSIS 3.0.4 不会长路径，`File /r` 碰到超过 MAX_PATH 的
// 文件直接 `failed opening file` 中止（随包 dsh 里 otel 那串嵌套 node_modules 就有 200 字符）。
// 仓库路径 `C:\dev\self-improve-agents\release\windows\lite-work-<pid>\payload\` 一叠加就爆（实测 273），
// 而 `C:\Windows\Temp\pa-lite-<pid>\payload\` 能给出二十多个字符的余量。
const stamp = `${process.pid}`;
const WORK = path.resolve(flag("--work") ?? path.join(os.tmpdir(), `pa-lite-${stamp}`));
const PAYLOAD = path.join(WORK, "payload");
const SKIP_BUILD = args.includes("--skip-build");
// 取**最后**一次出现的值：npm script 里写了默认源，命令行追加在末尾，用 indexOf 的话用户的会被吃掉。
// 自检用的 8x8 PNG（16 进制太啰嗦，用 base64 内联；8x8 是为了让自检真的走"缩放 + 重新编码"那条路）。
const PROBE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAWUlEQVR4Ae3AA6AkWZbG8f937o3IzKdyS2Oubdu2bdu2bdu2bWmMnpZKr54yMyLu+Xa3anqmhztr1a/+8R//8R/zglF54ai8cFReOCovHJUXjsoLR+WF4x8BRPUDQaTYUxUAAAAASUVORK5CYII=";
const urlArg = args.lastIndexOf("--update-url");
const UPDATE_URL = ((urlArg >= 0 ? args[urlArg + 1] : undefined) ?? process.env.PROTO_AGENT_UPDATE_URL ?? "").trim() || null;
// 更新接口（`<api>?os=win&v=&id=&ev=`）与清单**并存**：接口能统计、能不改包就改地址，它不可用时
// 后端自动退回上面的清单。**内部变体（dsh）不要填**——接口只发布公开线的版本，
// 填上去会把测试变体悄悄升成公开版。
const apiArg = args.lastIndexOf("--update-api");
const UPDATE_API = ((apiArg >= 0 ? args[apiArg + 1] : undefined) ?? process.env.PROTO_AGENT_UPDATE_API ?? "").trim() || null;
const notesFile = flag("--release-notes");
const REPO_NOTE = (process.env.PROTO_AGENT_RELEASE_NOTES ?? "").trim() || null;

if (process.platform !== "win32") {
  console.error("精简版包只能在 Windows 上打（要 Windows 的 node.exe 与 makensis）。见 README.md。");
  process.exit(1);
}

const version = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")).version;
// 单文件 bundle 的私有符号表落点：**包外**，不随安装包发布。线上堆栈（server.mjs:1:xxxx）靠它还原。
const SYMBOLS = path.join(ROOT, "release", "symbols", version, `windows-${VARIANT}`);
// 窗口壳（WebView2）的 SDK 版本 / 来源 / 文件清单：同目录 `webview2.json`，单一事实来源。
// 浏览器内核**不进包**（用系统的 WebView2 运行时），只有两个托管 dll + 一个原生加载器要摆进 payload。
const WEBVIEW2 = JSON.parse(await readFile(path.join(HERE, "webview2.json"), "utf8"));

const MINGIT = JSON.parse(await readFile(path.join(HERE, "mingit.json"), "utf8"));
// 文件名**不带空格**：用户拿到的是路径/命令，空格在命令行、脚本、URL 里都要额外引号或转义
// （用户明确要求）；安装后桌面快捷方式与「应用和功能」里的显示名仍是 `Proto Agent`。
const installerName = `ProtoAgentSetup-${version}.exe`;
console.log(`精简版 Windows 包 ${version} → ${OUT}`);

// ---------------------------------------------------------------- 1. 构建

if (SKIP_BUILD) console.log("跳过 npm run build（--skip-build）");
else {
  const build = spawnSync("npm.cmd", ["run", "build"], { cwd: ROOT, stdio: "inherit", shell: true });
  if (build.status !== 0) fail("npm run build 失败");
}

// 同一个版本重打时先清掉旧符号表（manifest 只描述这一轮产出的 map）。
if (MINIFY) await rm(SYMBOLS, { recursive: true, force: true });

// ---------------------------------------------------------------- 2. 单文件后端（与三个 CLI 入口）

await mkdir(WORK, { recursive: true });
const ENTRIES = [
  ["server.mjs", path.join(ROOT, "dist", "common", "server", "main.js")],
  // CLI 也要进包：Agent 的自进化链路跑的是 `node "$ROOT/dist/common/server/cli/workflow.js"`
  // （见 platform.ts 的 injectAgentShell），定时任务用 schedule.js。缺了这几个文件，
  // 精简包里的 Agent 就“没有 Workflow 能力”了，而且报错只是“找不到文件”，很难追。
  [path.join("dist", "common", "server", "cli", "workflow.js"), path.join(ROOT, "dist", "common", "server", "cli", "workflow.js")],
  [path.join("dist", "common", "server", "cli", "schedule.js"), path.join(ROOT, "dist", "common", "server", "cli", "schedule.js")],
  [path.join("dist", "common", "server", "cli", "agents.js"), path.join(ROOT, "dist", "common", "server", "cli", "agents.js")],
  // 图片缩放 worker：pi-coding-agent 的 image-resize.js 先找 `./image-resize-worker.js`（相对 import.meta.url，
  // 在单文件 bundle 里就是 server.mjs 所在目录）。不带它也能出图——会退回主线程里跑 wasm，只是把后端事件循环
  // 摁住几百毫秒；带上它才是 pi 原本的设计。
  ["image-resize-worker.js", path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "utils", "image-resize-worker.js")],
  // codemode 沙箱的 worker 入口：pi 的 `getCodemodeWorkerSpecifier()` 在 bundled-node 模式下按
  // `./codemode-worker.js`（相对 import.meta.url，即 server.mjs 所在目录）读这个文件、再以 data: URL
  // 交给 worker_threads。入口就是 pi 发行版里那个几十行的 `dist/extensions/codemode/worker.js`
  // （它只 `import "@earendil-works/pi-codemode/worker"`，由 esbuild 打成自包含的单文件）。
  // 缺了它，`codemode` 工具一执行就报 "Failed to start worker"。
  ["codemode-worker.js", path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "extensions", "codemode", "worker.js")],
];
const packages = new Set();
for (const [relative, entry] of ENTRIES) {
  const outfile = path.join(WORK, relative);
  await mkdir(path.dirname(outfile), { recursive: true });
  for (const name of await bundleServer(entry, outfile, { symbolsDir: SYMBOLS })) packages.add(name);
  console.log(`  + ${relative}（esbuild 单文件${MINIFY ? "，已压缩" : ""}，${mb(outfile)}）`);
}
console.log(`  bundled 第三方包共 ${packages.size} 个`);
if (MINIFY) console.log(`  + 私有 sourcemap → ${path.relative(ROOT, SYMBOLS)}/（只在本机，绝不发布）`);

// ---------------------------------------------------------------- 3. payload

await rm(PAYLOAD, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
await mkdir(PAYLOAD, { recursive: true });
for (const [relative] of ENTRIES) {
  const target = path.join(PAYLOAD, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(path.join(WORK, relative), target);
}
await cp(process.execPath, path.join(PAYLOAD, "node.exe"));
console.log(`  + node.exe（${mb(path.join(PAYLOAD, "node.exe"))}，与后端同 ABI）`);

// npm 要跟 node.exe 一起进包：平台上「点接入就下载驱动包」（`claude-acp`）靠的就是它。
// 只带 node.exe 的话，那条路在用户机器上注定失败（没 npm → 「接入失败」），而用户装不了也不该被要求
// 为了点一个按钮去装 Node.js。约 12MB 未压缩、压缩后几 MB，换的是一条真能用的路。
const npm = await bundleNpm(PAYLOAD);
if (npm) console.log(`  + npm（${mb(path.join(PAYLOAD, "node_modules", "npm"))}，${npm.files} 个文件：接入时下载驱动包用）`);
else fail("打包机的 node 里没有 npm（node_modules/npm 不存在）：带上 npm 才能让「接入」在用户机器上下载驱动包。用官方 node 发行版（含 npm）打包。");

// 预装 Claude Code 的 ACP 驱动（变体包）：与「接入」同一条 npm 命令、同一个落点布局，
// 只是从"运行时下载到数据目录"变成"构建时装进安装目录"。
if (WITH_CLAUDE_ACP) await installBundledClaudeAcp();

// dsh 运行时直接 spawn `dsh` CLI（用户自己装的，或下面随包那份），平台本身不依赖任何 `@deepseek-ai/*`
// （以前那 184KB 的 stdio 客户端与 `common/dsh-extension` 都没了）。
//
// `--with-dsh`：把 dsh 精简副本放进 `payload/vendor/dsh`（约 27MB）。适配器的 `bundledDshBin`
// 从 server.mjs 所在目录往上找 `vendor/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`，正好命中；
// 解析顺序里「用户自己装的 dsh」优先，所以两者共存，同一个 provider 名。
// 缺了 `@deepseek-ai/dsh-base` 或原生包时 dsh 仍能起、模型也能回话，但工具会全丢——
// 所以这里宁可断言失败，也不出一个「看起来正常」的残缺运行时。
if (WITH_DSH) {
  const vendored = await vendorDsh({ out: path.join(PAYLOAD, "vendor", "dsh") });
  const bin = bundledDshBinPath(PAYLOAD);
  if (!existsSync(bin)) fail(`随包 dsh 没落到位（缺 ${bin}）`);
  console.log(`  + vendor/dsh（dsh ${vendored.version}，${vendored.packages} 个包，${mb(path.join(PAYLOAD, "vendor", "dsh"), true)}）`);
}

const uiDist = path.join(ROOT, "common", "ui", "dist");
if (!existsSync(path.join(uiDist, "index.html"))) fail("前端没构建出来（common/ui/dist/index.html 不存在）");
await cp(uiDist, path.join(PAYLOAD, "common", "ui", "dist"), { recursive: true });
// 内置浏览器搜索（零依赖，约 70KB）：pi 的 MCP 加载器按 `common/webcli/mcp.mjs` 找它，
// 缺了这个目录，包里每个 Agent 就少了 `web_search` 这个工具。
const webcli = path.join(ROOT, "common", "webcli");
if (!existsSync(path.join(webcli, "mcp.mjs"))) fail("common/webcli/mcp.mjs 不存在：内置搜索工具会缺失");
await cp(webcli, path.join(PAYLOAD, "common", "webcli"), { recursive: true });
console.log(`  + common/webcli（内置浏览器搜索，${mb(path.join(PAYLOAD, "common", "webcli"), true)}）`);
// `meta-agent/` 是模板，但开发态它也可能被当成数据根，`sessions/` 里有真实会话/附件。
// **绝不能进包**：`git archive` 同步时会漏掉（ignored），但任何从工作树直接拷的路径都可能带进来。
const metaAgentRoot = path.join(ROOT, "meta-agent");
const EXCLUDE_META_AGENT = new Set(["sessions", ".git", "node_modules"]);
await cp(metaAgentRoot, path.join(PAYLOAD, "meta-agent"), {
  recursive: true,
  filter: (src) => !path.relative(metaAgentRoot, src).split(path.sep).some((part) => EXCLUDE_META_AGENT.has(part)),
});
// 共享池（`<repo>/shared-pool/`，约 1MB）**必须随包走**：所有 Agent 的技能 / 知识 / 流程 / 基因都在池里，
// 平台启动时只在数据根还没有池时把它整份种过去（`server/data-home.ts` 的 `seedSharedPool`），
// 池不从运行时生成、也不从网络拉——包里没有就是没有，用户点「创建智能体」才现报「共享池缺失」。
// 0.1.118 这条线就是漏了下面两行（Linux 那条 `release.mjs` 一直带着，所以只有 Windows/macOS 用户中）。
for (const dir of ["shared-pool", "upgrade-guides"]) {
  await cp(path.join(ROOT, dir), path.join(PAYLOAD, dir), {
    recursive: true,
    filter: (src) => !path.relative(path.join(ROOT, dir), src).split(path.sep).some((part) => EXCLUDE_META_AGENT.has(part)),
  });
  console.log(`  + ${dir}/（随包资产）`);
}
await cp(path.join(ROOT, "package.json"), path.join(PAYLOAD, "package.json"));
for (const file of ["launcher.js", "shell.ps1"]) await cp(path.join(HERE, file), path.join(PAYLOAD, file));
// photon 的 WebAssembly 数据文件：pi-coding-agent 做图片缩放/转换时会用，而单文件 bundle 里
// 它按自己的路径找那个 .wasm（`<node.exe 所在目录>/photon/photon_rs_bg.wasm` 是它的兜底路径之一）。
// 不拷这一个文件，图片类附件会在精简包里静默失效。
const photonWasm = path.join(ROOT, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm");
if (existsSync(photonWasm)) {
  await mkdir(path.join(PAYLOAD, "photon"), { recursive: true });
  await cp(photonWasm, path.join(PAYLOAD, "photon", "photon_rs_bg.wasm"));
} else console.warn("  ! 找不到 photon_rs_bg.wasm：图片缩放/转换在精简包里会失效");

// QuickJS 运行时（codemode 沙箱用）：pi-codemode 用
// `createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm")` 定位它——**没有兜底路径**。
// 单文件 bundle 里 import.meta.url 就是 server.mjs，所以只能把它摆成
// `payload/node_modules/quickjs-wasi/quickjs.wasm`，让 Node 的模块解析真的找到；`exports` 映射
// 写在那个包的 package.json 里，解析 `quickjs-wasi/quickjs.wasm` 必须带着它。
// 缺了它，执行 codemode 脚本的报错是 "Failed to load QuickJS: Cannot find module 'quickjs-wasi/quickjs.wasm'"。
const quickjsPkg = path.join(ROOT, "node_modules", "quickjs-wasi");
if (existsSync(path.join(quickjsPkg, "quickjs.wasm"))) {
  const target = path.join(PAYLOAD, "node_modules", "quickjs-wasi");
  await mkdir(target, { recursive: true });
  await cp(path.join(quickjsPkg, "quickjs.wasm"), path.join(target, "quickjs.wasm"));
  await cp(path.join(quickjsPkg, "package.json"), path.join(target, "package.json"));
  console.log(`  + node_modules/quickjs-wasi/quickjs.wasm（codemode 沙箱，${mb(path.join(target, "quickjs.wasm"))}）`);
} else console.warn("  ! 找不到 quickjs-wasi/quickjs.wasm：codemode 沙箱在精简包里会失效");

// 第三方依赖自带的 sourcemap 不进包（npm 那棵树里也有；与我们的私有符号表无关）。
if (MINIFY) {
  const vendorMaps = await stripSourceMaps(PAYLOAD);
  if (vendorMaps.files) console.log(`  + 移除第三方 sourcemap ${vendorMaps.files} 个（${(vendorMaps.bytes / 1024 / 1024).toFixed(1)} MB）`);
}

// pi 的文档：pi 的系统提示词**写死了三个路径**告诉 Agent「想了解 pi 就读这些」——
// `<包根>/README.md`、`<包根>/docs/`、`<包根>/examples/`（见 pi 的 core/system-prompt.js 与
// getReadmePath/getDocsPath/getExamplesPath）。精简包里包根就是 payload 根
// （pi 的 findNodePackageDir 从 server.mjs 往上找到 payload/package.json）。不拷这三样，
// Agent 每次照提示词去读都撞 ENOENT，而提示词本身看不出哪里不对。
await copyPiDocs();

// ---------------------------------------------------------------- 3.5 自带 git（MinGit）
//
// 为什么包里必须自带 git：Windows 用户机器上没有 git 是常态（实测一台全新机器就没有），而 git 是
// Agent 仓库、派生（fork）快照、自进化提交的硬依赖——缺了它「创建智能体」整条路断（0.1.39 起会说
// 人话、不再 500，但那仍然是"功能没了"）。MinGit 是 git 官方的最小 Windows 发行版：解压即用、不写
// 注册表、不需要管理员权限，正好放进安装目录。
//
// 装成 `<安装目录>\mingit\`（MinGit 自己的布局），启动器把 `mingit\cmd` 挂到 PATH 最前面
// （见 launcher.js 与 common/engine/storage/bundled-git.ts）——**平台代码里没有任何"找 git"的分支**，
// 所有 `git` 子进程照旧，只是找到的是包里这一份。
//
// 版本 / URL / 校验和的单一事实来源是同目录的 `mingit.json`（换版本只改那一个文件）。
const mingitDir = await installBundledGit();

// ---------------------------------------------------------------- 4. 自检

await checkImagePipeline();
await checkCodemodeSandbox();
// 打包机上真的跑一次包里的 git：MinGit 是 relocatable 的（它按自己的位置找 `ucrt64/`），
// 但"应该能跑"与"跑起来了"是两回事——这一步失败就不出包。
run(path.join(mingitDir, "git.exe"), ["--version"], "自带 git 自检");
console.log(`  + 自带 git 可用（${mingitDir}）`);

// 这一个 .ico 同时当安装器图标、launcher.exe 图标和托盘图标，所以取 16…256 全档那份；
// 两张图都来自唯一主图 common/brand/icon.svg（`node common/scripts/brand-icons.mjs` 重新生成）。
const icon = path.join(ROOT, "common", "desktop", "resources", "icon.ico");
if (!existsSync(icon)) fail(`缺图标：${icon}（NSIS 与托盘都要它）`);
await cp(icon, path.join(PAYLOAD, "icon.ico"));

// 窗口壳（WebView2）：拷 SDK 三个文件 + 用系统自带的 csc.exe 把 shell/Shell.cs 编成 exe。
await buildShell();

// 精简包标记：后端据此把默认运行时定为 pi-sdk（其余运行时扫用户本机装的 CLI，没装就不出现）；
// 界面只在目录里真的只有一个可用运行时时隐藏「运行时」这一层。
// 用标记文件而不是构建期注入变量——包自己带着答案，不依赖谁记住了参数。
await writeFile(path.join(PAYLOAD, "LITE"), "lite\n", "utf8");
if (PICKER !== "auto") await writeFile(path.join(PAYLOAD, "runtime-picker.txt"), `${PICKER}\n`, "utf8");
// 升级源：后端启动时读它（与 Electron 版同一份文件名与语义）。没配就写空对象，
// 界面会直说"这个包没有带更新源"，而不是假装在检查。
await writeFile(path.join(PAYLOAD, "update-feed.json"), `${JSON.stringify({ url: UPDATE_URL, ...(UPDATE_API ? { api: UPDATE_API } : {}) }, null, 2)}\n`, "utf8");
console.log(UPDATE_URL ? `  + update-feed.json（源 ${UPDATE_URL}${UPDATE_API ? `，接口 ${UPDATE_API}` : ""}）` : "  ! 没配更新源（--update-url / PROTO_AGENT_UPDATE_URL）——这个包装到用户机器上无法在线升级");

// ---------------------------------------------------------------- 5. 合规

// node 的 LICENSE 必带（对外分发 node 运行时的前提），找不到就直接失败，不是警告项。
const license = await copyNodeLicense(PAYLOAD);
console.log(`  + node/LICENSE（来自 ${license.from}）`);
// NOTICE：只统计真的进了 bundle 的包。做法是搭一个只有这些包的临时 node_modules 再让
// compliance.mjs 现算——手写清单必然过期，而过期的清单在法律上等于没有。
const notice = path.join(WORK, "notice");
await rm(notice, { recursive: true, force: true });
for (const name of packages) {
  const from = path.join(ROOT, "node_modules", name);
  if (!existsSync(from)) continue;
  await cp(from, path.join(notice, "node_modules", name), { recursive: true, dereference: true });
}
await mkdir(path.join(notice, "node_modules"), { recursive: true });
const generated = await writeNotices(notice, {
  nodeVersion: process.version,
  // 预装的 claude-acp 在 deps/ 下，不是 payload/node_modules：不额外扫这棵树，NOTICE 会漏掉它和
  // 它的整棵依赖（compliance.mjs 按实际进包的依赖现算）。
  extraModulesDirs: [
    ...(WITH_CLAUDE_ACP ? [path.join(PAYLOAD, "deps", CLAUDE_ACP.directory, "node_modules")] : []),
    ...(WITH_DSH ? [path.join(PAYLOAD, "vendor", "dsh", "node_modules")] : []),
  ],
});
await cp(path.join(notice, "NOTICE"), path.join(PAYLOAD, "NOTICE"));
// MinGit 是**随包分发的第三方二进制**，不是 npm 依赖：上面那份自动清单扫的是 node_modules，扫不到它。
// 单开一节写清楚：版本、来源、许可、对应源码地址、未修改（附 sha256）。GPL 要求的许可全文在
// `mingit\LICENSE.txt` 里，原样随包分发（连同 `ucrt64\share\licenses\` 下各个组件的许可文本）。
await appendFile(path.join(PAYLOAD, "NOTICE"), [
  "",
  "================================================================================",
  `MinGit ${MINGIT.version}（安装包自带的 git，位于 mingit\\ 目录）`,
  "================================================================================",
  "",
  "Copyright (C) Git for Windows 与 Git 项目的贡献者。按 GNU General Public License v2.0 授权（全文见",
  "mingit\\LICENSE.txt，随包分发）。本产品**未做任何修改**，原样解压自官方发布的 zip。",
  "",
  `  版本：${MINGIT.version}`,
  `  产物：${MINGIT.asset}`,
  `  sha256：${MINGIT.sha256}`,
  `  许可：${MINGIT.license}`,
  `  项目主页：${MINGIT.homepage}`,
  `  对应源码：${MINGIT.source}`,
  "",
].join("\n"), "utf8");
console.log(`  + NOTICE（${generated.packages} 个第三方组件，${generated.licenseTexts} 份许可文本）`);
for (const pkg of generated.incomplete) console.warn(`  ! 待人工补充许可文本: ${pkg.name}@${pkg.version}`);
// 预装的 ACP 驱动是**随包分发的第三方包**，与 MinGit 一样单独交代一句（它的依赖许可已并入上面的清单）。
if (WITH_CLAUDE_ACP) {
  await appendFile(path.join(PAYLOAD, "NOTICE"), [
    "",
    "================================================================================",
    `${CLAUDE_ACP.package} ${CLAUDE_ACP.version}（预装的 Claude Code ACP 驱动，位于 deps\\${CLAUDE_ACP.directory}\\）`,
    "================================================================================",
    "",
    "由 npm 从公共 registry 原样安装，本产品未做任何修改；其自身与全部依赖的许可声明见上文的",
    "第三方组件清单与许可全文。该驱动需要目标机器上另外安装 Claude Code（`claude`），平台不分发它。",
    "",
    `  npm 包：${CLAUDE_ACP.package}@${CLAUDE_ACP.version}`,
    `  项目主页：https://github.com/agentclientprotocol/claude-agent-acp`,
    "",
  ].join("\n"), "utf8");
}

// 池内容变了就自动 +1：漏 +1 会让已装的机器静默收不到新池（三个打包入口共用同一个入口）。
ensurePoolVersionBumped(ROOT, "payload");
// 硬前提：payload 不能被判成"源码检出"，否则安装态的数据根会变成安装目录本身。
assertNoPrivateData(PAYLOAD, "payload");
assertNotACheckout(PAYLOAD, "payload");
// 硬前提：共享池必须随包走 —— 0.1.118 之前这条线的 payload 是手写清单，漏了 shared-pool/，装出来的
// app 能启动、能开界面，但用户点「创建智能体」才看到「共享池缺失」（2026-11-06 用户实测）。
assertHasSharedPool(PAYLOAD, "payload");

// ---------------------------------------------------------------- MAX_PATH 门禁
// Windows 上非长路径感知的程序（NSIS 3.0.4 就是）只能开 260 字符以内的路径。超标时的症状是
// makensis 报 `File: failed opening file "..."` 然后中止——文件确实在那儿，只是名字太长，
// 很容易被误当成"文件没生成"。所以在调 NSIS 之前先算一遍，把最长那条直接说出来。
{
  // 安装根目录按最坏情况估：Program Files 下的默认位置（用户装到别处只会更短）。
  const INSTALL_ROOT = "C:\\Program Files\\Proto Agent";
  const LIMIT = 250; // 留下 `\Uninstall.exe` 之类的余量
  const longest = { length: 0, file: "" };
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const length = (INSTALL_ROOT + full.slice(PAYLOAD.length)).length;
      if (length > longest.length) { longest.length = length; longest.file = full.slice(PAYLOAD.length); }
    }
  };
  walk(PAYLOAD);
  if (longest.length > LIMIT) {
    fail(`payload 里有路径按安装后的样子长达 ${longest.length} 字符（上限 ${LIMIT}）：${longest.file}\n` +
      "NSIS 不支持长路径（会 `failed opening file`）。要么缩短安装根目录，要么把这条路径的包挪掉/改名。");
  }
  console.log(`  最长安装路径 ${longest.length} 字符（上限 ${LIMIT}）：${longest.length > 200 ? longest.file : "没问题"}`);
}

// ---------------------------------------------------------------- 5. NSIS

const makensis = findMakensis();
console.log(`  makensis: ${makensis}`);
// 两个 .nsi 都是 **UTF-8 无 BOM**（里面有中文）。makensis 默认按 ANSI 代码页读脚本，
// 代码页不是 UTF-8 的 Windows（中文机 ACP=936）会直接报 `Bad text encoding: <file>:1` ——
// 与 NSIS 版本无关，纯粹是环境。显式声明输入字符集，打在哪台机器上都一样。
// （2026-10-18 在 win11 新 guest 上实测：不传就挂，传了 exit=0）
const NSIS_INPUT = ["-INPUTCHARSET", "UTF8"];
const launcherExe = path.join(PAYLOAD, "ProtoAgent.exe");
run(makensis, [...NSIS_INPUT, `/DPAYLOAD=${PAYLOAD}`, `/DOUTFILE=${launcherExe}`, path.join(HERE, "launcher.nsi")], "编译启动器 exe");
await mkdir(OUT, { recursive: true });
// 先扫掉上一次的产物：同一个目录里同时摆着两个版本的 .exe 时，publish-win.mjs 会直接拒发
// （它分不清该传哪一个，而传错一个的后果是用户永远等不到那个升级）。
for (const name of readdirSync(OUT)) {
  if (/[.]exe$/i.test(name) || name === "latest.yml") await rm(path.join(OUT, name), { force: true });
}
const outExe = path.join(OUT, installerName);
await rm(outExe, { force: true });
run(makensis, [...NSIS_INPUT, `/DPAYLOAD=${PAYLOAD}`, `/DVERSION=${version}`, `/DOUTFILE=${outExe}`, path.join(HERE, "installer.nsi")], "编译安装包");

// ---------------------------------------------------------------- 6. 升级源清单

const sha512 = await sha512Base64(outExe);
const size = statSync(outExe).size;
const notes = notesFile
  ? await readFile(path.resolve(ROOT, notesFile), "utf8")
  : REPO_NOTE;
await writeFile(path.join(OUT, "latest.yml"), [
  `version: ${version}`,
  "files:",
  `  - url: ${installerName}`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  `path: ${installerName}`,
  `sha512: ${sha512}`,
  `releaseDate: '${new Date().toISOString()}'`,
  ...(notes ? ["releaseNotes: |", ...notes.trimEnd().split("\n").map((line) => `  ${line}`)] : []),
  "",
].join("\n"), "utf8");
console.log(`  + latest.yml（sha512 ${sha512.slice(0, 16)}…）`);

// 先量体积再收工：ret 里是过程产物，删了之后就没得量了。
const unpacked = mb(PAYLOAD, true);
if (!args.includes("--keep-work")) {
  try {
    await rm(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
  } catch (err) {
    console.log(`  ! 工作目录没删掉（${err.code ?? err.message}）：${WORK} —— 产物已生成，下次构建用新目录`);
  }
  await sweepOldWork(RELEASE_DIR);
  await sweepOldWork(os.tmpdir());
}

/** 删掉历史遗留的工作目录（`lite-work-*` 旧位置 / 临时目录里的 `pa-lite-*`，本次的除外）。
 *  删不掉只提示，绝不影响构建结果。 */
async function sweepOldWork(dir) {
  let names = [];
  try { names = await readdir(dir); } catch { return; }
  for (const name of names) {
    if (!/^(lite-work(-\d+)?|pa-lite-\d+)$/.test(name) || name === path.basename(WORK)) continue;
    // 只清「放了很久」的：临时目录是两个并发构建共用的，删别人正在跑的目录比不删糟糕得多。
    try { if (Date.now() - statSync(path.join(dir, name)).mtimeMs < 3600_000) continue; } catch { continue; }
    try { await rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); }
    catch { console.log(`  ! 旧工作目录仍被占用，跳过：${name}`); }
  }
}

console.log([
  "",
  `装好了：${outExe}`,
  `  安装包 ${(size / 1024 / 1024).toFixed(1)}MB · 解包 ${unpacked} · 版本 ${version}`,
  `  发布：node common/scripts/publish-win.mjs --lite --dir ${OUT}`,
].join("\n"));

/**
 * 图片链路自检：**用包里那份 node.exe 跑**，因为 photon 的兜底路径之一是「<可执行文件所在目录>/photon」。
 *
 * 为什么值得占这点构建时间：这条路曾经整条断掉而且一声不响（CJS 里的 `__dirname` 在 ESM 单文件里未定义 →
 * ReferenceError 被 `loadPhoton()` 的 `catch {}` 吞掉 → 任何图片都看不了，日志里没有任何痕迹）。
 * 打包机上跑一次真图片，比在用户机器上发现「看不了图」便宜得多。
 */
/**
 * 预装 `claude-acp`（`--with-claude-acp`）：把与运行时「接入」**完全相同**的 npm 包装进
 * `<payload>\deps\claude-agent-acp`。启动器把 `deps` 目录经 `PROTO_AGENT_BUNDLED_DEPS` 传给后端，
 * `findInstalledCommand()` 会把它排在"用户后来自己装到数据目录的那份"之后。
 *
 * 为什么不在 host 上装好再打包：包里有平台相关的 `.cmd` 垫片与二进制布局，必须用 Windows 的 npm
 * 装。构建机是 guest，正好满足。
 *
 * 为什么直接跑 `npm-cli.js` 而不 spawn `npm.cmd`：Windows 上直接 spawn `.cmd` 需要走 shell，
 * 而 `--prefix` 的绝对路径带空格时引号又是一坑；`node.exe + npm-cli.js` 两条都避开。
 */
async function installBundledClaudeAcp() {
  const directory = path.join(PAYLOAD, "deps", CLAUDE_ACP.directory);
  await mkdir(directory, { recursive: true });
  const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (!existsSync(npmCli)) fail(`打包机的 node 里没有 npm（${npmCli}）：无法预装 ${CLAUDE_ACP.package}。用官方 node 发行版（含 npm）打包。`);
  console.log(`  · 预装 ${CLAUDE_ACP.package}@${CLAUDE_ACP.version}（解包约 70MB，首次构建要下载）…`);
  const result = spawnSync(process.execPath, [
    npmCli, "install",
    "--prefix", directory,
    // 与运行时安装（server/runtime-install.ts）同口径：这个包的可选依赖里带着 Anthropic 的
    // 平台专用 CLI（255MB）；驱动用 CLAUDE_CODE_EXECUTABLE 指回用户已装的 claude，不需要它。
    "--omit=optional",
    "--no-audit", "--no-fund",
    `${CLAUDE_ACP.package}@${CLAUDE_ACP.version}`,
  ], { cwd: ROOT, stdio: "inherit", env: { ...process.env, npm_config_loglevel: "error" } });
  if (result.status !== 0) fail(`预装 ${CLAUDE_ACP.package}@${CLAUDE_ACP.version} 失败（exit ${result.status}）`);
  const bin = path.join(directory, "node_modules", ".bin", `${CLAUDE_ACP.bin}.cmd`);
  if (!existsSync(bin)) fail(`预装完成但找不到可执行文件：${bin}`);
  const installed = JSON.parse(await readFile(path.join(directory, "node_modules", CLAUDE_ACP.package, "package.json"), "utf8"));
  if (installed.version !== CLAUDE_ACP.version) fail(`预装版本不对：期望 ${CLAUDE_ACP.version}，实际 ${installed.version}`);
  console.log(`  + deps/${CLAUDE_ACP.directory}（${mb(directory, true)}，开箱可用）`);
}

/**
 * 拷 pi 的 README / docs / examples（系统提示词里写死的那三个路径）。
 * 截图的 2.5MB 是给人看的，Agent 读的是 .md，所以 docs 不拷 images/；
 * examples 去掉大块二进制（doom-overlay 的 372KB wasm 之类），保留可读的 TS/JS/MD。
 */
async function copyPiDocs() {
  if (PI_DOCS === "none") {
    console.warn("  ! --pi-docs none：pi 的系统提示词会指向不存在的 README/docs/examples");
    return;
  }
  const pi = path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
  const readme = path.join(pi, "README.md");
  if (!existsSync(readme)) {
    console.warn("  ! 找不到 pi 的 README.md/docs/examples：Agent 的 pi 文档入口会是死链");
    return;
  }
  await cp(readme, path.join(PAYLOAD, "README.md"));
  await copyFiltered(path.join(pi, "docs"), path.join(PAYLOAD, "docs"), { skipDir: "images" });
  if (PI_DOCS === "full") {
    await copyFiltered(path.join(pi, "examples"), path.join(PAYLOAD, "examples"), { maxBytes: 256 * 1024 });
  } else {
    // 只带文档时也保留 examples 目录：pi 的系统提示词写死了这个路径，目录缺席会让 Agent 每次去读都撞 ENOENT。
    await mkdir(path.join(PAYLOAD, "examples"), { recursive: true });
    await writeFile(path.join(PAYLOAD, "examples", "README.md"),
      "# pi examples\n\n"
      + "这个安装包只带 pi 的 `docs/`，不带 examples 源码（安装包体积与代码暴露面）。\n"
      + "需要看示例时：查 `docs/`，或从 pi 的公开仓库获取 examples。\n", "utf8");
  }
  for (const name of ["README.md", "docs", "examples"]) {
    if (!existsSync(path.join(PAYLOAD, name))) fail(`payload 里缺 pi 的 ${name}：系统提示词会指向一个不存在的路径`);
  }
  console.log(`  + README.md / docs${PI_DOCS === "full" ? " / examples" : "（examples 仅占位）"}（pi 的文档入口）`);
}

/** `cp -r` 加上「跳过某个目录名」与「跳过超过 maxBytes 的文件」两个过滤器（Node 22 的 cp 自带 filter）。 */
async function copyFiltered(from, to, { skipDir, maxBytes } = {}) {
  if (!existsSync(from)) return;
  await cp(from, to, {
    recursive: true,
    filter: (source) => {
      if (skipDir && path.basename(source) === skipDir) return false;
      if (maxBytes) {
        try { if (statSync(source).isFile() && statSync(source).size > maxBytes) return false; } catch { /* 拿不到大小就照拷 */ }
      }
      return true;
    },
  });
}

/**
 * codemode 沙箱自检：**在 payload 里**跑，因为这一条链路全靠「相对 import.meta.url 的路径解析」——
 * probe 放在 payload 根，`getQuickJSWasmPath()` / `getCodemodeWorkerSpecifier()` 的解析结果就和
 * server.mjs 单文件 bundle 里的处境完全一致（探针落在别处就测不到真问题）。
 *
 * 为什么值得占这点构建时间：这条路曾经整条断掉而且**一声不响**——bundle 里既没有
 * `node_modules/quickjs-wasi/quickjs.wasm` 也没有 `codemode-worker.js`，报错只在用户点下「执行脚本」
 * 那一刻才出现，构建日志里没有任何提示。
 */
async function checkCodemodeSandbox() {
  const piDist = path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
  const codemode = path.join(ROOT, "node_modules", "@earendil-works", "pi-codemode", "dist");
  // 正斜杠是给 Windows 盘符路径用的（esbuild 认绝对路径，`file://` 那种它不认）。
  const spec = (file) => file.split(path.sep).join("/");
  const entry = path.join(PAYLOAD, "codemode-probe-entry.mjs");
  const probe = path.join(PAYLOAD, "codemode-probe.mjs");
  await writeFile(entry, [
    `import { readFile } from "node:fs/promises";`,
    `import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from ${JSON.stringify(spec(path.join(piDist, "config.js")))};`,
    `import { CodemodeSandbox } from ${JSON.stringify(spec(path.join(codemode, "index.js")))};`,
    `const wasmPath = getQuickJSWasmPath();`,
    `const wasm = await WebAssembly.compile(await readFile(wasmPath));`,
    `const sandbox = new CodemodeSandbox({ wasm, workerUrl: getCodemodeWorkerSpecifier() });`,
    `const result = await sandbox.execute("return 6 * 7");`,
    `await sandbox.close();`,
    `if (!result.ok || result.value !== 42) { console.error("codemode 自检失败：" + JSON.stringify(result)); process.exit(1); }`,
    `console.log("  + codemode 自检通过（QuickJS 与 worker 都从包里加载）");`,
    "",
  ].join("\n"), "utf8");
  await bundleServer(entry, probe);
  run(path.join(PAYLOAD, "node.exe"), [probe], "codemode 沙箱自检");
  await rm(entry, { force: true });
  await rm(probe, { force: true });
}

async function checkImagePipeline() {
  const utils = path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "utils");
  // 用绝对路径 import：自检产物落在 WORK（可能被 --work 指到仓库外），裸包名在那里解析不到；
  // 正斜杠是给 Windows 盘符路径用的（esbuild 认，`file://` 那种它不认）。
  const specifier = (file) => path.join(utils, file).split(path.sep).join("/");
  const entry = path.join(WORK, "image-probe-entry.mjs");
  const probe = path.join(WORK, "image-probe.mjs");
  await writeFile(entry, [
    `import { Worker } from "node:worker_threads";`,
    `import { pathToFileURL } from "node:url";`,
    `import { processImage } from ${JSON.stringify(specifier("image-process.js"))};`,
    `import { IMAGE_RESIZE_WORKER_RESPONSE_TYPE } from ${JSON.stringify(specifier("image-resize-core.js"))};`,
    `const png = new Uint8Array(Buffer.from(${JSON.stringify(PROBE_PNG)}, "base64"));`,
    `const res = await processImage(png, "image/png", { resizeOptions: { maxWidth: 4, maxHeight: 4 } });`,
    `if (!res.ok) { console.error("图片自检失败：" + (res.message ?? "unknown")); process.exit(1); }`,
    `console.log("  + 图片自检通过（" + res.hints.join(" ") + "）");`,
    // worker 只影响「缩放时占不占主线程」，不可用时 pi 会自己退回主线程，所以这里只警告、不让构建失败。
    `const reply = await new Promise((resolve) => {`,
    `  const copy = png.slice();`,
    `  const worker = new Worker(pathToFileURL(process.argv[2]));`,
    `  const timer = setTimeout(() => { void worker.terminate(); resolve("超时"); }, 20000);`,
    `  const done = (value) => { clearTimeout(timer); void worker.terminate(); resolve(value); };`,
    `  worker.on("message", (m) => { if (m?.type === IMAGE_RESIZE_WORKER_RESPONSE_TYPE) done("error" in m ? m.error : null); });`,
    `  worker.on("error", (error) => done(error.message));`,
    `  worker.postMessage({ inputBytes: copy, mimeType: "image/png", options: { maxWidth: 4, maxHeight: 4 } }, [copy.buffer]);`,
    `});`,
    `console.log(reply ? "  ! 缩放 worker 不可用（" + reply + "）：图片仍能处理，但会占用后端主线程" : "  + 缩放 worker 可用");`,
    "",
  ].join("\n"), "utf8");
  await bundleServer(entry, probe);
  run(path.join(PAYLOAD, "node.exe"), [probe, path.join(PAYLOAD, "image-resize-worker.js")], "图片链路自检");
  await rm(entry, { force: true });
  await rm(probe, { force: true });
}

/**
 * 窗口壳（WebView2）：把 SDK 的三个文件拷进 payload 根，再用系统自带的 csc.exe 把 `shell/Shell.cs`
 * 编成 `ProtoAgentShell.exe`。
 *
 * 为什么 dll 放 payload 根而不是 `webview2\` 子目录：托管程序集只按 exe 同目录 / GAC / app.config 里的
 * 私有探测路径去找，放子目录就得在壳里手写 AssemblyResolve；而 WebView2Loader.dll 是原生 dll，也是
 * 同目录优先。三个文件不到 1MB，不值得为目录整洁换一整套加载逻辑。
 *
 * 为什么不用 .NET SDK / MSBuild：打包机上就有 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
 * （.NET Framework 4.8 自带），壳只有几百行、零 NuGet 还原，一次 csc 调用就是全部构建步骤。代价是那是
 * 个 **C# 5** 编译器：`shell/Shell.cs` 里不能用字符串插值 / `?.` / `nameof` 这类 6.0+ 写法。
 *
 * SDK 文件的来源：`<RELEASE_DIR>/webview2-cache/<版本>/`（host 侧由 release.sh 下载并推给 guest）。
 * **不在 guest 上下 nuget**：实测 guest 直接 curl nuget.org 会超时（命令挂死，连 qga 都超时）。
 */
async function buildShell() {
  const cacheDir = path.resolve(flag("--webview2") ?? process.env.PROTO_AGENT_WEBVIEW2 ?? path.join(RELEASE_DIR, "webview2-cache", WEBVIEW2.version));
  const files = Object.keys(WEBVIEW2.files);
  for (const name of files) {
    const src = path.join(cacheDir, name);
    if (!existsSync(src)) {
      fail(`
窗口壳缺 WebView2 SDK 文件：${src}
  release.sh 会从 host 把 ${WEBVIEW2.package} ${WEBVIEW2.version} 推进来（见 webview2.json）；
  手工构建时用 --webview2 <目录> 指定，目录里要有：${files.join("、")}
`);
    }
    await cp(src, path.join(PAYLOAD, name));
  }
  console.log(`  + WebView2 SDK ${WEBVIEW2.version}（${files.join("、")}）`);

  const csc = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!existsSync(csc)) fail(`找不到 csc.exe（.NET Framework 4.8 自带，Win10 1809+ 都有）：${csc}`);
  const shellExe = path.join(PAYLOAD, "ProtoAgentShell.exe");
  run(csc, [
    "/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/debug-", "/codepage:65001",
    `/out:${shellExe}`,
    `/win32icon:${path.join(PAYLOAD, "icon.ico")}`,
    `/r:${path.join(PAYLOAD, "Microsoft.Web.WebView2.Core.dll")}`,
    `/r:${path.join(PAYLOAD, "Microsoft.Web.WebView2.WinForms.dll")}`,
    "/r:System.dll", "/r:System.Core.dll", "/r:System.Drawing.dll", "/r:System.Windows.Forms.dll",
    path.join(HERE, "shell", "Shell.cs"),
  ], "编译窗口壳 ProtoAgentShell.exe");
  console.log(`  + ProtoAgentShell.exe（窗口壳，${mb(shellExe)}）`);
}

/**
 * 把自带的 git（MinGit）装进 payload 的 `mingit/`，返回 `mingit\cmd`。来源按顺序：
 *
 *  1. `--mingit <zip|解压目录>` / `PROTO_AGENT_MINGIT`：显式指定。离线构建、或想用自己那份 git。
 *  2. 缓存 `<RELEASE_DIR>/mingit-cache/MinGit-<版本>-64-bit.zip`：第二次构建起不用再下（guest 上尤其重要）。
 *  3. 按 `mingit.json` 里的 URL 逐个下载（**国内镜像在前、GitHub 在后**），校验 sha256 后落进缓存。
 *
 * 为什么要小心选 URL：实测这台 Windows guest **连不上** GitHub 的 release 下载
 * （`curl https://github.com/...` 能返回 200，但带重定向的 release 资源一律 0 字节），
 * 而 npmmirror 的 git-for-windows 镜像能跑满 3MB/s。两个 URL 下的东西 sha256 一致，互为兑底。
 *
 * 缓存文件**每次都校验 sha256**：文件名相同不等于内容相同（换版本、下载中断、有人手改），
 * 宁可在打包机上多算 0.2 秒，也不要出一个带着另一半 MinGit 的包。
 */
async function installBundledGit() {
  const spec = MINGIT; // mingit.json：版本 / URL / sha256
  const target = path.join(PAYLOAD, "mingit");
  const explicit = flag("--mingit") ?? process.env.PROTO_AGENT_MINGIT;

  if (explicit) {
    if (!existsSync(explicit)) fail(`--mingit 指向的东西不存在：${explicit}`);
    await rm(target, { recursive: true, force: true });
    if (statSync(explicit).isDirectory()) {
      if (!existsSync(path.join(explicit, "cmd", "git.exe"))) fail(`--mingit 目录里没有 cmd\\git.exe：${explicit}`);
      await cp(explicit, target, { recursive: true });
    } else {
      await extractZip(explicit, target);
    }
    console.log(`  + mingit\\（来自 --mingit ${explicit}，解包 ${mb(target, true)}）`);
    return path.join(target, "cmd");
  }

  const cacheDir = path.resolve(flag("--mingit-cache") ?? process.env.PROTO_AGENT_MINGIT_CACHE ?? path.join(RELEASE_DIR, "mingit-cache"));
  const zip = path.join(cacheDir, spec.asset);
  if (await matchesSha256(zip, spec.sha256)) {
    console.log(`  · 自带 git 用缓存里那份：${zip}`);
  } else {
    await mkdir(cacheDir, { recursive: true });
    const urls = flag("--mingit-url") ? [flag("--mingit-url")] : spec.urls;
    await downloadMingit(urls, zip, spec);
  }
  await extractZip(zip, target);
  console.log(`  + mingit\\（MinGit ${spec.version}，解包 ${mb(target, true)}）`);
  return path.join(target, "cmd");
}

/** 逐个 URL 试下去，任一成功（且 sha256 对得上）就落盘到 `zip` 并返回。 */
async function downloadMingit(urls, zip, spec) {
  let lastError = "（没有可用的 URL）";
  for (const url of urls) {
    const part = `${zip}.part`;
    await rm(part, { force: true });
    const started = Date.now();
    console.log(`  · 下载 MinGit ${spec.version}：${url}`);
    try {
      const response = await fetch(url, { redirect: "follow" });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
      const actual = await sha256Hex(part);
      if (actual !== spec.sha256) throw new Error(`sha256 对不上（期望 ${spec.sha256}，实际 ${actual}）`);
      await rm(zip, { force: true });
      await rename(part, zip);
      console.log(`  + MinGit ${spec.version} 已下载并校验（${mb(zip)}，${((Date.now() - started) / 1000).toFixed(1)}s）`);
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      console.log(`  ! 这个源不行：${lastError}`);
      await rm(part, { force: true });
    }
  }
  return fail(`
MinGit 下载失败（${urls.length} 个源都试过了）：${lastError}
  手动下一个 MinGit ${spec.version}（sha256 ${spec.sha256}）放到：${zip}
  或者用 --mingit <zip|解压目录> 指定本地那份。
`);
}

/**
 * 解压 MinGit 的 zip 到 `dest`。用 **Windows 自带的 bsdtar**（`tar.exe`，Win10 1803+）：
 * 同一个包 Expand-Archive 要跑几十秒，tar 只要一两秒（373 个文件里不少是几十 MB 的 exe/dll）。
 * tar 失败（旧系统 / 环境异常）才回退 PowerShell，回退也解不出来就直接失败。
 */
async function extractZip(zip, dest) {
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  const gitExe = path.join(dest, "cmd", "git.exe");
  const tar = spawnSync("tar.exe", ["-xf", zip, "-C", dest], { stdio: "inherit" });
  if (tar.status === 0 && existsSync(gitExe)) return;
  console.log(`  ! tar.exe 解压失败或没解出 cmd\\git.exe（exit ${tar.status}），改用 Expand-Archive`);
  const ps = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
    `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`], { stdio: "inherit" });
  if (ps.status !== 0 || !existsSync(gitExe)) fail(`解压 ${zip} 失败（tar exit ${tar.status}，powershell exit ${ps.status}）：里面没有 cmd\\git.exe`);
}

async function matchesSha256(file, expected) {
  if (!existsSync(file)) return false;
  return (await sha256Hex(file)) === expected;
}

async function sha256Hex(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** 用 esbuild 把后端打成单文件，并回传"哪些第三方包真的进了包"。 */
async function bundleServer(entry, outfile, options = {}) {
  if (!existsSync(entry)) fail(`没有编译产物：${entry}（先跑 npm run build）`);
  const require = createRequire(path.join(ROOT, "package.json"));
  let esbuild;
  try { esbuild = require("esbuild"); }
  catch {
    fail("找不到 esbuild。它随 vite / vitest 一起装在仓库根的 node_modules 里，先在仓库根跑一次 npm install。");
  }
  const result = await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    // 打包期代码加固：压缩 + 保留函数/类名（`.name` 与堆栈仍可读）+ 去掉注释。
    // sourcemap 只写到包外的私有符号表目录；**绝不**跟着安装包发布。
    minify: MINIFY,
    keepNames: true,
    legalComments: "none",
    charset: "utf8",
    sourcemap: options.symbolsDir && MINIFY ? "external" : false,
    logLevel: "warning",
    metafile: true,
    // 告诉 pi「我是一份 bundled node 发行版」：codemode 的 worker 因此按 `./codemode-worker.js`
    // 解析（见 pi 的 config.js:resolveCodemodeWorkerSpecifier），扩展加载器也切到内置模块模式。
    // 不定义它，workerUrl 就是 undefined，pi-codemode 会去 `./worker.js`（包里没有）——沙箱起不来。
    define: { PI_BUNDLED_NODE: "true" },
    // 被 bundle 进来的 CJS 包（undici 就是一例）会调 `require("node:assert")`。esbuild 的 ESM 输出
    // 只给了一个「拿不到真 require 就报错」的《_require 垫片》，于是启动直接挂在
    // `Dynamic require of "node:assert" is not supported`。用 banner 在最前面挂一个真 require
    // （createRequire(import.meta.url)），垫片就会把这类调用原样交给 Node。
    //
    // `__dirname` 是同一类坑，而且是**静默**的：esbuild 只在 CJS 输出里补 `__dirname`，输出 ESM 时它把
    // CJS 模块原样内联、`__dirname` 就成了未定义标识符。photon-node 的 CJS 入口正是用它定位
    // `photon_rs_bg.wasm`（`join(__dirname, "photon_rs_bg.wasm")`）→ ReferenceError → 被 pi 的
    // `loadPhoton()` 的 `catch {}` 吞掉并返回 null → **任何图片都被丢成**「could not be resized below the
    // inline image size limit」，日志里一个字都没有。所以这里补上，让 `photon/photon_rs_bg.wasm` 那条
    // 兜底路径真的能走到。
    //
    // 两个都写成 **globalThis 赋值而不是顶层 `const`**：banner 是 esbuild 事后拼上去的裸文本，它看不见
    // 我们的声明，也就不会把依赖里同名的 `const __dirname` / `const require` 改名。一旦撞上就是
    // `SyntaxError: Identifier '__dirname' has already been declared`（实测：把 probe 放在 payload 里
    // 单独打一个小 bundle 就会撞）。挂到 globalThis 上没有任何顶层绑定可撞，而 ESM 里的裸标识符本来就会
    // 回退到全局对象。
    //
    // 外面套 `if (import.meta.url.startsWith('file:'))` 是因为 pi 会把 **worker 的源码本身**以
    // `data:text/javascript;base64,...` 的形式交给 `new Worker`（见 config.js 的 getCodemodeWorkerSpecifier）。
    // data: URL 里 `import.meta.url` 不是文件地址，`createRequire(import.meta.url)` 会直接报
    // `ERR_INVALID_ARG_VALUE: The argument 'filename' must be a file URL object…` 而让整个 worker 起不来。
    // pi 对 worker 的要求本来就是「不依赖相对 import 与 import.meta」，banner 也得守这个规矩。
    //
    // 只补 `__dirname`，**不**补 `__filename`：undici 拿它做堆栈过滤（`typeof __filename !== "undefined"`），
    // 定义了反而改变那边的行为。
    banner: { js: [
      "import { createRequire as __bundleCreateRequire } from 'node:module';",
      "import { dirname as __bundleDirname } from 'node:path';",
      "import { fileURLToPath as __bundleFileURLToPath } from 'node:url';",
      "if (import.meta.url.startsWith('file:')) { globalThis.require = globalThis.require || __bundleCreateRequire(import.meta.url); globalThis.__dirname = globalThis.__dirname || __bundleDirname(__bundleFileURLToPath(import.meta.url)); }",
    ].join(" ") },
    // `@deepseek-ai/*` 已全部不在依赖里（dsh 走用户自己的 CLI），所以这里没有需要保持 external 的包。
    external: [],
    // 有些包会在运行时拼路径 import 自己的文件（比如读自己的 package.json）；esbuild 遇到
    // 纯静态能解析的都打进包，动态的那种它本来就打不进去、会留下 `import()`，这里不额外处理——
    // 真出现"某个包在精简包里找不到文件"，把它加进 external 并单独拷进 payload 是第一条排查方向。
  });
  // esbuild 在 external 模式下会把 `//# sourceMappingURL=<file>.map` 追加到产物末尾。包外保留 map、
  // 包内去掉这行——否则用户在安装目录里能看到一个指向"不存在的 map"的注释，等于告诉对方去哪找符号。
  if (options.symbolsDir && MINIFY) {
    const mapFile = `${outfile}.map`;
    if (existsSync(mapFile)) {
      const mapTarget = path.join(options.symbolsDir, `${path.relative(WORK, outfile)}.map`);
      await mkdir(path.dirname(mapTarget), { recursive: true });
      await writeFile(mapTarget, await readFile(mapFile, "utf8"), "utf8");
      await rm(mapFile, { force: true });
    }
    const code = await readFile(outfile, "utf8");
    const stripped = stripSourceMappingURL(code);
    if (hasTrailingSourceMappingURL(stripped)) fail(`${outfile}: 压缩后末尾仍带 sourceMappingURL，拒绝出包`);
    await writeFile(outfile, stripped, "utf8");
  }

  const packages = new Set();
  for (const file of Object.keys(result.metafile.inputs)) {
    const parts = file.split(/[\\/]/);
    const index = parts.lastIndexOf("node_modules");
    if (index < 0 || !parts[index + 1]) continue;
    packages.add(parts[index + 1].startsWith("@") ? `${parts[index + 1]}/${parts[index + 2]}` : parts[index + 1]);
  }
  return packages;
}

/** 找 makensis：优先环境变量，其次 electron-builder 的缓存（平台其它流程已经在用它，不必单独装 NSIS）。 */
function findMakensis() {
  const candidates = [
    process.env.MAKENSIS,
    path.join(process.env.ELECTRON_BUILDER_CACHE ?? "", "nsis", "nsis-3.0.4.1", "makensis.exe"),
    "C:\\dev\\eb-cache\\nsis\\nsis-3.0.4.1\\makensis.exe",
    path.join(process.env.LOCALAPPDATA ?? "", "electron-builder", "Cache", "nsis", "nsis-3.0.4.1", "makensis.exe"),
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  // 版本号目录不固定：在整个 nsis 缓存目录里再扫一层。
  for (const cache of [process.env.ELECTRON_BUILDER_CACHE, "C:\\dev\\eb-cache", path.join(process.env.LOCALAPPDATA ?? "", "electron-builder", "Cache")]) {
    if (!cache) continue;
    const nsisDir = path.join(cache, "nsis");
    for (const entry of safeReaddir(nsisDir)) {
      const candidate = path.join(nsisDir, entry, "makensis.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  return fail("找不到 makensis。装一个 NSIS，或用 MAKENSIS 环境变量指向它（electron-builder 缓存里那份也行）。");
}

function run(command, argv, what) {
  const result = spawnSync(command, argv, { cwd: ROOT, stdio: "inherit" });
  if (result.status !== 0) fail(`${what}失败（exit ${result.status}）`);
}

function safeReaddir(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

function mb(file, directory = false) {
  let bytes = 0;
  if (directory) {
    const walk = (dir) => { for (const entry of safeReaddir(dir)) { const full = path.join(dir, entry); if (statSync(full).isDirectory()) walk(full); else bytes += statSync(full).size; } };
    walk(file);
  } else bytes = statSync(file).size;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

async function sha512Base64(file) {
  const hash = createHash("sha512");
  await pipeline(createReadStream(file), hash);
  return hash.digest("base64");
}

function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

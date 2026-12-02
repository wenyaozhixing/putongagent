#!/usr/bin/env node
// macOS 精简包：**一条命令**从源码到可安装的 dmg（WKWebView 薄壳 + 系统 WebKit）。
//
//   node common/desktop/lite-macos/build.mjs [--payload <dir>] [--skip-payload] [--keep-work] [--out <dir>]
//                                          [--update-url <url>] [--update-api <url>] [--release-notes <md>]
//
// 干了什么：
//   1. 组装 payload（`node common/scripts/package.mjs --lite --out release/macos/lite/payload`）：
//      后端 dist + 前端产物 + node_modules + 捆绑的 darwin-arm64 node（package.mjs 复制跑本脚本的 node）
//   2. `swiftc -O` 编译 main.swift → `Proto Agent.app/Contents/MacOS/ProtoAgent`
//   3. 组装 .app：Info.plist、AppIcon.icns（由 common/desktop/resources/icon.png 生成）、
//      托盘图（trayColor 彩色主图 + trayTemplate 单色回退）、
//      payload 整份放 `Contents/Resources/app/`
//   4. ad-hoc 签名（`codesign --force --deep --sign -`）：arm64 上不签名根本跑不起来
//   5. `hdiutil` 出 dmg（带 /Applications 软链）、`ditto` 出升级用的 zip、写升级清单 `latest.yml`
//
// **必须在 macOS 上跑**：要 swiftc 与 hdiutil，payload 里的 node 也是 darwin-arm64 的
// （逐平台不可互换，见 docs/详细设计/16 §13.1）。
//
// 产物目录由 common/scripts/release-dirs.mjs 给出（本线走 `lite`）：同名 dmg 落进同一个目录会
// 静默互覆，所以绝不共用目录——曾经 macOS 的 Electron 线也写在自己的目录里，两条线并存就是这么活下来的。
import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertHasSharedPool, assertNoPrivateData, assertNotACheckout } from "../../scripts/payload-guard.mjs";
import { releaseDir } from "../../scripts/release-dirs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");
const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const has = (name) => args.includes(name);

const PRODUCT = "Proto Agent";
const BUNDLE_ID = "com.protoagent.desktop";
const OS_LINE = "lite";
const OUT = path.resolve(flag("--out") ?? releaseDir(ROOT, "macos", OS_LINE));
const PAYLOAD = path.resolve(flag("--payload") ?? path.join(OUT, "payload"));
const WORK = path.resolve(flag("--work") ?? path.join(ROOT, "release", "macos", `lite-work-${process.pid}`));
const APP = path.join(WORK, `${PRODUCT}.app`);
const SKIP_PAYLOAD = has("--skip-payload");
const KEEP = has("--keep-work");

function say(step) { console.log(`\n== ${step}`); }
function fail(message) { console.error(`\n✗ ${message}`); process.exit(1); }
function mb(bytes) { return `${(bytes / 1024 / 1024).toFixed(1)} MB`; }
function run(command, commandArgs, options = {}) {
  console.log(`+ ${command} ${commandArgs.join(" ")}`);
  const result = spawnSync(command, commandArgs, { stdio: "inherit", cwd: ROOT, ...options });
  if (result.status !== 0) fail(`${command} 失败（exit ${result.status}）`);
  return result;
}
async function sha256(file) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("end", resolve).on("error", reject);
  });
  return hash.digest("hex");
}
/** 升级清单里的 sha512 用 base64（与 Windows 线 / electron-builder 同一编码，后端直接比对）。 */
async function sha512Base64(file) {
  const hash = createHash("sha512");
  await new Promise((resolve, reject) => {
    createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("end", resolve).on("error", reject);
  });
  return hash.digest("base64");
}
async function dirSize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += (await statSync(full)).size;
  }
  return total;
}

// 逐平台硬前提：payload 里的 node 与原生件不可互换，跨平台打出来的包到 Mac 上直接废。
if (process.platform !== "darwin") {
  fail("macOS 精简包只能在 macOS 上构建（要 swiftc / hdiutil / darwin-arm64 的 node）。");
}
if (process.arch !== "arm64") {
  fail(`这台机器是 ${process.arch}：本脚本只出 arm64 包（Intel 包未验证，别默认"打出来就是通用包"）。`);
}

// **对外可见的版本号一律取平台版本**（`<payload>/package.json` 的 version，也就是根 package.json）：
// 界面上显示的、升级对账读的、`latest.yml` 比的全是它。曾经这里用壳版本（0.1.22），于是包名、
// Info.plist、Finder「显示简介」都跟界面上的 0.1.8x 不一致（见 docs/详细设计/24 §5）。
// 真正读它要等 payload 就位（见下方 ① 之后）：`--skip-payload` 时必须读**那份 payload**的版本，
// 而不是仓库根今天的版本——否则会把旧 payload 贴上今天的版本号，`latest.yml` 与装出来的东西对不上。
const productSlug = PRODUCT.replace(/\s+/g, "");

// 更新源（清单）+ 更新接口（统计 / 灰度）：两者可并存，后端接口优先、清单兜底。
// 取**最后**一次出现的值：npm script 里的默认源会被命令行追加的值覆盖。
const urlArg = args.lastIndexOf("--update-url");
const UPDATE_URL = ((urlArg >= 0 ? args[urlArg + 1] : undefined) ?? process.env.PROTO_AGENT_UPDATE_URL ?? "").trim() || null;
const apiArg = args.lastIndexOf("--update-api");
const UPDATE_API = ((apiArg >= 0 ? args[apiArg + 1] : undefined) ?? process.env.PROTO_AGENT_UPDATE_API ?? "").trim() || null;
const notesFile = flag("--release-notes");
const REPO_NOTE = (process.env.PROTO_AGENT_RELEASE_NOTES ?? "").trim() || null;

say("① payload（后端 + 前端 + 捆绑 node）");
if (SKIP_PAYLOAD) {
  if (!existsSync(path.join(PAYLOAD, "dist/common/server/main.js"))) fail(`--skip-payload 但 ${PAYLOAD} 里没有后端`);
  console.log(`复用已有 payload：${PAYLOAD}`);
} else {
  run("node", [
    path.join(ROOT, "common", "scripts", "package.mjs"),
    "--lite",
    // mac 精简包**不随包带 dsh**（只带 pi-sdk，其余运行时用用户本机装的）：与 73MB 的体积约定一致，
    // 也让构建机不需要先装一份 dsh（Windows 精简包走同一条 package.mjs，但那边要随包）。
    "--no-vendor-dsh",
    "--out", PAYLOAD,
  ]);
}
// payload 的两条硬前提（与 package.mjs 同一套）：不含真实会话数据、不被判成源码检出
// （后者会让安装态的数据根变成安装目录本身）。这里再验一次，因为 --skip-payload 可能复用的是旧目录。
assertNoPrivateData(PAYLOAD, "payload");
assertNotACheckout(PAYLOAD, "payload");
// 池必须随包走（payload 由 `common/scripts/package.mjs` 组装，那里也有同一道门；这里再验一次，
// 因为 `--skip-payload` 可以复用一份别人拼的 payload）。
assertHasSharedPool(PAYLOAD, "payload");

// 版本真相 = payload 根的 package.json（后端 reconcile 读的就是它）；没有才退回仓库根。
let version = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")).version;
try {
  const fromPayload = JSON.parse(await readFile(path.join(PAYLOAD, "package.json"), "utf8"));
  if (typeof fromPayload.version === "string" && fromPayload.version.trim()) version = fromPayload.version.trim();
} catch { /* payload 没带 package.json：用仓库根版本，下面的一致性检查会兜住 */ }
const DMG = path.join(OUT, `${productSlug}-${version}-arm64.dmg`);
const ZIP = path.join(OUT, `${productSlug}-${version}-arm64.zip`);
console.log(`macOS 精简包 ${version} → ${OUT}`);

// 更新源写进 payload 根（与 Windows 精简包同一文件名、同一语义）：后端 `readBuiltinFeed` 读它。
// 没配就不写，界面会直说「这个安装包没有带更新源」，而不是假装在检查。
await writeFile(path.join(PAYLOAD, "update-feed.json"), `${JSON.stringify({ url: UPDATE_URL, ...(UPDATE_API ? { api: UPDATE_API } : {}) }, null, 2)}\n`, "utf8");
console.log(UPDATE_URL
  ? `  + update-feed.json（源 ${UPDATE_URL}${UPDATE_API ? `，接口 ${UPDATE_API}` : ""}）`
  : "  ! 没配更新源（--update-url / PROTO_AGENT_UPDATE_URL）——这个包装到用户机器上无法在线升级");

say("② 编译 Swift 启动器");
await mkdir(path.join(APP, "Contents", "MacOS"), { recursive: true });
await mkdir(path.join(APP, "Contents", "Resources"), { recursive: true });
// -swift-version 5：Swift 6 的严格并发检查对 AppKit 回调太吵，而这里没有并发需求。
run("swiftc", [
  "-O",
  "-swift-version", "5",
  "-framework", "Cocoa",
  "-framework", "WebKit",
  path.join(HERE, "main.swift"),
  "-o", path.join(APP, "Contents", "MacOS", "ProtoAgent"),
]);

say("③ 组装 .app");
// payload 整份放 Resources/app：壳按 `Bundle.main.bundlePath + "/Contents/Resources/app"` 找它。
// 用 ditto 而不是 cp -R：payload 里有 node_modules/.bin 的符号链接，ditto 保留符号链接与权限位。
console.log(`+ ditto payload → Contents/Resources/app`);
run("ditto", [PAYLOAD, path.join(APP, "Contents", "Resources", "app")]);

// 托盘图：彩色主图（32/64，与 App 图标同一张）+ 单色模板图回退（16/32）。
// 壳优先读 Resources/trayColor.png，缺失才退回 trayTemplate.png（见 main.swift buildStatusItem）。
await cp(path.join(ROOT, "common", "desktop", "resources", "trayColor.png"), path.join(APP, "Contents", "Resources", "trayColor.png"));
await cp(path.join(ROOT, "common", "desktop", "resources", "trayColor@2x.png"), path.join(APP, "Contents", "Resources", "trayColor@2x.png"));
await cp(path.join(ROOT, "common", "desktop", "resources", "trayTemplate.png"), path.join(APP, "Contents", "Resources", "trayTemplate.png"));
await cp(path.join(ROOT, "common", "desktop", "resources", "trayTemplate@2x.png"), path.join(APP, "Contents", "Resources", "trayTemplate@2x.png"));

// 应用图标：electron-builder 的硬要求是 ≥512，这里的入参就是那份 512 的 icon.png。
// icns 由 sips（生成各尺寸 png）+ iconutil（打包成 .icns）现做，不往仓库里塞二进制。
const iconset = path.join(WORK, "AppIcon.iconset");
await mkdir(iconset, { recursive: true });
const SOURCE_ICON = path.join(ROOT, "common", "desktop", "resources", "icon.png");
for (const size of [16, 32, 64, 128, 256, 512, 1024]) {
  run("sips", ["-z", String(size), String(size), SOURCE_ICON, "--out", path.join(iconset, `icon_${size}x${size}.png`)]);
}
run("iconutil", ["-c", "icns", iconset, "-o", path.join(APP, "Contents", "Resources", "AppIcon.icns")]);

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${PRODUCT}</string>
  <key>CFBundleDisplayName</key><string>${PRODUCT}</string>
  <key>CFBundleExecutable</key><string>ProtoAgent</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <!-- 界面是同机 127.0.0.1 上的普通网页：ATS 对本地回环必须放行，否则 WKWebView 直接拒绝加载。 -->
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict>
</plist>
`;
await writeFile(path.join(APP, "Contents", "Info.plist"), infoPlist, "utf8");

say("④ ad-hoc 签名");
// 没有 Apple 证书也必须签：arm64 上未签名的可执行文件会被内核直接杀掉（用户看到的是"已损坏"）。
// --deep 把 payload 里的 node 等嵌套可执行文件一起签。
run("codesign", ["--force", "--deep", "--sign", "-", APP]);
run("codesign", ["--verify", "--deep", APP]);

say("⑤ dmg + zip + latest.yml");
const staging = path.join(WORK, "dmg");
await mkdir(staging, { recursive: true });
run("ditto", [APP, path.join(staging, `${PRODUCT}.app`)]);
// 装法就是拖：Applications 软链是 Finder 里那个箭头。
run("ln", ["-s", "/Applications", path.join(staging, "Applications")]);
await mkdir(OUT, { recursive: true });
// 先扫掉上一次的产物：同一个目录里摆着两个版本的包 / 两份 latest.yml，上传时就会传错一个，
// 而传错的那个后果是用户永远等不到升级（与 Windows 精简包同一套规矩）。
for (const name of await readdir(OUT)) {
  if (/\.(dmg|zip)$/i.test(name) || name === "latest.yml") await rm(path.join(OUT, name), { force: true });
}
run("hdiutil", [
  "create",
  "-volname", PRODUCT,
  "-srcfolder", staging,
  "-fs", "HFS+",
  "-format", "UDZO",
  "-imagekey", "zlib-level=9",
  "-ov",
  DMG,
]);

// 升级包用 zip 而不是 dmg：`ditto -x -k` 直接解（无挂载、无 `/Volumes` 残留、不用 `hdiutil detach`）。
// `--keepParent` 让包里带上 `Proto Agent.app` 这一层，助手脚本才能直接 `mv`/`ditto` 到位。
run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", APP, ZIP]);

const zipSha512 = await sha512Base64(ZIP);
const zipSize = (await statSync(ZIP)).size;
const notes = notesFile
  ? await readFile(path.resolve(ROOT, notesFile), "utf8")
  : REPO_NOTE;
// 清单形状与 Windows 线完全一样（后端同一个 `parseLatestYml` 解析）：一目录一份 latest.yml。
await writeFile(path.join(OUT, "latest.yml"), [
  `version: ${version}`,
  "files:",
  `  - url: ${path.basename(ZIP)}`,
  `    sha512: ${zipSha512}`,
  `    size: ${zipSize}`,
  `path: ${path.basename(ZIP)}`,
  `sha512: ${zipSha512}`,
  `releaseDate: '${new Date().toISOString()}'`,
  ...(notes ? ["releaseNotes: |", ...notes.trimEnd().split("\n").map((line) => `  ${line}`)] : []),
  "",
].join("\n"), "utf8");

const size = (await statSync(DMG)).size;
const digest = await sha256(DMG);
const appSize = await dirSize(APP);

say("⑥ 产物");
console.log(`安装包：${DMG}`);
console.log(`升级包：${ZIP}（sha512 ${zipSha512.slice(0, 16)}…）`);
console.log(`升级清单：${path.join(OUT, "latest.yml")}${UPDATE_URL ? `（源 ${UPDATE_URL}）` : "（未配源，用户无法在线升级）"}`);
console.log(`大小：${mb(size)}（dmg） / ${mb(zipSize)}（zip） / ${mb(appSize)}（装完的 .app）`);
console.log(`sha256：${digest}`);
console.log(`版本：${version}`);
console.log(`签名：ad-hoc（未公证，首次打开要右键 → 打开）`);

if (!KEEP) {
  // 中间目录是**过程**不是产物：payload 与 staging 都已经被 ditto 进 .app / dmg 里了。
  await rm(WORK, { recursive: true, force: true });
} else {
  console.log(`中间目录保留：${WORK}`);
}

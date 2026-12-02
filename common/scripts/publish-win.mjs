#!/usr/bin/env node
// 组装「Windows 升级源」目录：把安装包 + latest.yml 收拢到一个可以直接上传的目录，并逐项核对。
//
// 用法：node common/scripts/publish-win.mjs <--lite | --lite-dsh | --lite-acp> [--dir <release 目录>] [--out <落地目录>]
//   **必须显式给一条线**：以前不带开关默认发 Electron 完整版，那条线已退役（2026-10），默认值
//   随之删除——「不给参数就发某个包」等于把发哪条线交给历史，发错的代价见下方 feed 注释。
//   --lite     = Windows 精简版（NSIS，release/windows/lite/）**对外公开的那条**
//   --lite-dsh = Windows 精简版 + 随包 dsh（release/windows/lite-dsh/）
//   --lite-acp = Windows 精简版 + 预装 claude-acp（release/windows/lite-acp/）
// 每个变体一个 feed 目录：同一个目录里放两份 latest.yml，后传的会覆盖前一个。
//
// 为什么要有这一步：升级失败最常见的原因不是网络，而是**源上的东西不对**——
// latest.yml 和 .exe 没放在同一个目录、只传了其中一个、或者 yml 里记的 sha512 与 .exe 对不上
// （客户端会直接拒装，报一句 `sha512 checksum mismatch`，而用户只会说"更新失败"）。
// 发布前把这几件事查一遍，比事后对着用户机器的 updater.log 猜要省事得多。
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { releaseDir, releaseLine } from "./release-dirs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const args = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};

// 每个开关直接对应 release-dirs.mjs 里的一条线，不再各写一张映射表：开关名 = 线名（`--lite-dsh` → `lite-dsh`）。
// 一次只允许给一个：同时给两个就不知道该发哪个包了。
const LINE_FLAGS = ["lite", "lite-dsh", "lite-acp"];
const given = LINE_FLAGS.filter((name) => args.includes(`--${name}`));
if (given.length > 1) {
  console.error(`--${given.join(" / --")} 只能给一个：它们分别是不同的发行变体。`);
  process.exit(1);
}
if (!given.length) {
  console.error(
    `必须显式指定要发布哪一条打包线：--${LINE_FLAGS.join(" / --")}\n` +
      "（不再有默认线：发错线会把那条线的用户悄悄换成另一种包。先跑对应的打包脚本，再带上它的开关。）",
  );
  process.exit(1);
}
// 每条线各有**独占**的产物目录（见 release-dirs.mjs）——曾经两条精简线都写 release/windows/lite，
// 同名安装包会静默互覆。
const LINE_ID = given[0];
const LINE = releaseLine(LINE_ID);
const SRC = path.resolve(flag("--dir", releaseDir(ROOT, "windows", LINE_ID)));
// feed 也逐线分开：同一个 feed 目录里放两条线的 latest.yml，后传的会覆盖前一个 ——
// 那正是本脚本要防的「源上的东西不对」（yml 与 exe 不是一对）。
const OUT = path.resolve(flag("--out", path.join(ROOT, "release", "windows", "feed", ...LINE.dir)));

if (!existsSync(SRC)) {
  console.error(`找不到打包输出目录：${SRC}\n先跑 npm run ${LINE.npmScript}。`);
  process.exit(1);
}

const files = readdirSync(SRC);
const installers = files.filter((name) => name.toLowerCase().endsWith(".exe"));
const ymlName = files.find((name) => name === "latest.yml");
if (!installers.length) {
  console.error(`目录里没有 .exe 安装包：${SRC}`);
  process.exit(1);
}
if (installers.length > 1) {
  console.error(`目录里有多个 .exe，无法判断该发布哪一个：${installers.join(" / ")}\n（每次出包请清空输出目录，或手工指定。）`);
  process.exit(1);
}
// latest.yml 是升级器（`common/server/desktop-update.ts`，清单格式沿用 electron-builder 那一套）
// 用来"问有没有新版本"的那份清单。它由打包脚本在**配了更新源**时生成——没配源打出来的包，
// 源上就没有清单可比对，谁都升不了级。
if (!ymlName) {
  console.error(`目录里没有 latest.yml：${SRC}\n说明这次打包没配更新源，打出来的包装到用户机器上无法在线升级。`);
  console.error(`请带上源地址重打：npm run ${LINE.npmScript} -- --update-url <https://...>`);
  process.exit(1);
}

const exe = installers[0];
const yml = readFileSync(path.join(SRC, ymlName), "utf8");
const pick = (source, key) => {
  const match = new RegExp(`^\\s*${key}:\\s*["']?([^"'\\n]+?)["']?\\s*$`, "m").exec(source);
  return match?.[1]?.trim() ?? null;
};
const version = pick(yml, "version");
// `path:` 是升级器真正去取的文件名，必须和目录里的 .exe 一致。
const ymlPath = pick(yml, "path");
const ymlSha512 = pick(yml, "sha512");
const exePath = path.join(SRC, exe);
const sha512 = createHash("sha512").update(readFileSync(exePath)).digest("base64");
const size = statSync(exePath).size;

const problems = [];
if (!version) problems.push("latest.yml 里没有 version");
if (ymlPath !== exe) problems.push(`latest.yml 的 path（${ymlPath ?? "空"}）与安装包文件名（${exe}）不一致`);
if (ymlSha512 && ymlSha512 !== sha512) {
  problems.push("latest.yml 的 sha512 与安装包对不上——客户端会拒装，请重新打包（不要手改 yml）");
}
if (problems.length) {
  console.error("检查未通过：");
  for (const item of problems) console.error(`  ✗ ${item}`);
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
for (const name of [exe, ymlName]) copyFileSync(path.join(SRC, name), path.join(OUT, name));
// 上传到哪个 OSS 目录由**这条线自己**回答（`release-dirs.mjs` 的 `feed`）：让发布的人直接照抄
// 打出来的那个地址，而不是凭印象选 `releases/win/`——那就是「测试变体的清单传到公开源」的入口。
const ossDir = LINE.feed ? `https://protoagent.oss-cn-beijing.aliyuncs.com/releases/${LINE.feed}/` : null;
console.log(`版本      ${version}（${LINE.label}）`);
console.log(`安装包    ${exe}（${(size / 1024 / 1024).toFixed(1)} MB，sha512 已核对）`);
console.log(`落地目录  ${OUT}`);
console.log(`上传到    ${ossDir ?? "（这条线没配 feed，先看 release-dirs.mjs）"}`);
console.log(`
上传清单（两个文件必须**同目录**，缺一不可）：
  ${OUT}/${exe}
  ${OUT}/${ymlName}

源上要守的三条：
  1. latest.yml 不要被 CDN 长期缓存（它是"最新版是谁"的唯一来源，缓存住 = 所有客户端都看不到新版）；
  2. **旧版本永不删**：还在旧版上的用户要靠它们自己的那次 latest.yml 才能升上来；
  3. 一次只推一个 latest.yml——先传 .exe，最后传 latest.yml。
  4. **别发错源**：${LINE.feed ? `这一包只属于 releases/${LINE.feed}/` : "这条线还没定源"}
     变体的清单传到别的目录 = 那条线的用户被悄悄换成另一种包（下次打包会用 package.json 里
     这条线自己的 --update-url 重新给每台机器"认源"）。`);

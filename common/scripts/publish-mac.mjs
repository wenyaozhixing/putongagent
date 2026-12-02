#!/usr/bin/env node
// 组装「macOS 精简版升级源」目录：把升级包 + latest.yml 收拢到一个可直接上传的目录，并逐项核对。
//
// 用法：node common/scripts/publish-mac.mjs [--dir <release 目录>] [--out <落地目录>]
//   默认源目录 release/macos/lite/（`common/desktop/lite-macos/build.mjs` 的产物）
//
// 为什么和 publish-win.mjs 一样要这道手续：升级失败最常见的原因不是网络，而是**源上的东西不对**
// ——latest.yml 和包没放同一个目录、只传了其中一个、或者 yml 里的 sha512 与包对不上（客户端直接
// 拒装，用户只会说"更新失败"）。mac 上还多一条：这里要传的是**zip**，不是 dmg（dmg 是首装用的，
// 传错了用户会升到一个永远解不了的文件，见 docs/详细设计/24 §4）。
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { releaseDir } from "./release-dirs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };

const SRC = path.resolve(flag("--dir") ?? releaseDir(ROOT, "macos", "lite"));
// 送上传人一个确切地址：源目录名只写在 package.json 的 `--update-url` 里（打包时写进 update-feed.json
// 的就是它），这里照抄，不另立一份常量——两处各写一遍就是"清单传到别的源"的开端。
const feedUrl = /--update-url\s+(\S+)/.exec(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["package:mac:lite"] ?? "")?.[1] ?? null;
const OUT = path.resolve(flag("--out") ?? path.join(ROOT, "release", "macos", "feed", "mac"));

if (!existsSync(SRC)) {
  console.error(`找不到打包输出目录：${SRC}\n先跑 npm run package:mac:lite。`);
  process.exit(1);
}

const files = readdirSync(SRC);
const zips = files.filter((name) => name.toLowerCase().endsWith(".zip"));
const ymlName = files.find((name) => name === "latest.yml");
if (!zips.length) {
  console.error(`目录里没有 .zip 升级包：${SRC}\n（.dmg 只能首装，升级走 zip；没有 zip 说明这次打包还是老流程。）`);
  process.exit(1);
}
if (zips.length > 1) {
  console.error(`目录里有多个 .zip，无法判断该发布哪一个：${zips.join(" / ")}\n（每次出包会先清空旧产物；若手工堆了多个，请指定。）`);
  process.exit(1);
}
if (!ymlName) {
  console.error(`目录里没有 latest.yml：${SRC}\n说明这次打包没配更新源，打出来的包装到用户机器上无法在线升级。`);
  console.error("请带上源地址重打：npm run package:mac:lite -- --update-url <https://...>");
  process.exit(1);
}

const zip = zips[0];
const yml = readFileSync(path.join(SRC, ymlName), "utf8");
const pick = (source, key) => {
  const match = new RegExp(`^\\s*${key}:\\s*["']?([^"'\\n]+?)["']?\\s*$`, "m").exec(source);
  return match?.[1]?.trim() ?? null;
};
const version = pick(yml, "version");
const ymlPath = pick(yml, "path");
const ymlSha512 = pick(yml, "sha512");
const zipPath = path.join(SRC, zip);
const sha512 = createHash("sha512").update(readFileSync(zipPath)).digest("base64");
const size = statSync(zipPath).size;

const problems = [];
if (!version) problems.push("latest.yml 里没有 version");
if (ymlPath !== zip) problems.push(`latest.yml 的 path（${ymlPath ?? "空"}）与升级包文件名（${zip}）不一致`);
if (!ymlSha512) problems.push("latest.yml 里没有 sha512（客户端无法校验，会拒装）");
else if (ymlSha512 !== sha512) problems.push("latest.yml 的 sha512 与升级包对不上——客户端会拒装，请重新打包（不要手改 yml）");
if (problems.length) {
  console.error("检查未通过：");
  for (const item of problems) console.error(`  ✗ ${item}`);
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
for (const name of [zip, ymlName]) copyFileSync(path.join(SRC, name), path.join(OUT, name));
console.log(`版本      ${version}（macOS 精简版 · WKWebView 薄壳）`);
console.log(`升级包    ${zip}（${(size / 1024 / 1024).toFixed(1)} MB，sha512 已核对）`);
console.log(`落地目录  ${OUT}`);
console.log(`上传到    ${feedUrl ?? "（package.json 里 package:mac:lite 没配 --update-url）"}`);
console.log(`
上传清单（两个文件必须**同目录**，缺一不可）：
  ${OUT}/${zip}
  ${OUT}/${ymlName}

源上要守的三条：
  1. latest.yml 不要被 CDN 长期缓存（它是"最新版是谁"的唯一来源，缓存住 = 所有客户端都看不到新版）；
  2. **旧版本永不删**：还在旧版上的用户要靠它们自己的那次 latest.yml 才能升上来；
  3. 一次只推一份：先传 .zip，最后传 latest.yml。
  4. dmg 不进这个目录：首装包放下载页，升级源只认 zip。`);

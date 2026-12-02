#!/usr/bin/env node
// 打包期代码加固：把**已经编译好**的 JS 再压一遍，降低包内代码的可读性。
//
//   import { hardenTree } from "./harden.mjs";
//   await hardenTree(STAGE, { symbolsDir: "release/symbols/<version>/linux-x64" });
//
// 只做三件事，都是低风险的：
//   1. esbuild 压缩（minify + keepNames）：去掉空白/注释、缩短局部变量名，保留 export 名与函数名；
//   2. 剥离 `.d.ts` / `.d.mts` / `.map`：发行包里不需要类型声明，sourcemap 也绝不能跟着发；
//   3. 把 sourcemap 写到**包外**的 symbols 目录：线上堆栈仍是 `server.mjs:1:2345`，运维用它符号化。
//
// **不处理 node_modules**：第三方库压缩收益小、出问题难查；加固的边界只到"我们自己的代码"。
// 真正的"看不到"做不到——JS 只能提高阅读成本。需要更强时再看 build/code-hardening.md 的 P2/P3。
//
// 命令行（手动排查/复用）：
//   node common/scripts/harden.mjs <目录> [--symbols <目录>] [--no-minify] [--keep-names=false]
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(path.join(ROOT, "package.json"));

const SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const DECLARATION_SUFFIXES = [".d.ts", ".d.mts", ".d.cts"];

/** 发行包里默认要加固的目录（相对 payload/stage 根）。 */
export const DEFAULT_HARDEN_DIRS = ["dist", "common/scripts"];

/**
 * 是否启用加固。默认开；`--no-harden` 或 `PROTO_AGENT_NO_HARDEN=1` 关闭（排查打包问题时用）。
 * 与"压缩"分开：关掉加固时连 sourcemap 也不生成。
 */
export function hardenEnabled(args = process.argv.slice(2), env = process.env) {
  return !args.includes("--no-harden") && env.PROTO_AGENT_NO_HARDEN?.trim() !== "1";
}

/** 去掉 esbuild 在 external sourcemap 模式下追加的 `//# sourceMappingURL=...` 行。 */
export function stripSourceMappingURL(code) {
  return code.replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/u, "\n");
}

/**
 * 产物末尾是否还挂着 sourceMappingURL 注释。
 *
 * 注意**不能**用 `code.includes("sourceMappingURL=")`：bundle 里可能包含第三方代码/字符串
 * （例如处理 source map 的库、错误信息模板），它们提到这个字样是正常的。只看末尾那一行。
 */
export function hasTrailingSourceMappingURL(code) {
  return /\n?\/\/# sourceMappingURL=[^\n]*\s*$/u.test(code);
}

function isDeclaration(file) {
  return DECLARATION_SUFFIXES.some((suffix) => file.endsWith(suffix));
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function walk(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      await walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** 与 {@link walk} 相同，但不跳过 node_modules（清第三方 sourcemap 用）。 */
async function walkAll(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkAll(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * 删除 payload 里第三方依赖自带的 `.map`（只作用于 `node_modules`）。
 *
 * 为什么值得单独一步：Linux payload 实测有 6628 个 vendor map、约 40.4MB。它们不是我们的代码，
 * 但会随包发布、把依赖的原始源码一起送出去，运行时又只有在 `--enable-source-maps` 下才可能用到。
 * 我们的私有符号表在 `release/symbols/`，与这些 vendor map 无关。
 *
 * **不处理符号链接**：`package.mjs --link-node-modules` 会把 payload 的 node_modules 链回源码树，
 * 这时清 map 会删到源码仓库里。见下面 `lstat` 判断。
 */
export async function stripSourceMaps(root, options = {}) {
  const { dirs = ["node_modules"] } = options;
  let files = 0;
  let bytes = 0;
  for (const relative of dirs) {
    const dir = path.join(root, relative);
    const info = await lstat(dir).catch(() => null);
    if (!info || !info.isDirectory()) continue;
    for (const file of await walkAll(dir)) {
      if (!file.endsWith(".map")) continue;
      const size = await stat(file).then((value) => value.size).catch(() => 0);
      await rm(file, { force: true });
      files += 1;
      bytes += size;
    }
  }
  return { files, bytes };
}

/**
 * 加固一棵 payload 树里的 JS。
 *
 * @param {string} root payload / stage 根目录。
 * @param {object} [options]
 * @param {string} [options.symbolsDir] 私有符号表落点（**不要**放进 payload）。
 * @param {string[]} [options.dirs] 要处理的相对目录，默认 dist + common/scripts。
 * @param {boolean} [options.minify] 是否压缩，默认 true。
 * @param {boolean} [options.keepNames] 保留函数/类名，默认 true（`.name` 与堆栈可读性）。
 * @param {boolean} [options.stripDeclarations] 删除 .d.ts/.d.mts/.d.cts 与 .map，默认 true。
 * @param {boolean} [options.dryRun] 只统计，不写文件。
 * @returns {Promise<{files:number,bytesBefore:number,bytesAfter:number,maps:number,removed:number}>}
 */
export async function hardenTree(root, options = {}) {
  const {
    symbolsDir,
    dirs = DEFAULT_HARDEN_DIRS,
    minify = true,
    keepNames = true,
    stripDeclarations = true,
    dryRun = false,
  } = options;

  let esbuild;
  try {
    esbuild = require("esbuild");
  } catch {
    throw new Error("找不到 esbuild：加固依赖仓库根的 esbuild（随 vite/vitest 安装），先跑 npm install");
  }
  // 安全门：源码检出里有 tsconfig.json。加固会**原地改写**文件，绝不能对源码目录跑——
  // 这只该作用于已经组装好的 payload/stage（它们按设计没有 tsconfig.json）。
  if (existsSync(path.join(root, "tsconfig.json"))) {
    throw new Error(`拒绝加固源码检出（${root} 含 tsconfig.json）：加固只能作用于打包产物的 stage/payload`);
  }
  const esbuildVersion = require("esbuild/package.json").version;

  const stats = { files: 0, bytesBefore: 0, bytesAfter: 0, maps: 0, removed: 0 };
  const manifest = [];

  // 同一个版本重打时先清掉旧符号表：否则上一轮的 map 会留在目录里，和这一轮的 manifest 对不上。
  if (symbolsDir && !dryRun) await rm(symbolsDir, { recursive: true, force: true });

  for (const relative of dirs) {
    const dir = path.join(root, relative);
    if (!existsSync(dir)) continue;

    for (const file of await walk(dir)) {
      const relativeFile = path.relative(root, file).split(path.sep).join("/");

      if (stripDeclarations && (isDeclaration(file) || file.endsWith(".map"))) {
        if (!dryRun) await rm(file, { force: true });
        stats.removed += 1;
        continue;
      }

      const extension = path.extname(file);
      if (!SCRIPT_EXTENSIONS.has(extension)) continue;

      const before = await readFile(file, "utf8");
      if (dryRun) {
        stats.files += 1;
        stats.bytesBefore += Buffer.byteLength(before);
        stats.bytesAfter += Buffer.byteLength(before);
        continue;
      }

      const result = await esbuild.transform(before, {
        loader: "js",
        // 根 package.json 是 "type": "module"；.cjs 只可能出现在显式 CJS 文件里。
        format: extension === ".cjs" ? "cjs" : "esm",
        target: "node22",
        minify,
        keepNames,
        legalComments: "none",
        charset: "utf8",
        sourcefile: relativeFile,
        sourcemap: symbolsDir ? "external" : false,
      });

      const code = stripSourceMappingURL(result.code);
      if (hasTrailingSourceMappingURL(code)) {
        throw new Error(`${relativeFile}: 加固后末尾仍带 sourceMappingURL，拒绝把符号表打进发行包`);
      }
      await writeFile(file, code, "utf8");

      if (symbolsDir && result.map) {
        const mapFile = path.join(symbolsDir, `${relativeFile}.map`);
        await mkdir(path.dirname(mapFile), { recursive: true });
        await writeFile(mapFile, result.map, "utf8");
        stats.maps += 1;
      }

      stats.files += 1;
      stats.bytesBefore += Buffer.byteLength(before);
      stats.bytesAfter += Buffer.byteLength(code);
      manifest.push({
        file: relativeFile,
        bytesBefore: Buffer.byteLength(before),
        bytesAfter: Buffer.byteLength(code),
        sha256: sha256(code),
        map: symbolsDir && result.map ? `${relativeFile}.map` : null,
      });
    }
  }

  if (symbolsDir && manifest.length) {
    const manifestFile = path.join(symbolsDir, "manifest.json");
    await mkdir(path.dirname(manifestFile), { recursive: true });
    await writeFile(manifestFile, `${JSON.stringify({
      tool: "esbuild",
      version: esbuildVersion,
      builtAt: new Date().toISOString(),
      minify,
      keepNames,
      files: manifest,
    }, null, 2)}\n`, "utf8");
  }

  return stats;
}

/** 人类可读的体积报告。 */
export function formatStats(stats) {
  const saved = stats.bytesBefore - stats.bytesAfter;
  const percent = stats.bytesBefore ? Math.round((saved / stats.bytesBefore) * 100) : 0;
  return `${stats.files} 个 JS，${mb(stats.bytesBefore)} → ${mb(stats.bytesAfter)}（省 ${percent}%），`
    + `${stats.maps} 份 sourcemap，删除 ${stats.removed} 个声明/映射文件`;
}

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// ---------------------------------------------------------------- CLI

const isCli = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  const args = process.argv.slice(2);
  const target = args.find((arg) => !arg.startsWith("--"));
  if (!target) {
    console.error("用法: node common/scripts/harden.mjs <目录> [--symbols <目录>] [--no-minify] [--keep-names=false]");
    process.exit(2);
  }
  const symbolsIndex = args.indexOf("--symbols");
  const keepNamesArg = args.find((arg) => arg.startsWith("--keep-names="));
  const root = path.resolve(target);
  if (!existsSync(root)) {
    console.error(`目录不存在：${root}`);
    process.exit(1);
  }
  const stats = await hardenTree(root, {
    symbolsDir: symbolsIndex >= 0 ? path.resolve(args[symbolsIndex + 1]) : undefined,
    minify: !args.includes("--no-minify"),
    keepNames: keepNamesArg ? keepNamesArg.split("=")[1] !== "false" : true,
  });
  console.log(formatStats(stats));
}

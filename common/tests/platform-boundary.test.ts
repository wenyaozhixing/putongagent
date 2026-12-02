import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 构造自检用的字符串，避免本文件自身命中扫描规则。
const PLATFORM_NEEDLE = ["process", "platform"].join(".");
const BARREL = ["platforms", "index.js"].join("/");

const here = path.dirname(fileURLToPath(import.meta.url)); // common/tests
const commonRoot = path.resolve(here, ".."); // common

const SKIP = new Set(["node_modules", "dist", "tests"]);

async function collectSources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectSources(full)));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

const IMPORT_RE = /\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

async function scan(): Promise<{ platform: string[]; deepImport: string[] }> {
  const platform: string[] = [];
  const deepImport: string[] = [];
  for (const file of await collectSources(commonRoot)) {
    const rel = path.relative(commonRoot, file);
    const text = await readFile(file, "utf8");
    if (text.includes(PLATFORM_NEEDLE)) platform.push(rel);
    for (const match of text.matchAll(IMPORT_RE)) {
      const specifier = match[1] ?? match[2];
      if (specifier.includes("platforms/") && !specifier.endsWith(BARREL)) deepImport.push(`${rel} → ${specifier}`);
    }
  }
  return { platform, deepImport };
}

/**
 * 目录名与 PlatformId 是两套命名（`windows` vs `win32`），**只在 linux 上重合**——所以"按 id 拼
 * 平台目录"在 Linux 上恰好能跑，在 Windows / macOS 的包里则找不到文件。壳就是这样起不来的：
 * `dist/platforms/win32/shell.js` 不存在，而异常又发生在建窗口之前，于是没有窗口、没有后端、
 * 连一行日志都没有。要拼目录名就走 `platformDir`。
 */
const ID_AS_DIR_RE = /"platforms"\s*,\s*platform\.id\b/;

/**
 * 守边界的测试（16 §3.4）。分层最容易被侵蚀的时刻是"赶时间改一个 bug 的时候"——
 * 这条测试把"要不要新加一个平台分支"从习惯问题变成编译期问题。
 */
describe("platform boundary", () => {
  it("core never reads process.platform — only platforms/index.ts may", async () => {
    const { platform } = await scan();
    expect(platform, `这些文件必须改走 platforms/index.ts，不能自己判断平台:\n${platform.join("\n")}`).toEqual([]);
  });

  it("core reaches the platform layer only through the barrel platforms/index.js", async () => {
    const { deepImport } = await scan();
    expect(deepImport, `只许 import platforms/index.js，不能 import platforms 下的具体实现:\n${deepImport.join("\n")}`).toEqual([]);
  });

  it("never names a platform directory with platform.id", async () => {
    const bad: string[] = [];
    for (const file of await collectSources(commonRoot)) {
      const rel = path.relative(commonRoot, file);
      if (ID_AS_DIR_RE.test(await readFile(file, "utf8"))) bad.push(rel);
    }
    expect(bad, `目录名要走 platformDir，不能直接拼 platform.id:\n${bad.join("\n")}`).toEqual([]);
  });
});

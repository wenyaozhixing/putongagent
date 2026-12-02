#!/usr/bin/env node
/**
 * 生成 `common/ui/legal.lock.json`：把随包法务文本的**正文摘要**与**版本号**锁在一起。
 *
 * 为什么要锁：条款接受的判据是"用户同意的版本 == 当前文本的版本"。如果有人改了正文却忘了升
 * `updated`，用户就会对着改过的条款以为"我同意过了"——这是合规事故，不是文案疏漏。UI 侧
 * `common/ui/legal.test.ts` 比对这个文件，两边不一致直接红，并打印修复命令。
 *
 * 中英两份都锁：英文正文改了却忘了升 `updated`，同样是"用户同意的不是他读到的那一版"。
 * 版本号与语言无关，所以测试要求中英 `updated` 一致（见 `common/ui/legal.test.ts`）。
 *
 * 同步流程（改法务文本时）：
 *   1. 改 `website/src/content/legal/*.zh.md`（网站是原文，应用内那份是副本）；
 *   2. 升它的 front matter `updated`（**必须**，版本号就是同意基线）；
 *   3. `cp website/src/content/legal/{terms,privacy,third-party,export}.zh.md common/ui/src/legal/`
 *      并按实际文件名重命名（应用内是 `terms.md` / `privacy.md` / `third-party.md` / `export.md`）；
 *   4. `node common/scripts/legal-lock.mjs` 重算锁，提交两份一起走。
 *
 * 用法：`node common/scripts/legal-lock.mjs [--check]`；`--check` 只报告差异，不写文件。
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LEGAL_DIR = path.join(ROOT, "common/ui/src/legal");
const LOCK = path.join(ROOT, "common/ui/legal.lock.json");
const DOCS = {
  terms: ["terms.md", "terms.en.md"],
  privacy: ["privacy.md", "privacy.en.md"],
  "third-party": ["third-party.md", "third-party.en.md"],
  export: ["export.md", "export.en.md"],
};

/** 与 `common/ui/src/legal/index.ts` 同一个极简 front matter 解析（不引 YAML 库）。 */
function parse(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) return { version: "0", body: raw.trim() };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { version: meta.updated ?? "0", body: raw.slice(match[0].length).trim() };
}

/** 摘要 = 正文 sha256 前 16 位；中英各一份，`version` 以中文为准（测试要求两边一致）。 */
const sha = (body) => createHash("sha256").update(body).digest("hex").slice(0, 16);

const next = {};
for (const [id, [zhFile, enFile]] of Object.entries(DOCS)) {
  const zh = parse(readFileSync(path.join(LEGAL_DIR, zhFile), "utf8"));
  const en = parse(readFileSync(path.join(LEGAL_DIR, enFile), "utf8"));
  next[id] = { version: zh.version, sha256: sha(zh.body), en: { version: en.version, sha256: sha(en.body) } };
}

const serialized = `${JSON.stringify(next, null, 2)}\n`;
if (process.argv.includes("--check")) {
  const current = readFileSync(LOCK, "utf8");
  if (current !== serialized) {
    console.error("legal.lock.json 与法务文本不一致。确认已升 updated 后运行：node common/scripts/legal-lock.mjs");
    process.exit(1);
  }
  console.log("legal.lock.json 与法务文本一致");
} else {
  writeFileSync(LOCK, serialized);
  for (const [id, entry] of Object.entries(next)) console.log(`${id}: ${entry.version} zh=${entry.sha256} en=${entry.en.version}/${entry.en.sha256}`);
}

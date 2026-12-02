// 生成发行包的 NOTICE（第三方组件清单 + 许可证全文），并校验捆绑运行时的许可文件。
//
// 为什么需要一个生成器而不是一份手写文件：依赖一变，手写的 NOTICE 必然过期，
// 而过期的 NOTICE 在法律上等于没有。清单必须从**实际进包的 node_modules** 现算。
//
//   import { writeNotices } from "./compliance.mjs";
//   await writeNotices(payloadDir, { nodeVersion: process.version });
//
// 产出：<payload>/NOTICE
// 口径：只统计第三方包；`private: true` 的本地包（本产品自有代码）不计入。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 随仓库保存的 SPDX 标准许可全文，用于「包内没带 LICENSE 文件」时的兜底。 */
const SPDX_DIR = path.resolve(HERE, "..", "compliance", "spdx");
/** Node.js 的许可文件兜底位置（正常应从 node 发行目录取，见 copyNodeLicense）。 */
export const NODE_LICENSE_FALLBACK = path.resolve(HERE, "..", "compliance", "node-LICENSE.txt");

const LICENSE_FILE_RE = /^(licen[cs]e|copying)/i;
const MAX_WALK_DEPTH = 8;

/** 这些后缀不是「本包的许可证文本」，是构建附属物。 */
const SKIP_TEXT = /^(license|licence|copying)([-_.].*)?\.(json|yml|yaml|js|ts|map)$/i;

/**
 * 找到并复制 Node.js 的 LICENSE 到 <payload>/node/LICENSE。
 *
 * node 官方 tarball / nvm 的布局是 `<prefix>/bin/node` + `<prefix>/LICENSE`；
 * Debian 系把版权文件放在 /usr/share/doc/nodejs/copyright。两处都找，找不到就**直接失败**——
 * 缺 Node 许可的发行包不能对外分发，这是合规门禁，不是警告项。
 */
export async function copyNodeLicense(payloadDir, execPath = process.execPath) {
  const binDir = path.dirname(execPath);
  const candidates = [
    process.env.PROTO_AGENT_NODE_LICENSE,
    NODE_LICENSE_FALLBACK,
    path.join(binDir, "..", "LICENSE"), // nvm / 官方 tarball
    path.join(binDir, "..", "..", "LICENSE"),
    "/usr/share/doc/nodejs/copyright", // Debian / Ubuntu
    "/usr/share/doc/nodejs/LICENSE",
  ].filter(Boolean);

  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `找不到 Node.js 的许可文件（已尝试：\n  ${candidates.join("\n  ")}\n）。\n` +
        `合规门禁：发行包必须带 Node 的 LICENSE。请把对应版本的许可文本放到\n` +
        `  ${NODE_LICENSE_FALLBACK}\n` +
        `或设置环境变量 PROTO_AGENT_NODE_LICENSE 指向它。`,
    );
  }

  const target = path.join(payloadDir, "node", "LICENSE");
  await mkdir(path.dirname(target), { recursive: true });
  const text = await readFile(found, "utf8");
  await writeFile(target, text);
  return { from: found, bytes: Buffer.byteLength(text) };
}

/**
 * 扫描 payload 的 node_modules，生成 <payload>/NOTICE。
 * @param {string} payloadDir payload 根目录
 * @param {{ nodeVersion?: string, extraModulesDirs?: string[] }} [opts]
 *   `extraModulesDirs`：随包分发但不在 `<payload>/node_modules` 下的依赖树。目前用于 Windows 精简包
 *   预装的 `claude-acp`（`<payload>/deps/claude-agent-acp/node_modules`）——许可清单必须按实际进包
 *   的依赖现算，少扫一棵树就等于漏报。
 */
export async function writeNotices(payloadDir, opts = {}) {
  const modulesDir = path.join(payloadDir, "node_modules");
  if (!existsSync(modulesDir)) throw new Error(`没有 node_modules，无法生成 NOTICE: ${modulesDir}`);

  const packages = new Map();
  await walk(modulesDir, packages, 0);
  for (const extra of opts.extraModulesDirs ?? []) {
    if (existsSync(extra)) await walk(extra, packages, 0);
  }

  const thirdParty = [...packages.values()].filter((p) => !p.isPrivate).sort(byName);

  // 许可证文本去重：按内容哈希。MIT 的文本各不相同（版权行不同），所以会保留多份，这是正确行为。
  const texts = new Map(); // hash -> { text, packages: string[] }
  const incomplete = []; // 声明了许可但拿不到文本的包 → 需要人工补

  for (const pkg of thirdParty) {
    const found = await readLicenseText(pkg.dir);
    if (found) {
      const hash = createHash("sha256").update(found.text).digest("hex").slice(0, 16);
      const entry = texts.get(hash) ?? { text: found.text, packages: [] };
      entry.packages.push(`${pkg.name}@${pkg.version}`);
      texts.set(hash, entry);
      pkg.textHash = hash;
      continue;
    }
    // 包内没带 → 用 SPDX 标准全文兜底（只对「单一 SPDX ID」有效，OR/AND 表达式不兜底）
    const spdx = await readSpdxText(pkg.license);
    if (spdx) {
      const hash = `spdx:${pkg.license}`;
      const entry = texts.get(hash) ?? { text: spdx, packages: [], spdx: pkg.license };
      entry.packages.push(`${pkg.name}@${pkg.version}`);
      texts.set(hash, entry);
      pkg.textHash = hash;
      pkg.usedSpdxFallback = true;
      continue;
    }
    incomplete.push(pkg);
  }

  const lgpl = thirdParty.filter((p) => /LGPL/i.test(p.license ?? ""));

  const out = [];
  const push = (s = "") => out.push(s);

  push("Proto Agent — Third-Party Notices (NOTICE)");
  push("==========================================");
  push();
  push("PutongAgent 的自有代码以 **PolyForm Noncommercial License 1.0.0** 授权（非商业使用，商业需另行授权）。");
  push("本文件按各第三方组件的许可要求，随发行包一并分发其著作权声明与许可条款。");
  push();
  push(`生成时间：${new Date().toISOString().slice(0, 10)}`);
  push(`第三方组件总数：${thirdParty.length}`);
  push(`本产品自有组件（private，不计入本文件）：${[...packages.values()].filter((p) => p.isPrivate).length}`);
  push();

  // ── 1. 捆绑运行时 ─────────────────────────────────────────────
  push("--- 1. 捆绑运行时 ---");
  push();
  push(`Node.js ${opts.nodeVersion ?? "(版本未记录)"}                  MIT`);
  push("  本发行包在 node/ 下捆绑了 Node.js 的二进制。");
  push("  Node.js 自身内含的第三方组件清单与全部许可条款，见 **node/LICENSE**（随包分发）。");
  push();

  // ── 2. LGPL / 需要特别声明的组件 ──────────────────────────────
  if (lgpl.length) {
    push("--- 2. LGPL 组件特别声明 ---");
    push();
    push("下列组件以 LGPL 分发。本产品**未对其做任何修改**，仅以动态链接方式使用：");
    push();
    for (const p of lgpl) {
      push(`  ${p.name}@${p.version}    ${p.license}`);
      push(`    上游仓库：${p.repo ?? "(见包内 package.json)"}`);
    }
    push();
    push("  可替换性声明（LGPL 要求）：");
    push(`  您可以自行替换 node_modules/<组件名>/ 下的共享库文件（如 lib/libvips-cpp.so.*），`);
    push("  替换为功能兼容的自编译版本后，本产品仍可正常运行。");
    push("  该组件的完整对应源码可从其上游仓库获取。");
    push();
  }

  // ── 3. 依赖清单（按许可分组）─────────────────────────────────
  push("--- 3. 第三方组件清单（按许可分组）---");
  push();
  const byLicense = new Map();
  for (const p of thirdParty) {
    const key = p.license ?? "(未声明)";
    if (!byLicense.has(key)) byLicense.set(key, []);
    byLicense.get(key).push(p);
  }
  const licenseOrder = [...byLicense.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
  for (const [license, list] of licenseOrder) {
    push(`  ${license}（${list.length}）`);
    for (const p of list) push(`    ${p.name}@${p.version}${p.repo ? `  ${p.repo}` : ""}`);
    push();
  }

  // ── 4. 许可条款全文（去重）────────────────────────────────────
  push("--- 4. 许可条款全文（按文本去重）---");
  push();
  const textEntries = [...texts.entries()].sort((a, b) => a[1].packages[0].localeCompare(b[1].packages[0]));
  for (const [hash, entry] of textEntries) {
    push(`  [${hash}] 适用于：${entry.packages.join(", ")}`);
    push();
    for (const line of entry.text.replace(/\r\n/g, "\n").replace(/\s+$/, "").split("\n")) {
      push(line ? `  ${line}` : "");
    }
    push();
    push();
  }

  // ── 5. 不完整清单（审计用）────────────────────────────────────
  if (incomplete.length) {
    push("--- 5. 待人工补充许可文本的组件 ---");
    push();
    push("下列组件在 package.json 里声明了许可，但包内**没有**许可证文件，且无法用 SPDX");
    push("标准全文兜底（许可为复合表达式或无声明）。发布前需逐个确认并在此补充其条款：");
    push();
    for (const p of incomplete) {
      push(`  ${p.name}@${p.version}    ${p.license ?? "(未声明)"}    ${p.dir.replace(payloadDir, "<payload>")}`);
    }
    push();
  }

  const noticePath = path.join(payloadDir, "NOTICE");
  const body = out.join("\n") + "\n";
  await writeFile(noticePath, body);

  return {
    path: noticePath,
    bytes: Buffer.byteLength(body),
    packages: thirdParty.length,
    licenseTexts: texts.size,
    incomplete,
  };
}

// ── 内部 ────────────────────────────────────────────────────────

function byName(a, b) {
  return a.name.localeCompare(b.name) || a.version.localeCompare(b.version);
}

async function walk(dir, acc, depth) {
  if (depth > MAX_WALK_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((e) => e.isFile() && e.name === "package.json")) {
    let pj = null;
    try {
      pj = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    } catch {
      pj = null;
    }
    if (pj?.name && pj?.version) {
      const key = `${pj.name}@${pj.version}`;
      if (!acc.has(key)) {
        acc.set(key, {
          name: pj.name,
          version: pj.version,
          dir,
          license: normalizeLicense(pj),
          repo: normalizeRepo(pj.repository ?? pj.homepage),
          isPrivate: pj.private === true,
        });
      }
    }
  }
  for (const e of entries) {
    if (e.isDirectory()) await walk(path.join(dir, e.name), acc, depth + 1);
  }
}

function normalizeLicense(pj) {
  if (typeof pj.license === "string") return pj.license;
  if (pj.license?.type) return pj.license.type;
  if (Array.isArray(pj.licenses)) return pj.licenses.map((l) => l?.type ?? l).filter(Boolean).join(" OR ");
  return null;
}

function normalizeRepo(repo) {
  if (!repo) return null;
  const url = typeof repo === "string" ? repo : repo.url;
  if (!url) return null;
  return url
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^ssh:\/\/git@/, "https://")
    .replace(/\.git$/, "");
}

/** 从包目录里读出许可证文本（取第一个匹配的文件）。 */
async function readLicenseText(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = entries
    .filter((e) => e.isFile() && LICENSE_FILE_RE.test(e.name) && !SKIP_TEXT.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const name of candidates) {
    try {
      const text = await readFile(path.join(dir, name), "utf8");
      if (text.trim().length > 0) return { file: name, text };
    } catch {
      /* 读不了就换下一个 */
    }
  }
  return null;
}

/** 用随仓库保存的 SPDX 标准全文兜底。只认单一 SPDX ID，复合表达式不兜底。 */
async function readSpdxText(license) {
  if (!license) return null;
  const id = license.trim();
  if (!/^[A-Za-z0-9.+-]+$/.test(id)) return null; // 复合表达式 / "SEE LICENSE IN ..." 跳过
  const file = path.join(SPDX_DIR, `${id}.txt`);
  if (!existsSync(file)) return null;
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

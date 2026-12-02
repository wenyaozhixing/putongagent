#!/usr/bin/env node
/**
 * code-index 验收回归：把「人会怎么问」跑成命中率。
 *
 *   node regress.mjs [--cases <file>] [--root DIR] [--top 3] [--verbose] [--no-map]
 *   node regress.mjs --learn        # 冷启动 → 只教失败的那几条 → 再跑一遍（验证「越用越准」闭环）
 *
 * 每个用例：{ id, query, expect }，expect 是正确文件路径（或其片段/目录前缀）。
 * 判定：expect 出现在前 --top 名即算过（默认 3，就是「3 步内命中」的验收线）。
 * --learn 会临时改写 <root>/.codeindex/map.md，跑完原样恢复（不留污染）。
 * 退出码 0 全过 / 1 有失败。失败会打印实际 topN，方便判断是索引缺口还是排序问题。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const val = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const here = path.dirname(fileURLToPath(import.meta.url));
const casesFile = path.resolve(val("--cases", path.join(here, "..", "cases", "self-improve-agents.json")));
const topN = Number(val("--top", "3"));
const verbose = argv.includes("--verbose");
const cli = path.join(here, "code-index.mjs");

const data = JSON.parse(fs.readFileSync(casesFile, "utf8"));
const rawRoot = val("--root", data._root ?? process.cwd());
const root = path.isAbsolute(rawRoot) ? rawRoot : path.resolve(path.dirname(casesFile), rawRoot);
const cases = data.cases ?? data;
const hit = (p, expect) => (Array.isArray(expect) ? expect : [expect]).some((x) => p === x || p.endsWith("/" + x) || p.includes(x));

function runCase(c, { noMap = false } = {}) {
  const t0 = Date.now();
  // 用例带 probes → 走 plan（agent 自己写探针）；否则走 find（纯词汇检索基线）
  const isPlan = Array.isArray(c.probes) && c.probes.length > 0;
  const args = isPlan
    ? [cli, "plan", "--json", "--no-sync", "--no-usage", "--limit", "10", "--root", root, ...(c.query ? ["--q", c.query] : []), ...c.probes.flatMap((p) => ["--p", p]), ...(noMap ? ["--no-map"] : [])]
    : [cli, "find", c.query, "--json", "--no-sync", "--no-usage", "--limit", "10", "--root", root, ...(noMap ? ["--no-map"] : [])];
  const r = spawnSync(process.execPath, args, { encoding: "utf8" });
  let res;
  try { res = JSON.parse(r.stdout); } catch { res = { top: [] }; }
  const paths = (res.top ?? []).map((x) => x.p);
  const rank = paths.findIndex((p) => hit(p, c.expect)) + 1;
  return { id: c.id ?? c.query, query: c.query || c.id, mode: isPlan ? "plan" : "find", expect: c.expect, rank, top: paths.slice(0, topN), why: res.top?.[0]?.probe ? [res.top[0].probe] : res.top?.[0]?.why ?? [], ms: Date.now() - t0, ok: rank > 0 && rank <= topN };
}

const runAll = (opts) => cases.map((c) => runCase(c, opts));
const at = (rows, k) => rows.filter((x) => x.rank > 0 && x.rank <= k).length;
const report = (rows, label) => {
  const n = rows.length;
  for (const r of rows) {
    if (!r.ok || verbose) console.log(`${r.ok ? "✅" : "❌"} ${String(r.rank || "-").padStart(2)}  [${r.mode}] ${r.query}  → ${[].concat(r.expect).join(" | ")}`);
    if (!r.ok) { for (const p of r.top) console.log(`      got: ${p}`); console.log(`      期望: ${[].concat(r.expect).join(" | ")}`); }
  }
  const seg = (m) => {
    const rs = rows.filter((x) => x.mode === m);
    if (!rs.length) return "";
    return ` · ${m} ${at(rs, 1)}/${rs.length} 第1 · ${at(rs, 3)}/${rs.length} 前3`;
  };
  console.log(`\n${label}命中 ${at(rows, 1)}/${n} 第1名 · ${at(rows, 3)}/${n} 前3 · ${at(rows, 5)}/${n} 前5 · 平均 ${Math.round(rows.reduce((a, x) => a + x.ms, 0) / n)}ms/次${seg("plan")}${seg("find")}`);
  return at(rows, topN);
};

// 没有索引就先建一次（fixture 项目本来就是靠这一步才可跑的）
if (!fs.existsSync(path.join(root, ".codeindex", "files.json"))) {
  spawnSync(process.execPath, [cli, "init", "--root", root, "--no-hook"], { encoding: "utf8" });
  console.log(`（已为 ${root} 建索引）`);
}

const learn = argv.includes("--learn");
let exitCode = 0;
const mapFile = path.join(root, ".codeindex", "map.md");
const backup = fs.existsSync(mapFile) ? fs.readFileSync(mapFile, "utf8") : null;

// --learn 只对 find 用例有意义（教的是「问法 → 文件」，plan 用例本身就是模型翻译）
const learnCases = cases.filter((c) => !(Array.isArray(c.probes) && c.probes.length));

try {
  // --learn 的冷启动刻意不用地图（等于新项目第一次接索引），教过之后才开地图
  const cold = runAll({ noMap: learn || argv.includes("--no-map") });
  const coldPass = report(cold, learn ? "【冷启动】" : "");
  if (!learn) {
    console.log(coldPass === cold.length ? `验收通过：${cold.length}/${cold.length} 在 ${topN} 步内命中` : `验收未过：${cold.length - coldPass} 条超出前 ${topN}`);
    exitCode = coldPass === cold.length ? 0 : 1;
  } else {
    const fails = cold.filter((r) => !r.ok && r.mode === "find");
    const teach = (query, file, note) => spawnSync(process.execPath, [cli, "teach", query, file, note, "--root", root, "--no-usage"], { encoding: "utf8" });
    for (const f of fails) teach(f.query, [].concat(f.expect)[0], "regress 冷启动失败后补的一行");
    console.log(`\n教了 ${fails.length} 行，重跑同一批问法：`);
    const warm = runAll();
    const warmPass = report(warm, "【教过之后】");
    const ok = warmPass === warm.length;
    console.log(ok ? `闭环成立：${fails.length} 行地图把失败全部收回前 ${topN}` : `闭环未成立：仍有 ${warm.length - warmPass} 条不中`);
    console.log(`（本次 teach 未落盘）`);
    exitCode = ok ? 0 : 1;
  }
} finally {
  if (backup !== null) fs.writeFileSync(mapFile, backup);
}
process.exit(exitCode);


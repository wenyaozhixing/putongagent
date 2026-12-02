#!/usr/bin/env node
/**
 * 在市场里搜 Agent：一条命令拿到「名字 / slug / 分类 / 是否已装 / 免费与否 / 一句话」。
 *
 * 地址：--base > PROTO_AGENT_API_BASE > http://127.0.0.1:8091（桌面版端口随机时用 --base 或环境变量）。
 * 退出码：0 有结果（含 0 条），1 调用失败（市场关闭、连不上、上游错），2 参数不对。
 */
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const value = argv[i + 1];
  argv.splice(i, 2);
  return value;
};

const base = (flag("--base") ?? process.env.PROTO_AGENT_API_BASE ?? defaultBase()).replace(/\/+$/, "");
const limit = Number(flag("--limit") ?? 8);
const category = flag("--category");
const tag = flag("--tag");
const sort = flag("--sort") ?? "hot";
const query = argv.join(" ").trim();

function defaultBase() {
  // 服务把监听地址写进 <数据根>/runtime/listen.json；数据根在 Linux/macOS 上是 ~/.local/share/proto-agent。
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const candidates = [
    `${home}/.local/share/proto-agent/runtime/listen.json`,
    process.env.APPDATA ? `${process.env.APPDATA}/proto-agent/runtime/listen.json` : "",
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const info = JSON.parse(readFileSync(file, "utf8"));
      const port = info.port ?? info.PORT ?? info.httpPort;
      if (port) return `http://127.0.0.1:${port}`;
    } catch {
      /* 读不到就试下一个 */
    }
  }
  return "http://127.0.0.1:8091";
}

if (!query && !category && !tag) {
  console.error("用法：search.mjs <关键词> [--limit 8] [--category office] [--tag 绘图] [--sort hot|new] [--base URL]");
  process.exit(2);
}

const qs = new URLSearchParams({ sort });
if (query) qs.set("q", query);
if (category) qs.set("category", category);
if (tag) qs.set("tag", tag);

let payload;
try {
  const res = await fetch(`${base}/api/market/agents?${qs}`);
  payload = await res.json().catch(() => null);
  if (!res.ok) {
    const code = payload?.data?.code ?? payload?.code ?? res.status;
    const message = payload?.data?.error ?? payload?.data?.message ?? payload?.error ?? `HTTP ${res.status}`;
    console.error(`搜索失败（${code}）：${message}`);
    if (String(code).includes("market_disabled")) console.error("市场在设置里被关闭了：设置 → 智能体市场 → 开启市场。");
    process.exit(1);
  }
} catch (error) {
  console.error(`连不上平台服务 ${base}：${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

const data = payload?.data ?? payload ?? {};
const items = Array.isArray(data.items) ? data.items.slice(0, limit) : [];
if (!items.length) {
  console.log(`没有匹配（关键词「${query || category || tag}」）。可以换更短的关键词，或看看分类：/api/market/categories`);
  process.exit(0);
}

const money = (item) => (item.free || !item.priceCents ? "免费" : `¥${(item.priceCents / 100).toFixed(2)}`);
for (const item of items) {
  const installed = item.installed?.installedName ? `已装：${item.installed.installedName}` : "未装";
  const summary = String(item.summary ?? "").replace(/\s+/g, " ").slice(0, 60);
  console.log(`- ${item.title}（${item.slug}）｜${item.categoryName ?? "未分类"}｜${money(item)}｜${installed}｜${summary}`);
}
if (data.stale) console.log(`! 连不上市场，这是上次的快照（${data.fetchedAt ?? "时间未知"}），可能不是最新。`);
if (data.nextCursor) console.log(`（还有更多：加 --limit ${limit * 2}，或用更准的关键词）`);

#!/usr/bin/env node
/**
 * webcli as an MCP server, so an agent gets browsing as a normal tool instead of
 * shelling out. Speaks newline-delimited JSON-RPC 2.0 over stdio, no SDK.
 *
 * Three tools, deliberately few: the model does not need a browser API surface,
 * it needs "search this" and "read that", answered in a couple of hundred tokens.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "cli.mjs");
const DEFAULT_TIMEOUT_MS = 60_000;

const TOOLS = [
  {
    name: "web_search",
    description:
      "用浏览器搜索（可复用已登录的 Chrome）。返回 [{title, url, snippet}]，最多 5 条，结果缓存 5 分钟。" +
      "site 支持：bing(默认)/baidu/google/duckduckgo/sogou/weibo/bilibili/xiaohongshu/douban/toutiao/douyin/36kr/github/npm/reddit/hackernews/youtube/wikipedia/x/stackoverflow。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词" },
        site: { type: "string", description: "站点，默认 bing" },
        limit: { type: "number", description: "返回条数，默认 5，上限 10" },
        human: { type: "boolean", description: "新开可见窗口逐字输入（更慢、更不容易被拦）" },
      },
      required: ["query"],
    },
  },
  {
    name: "web_read",
    description: "读一个网页的正文（去掉导航/广告），返回标题、URL 和纯文本；默认截断 4000 字。",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "要读的网址" },
        chars: { type: "number", description: "最多返回多少字，默认 4000" },
      },
      required: ["url"],
    },
  },
  {
    name: "web_sites",
    description: "列出可搜索的站点和本地自建 adapter（含可用性）。",
    inputSchema: { type: "object", properties: {} },
  },
];

function run(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ ok: false, text: `webcli 超时（${Math.round(timeoutMs / 1000)}s）：${args.join(" ")}` });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, text: `webcli 无法启动：${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, text: code === 0 ? out.trim() : (err.trim() || out.trim() || `webcli 退出码 ${code}`) });
    });
  });
}

/** Compact rendering: one line per result plus a short snippet, no JSON punctuation. */
function renderSearch(payload) {
  if (!payload?.results) return payload?.raw ?? "（没有结果）";
  if (!payload.results.length) return `${payload.site}：0 条结果。${payload.hint ?? ""}`.trim();
  const lines = payload.results.map(
    (row, i) => `${i + 1}. ${row.title}\n   ${row.url}${row.snippet ? `\n   ${row.snippet}` : ""}`,
  );
  return [`${payload.site} · ${payload.count} 条 · ${payload.tookMs}ms`, ...lines].join("\n");
}

/** `{ text, failed }` — the flag is what `isError` reports, never the text's shape. */
async function callTool(name, args) {
  if (name === "web_search") {
    const argv = ["search", String(args.query ?? ""), "--json"];
    if (args.site) argv.push("--site", String(args.site));
    argv.push("--limit", String(Math.min(Number(args.limit) || 5, 10)));
    if (args.human) argv.push("--human");
    const result = await run(argv);
    if (!result.ok) return { text: result.text, failed: true };
    try {
      return { text: renderSearch(JSON.parse(result.text)), failed: false };
    } catch {
      return { text: result.text, failed: false };
    }
  }
  if (name === "web_read") {
    const argv = ["read", String(args.url ?? ""), "--json", "--chars", String(Number(args.chars) || 4000)];
    const result = await run(argv);
    if (!result.ok) return { text: result.text, failed: true };
    try {
      const page = JSON.parse(result.text);
      const cut = page.truncated ? `\n…（原文 ${page.chars} 字，已截断）` : "";
      return { text: `${page.title}\n${page.url}\n\n${page.text}${cut}`, failed: false };
    } catch {
      return { text: result.text, failed: false };
    }
  }
  if (name === "web_sites") {
    const result = await run(["sites", "--json"]);
    if (!result.ok) return { text: result.text, failed: true };
    try {
      const data = JSON.parse(result.text);
      return {
        text: data.sites
          .map((s) => `${s.site}${s.verified ? " ✓" : ""}${s.humanTyping ? " 可模拟输入" : ""}${s.local ? ` ${s.local}` : ""} — ${s.title}`)
          .join("\n"),
        failed: false,
      };
    } catch {
      return { text: result.text, failed: false };
    }
  }
  return { text: `未知工具：${name}`, failed: true };
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

async function handle(request) {
  const { id, method, params } = request;
  const reply = (result) => id !== undefined && send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "webcli", version: "1.0.0" },
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      if (!TOOLS.some((tool) => tool.name === name)) return fail(-32602, `未知工具：${name}`);
      const result = await callTool(name, params?.arguments ?? {});
      return reply({ content: [{ type: "text", text: result.text }], isError: result.failed });
    }
    default:
      return fail(-32601, `未实现的方法：${method}`);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 解析失败" } });
      continue;
    }
    void handle(request).catch((error) => {
      if (request?.id !== undefined) {
        send({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: error?.message ?? String(error) } });
      }
    });
  }
});
